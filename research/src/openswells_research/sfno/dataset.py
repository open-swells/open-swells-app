"""Monthly ERA5 zarr packing and PyTorch Dataset for autoregressive wave training.

Reading thousands of small zarr chunks over Google Drive FUSE during GPU
training bottlenecks the GPU. pack_era5_split converts a contiguous range of
monthly zarrs (from `openswells-research fetch-era5`) into compact memory-mapped
.npy files + static/mask/stats metadata that copy to /content/ in seconds.
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import xarray as xr

from .features import (
    NormStats,
    encode_forcing,
    encode_static,
    encode_wave_state,
)


def list_monthly_zarrs(era5_dir: Path, start: str, end: str) -> list[Path]:
    """Return sorted existing YYYY-MM.zarr paths in [start, end] inclusive."""
    periods = pd.period_range(start, end, freq="M")
    paths = []
    missing = []
    for p in periods:
        path = era5_dir / f"{p}.zarr"
        if path.exists():
            paths.append(path)
        else:
            missing.append(str(p))
    if missing:
        raise FileNotFoundError(
            f"Missing {len(missing)} monthly ERA5 zarr(s) in {era5_dir}: "
            f"{missing[:5]}{'...' if len(missing) > 5 else ''}"
        )
    return paths


def pack_era5_split(
    era5_dir: str | Path,
    out_dir: str | Path,
    start: str,
    end: str,
    split_name: str,
    *,
    land_fill_iters: int = 8,
    fit_stats: bool = False,
    dtype: str = "float16",
) -> Path:
    """Pack monthly ERA5 zarrs into fast memmap-friendly .npy files for a split.

    Writes under `out_dir`:
      - `static.npy` (4, H, W) float32
      - `ocean_mask.npy` (H, W) bool
      - `lat.npy` (H,), `lon.npy` (W,) float32
      - `<split_name>_wave.npy` (T, 8, H, W) float16/float32
      - `<split_name>_forcing.npy` (T, 3, H, W) float16/float32
      - `<split_name>_times.npy` (T,) datetime64[ns]
      - `norm_stats.json` (when fit_stats=True)
    """
    era5_dir = Path(era5_dir)
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    static_path = era5_dir / "static.zarr"
    if not static_path.exists():
        raise FileNotFoundError(f"Expected {static_path}; run fetch-era5 first.")
    static_ds = xr.open_zarr(static_path)
    static_arr, ocean_mask, coastal_mask = encode_static(static_ds)
    lat = static_ds["latitude"].values.astype(np.float32)
    lon = static_ds["longitude"].values.astype(np.float32)

    np.save(out_dir / "static.npy", static_arr)
    np.save(out_dir / "ocean_mask.npy", ocean_mask)
    np.save(out_dir / "coastal_mask.npy", coastal_mask)
    np.save(out_dir / "lat.npy", lat)
    np.save(out_dir / "lon.npy", lon)

    month_paths = list_monthly_zarrs(era5_dir, start, end)
    wave_chunks: list[np.ndarray] = []
    forcing_chunks: list[np.ndarray] = []
    time_chunks: list[np.ndarray] = []

    np_dtype = np.float16 if dtype == "float16" else np.float32
    for path in month_paths:
        ds = xr.open_zarr(path)
        w = encode_wave_state(ds, ocean_mask, land_fill_iters=land_fill_iters)
        f = encode_forcing(ds)
        t = ds["time"].values.astype("datetime64[ns]")
        wave_chunks.append(w.astype(np_dtype))
        forcing_chunks.append(f.astype(np_dtype))
        time_chunks.append(t)

    wave = np.concatenate(wave_chunks, axis=0)
    forcing = np.concatenate(forcing_chunks, axis=0)
    times = np.concatenate(time_chunks, axis=0)

    # Verify strictly increasing, regular 6h spacing (warn/raise if gaps exist).
    if len(times) >= 2:
        diffs = np.diff(times)
        step_ns = int(diffs[0])
        if not np.all(diffs == diffs[0]):
            raise ValueError(
                f"Irregular time spacing detected in {split_name} ({start}..{end}); "
                "ensure all months in the split are contiguous with the same step."
            )
    else:
        step_ns = 6 * 3600 * 10**9

    np.save(out_dir / f"{split_name}_wave.npy", wave)
    np.save(out_dir / f"{split_name}_forcing.npy", forcing)
    np.save(out_dir / f"{split_name}_times.npy", times)

    if fit_stats:
        stats = NormStats.fit(
            wave.astype(np.float32),
            forcing.astype(np.float32),
            static_arr,
            ocean_mask,
        )
        stats.save(out_dir / "norm_stats.json")

    meta_path = out_dir / "meta.json"
    meta = json.loads(meta_path.read_text()) if meta_path.exists() else {"splits": {}}
    meta["grid"] = {"nlat": len(lat), "nlon": len(lon)}
    meta["step_hours"] = round(step_ns / (3600 * 10**9))
    meta["ocean_cells"] = int(ocean_mask.sum())
    meta["coastal_cells"] = int(coastal_mask.sum())
    meta["splits"][split_name] = {
        "start": start,
        "end": end,
        "steps": len(times),
        "dtype": dtype,
    }
    meta_path.write_text(json.dumps(meta, indent=2))
    return out_dir


def make_rollout_dataset(
    packed_dir: str | Path,
    split_name: str,
    rollout_steps: int = 1,
    stride: int = 1,
):
    """Build a torch.utils.data.Dataset over packed split arrays.

    Imported lazily so core package stays usable without PyTorch installed.
    """
    import torch
    from torch.utils.data import Dataset

    class WaveRolloutDataset(Dataset):
        """Yields (state_prev, state_curr, forcing_seq, target_seq) per sample.

        For a sample anchored at time index t (1 <= t <= T - 1 - rollout_steps):
          - state_prev:  (8, H, W) wave state at t - 1
          - state_curr:  (8, H, W) wave state at t
          - forcing_seq: (rollout_steps + 2, 3, H, W) forcing at t - 1 .. t + rollout_steps
          - target_seq:  (rollout_steps, 8, H, W) ground-truth wave states at t + 1 .. t + rollout_steps
        """

        def __init__(self, root: Path, split: str, steps: int, sample_stride: int):
            self.root = Path(root)
            self.split = split
            self.rollout_steps = steps
            self.wave = np.load(self.root / f"{split}_wave.npy", mmap_mode="r")
            self.forcing = np.load(self.root / f"{split}_forcing.npy", mmap_mode="r")
            self.times = np.load(self.root / f"{split}_times.npy")
            n = len(self.times)
            max_t = n - 1 - steps
            if max_t < 1:
                raise ValueError(
                    f"Split {split!r} has only {n} steps, need at least {steps + 2}."
                )
            self.indices = np.arange(1, max_t + 1, sample_stride, dtype=np.int64)

        def __len__(self) -> int:
            return len(self.indices)

        def __getitem__(self, idx: int):
            t = int(self.indices[idx])
            k = self.rollout_steps
            state_prev = torch.from_numpy(np.array(self.wave[t - 1], dtype=np.float32))
            state_curr = torch.from_numpy(np.array(self.wave[t], dtype=np.float32))
            forcing_seq = torch.from_numpy(
                np.array(self.forcing[t - 1 : t + k + 1], dtype=np.float32)
            )
            target_seq = torch.from_numpy(
                np.array(self.wave[t + 1 : t + k + 1], dtype=np.float32)
            )
            return state_prev, state_curr, forcing_seq, target_seq

    return WaveRolloutDataset(Path(packed_dir), split_name, rollout_steps, stride)
