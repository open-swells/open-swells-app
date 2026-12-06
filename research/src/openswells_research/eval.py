"""Approach 0 evaluation harness: score forecasts against NDBC buoys and ERA5 grids.

Provides:
  - Circular and scalar wave verification metrics (Hs, Tp, Dp) by lead time
    and Hs bin.
  - Nearest-ocean-cell sampling of ERA5 / GFS-Wave / SFNO grids at buoy
    locations (handling 0..360 vs -180..180 longitude conversion).
  - Autoregressive SFNO rollout evaluation on a packed test split.
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
import pandas as pd
import xarray as xr


def circular_diff_deg(pred_deg: np.ndarray, obs_deg: np.ndarray) -> np.ndarray:
    """Shortest signed angular difference (pred - obs) in [-180, 180)."""
    return ((pred_deg - obs_deg + 180.0) % 360.0) - 180.0


def score_scalar(pred: np.ndarray, obs: np.ndarray) -> dict[str, float]:
    """Bias, MAE, RMSE, Pearson r, and sample count on finite pairs."""
    pred = np.asarray(pred, dtype=np.float64)
    obs = np.asarray(obs, dtype=np.float64)
    valid = np.isfinite(pred) & np.isfinite(obs)
    n = int(valid.sum())
    if n == 0:
        return {"n": 0, "bias": math.nan, "mae": math.nan, "rmse": math.nan, "corr": math.nan}
    p, o = pred[valid], obs[valid]
    err = p - o
    bias = float(err.mean())
    mae = float(np.abs(err).mean())
    rmse = float(np.sqrt((err * err).mean()))
    if n >= 2 and p.std() > 0 and o.std() > 0:
        corr = float(np.corrcoef(p, o)[0, 1])
    else:
        corr = math.nan
    return {"n": n, "bias": bias, "mae": mae, "rmse": rmse, "corr": corr}


def score_direction(pred_deg: np.ndarray, obs_deg: np.ndarray) -> dict[str, float]:
    """Circular bias, MAE, and RMSE in degrees on finite pairs."""
    pred_deg = np.asarray(pred_deg, dtype=np.float64)
    obs_deg = np.asarray(obs_deg, dtype=np.float64)
    valid = np.isfinite(pred_deg) & np.isfinite(obs_deg)
    n = int(valid.sum())
    if n == 0:
        return {"n": 0, "bias_deg": math.nan, "mae_deg": math.nan, "rmse_deg": math.nan}
    diff = circular_diff_deg(pred_deg[valid], obs_deg[valid])
    return {
        "n": n,
        "bias_deg": float(diff.mean()),
        "mae_deg": float(np.abs(diff).mean()),
        "rmse_deg": float(np.sqrt((diff * diff).mean())),
    }


HS_BINS = (
    ("<1m", 0.0, 1.0),
    ("1-2m", 1.0, 2.0),
    ("2-4m", 2.0, 4.0),
    (">=4m", 4.0, float("inf")),
)


def score_buoy_table(
    df: pd.DataFrame,
    *,
    lead_col: str | None = "lead_hours",
) -> dict:
    """Score a paired DataFrame containing hs_pred/hs_obs, tp_pred/tp_obs, dp_pred/dp_obs.

    Returns overall metrics, breakdown by Hs bin, and (if lead_col is present)
    breakdown by lead hour.
    """

    def _block(sub: pd.DataFrame) -> dict:
        out = {}
        if "hs_pred" in sub and "hs_obs" in sub:
            out["hs"] = score_scalar(sub["hs_pred"].to_numpy(), sub["hs_obs"].to_numpy())
        if "tp_pred" in sub and "tp_obs" in sub:
            out["tp"] = score_scalar(sub["tp_pred"].to_numpy(), sub["tp_obs"].to_numpy())
        if "dp_pred" in sub and "dp_obs" in sub:
            out["dp"] = score_direction(sub["dp_pred"].to_numpy(), sub["dp_obs"].to_numpy())
        return out

    report: dict = {"overall": _block(df)}
    if "hs_obs" in df:
        by_bin = {}
        for label, lo, hi in HS_BINS:
            mask = (df["hs_obs"] >= lo) & (df["hs_obs"] < hi)
            by_bin[label] = _block(df[mask])
        report["by_hs_bin"] = by_bin

    if lead_col and lead_col in df:
        by_lead = {}
        for lead, grp in df.groupby(lead_col, sort=True):
            by_lead[str(int(lead))] = _block(grp)
        report["by_lead_hours"] = by_lead

    return report


def load_ndbc_observations(
    ndbc_dir: str | Path,
    stations: list[str] | None = None,
    synoptic_hours: int = 6,
    tolerance_minutes: int = 30,
) -> pd.DataFrame:
    """Load NDBC parquet files and align them to synoptic timestamps (00/06/12/18Z).

    Returns a DataFrame with columns: station, time (UTC), hs, tp, dp.
    """
    ndbc_dir = Path(ndbc_dir)
    files = sorted(ndbc_dir.glob("*.parquet"))
    if not files:
        raise FileNotFoundError(f"No NDBC parquet files in {ndbc_dir}; run fetch-ndbc first.")

    want = {s.lower() for s in stations} if stations else None
    frames = []
    tol = pd.Timedelta(minutes=tolerance_minutes)
    freq = f"{synoptic_hours}h"

    for path in files:
        station = path.stem.split("_")[0].lower()
        if want is not None and station not in want:
            continue
        df = pd.read_parquet(path)
        if df.empty or "WVHT" not in df:
            continue
        idx = pd.to_datetime(df.index, utc=True)
        nearest_syn = idx.round(freq)
        dist = abs(idx - nearest_syn)
        keep = dist <= tol
        if not keep.any():
            continue
        sub = pd.DataFrame(
            {
                "station": station,
                "time": nearest_syn[keep],
                "dist": dist[keep],
                "hs": df["WVHT"].to_numpy()[keep],
                "tp": df["DPD"].to_numpy()[keep] if "DPD" in df else np.nan,
                "dp": df["MWD"].to_numpy()[keep] if "MWD" in df else np.nan,
            }
        )
        # Keep the observation closest to each synoptic timestamp.
        sub = sub.sort_values("dist").drop_duplicates(subset=["station", "time"]).drop(columns=["dist"])
        frames.append(sub)

    if not frames:
        return pd.DataFrame(columns=["station", "time", "hs", "tp", "dp"])
    return pd.concat(frames, ignore_index=True).sort_values(["station", "time"]).reset_index(drop=True)


def sample_grid_at_points(
    ds: xr.Dataset,
    points: pd.DataFrame,
    variables: tuple[str, ...] = ("hs", "tp", "dp"),
) -> pd.DataFrame:
    """Sample a gridded Dataset (time/hour, latitude, longitude) at buoy coordinates.

    points: DataFrame indexed by station id with columns `lat`, `lon` (degrees,
    lon in [-180, 180] or [0, 360]).
    """
    lons = ds["longitude"].values
    pts_lon = points["lon"].to_numpy(dtype=np.float64)
    if lons.max() > 180.0:
        pts_lon = pts_lon % 360.0
    pts_lat = points["lat"].to_numpy(dtype=np.float64)

    station_da = xr.DataArray(points.index.to_numpy(), dims="station")
    lat_da = xr.DataArray(pts_lat, dims="station", coords={"station": station_da})
    lon_da = xr.DataArray(pts_lon, dims="station", coords={"station": station_da})

    present = [v for v in variables if v in ds]
    sampled = ds[present].sel(latitude=lat_da, longitude=lon_da, method="nearest")
    df = sampled.to_dataframe().reset_index()
    return df


def evaluate_sfno_rollout(
    checkpoint_path: str | Path,
    packed_dir: str | Path,
    split_name: str = "test",
    max_lead_hours: int = 168,
    stride: int = 4,
    device: str = "auto",
) -> dict:
    """Evaluate a trained SFNO checkpoint via autoregressive rollouts on a packed split.

    Computes global ocean-masked, cos(lat)-weighted Hs/Tp RMSE and circular Dp
    MAE at every 6h lead time up to `max_lead_hours`, using ERA5 wind forcing.
    """
    import torch

    from .sfno.dataset import _resolve_split_shards
    from .sfno.features import decode_wave_state
    from .sfno.train import (
        _select_amp_dtype,
        _select_device,
        load_model_from_checkpoint,
    )

    packed_dir = Path(packed_dir)
    meta = json.loads((packed_dir / "meta.json").read_text())
    step_hours = int(meta.get("step_hours", 6))
    n_steps = max_lead_hours // step_hours

    dev = _select_device(device)
    amp_dtype = _select_amp_dtype(dev)
    model = load_model_from_checkpoint(checkpoint_path, device=dev)
    model.eval()

    shard_names = _resolve_split_shards(packed_dir, split_name)
    wave = np.load(packed_dir / f"{shard_names[0]}_wave.npy", mmap_mode="r")
    forcing = np.load(packed_dir / f"{shard_names[0]}_forcing.npy", mmap_mode="r")
    static = torch.from_numpy(np.load(packed_dir / "static.npy")).to(dev)
    ocean_mask = np.load(packed_dir / "ocean_mask.npy")
    ocean_mask_t = torch.from_numpy(ocean_mask).to(dev)
    coastal_path = packed_dir / "coastal_mask.npy"
    coastal_mask = (
        np.load(coastal_path) & ocean_mask if coastal_path.exists() else ocean_mask.copy()
    )
    lat = np.load(packed_dir / "lat.npy")

    cos_w = np.cos(np.deg2rad(lat.astype(np.float64))).clip(min=0.0)
    spatial_w = np.where(ocean_mask, cos_w[:, None], 0.0)
    coastal_w = np.where(coastal_mask, cos_w[:, None], 0.0)
    w_sum = float(spatial_w.sum())
    cw_sum = float(coastal_w.sum())

    max_t = len(wave) - 1 - n_steps
    if max_t < 1:
        raise ValueError(
            f"Split {split_name!r} has {len(wave)} steps; need at least {n_steps + 2} "
            f"for {max_lead_hours}h rollouts."
        )
    init_indices = list(range(1, max_t + 1, max(1, stride)))

    hs_sq = np.zeros(n_steps, dtype=np.float64)
    tp_sq = np.zeros(n_steps, dtype=np.float64)
    dp_abs = np.zeros(n_steps, dtype=np.float64)
    c_hs_sq = np.zeros(n_steps, dtype=np.float64)
    c_tp_sq = np.zeros(n_steps, dtype=np.float64)
    c_dp_abs = np.zeros(n_steps, dtype=np.float64)

    with torch.no_grad():
        for t in init_indices:
            s_prev = torch.from_numpy(np.array(wave[t - 1], dtype=np.float32)).unsqueeze(0).to(dev)
            s_curr = torch.from_numpy(np.array(wave[t], dtype=np.float32)).unsqueeze(0).to(dev)
            f_seq = (
                torch.from_numpy(np.array(forcing[t - 1 : t + n_steps + 1], dtype=np.float32))
                .unsqueeze(0)
                .to(dev)
            )
            with torch.amp.autocast(
                device_type=dev.type,
                dtype=amp_dtype,
                enabled=amp_dtype is not None,
            ):
                preds = model.rollout(
                    s_prev, s_curr, f_seq, static, steps=n_steps, ocean_mask=ocean_mask_t
                )
            preds_np = preds[0].float().cpu().numpy()  # (n_steps, 8, H, W)
            truth_np = np.array(wave[t + 1 : t + n_steps + 1], dtype=np.float32)

            p_phys = decode_wave_state(preds_np, ocean_mask=ocean_mask)
            t_phys = decode_wave_state(truth_np, ocean_mask=ocean_mask)

            hs_err = np.nan_to_num(p_phys["hs"] - t_phys["hs"], nan=0.0)
            tp_err = np.nan_to_num(p_phys["tp"] - t_phys["tp"], nan=0.0)
            dp_err = np.nan_to_num(circular_diff_deg(p_phys["dp"], t_phys["dp"]), nan=0.0)

            hs_sq += ((hs_err ** 2) * spatial_w[None, :, :]).sum(axis=(1, 2))
            tp_sq += ((tp_err ** 2) * spatial_w[None, :, :]).sum(axis=(1, 2))
            dp_abs += (np.abs(dp_err) * spatial_w[None, :, :]).sum(axis=(1, 2))
            c_hs_sq += ((hs_err ** 2) * coastal_w[None, :, :]).sum(axis=(1, 2))
            c_tp_sq += ((tp_err ** 2) * coastal_w[None, :, :]).sum(axis=(1, 2))
            c_dp_abs += (np.abs(dp_err) * coastal_w[None, :, :]).sum(axis=(1, 2))

    n_inits = len(init_indices)
    denom = n_inits * w_sum
    c_denom = n_inits * cw_sum
    by_lead = {}
    for k in range(n_steps):
        lead_h = (k + 1) * step_hours
        entry = {
            "hs_rmse_m": round(math.sqrt(hs_sq[k] / denom), 4),
            "tp_rmse_s": round(math.sqrt(tp_sq[k] / denom), 4),
            "dp_mae_deg": round(float(dp_abs[k] / denom), 2),
        }
        if c_denom > 0:
            entry["coastal_hs_rmse_m"] = round(math.sqrt(c_hs_sq[k] / c_denom), 4)
            entry["coastal_tp_rmse_s"] = round(math.sqrt(c_tp_sq[k] / c_denom), 4)
            entry["coastal_dp_mae_deg"] = round(float(c_dp_abs[k] / c_denom), 2)
        by_lead[str(lead_h)] = entry

    return {
        "split": split_name,
        "n_inits": n_inits,
        "step_hours": step_hours,
        "by_lead_hours": by_lead,
    }
