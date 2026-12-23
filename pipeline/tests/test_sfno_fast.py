import importlib.util
import tempfile
import unittest
import unittest.mock
from pathlib import Path

import numpy as np

import cpus

HAVE_TORCH = all(importlib.util.find_spec(m) for m in ("torch", "torch_harmonics"))


@unittest.skipUnless(HAVE_TORCH, "needs the sfno extra")
class FastModelTests(unittest.TestCase):
    """The CPU path must reproduce the reference model."""

    NLAT, NLON = 24, 48

    def model(self, **overrides):
        import torch

        import sfno_model

        torch.manual_seed(0)
        config = {
            "nlat": self.NLAT, "nlon": self.NLON, "in_chans": 66, "out_chans": 20,
            "static_chans": 17, "embed_dim": 16, "num_layers": 2, "coastal_head_v3": True,
            **overrides,
        }
        cfg = sfno_model.SFNOConfig.from_dict(config)
        return cfg, sfno_model._build_sfno_module(cfg).eval()

    def inputs(self, cfg, steps=3):
        rng = np.random.default_rng(1)
        shape = (self.NLAT, self.NLON)
        return {
            "state_prev": rng.random((cfg.out_chans, *shape), dtype=np.float32),
            "state_curr": rng.random((cfg.out_chans, *shape), dtype=np.float32),
            "forcing": rng.standard_normal((steps + 2, 3, *shape), dtype=np.float32),
            "static": rng.standard_normal((cfg.static_chans, *shape), dtype=np.float32),
            "ocean_mask": rng.random(shape) > 0.3,
        }

    def reference(self, model, inputs):
        import torch

        t = {k: torch.from_numpy(v) for k, v in inputs.items()}
        with torch.no_grad():
            return model.rollout(
                t["state_prev"][None], t["state_curr"][None], t["forcing"][None],
                t["static"], ocean_mask=t["ocean_mask"],
            )[0].numpy()

    def test_transforms_match_torch_harmonics(self):
        import torch

        import sfno_fast

        for overrides in ({}, {"lmax": 11}, {"lmax": 12, "mmax": 7}):
            with self.subTest(overrides):
                _, model = self.model(**overrides)
                fast = sfno_fast.FastSHT(model.sht, model.isht)
                x = torch.randn(5, self.NLAT, self.NLON)
                expected = model.sht(x)  # (channels, l, m) complex
                coeff = fast.analyze(x)
                got = torch.complex(coeff[:, :5], coeff[:, 5:]).permute(1, 2, 0)
                torch.testing.assert_close(got, expected, atol=1e-5, rtol=1e-4)
                torch.testing.assert_close(
                    fast.synthesize(coeff), model.isht(expected), atol=1e-5, rtol=1e-4
                )

    def test_rollout_process_matches_reference_model(self):
        import torch

        import sfno_rollout

        for overrides in ({}, {"coastal_head_v3": False, "out_chans": 8, "in_chans": 42}):
            with self.subTest(overrides), tempfile.TemporaryDirectory() as tmp:
                cfg, model = self.model(**overrides)
                inputs = self.inputs(cfg)
                expected = self.reference(model, inputs)
                checkpoint = Path(tmp) / "best.pt"
                torch.save(
                    {"model_config": cfg.to_dict(), "model_state": model.state_dict()}, checkpoint
                )
                got = sfno_rollout.rollout(checkpoint, inputs, tmp)
                self.assertEqual(got.shape, (3, cfg.out_chans, self.NLAT, self.NLON))
                np.testing.assert_allclose(got, expected, atol=1e-4, rtol=1e-4)
                self.assertGreater(float(np.abs(got[-1] - inputs["state_curr"]).max()), 0.01)


class CpuTests(unittest.TestCase):
    def test_one_cpu_per_core_whatever_the_numbering(self):
        with tempfile.TemporaryDirectory() as tmp:
            for cpu, siblings in enumerate(("0-1", "0-1", "2-3", "2-3")):
                topology = Path(tmp) / f"cpu{cpu}/topology"
                topology.mkdir(parents=True)
                (topology / "thread_siblings_list").write_text(siblings + "\n")
            with unittest.mock.patch("os.sched_getaffinity", return_value={0, 1, 2, 3}, create=True):
                self.assertEqual(cpus.physical_cpus(Path(tmp)), [0, 2])

    def test_openmp_settings_from_the_environment_win(self):
        env = cpus.pinned_openmp_env({"OMP_NUM_THREADS": "2"})
        self.assertEqual(env, {"OMP_NUM_THREADS": "2"})
        self.assertIn("OMP_PLACES", cpus.pinned_openmp_env({}))


if __name__ == "__main__":
    unittest.main()
