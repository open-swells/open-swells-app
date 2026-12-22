"""Monthly ERA5 zarr packing and PyTorch Dataset for autoregressive wave training.

Reading thousands of small zarr chunks over Google Drive FUSE during GPU
training bottlenecks the GPU. pack_era5_split converts a contiguous range of
monthly zarrs (from `openswells-research fetch-era5`) into compact memory-mapped
.npy files + static/mask/stats metadata that copy to /content/ in seconds.
"""

from __future__ import annotations

import json
import os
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


def combine_yearly_stats(
    packed_dir: str | Path,
    years: list[int],
    static_arr: np.ndarray,
) -> NormStats:
    """Combine per-year sufficient statistics into exact NormStats for a train split."""
    packed_dir = Path(packed_dir)
    first_meta = json.loads((packed_dir / f"{years[0]}_stats.json").read_text())
    n_wave = len(first_meta["w_sum"])
    w_sum = np.zeros(n_wave, dtype=np.float64)
    w_sq = np.zeros(n_wave, dtype=np.float64)
    w_count = 0
    d_sum = np.zeros(n_wave, dtype=np.float64)
    d_sq = np.zeros(n_wave, dtype=np.float64)
    d_count = 0
    f_sum = np.zeros(3, dtype=np.float64)
    f_sq = np.zeros(3, dtype=np.float64)
    f_count = 0

    for yr in years:
        st = json.loads((packed_dir / f"{yr}_stats.json").read_text())
        w_sum += np.asarray(st["w_sum"], dtype=np.float64)
        w_sq += np.asarray(st["w_sq"], dtype=np.float64)
        w_count += int(st["w_count"])
        d_sum += np.asarray(st["d_sum"], dtype=np.float64)
        d_sq += np.asarray(st["d_sq"], dtype=np.float64)
        d_count += int(st["d_count"])
        f_sum += np.asarray(st["f_sum"], dtype=np.float64)
        f_sq += np.asarray(st["f_sq"], dtype=np.float64)
        f_count += int(st["f_count"])

    wave_mean = (w_sum / max(1, w_count)).astype(np.float32)
    wave_var = np.maximum(w_sq / max(1, w_count) - np.square(wave_mean, dtype=np.float64), 0.0)
    wave_std = np.sqrt(wave_var).astype(np.float32).clip(min=1e-4)

    d_mean = d_sum / max(1, d_count)
    d_var = np.maximum(d_sq / max(1, d_count) - np.square(d_mean), 0.0)
    delta_std = np.sqrt(d_var).astype(np.float32).clip(min=1e-4)

    forcing_mean = (f_sum / max(1, f_count)).astype(np.float32)
    f_var = np.maximum(f_sq / max(1, f_count) - np.square(forcing_mean, dtype=np.float64), 0.0)
    forcing_std = np.sqrt(f_var).astype(np.float32).clip(min=1e-4)

    static_mean = static_arr.mean(axis=(1, 2), dtype=np.float64).astype(np.float32)
    static_std = static_arr.std(axis=(1, 2), dtype=np.float64).astype(np.float32).clip(min=1e-4)
    return NormStats(
        wave_mean=wave_mean,
        wave_std=wave_std,
        delta_std=delta_std,
        forcing_mean=forcing_mean,
        forcing_std=forcing_std,
        static_mean=static_mean,
        static_std=static_std,
    )


def pack_era5_split(
    era5_dir: str | Path,
    out_dir: str | Path,
    start: str,
    end: str,
    split_name: str,
    *,
    land_fill_iters: int = 8,
    fit_stats: bool = False,
    save_sufficient_stats: bool = False,
    dtype: str = "float16",
    include_partitions: bool = False,
    coastal_km: float | None = None,
    directional_sheltering: bool = False,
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
    static_arr, ocean_mask, coastal_mask = encode_static(
        static_ds,
        coastal_km=coastal_km,
        directional_sheltering=directional_sheltering,
    )
    lat = static_ds["latitude"].values.astype(np.float32)
    lon = static_ds["longitude"].values.astype(np.float32)

    np.save(out_dir / "static.npy", static_arr)
    np.save(out_dir / "ocean_mask.npy", ocean_mask)
    np.save(out_dir / "coastal_mask.npy", coastal_mask)
    np.save(out_dir / "lat.npy", lat)
    np.save(out_dir / "lon.npy", lon)

    month_paths = list_monthly_zarrs(era5_dir, start, end)
    time_chunks = []
    for p in month_paths:
        with xr.open_zarr(p) as z:
            time_chunks.append(z["time"].values.astype("datetime64[ns]"))
    times = np.concatenate(time_chunks, axis=0)
    total_steps = len(times)

    # Verify strictly increasing, regular 6h spacing (warn/raise if gaps exist).
    if total_steps >= 2:
        diffs = np.diff(times)
        step_ns = int(diffs[0])
        if not np.all(diffs == diffs[0]):
            raise ValueError(
                f"Irregular time spacing detected in {split_name} ({start}..{end}); "
                "ensure all months in the split are contiguous with the same step."
            )
    else:
        step_ns = 6 * 3600 * 10**9

    np.save(out_dir / f"{split_name}_times.npy", times)

    # Stream month-by-month with sequential file writes + POSIX_FADV_DONTNEED
    # instead of mmap (large dirty mmaps count against cgroup RAM on 12 GB Colab VMs).
    np_dtype = np.float16 if dtype == "float16" else np.float32
    n_wave_chans = 20 if include_partitions else 8
    h, w_dim = ocean_mask.shape
    wave_path = out_dir / f"{split_name}_wave.npy"
    forcing_path = out_dir / f"{split_name}_forcing.npy"

    n_ocean = int(ocean_mask.sum())
    n_grid = h * w_dim
    w_sum = np.zeros(n_wave_chans, dtype=np.float64)
    w_sq = np.zeros(n_wave_chans, dtype=np.float64)
    w_count = 0
    d_sum = np.zeros(n_wave_chans, dtype=np.float64)
    d_sq = np.zeros(n_wave_chans, dtype=np.float64)
    d_count = 0
    f_sum = np.zeros(3, dtype=np.float64)
    f_sq = np.zeros(3, dtype=np.float64)
    f_count = 0
    prev_last_ocean: np.ndarray | None = None

    def _evict_cache(fh) -> None:
        fh.flush()
        if hasattr(os, "posix_fadvise") and hasattr(os, "POSIX_FADV_DONTNEED"):
            try:
                os.posix_fadvise(fh.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
            except OSError:
                pass

    with wave_path.open("wb") as wf, forcing_path.open("wb") as ff:
        np.lib.format.write_array_header_2_0(
            wf,
            {
                "descr": np.lib.format.dtype_to_descr(np.dtype(np_dtype)),
                "fortran_order": False,
                "shape": (total_steps, n_wave_chans, h, w_dim),
            },
        )
        np.lib.format.write_array_header_2_0(
            ff,
            {
                "descr": np.lib.format.dtype_to_descr(np.dtype(np_dtype)),
                "fortran_order": False,
                "shape": (total_steps, 3, h, w_dim),
            },
        )

        # Scale time chunk size inversely with grid area so smooth_land_fill stays
        # <500 MB RAM even on 0.5 deg (360x720) and 0.25 deg (720x1440) grids.
        grid_scale = max(1, (h * w_dim) // (180 * 360))
        chunk_steps = max(1, 16 // grid_scale)

        for m_idx, path in enumerate(month_paths):
            with xr.open_zarr(path) as ds:
                n_t = ds.sizes["time"]
                for t0 in range(0, n_t, chunk_steps):
                    sub = ds.isel(time=slice(t0, t0 + chunk_steps)).load()
                    w_arr = encode_wave_state(
                        sub,
                        ocean_mask,
                        land_fill_iters=land_fill_iters,
                        include_partitions=include_partitions,
                        zero_missing_ocean=include_partitions,
                    )
                    f_arr = encode_forcing(sub)
                    t_m = w_arr.shape[0]

                    w_cast = np.ascontiguousarray(w_arr, dtype=np_dtype)
                    f_cast = np.ascontiguousarray(f_arr, dtype=np_dtype)
                    wf.write(w_cast.tobytes())
                    ff.write(f_cast.tobytes())

                    if fit_stats or save_sufficient_stats:
                        w_f32 = w_cast.astype(np.float32)
                        f_f32 = f_cast.astype(np.float32)
                        w_oc = w_f32[:, :, ocean_mask]  # (t_m, C, n_ocean)
                        w_sum += w_oc.sum(axis=(0, 2), dtype=np.float64)
                        w_sq += np.square(w_oc, dtype=np.float64).sum(axis=(0, 2))
                        w_count += t_m * n_ocean

                        if prev_last_ocean is not None:
                            boundary_d = w_oc[0] - prev_last_ocean
                            d_sum += boundary_d.sum(axis=1, dtype=np.float64)
                            d_sq += np.square(boundary_d, dtype=np.float64).sum(axis=1)
                            d_count += n_ocean
                        if t_m > 1:
                            deltas = w_oc[1:] - w_oc[:-1]
                            d_sum += deltas.sum(axis=(0, 2), dtype=np.float64)
                            d_sq += np.square(deltas, dtype=np.float64).sum(axis=(0, 2))
                            d_count += (t_m - 1) * n_ocean
                        prev_last_ocean = w_oc[-1].copy()

                        f_sum += f_f32.sum(axis=(0, 2, 3), dtype=np.float64)
                        f_sq += np.square(f_f32, dtype=np.float64).sum(axis=(0, 2, 3))
                        f_count += t_m * n_grid
            _evict_cache(wf)
            _evict_cache(ff)
            if (m_idx + 1) % 12 == 0 or (m_idx + 1) == len(month_paths):
                print(
                    f"[pack {split_name}] {m_idx + 1}/{len(month_paths)} months ({path.stem})",
                    flush=True,
                )

    if save_sufficient_stats:
        (out_dir / f"{split_name}_stats.json").write_text(
            json.dumps(
                {
                    "w_sum": w_sum.tolist(),
                    "w_sq": w_sq.tolist(),
                    "w_count": w_count,
                    "d_sum": d_sum.tolist(),
                    "d_sq": d_sq.tolist(),
                    "d_count": d_count,
                    "f_sum": f_sum.tolist(),
                    "f_sq": f_sq.tolist(),
                    "f_count": f_count,
                },
                indent=2,
            )
        )

    if fit_stats:
        wave_mean = (w_sum / max(1, w_count)).astype(np.float32)
        wave_var = np.maximum(w_sq / max(1, w_count) - np.square(wave_mean, dtype=np.float64), 0.0)
        wave_std = np.sqrt(wave_var).astype(np.float32).clip(min=1e-4)

        d_mean = d_sum / max(1, d_count)
        d_var = np.maximum(d_sq / max(1, d_count) - np.square(d_mean), 0.0)
        delta_std = np.sqrt(d_var).astype(np.float32).clip(min=1e-4)

        forcing_mean = (f_sum / max(1, f_count)).astype(np.float32)
        f_var = np.maximum(f_sq / max(1, f_count) - np.square(forcing_mean, dtype=np.float64), 0.0)
        forcing_std = np.sqrt(f_var).astype(np.float32).clip(min=1e-4)

        static_mean = static_arr.mean(axis=(1, 2), dtype=np.float64).astype(np.float32)
        static_std = static_arr.std(axis=(1, 2), dtype=np.float64).astype(np.float32).clip(min=1e-4)

        stats = NormStats(
            wave_mean=wave_mean,
            wave_std=wave_std,
            delta_std=delta_std,
            forcing_mean=forcing_mean,
            forcing_std=forcing_std,
            static_mean=static_mean,
            static_std=static_std,
        )
        stats.save(out_dir / "norm_stats.json")

    meta_path = out_dir / "meta.json"
    meta = json.loads(meta_path.read_text()) if meta_path.exists() else {"splits": {}}
    meta["grid"] = {"nlat": len(lat), "nlon": len(lon)}
    meta["step_hours"] = round(step_ns / (3600 * 10**9))
    meta["ocean_cells"] = int(ocean_mask.sum())
    meta["coastal_cells"] = int(coastal_mask.sum())
    meta["static_chans"] = int(static_arr.shape[0])
    meta["directional_sheltering"] = bool(directional_sheltering)
    if coastal_km is not None:
        meta["coastal_km"] = float(coastal_km)
    meta["wave_chans"] = n_wave_chans
    meta["include_partitions"] = include_partitions
    meta["splits"][split_name] = {
        "start": start,
        "end": end,
        "steps": len(times),
        "dtype": dtype,
    }
    meta_path.write_text(json.dumps(meta, indent=2))
    return out_dir


def _resolve_split_shards(root: Path, split_name: str) -> list[str]:
    """Return shard prefixes for `split_name`: either [split_name] or yearly shards from meta.json."""
    if (root / f"{split_name}_wave.npy").exists():
        return [split_name]
    meta_path = root / "meta.json"
    if meta_path.exists():
        meta = json.loads(meta_path.read_text())
        sp = meta.get("splits", {}).get(split_name, {})
        if "shards" in sp:
            return [str(s) for s in sp["shards"]]
    raise FileNotFoundError(
        f"Split {split_name!r} not found as {split_name}_wave.npy or meta.json shards in {root}"
    )


def make_rollout_dataset(
    packed_dir: str | Path,
    split_name: str,
    rollout_steps: int = 1,
    stride: int = 1,
):
    """Build a torch.utils.data.Dataset over packed split arrays (single-file or yearly shards).

    Imported lazily so core package stays usable without PyTorch installed.
    """
    import torch
    from torch.utils.data import Dataset

    class WaveRolloutDataset(Dataset):
        """Yields (state_prev, state_curr, forcing_seq, target_seq) per sample.

        Supports both monolithic `<split>_wave.npy` and multi-shard yearly layouts
        (`2010_wave.npy`, `2011_wave.npy`, ...) transparently via `meta.json`.
        """

        def __init__(self, root: Path, split: str, steps: int, sample_stride: int):
            self.root = Path(root)
            self.split = split
            self.rollout_steps = steps
            shard_names = _resolve_split_shards(self.root, split)
            self.waves = [
                np.load(self.root / f"{s}_wave.npy", mmap_mode="r") for s in shard_names
            ]
            self.forcings = [
                np.load(self.root / f"{s}_forcing.npy", mmap_mode="r") for s in shard_names
            ]
            self.lengths = [len(w) for w in self.waves]
            # Build (shard_idx, local_t) pairs for every valid rollout window within each shard.
            # Skipping the 1-step seam across Dec 31 -> Jan 1 loses <0.07% of samples and keeps
            # shard indexing O(1) with zero cross-file copies.
            pairs: list[tuple[int, int]] = []
            for s_idx, n in enumerate(self.lengths):
                max_t = n - 1 - steps
                if max_t >= 1:
                    for t in range(1, max_t + 1, sample_stride):
                        pairs.append((s_idx, t))
            if not pairs:
                raise ValueError(
                    f"Split {split!r} has no shards with at least {steps + 2} steps."
                )
            self.pairs = pairs

        def __len__(self) -> int:
            return len(self.pairs)

        def __getitem__(self, idx: int):
            s_idx, t = self.pairs[idx]
            k = self.rollout_steps
            wave = self.waves[s_idx]
            forcing = self.forcings[s_idx]
            state_prev = torch.from_numpy(np.array(wave[t - 1], dtype=np.float32))
            state_curr = torch.from_numpy(np.array(wave[t], dtype=np.float32))
            forcing_seq = torch.from_numpy(
                np.array(forcing[t - 1 : t + k + 1], dtype=np.float32)
            )
            target_seq = torch.from_numpy(
                np.array(wave[t + 1 : t + k + 1], dtype=np.float32)
            )
            return state_prev, state_curr, forcing_seq, target_seq

    return WaveRolloutDataset(Path(packed_dir), split_name, rollout_steps, stride)
