#include "common-context.cuh"
#include "common-launch.cuh"
#include "softcap.cuh"

static __global__ void softcap_f32(const float * x, float * dst, const float scale, const float softcap, const int k) {
    ggml_cuda_pdl_lc();
    const int i = blockDim.x*blockIdx.x + threadIdx.x;

    if (i >= k) {
        return;
    }

    ggml_cuda_pdl_sync();
    dst[i] = tanhf(scale * x[i]) * softcap;
}

static __global__ void softcap_pre_scale_f32(const float * x, float * dst, const float pre_scale, const float scale, const float softcap, const int k) {
    ggml_cuda_pdl_lc();
    const int i = blockDim.x*blockIdx.x + threadIdx.x;

    if (i >= k) {
        return;
    }

    ggml_cuda_pdl_sync();
    dst[i] = tanhf(__fmul_rn(scale, __fmul_rn(pre_scale, x[i]))) * softcap;
}

static void softcap_f32_cuda(const float * x, float * dst, const float scale, const float softcap, const int k, cudaStream_t stream) {
    const int num_blocks = (k + CUDA_SOFTCAP_BLOCK_SIZE - 1) / CUDA_SOFTCAP_BLOCK_SIZE;
    const ggml_cuda_kernel_launch_params launch_params = ggml_cuda_kernel_launch_params(num_blocks, CUDA_SOFTCAP_BLOCK_SIZE, 0, stream);
    ggml_cuda_kernel_launch(softcap_f32, launch_params, x, dst, scale, softcap, k);
}

static void softcap_pre_scale_f32_cuda(const float * x, float * dst, const float pre_scale, const float scale, const float softcap, const int k, cudaStream_t stream) {
    const int num_blocks = (k + CUDA_SOFTCAP_BLOCK_SIZE - 1) / CUDA_SOFTCAP_BLOCK_SIZE;
    const ggml_cuda_kernel_launch_params launch_params = ggml_cuda_kernel_launch_params(num_blocks, CUDA_SOFTCAP_BLOCK_SIZE, 0, stream);
    ggml_cuda_kernel_launch(softcap_pre_scale_f32, launch_params, x, dst, pre_scale, scale, softcap, k);
}

// fused [GGML_OP_SCALE +] GGML_OP_SCALE + GGML_UNARY_OP_TANH + GGML_OP_SCALE
void ggml_cuda_op_softcap(ggml_backend_cuda_context & ctx, ggml_tensor * dst, ggml_tensor * src, const ggml_tensor * pre_scale) {
    const ggml_tensor * src0 = pre_scale ? pre_scale->src[0] : src->src[0];
    const float * src0_d = (const float *)src0->data;
    float * dst_d = (float *)dst->data;
    cudaStream_t stream = ctx.stream();

    GGML_ASSERT(src0->type == GGML_TYPE_F32);
    GGML_ASSERT( dst->type == GGML_TYPE_F32);

    float scale;
    float softcap;
    memcpy(&scale,   (const float *) src->op_params + 0, sizeof(float));
    memcpy(&softcap, (const float *) dst->op_params + 0, sizeof(float));

    if (pre_scale) {
        float pre_s;
        memcpy(&pre_s, (const float *) pre_scale->op_params + 0, sizeof(float));
        softcap_pre_scale_f32_cuda(src0_d, dst_d, pre_s, scale, softcap, ggml_nelements(src0), stream);
    } else {
        softcap_f32_cuda(src0_d, dst_d, scale, softcap, ggml_nelements(src0), stream);
    }
}
