"""Run the SFNO rollout in its own process.

rollout() is called by sfno_forecast.py; the child is this file run as a
script. A separate process because the OpenMP settings that make the model
fast on the pipeline host (cpus.pinned_openmp_env) must be set before torch
loads and pin the whole process, which the rest of the pipeline can't have.
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

import numpy as np

from cpus import pinned_openmp_env


def rollout(
    checkpoint: str | Path,
    inputs: dict[str, np.ndarray],
    work_dir: str | Path,
    device: str = "cpu",
) -> np.ndarray:
    """Forecast states (steps, channels, lat, lon), memory-mapped from work_dir.

    inputs: state_prev and state_curr (channels, lat, lon), forcing
    (steps + 2, 3, lat, lon), static (channels, lat, lon) and ocean_mask.
    """
    work_dir = Path(work_dir)
    inputs_path, output_path = work_dir / "rollout_in.npz", work_dir / "rollout_out.npy"
    np.savez(inputs_path, **inputs)
    subprocess.run(
        [
            sys.executable, str(Path(__file__).resolve()),
            "--checkpoint", str(checkpoint),
            "--inputs", str(inputs_path),
            "--output", str(output_path),
            "--device", device,
        ],
        env=pinned_openmp_env() if device == "cpu" else None,
        check=True,
    )
    return np.load(output_path, mmap_mode="r")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--checkpoint", required=True)
    parser.add_argument("--inputs", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--device", default="cpu")
    args = parser.parse_args()

    import torch

    from sfno_fast import optimize_for_cpu
    from sfno_model import load_checkpoint

    model = load_checkpoint(args.checkpoint, device=args.device)
    if args.device == "cpu":
        model = optimize_for_cpu(model)
    with np.load(args.inputs) as arrays, torch.no_grad():
        def tensor(name: str) -> torch.Tensor:
            return torch.from_numpy(arrays[name]).to(args.device)

        prev, curr = tensor("state_prev")[None], tensor("state_curr")[None]
        forcing, static, ocean = tensor("forcing")[None], tensor("static"), tensor("ocean_mask")
        steps = forcing.shape[1] - 2
        # Written step by step: the whole forecast is over 1 GB at 0.5 deg.
        out = np.lib.format.open_memmap(
            args.output, mode="w+", dtype=np.float32, shape=(steps, *curr.shape[1:])
        )
        for k in range(steps):
            following = model.step(
                prev, curr, forcing[:, k], forcing[:, k + 1], forcing[:, k + 2],
                static, ocean_mask=ocean,
            )
            out[k] = following[0].float().cpu().numpy()
            prev, curr = curr, following
        out.flush()


if __name__ == "__main__":
    main()
