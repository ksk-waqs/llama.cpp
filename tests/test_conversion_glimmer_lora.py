"""Конвертация Glimmer LoRA без сети, GPU и рабочих весов."""

from __future__ import annotations

import json
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
from safetensors.torch import save_file
import torch

from conversion.muse_glimmer import MuseGlimmerModel, gguf


class TestGlimmerLora(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.config = {
            "model_type": "muse_glimmer",
            "architectures": ["MuseGlimmerForConditionalGeneration"],
            "text_config": {
                "model_type": "muse_glimmer_text",
                "num_hidden_layers": 4, "num_attention_heads": 32, "num_key_value_heads": 2,
                "hidden_size": 128, "head_dim": 128, "vocab_size": 256,
                "qk_scale_factor": 3.875, "intermediate_size": 256,
            },
        }
        (self.folder / "config.json").write_text(json.dumps(self.config))

    def test_qkv_adapter(self):
        # Уменьшен только вход. Число голов, размер головы и порядок пар как у Custom11.
        state, expected = {}, {}
        for i, (key, heads) in enumerate([("q", 32), ("k", 2), ("v", 2)]):
            name = f"base_model.model.model.language_model.layers.1.self_attn.{key}_proj"
            a = (torch.arange(8*128).reshape(8, 128) % 23 - 11 + i).half()
            b = (torch.arange(heads*128*8).reshape(heads*128, 8) % 13 - 6 + i).half()
            state[f"{name}.lora_A.weight"] = a
            state[f"{name}.lora_B.weight"] = b
            if key != "v":
                # В каждой голове берём попеременно строки из двух половин.
                order = [h*128 + j + offset for h in range(heads) for j in range(64) for offset in (0, 64)]
                b = b[order]
            expected[f"blk.1.attn_{key}.weight.lora_a"] = a.numpy()
            expected[f"blk.1.attn_{key}.weight.lora_b"] = b.numpy()

        (self.folder / "adapter_config.json").write_text(json.dumps({"lora_alpha": 12, "r": 8}))
        save_file(state, str(self.folder / "adapter_model.safetensors"))
        script = str(Path(__file__).resolve().parents[1] / "convert_lora_to_gguf.py")
        for lazy in (True, False):
            with self.subTest(lazy=lazy):
                target = self.folder / f"test-{lazy}.gguf"
                args = [script, "--base", str(self.folder), "--outfile", str(target), "--outtype", "f16"]
                if not lazy:
                    args.append("--no-lazy")
                with patch.object(sys, "argv", [*args, str(self.folder)]):
                    runpy.run_path(script, run_name="__main__")
                reader = gguf.GGUFReader(target)
                try:
                    self.assertEqual(reader.fields["general.architecture"].contents(), "muse-glimmer")
                    self.assertEqual(reader.fields["adapter.type"].contents(), "lora")
                    self.assertEqual(reader.fields["adapter.lora.alpha"].contents(), 12)
                    tensors = {t.name: np.array(t.data) for t in reader.tensors}
                finally:
                    del reader
                self.assertEqual(tensors.keys(), expected.keys())
                for name, weights in expected.items():
                    np.testing.assert_array_equal(tensors[name], weights, err_msg=name, strict=True)

    def test_dense_q_keeps_both_norms(self):
        model = MuseGlimmerModel(self.folder, gguf.LlamaFileType.ALL_F32, self.folder / "dense.gguf",
                                 hparams=self.config, eager=True)
        q = torch.zeros(4096, 128)
        out = dict(model.modify_tensors(q, "model.layers.1.self_attn.q_proj.weight", 1))
        torch.testing.assert_close(out["blk.1.attn_q_norm.weight"], torch.full((128,), 3.875))
        torch.testing.assert_close(out["blk.1.attn_k_norm.weight"], torch.ones(128))
