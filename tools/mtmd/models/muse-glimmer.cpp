#include "models.h"

ggml_tensor * mtmd_graph_muse_glimmer::build_mm(ggml_tensor * w, ggml_tensor * x) const {
    ggml_tensor * cur = ggml_mul_mat(ctx0, w, x);
    ggml_prec_set_acc(cur, GGML_PREC_BF16);
    return cur;
}

// MuseGlimmer vision encoder: 50-layer ViT with 2D RoPE, sparse block-diagonal
// window attention (every 4th + last layer global), pixel-shuffle downsample, then
// adapter MLP + LLM's vision_projection.
//
// Several quantities are precomputed on host and fed as named graph inputs (filled in
// mtmd-subcontext.cpp set_input, PROJECTOR_TYPE_MUSE_GLIMMER branch):
//   muse_glimmer_pos_w/_h [n_tok] i32         : 1-indexed RoPE positions (sparse-permuted order)
//   muse_glimmer_sp_perm  [n_tok] i32         : window grouping permutation (applied after ln_pre)
//   muse_glimmer_inv_perm [n_tok] i32         : inverse of sp_perm (applied after blocks)
//   muse_glimmer_ds_perm  [n_tok] i32         : pixel-shuffle gather (original order)
//   attn_mask             [n_tok, n_tok] f32 (f16 with flash attn) : block-diagonal window mask (sparse layers)
ggml_cgraph * mtmd_graph_muse_glimmer::build() {
    GGML_ASSERT(n_batch == 1 || n_batch == 2);

    const int ds = hparams.n_merge;                      // pixel-shuffle downsample factor (2)
    const int sf = hparams.muse_glimmer_sparse_factor;   // 4
    const int pf = img_batch->is_video ? hparams.video_pool_factor : 1;
    GGML_ASSERT(n_patches_x % (ds * pf) == 0 && n_patches_y % (ds * pf) == 0);

    const int n_tok     = n_patches;
    const int pooled_x  = n_patches_x / pf;
    const int pooled_y  = n_patches_y / pf;
    const int n_pooled  = pooled_x * pooled_y;
    const int n_out     = (pooled_x / ds) * (pooled_y / ds);
    const float rope_base = hparams.rope_theta;  // 10000

    auto inp_i32 = [&](const char * name, int64_t n) {
        ggml_tensor * t = ggml_new_tensor_1d(ctx0, GGML_TYPE_I32, n);
        ggml_set_name(t, name);
        ggml_set_input(t);
        return t;
    };

    ggml_tensor * pos_w    = inp_i32("muse_glimmer_pos_w",    n_tok);
    ggml_tensor * pos_h    = inp_i32("muse_glimmer_pos_h",    n_tok);
    ggml_tensor * sp_perm  = inp_i32("muse_glimmer_sp_perm",  n_tok);
    ggml_tensor * inv_perm = inp_i32("muse_glimmer_inv_perm", n_tok);
    ggml_tensor * ds_perm  = inp_i32("muse_glimmer_ds_perm",  n_pooled);

    ggml_tensor * sp_mask = build_inp_attn_mask(n_tok, n_tok);

    // patchify + bilinear-resized learned pos-emb
    const int n_per_side = (int) std::sqrt(model.position_embeddings->ne[1]);
    const bool swap_pos_wh = model.proj_type == PROJECTOR_TYPE_MUSE_GLIMMER;
    const int pos_w_out = swap_pos_wh ? n_patches_y : n_patches_x;
    const int pos_h_out = swap_pos_wh ? n_patches_x : n_patches_y;
    ggml_tensor * pos_embd = ggml_reshape_3d(ctx0, model.position_embeddings, n_embd, n_per_side, n_per_side);
    pos_embd = ggml_permute(ctx0, pos_embd, 2, 0, 1, 3);
    pos_embd = ggml_interpolate(ctx0, pos_embd, pos_w_out, pos_h_out, n_embd, 1, GGML_SCALE_MODE_BILINEAR);
    pos_embd = ggml_permute(ctx0, pos_embd, 1, 2, 0, 3);
    pos_embd = ggml_cont_2d(ctx0, pos_embd, n_embd, n_tok);

    // Exact pt=2 temporal Conv3d via (patch_embeddings_0, patch_embeddings_1) when available;
    // falls back to temporal-average conv2d for legacy folded mmproj files without patch_embeddings_1.
    ggml_tensor * x = nullptr;
    if (model.patch_embeddings_1 != nullptr) {
        x = build_inp_temporal_merge();                                        // [n_patches_x, n_patches_y, n_embd, 1]
        x = ggml_reshape_2d(ctx0, x, n_tok, n_embd);
        x = ggml_cont(ctx0, ggml_transpose(ctx0, x));                          // [n_embd, n_tok]
    } else if (n_batch == 2) {
        ggml_tensor * inp_raw = build_inp_raw();
        const size_t nb1 = ggml_row_size(inp_raw->type, img.nx());
        const size_t nb2 = ggml_row_size(inp_raw->type, img.nx() * img.ny());
        ggml_tensor * inp_0 = ggml_view_3d(ctx0, inp_raw, img.nx(), img.ny(), 3, nb1, nb2, 0);
        ggml_tensor * inp_1 = ggml_view_3d(ctx0, inp_raw, img.nx(), img.ny(), 3, nb1, nb2, nb2 * 3);
        ggml_tensor * inp_avg = ggml_scale(ctx0, ggml_add(ctx0, inp_0, inp_1), 0.5f);
        x = ggml_conv_2d(ctx0, model.patch_embeddings_0, inp_avg, patch_size, patch_size, 0, 0, 1, 1);
        x = ggml_reshape_2d(ctx0, x, n_tok, n_embd);
        x = ggml_cont(ctx0, ggml_transpose(ctx0, x));                          // [n_embd, n_tok]
    } else {
        x = build_inp();                                                       // [n_embd, n_tok, 1]
    }
    x = ggml_add(ctx0, x, pos_embd);
    cb(x, "after_posemb", -1);

    // group patches into pgrid x pgrid windows (sparse attention order)
    x = ggml_get_rows(ctx0, x, sp_perm);
    cb(x, "after_sp_perm", -1);

    // per-layer mask: sparse layers get sp_mask, global layers (every sf-th and last) get none
    std::vector<ggml_tensor *> attn_mask_layers(n_layer);
    for (int il = 0; il < n_layer; ++il) {
        const bool is_global = (il == n_layer - 1) || ((il + 1) % sf == 0);
        attn_mask_layers[il] = is_global ? nullptr : sp_mask;
    }

    // 2D RoPE: first half of head_dim uses width pos, second half uses height pos
    auto add_pos = [&](ggml_tensor * cur, const mtmd_layer &) {
        return build_rope_2d(ctx0, cur, pos_w, pos_h, rope_base, false);
    };

    build_vit_opts opts;
    opts.attn_mask_layers = std::move(attn_mask_layers);

    // pre_ln, per-layer transformer, post_ln (all inside build_vit); reference uses exact (erf) GELU
    x = build_vit(x, n_tok, NORM_TYPE_NORMAL, FFN_GELU_ERF, nullptr, add_pos, opts);

    // un-permute back to original raster grid order (post_ln is token-wise, so inv_perm commutes with it)
    x = ggml_get_rows(ctx0, x, inv_perm);
    cb(x, "after_inv_perm", -1);

    // 1.5+ video spatial compression: contiguous pf x pf average pool of raster-order patch grid before pixel shuffle
    if (pf > 1) {
        x = ggml_reshape_3d(ctx0, x, n_embd, n_patches_x, n_patches_y);        // [C, W, H]
        x = ggml_cont(ctx0, ggml_permute(ctx0, x, 2, 0, 1, 3));                // [W, H, C]
        x = ggml_pool_2d(ctx0, x, GGML_OP_POOL_AVG, pf, pf, pf, pf, 0, 0);     // [W/pf, H/pf, C]
        x = ggml_permute(ctx0, x, 1, 2, 0, 3);                                 // [C, W/pf, H/pf]
        x = ggml_cont_2d(ctx0, x, n_embd, n_pooled);                           // [C, n_pooled]
        cb(x, "after_video_pool", -1);
    }

    // pixel-shuffle downsample: gather f*f spatial neighbors then concat channel-outer.
    // out[c*(ds*ds)+s, o] = x[ds_perm gathered][o*(ds*ds)+s, c]
    x = ggml_get_rows(ctx0, x, ds_perm);                 // [n_embd, n_pooled], grouped
    x = ggml_reshape_3d(ctx0, x, n_embd, ds * ds, n_out);// [c, s, o]
    x = ggml_permute(ctx0, x, 1, 0, 2, 3);               // [s, c, o]
    x = ggml_cont(ctx0, x);
    x = ggml_reshape_2d(ctx0, x, n_embd * ds * ds, n_out); // [6144, n_out]
    cb(x, "encoder_out", -1);

    // adapter (6144->4096->4096, exact GELU each) + LLM vision_projection (4096->6656)
    x = build_mm(model.mm_0_w, x);
    x = ggml_gelu_erf(ctx0, x);
    x = build_mm(model.mm_1_w, x);
    x = ggml_gelu_erf(ctx0, x);
    x = build_mm(model.mm_2_w, x);                       // [6656, n_out]
    cb(x, "projected", -1);

    ggml_build_forward_expand(gf, x);
    return gf;
}

ggml_cgraph * mtmd_graph_muse_glimmer::build_ephemeral_stem(
        ggml_tensor * inp_raw_gpu, ggml_tensor * sp_perm_gpu, ggml_tensor * x_dst_gpu) {
    GGML_ASSERT(n_batch == 1 || n_batch == 2);

    const int n_tok = n_patches;
    const int n_per_side = (int) std::sqrt(model.position_embeddings->ne[1]);
    const bool swap_pos_wh = model.proj_type == PROJECTOR_TYPE_MUSE_GLIMMER;
    const int pos_w_out = swap_pos_wh ? n_patches_y : n_patches_x;
    const int pos_h_out = swap_pos_wh ? n_patches_x : n_patches_y;

    ggml_tensor * pos_embd = ggml_reshape_3d(ctx0, model.position_embeddings, n_embd, n_per_side, n_per_side);
    pos_embd = ggml_permute(ctx0, pos_embd, 2, 0, 1, 3);
    pos_embd = ggml_interpolate(ctx0, pos_embd, pos_w_out, pos_h_out, n_embd, 1, GGML_SCALE_MODE_BILINEAR);
    pos_embd = ggml_permute(ctx0, pos_embd, 1, 2, 0, 3);
    pos_embd = ggml_cont_2d(ctx0, pos_embd, n_embd, n_tok);

    ggml_tensor * x = nullptr;
    const size_t nb1 = ggml_row_size(inp_raw_gpu->type, img.nx());
    const size_t nb2 = ggml_row_size(inp_raw_gpu->type, img.nx() * img.ny());
    if (model.patch_embeddings_1 != nullptr) {
        if (n_batch == 1) {
            x = ggml_add(ctx0,
                ggml_conv_2d(ctx0, model.patch_embeddings_0, inp_raw_gpu, patch_size, patch_size, 0, 0, 1, 1),
                ggml_conv_2d(ctx0, model.patch_embeddings_1, inp_raw_gpu, patch_size, patch_size, 0, 0, 1, 1));
        } else {
            ggml_tensor * inp_0 = ggml_view_3d(ctx0, inp_raw_gpu, img.nx(), img.ny(), 3, nb1, nb2, 0);
            ggml_tensor * inp_1 = ggml_view_3d(ctx0, inp_raw_gpu, img.nx(), img.ny(), 3, nb1, nb2, nb2 * 3);
            x = ggml_add(ctx0,
                ggml_conv_2d(ctx0, model.patch_embeddings_0, inp_0, patch_size, patch_size, 0, 0, 1, 1),
                ggml_conv_2d(ctx0, model.patch_embeddings_1, inp_1, patch_size, patch_size, 0, 0, 1, 1));
        }
        x = ggml_reshape_2d(ctx0, x, n_tok, n_embd);
        x = ggml_cont(ctx0, ggml_transpose(ctx0, x));
    } else if (n_batch == 2) {
        ggml_tensor * inp_0 = ggml_view_3d(ctx0, inp_raw_gpu, img.nx(), img.ny(), 3, nb1, nb2, 0);
        ggml_tensor * inp_1 = ggml_view_3d(ctx0, inp_raw_gpu, img.nx(), img.ny(), 3, nb1, nb2, nb2 * 3);
        ggml_tensor * inp_avg = ggml_scale(ctx0, ggml_add(ctx0, inp_0, inp_1), 0.5f);
        x = ggml_conv_2d(ctx0, model.patch_embeddings_0, inp_avg, patch_size, patch_size, 0, 0, 1, 1);
        x = ggml_reshape_2d(ctx0, x, n_tok, n_embd);
        x = ggml_cont(ctx0, ggml_transpose(ctx0, x));
    } else {
        x = ggml_conv_2d(ctx0, model.patch_embeddings_0, inp_raw_gpu, patch_size, patch_size, 0, 0, 1, 1);
        x = ggml_reshape_3d(ctx0, x, n_patches, n_embd, n_batch);
        x = ggml_cont(ctx0, ggml_transpose(ctx0, x));
        if (model.patch_bias) {
            x = ggml_add(ctx0, x, model.patch_bias);
        }
    }

    x = ggml_add(ctx0, x, pos_embd);
    x = ggml_get_rows(ctx0, x, sp_perm_gpu);
    x = ggml_reshape_2d(ctx0, x, n_embd, n_tok);
    if (model.pre_ln_w) {
        x = build_norm(x, model.pre_ln_w, model.pre_ln_b, NORM_TYPE_NORMAL, eps, -1);
    }

    ggml_tensor * out = ggml_cpy(ctx0, x, x_dst_gpu);
    ggml_build_forward_expand(gf, out);
    return gf;
}

ggml_cgraph * mtmd_graph_muse_glimmer::build_ephemeral_layers(
        ggml_tensor * x_src_gpu, ggml_tensor * x_dst_gpu,
        ggml_tensor * pos_w_gpu, ggml_tensor * pos_h_gpu,
        ggml_tensor * sp_mask_gpu, int il_begin, int total_n_layer) {
    const int n_tok = n_patches;
    const int sf = hparams.muse_glimmer_sparse_factor;
    const float rope_base = hparams.rope_theta;

    std::vector<ggml_tensor *> attn_mask_layers(n_layer);
    for (int i = 0; i < n_layer; ++i) {
        const int il = il_begin + i;
        const bool is_global = (il == total_n_layer - 1) || ((il + 1) % sf == 0);
        attn_mask_layers[i] = is_global ? nullptr : sp_mask_gpu;
    }

    auto add_pos = [&](ggml_tensor * cur, const mtmd_layer &) {
        return build_rope_2d(ctx0, cur, pos_w_gpu, pos_h_gpu, rope_base, false);
    };

    build_vit_opts opts;
    opts.attn_mask_layers = std::move(attn_mask_layers);
    opts.skip_post_ln = true;

    ggml_tensor * x_in = ggml_reshape_3d(ctx0, x_src_gpu, n_embd, n_tok, 1);
    ggml_tensor * x = build_vit(x_in, n_tok, NORM_TYPE_NORMAL, FFN_GELU_ERF, nullptr, add_pos, opts);
    x = ggml_reshape_2d(ctx0, x, n_embd, n_tok);

    ggml_tensor * out = ggml_cpy(ctx0, x, x_dst_gpu);
    ggml_build_forward_expand(gf, out);
    return gf;
}

ggml_cgraph * mtmd_graph_muse_glimmer::build_ephemeral_head_a(
        ggml_tensor * x_src_gpu, ggml_tensor * inv_perm_gpu,
        ggml_tensor * ds_perm_gpu, ggml_tensor * h0_dst_gpu) {
    const int ds = hparams.n_merge;
    const int pf = img_batch->is_video ? hparams.video_pool_factor : 1;
    const int n_tok    = n_patches;
    const int pooled_x = n_patches_x / pf;
    const int pooled_y = n_patches_y / pf;
    const int n_pooled = pooled_x * pooled_y;
    const int n_out    = (pooled_x / ds) * (pooled_y / ds);

    ggml_tensor * x = x_src_gpu;
    if (model.post_ln_w) {
        x = build_norm(x, model.post_ln_w, model.post_ln_b, NORM_TYPE_NORMAL, eps, -1);
    }
    x = ggml_reshape_3d(ctx0, x, n_embd, n_tok, 1);
    x = ggml_get_rows(ctx0, x, inv_perm_gpu);

    if (pf > 1) {
        x = ggml_reshape_3d(ctx0, x, n_embd, n_patches_x, n_patches_y);
        x = ggml_cont(ctx0, ggml_permute(ctx0, x, 2, 0, 1, 3));
        x = ggml_pool_2d(ctx0, x, GGML_OP_POOL_AVG, pf, pf, pf, pf, 0, 0);
        x = ggml_permute(ctx0, x, 1, 2, 0, 3);
        x = ggml_cont_2d(ctx0, x, n_embd, n_pooled);
    }

    x = ggml_get_rows(ctx0, x, ds_perm_gpu);
    x = ggml_reshape_3d(ctx0, x, n_embd, ds * ds, n_out);
    x = ggml_permute(ctx0, x, 1, 0, 2, 3);
    x = ggml_cont(ctx0, x);
    x = ggml_reshape_2d(ctx0, x, n_embd * ds * ds, n_out);

    x = build_mm(model.mm_0_w, x);
    x = ggml_gelu_erf(ctx0, x);

    if (h0_dst_gpu != nullptr) {
        ggml_tensor * out = ggml_cpy(ctx0, x, h0_dst_gpu);
        ggml_build_forward_expand(gf, out);
        return gf;
    }

    x = build_mm(model.mm_1_w, x);
    x = ggml_gelu_erf(ctx0, x);
    x = build_mm(model.mm_2_w, x);
    cb(x, "projected", -1);
    ggml_set_output(x);
    ggml_build_forward_expand(gf, x);
    return gf;
}

ggml_cgraph * mtmd_graph_muse_glimmer::build_ephemeral_head(
        ggml_tensor * x_src_gpu, ggml_tensor * inv_perm_gpu, ggml_tensor * ds_perm_gpu) {
    return build_ephemeral_head_a(x_src_gpu, inv_perm_gpu, ds_perm_gpu, nullptr);
}

ggml_cgraph * mtmd_graph_muse_glimmer::build_ephemeral_head_b(ggml_tensor * h0_src_gpu) {
    ggml_tensor * x = build_mm(model.mm_1_w, h0_src_gpu);
    x = ggml_gelu_erf(ctx0, x);
    x = build_mm(model.mm_2_w, x);
    cb(x, "projected", -1);
    ggml_set_output(x);
    ggml_build_forward_expand(gf, x);
    return gf;
}
