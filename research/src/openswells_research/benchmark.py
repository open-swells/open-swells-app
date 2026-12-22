"""Real-world operational benchmark (GFS-wind-forced SFNO vs GFS-Wave at NDBC buoys)
and visual map exporter (writes metadata.json, heatmap_XXX.webp, swell/wind
bundles, and spot_forecasts.json.gz so the OpenSwells Go app renders SFNO
forecasts natively).
"""

from __future__ import annotations

import gzip
import json
import tempfile
from datetime import UTC, datetime, timedelta
from pathlib import Path

import numpy as np
import pandas as pd
import requests
import xarray as xr

from . import eval as eval_mod
from . import products
from .sfno.features import (
    decode_wave_state,
    encode_forcing,
    encode_wave_state,
    smooth_land_fill,
)
from .sources import era5, gfswave, ndbc
from .spots import haversine_km, load_spots, nearest
from .variables import gfswave_names

# Canonical integrated wave + wind fields needed from GFS-Wave GRIB2 files.
GFS_BENCH_VARS = ("hs", "tp", "dp", "hw", "pw", "dw", "u10", "v10")
GFS_PARTITION_VARS = (
    *GFS_BENCH_VARS,
    "h1", "p1", "d1", "h2", "p2", "d2", "h3", "p3", "d3",
)

# Exact production heatmap ramp from pipeline/gfs_to_contours.py.
HEATMAP_ANCHORS = np.array(
    [0.25, 0.75, 1.25, 1.75, 2.25, 2.75, 3.5, 4.5, 5.5, 7.0, 9.0, 12.0]
)
HEATMAP_COLORS = [
    "#a5d5f0", "#64a8e8", "#3178d2", "#15a3a3", "#2fb54e", "#a3c520",
    "#f2ce08", "#f59a0b", "#ea4b28", "#b31212", "#4a0a1e", "#9b3fd9",
]
HEATMAP_STEPS = 128


def _hex_to_rgb(color: str) -> tuple[int, int, int]:
    c = color.lstrip("#")
    return (int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16))


def _fetch_gfs_step(
    cycle: datetime,
    hour: int,
    cache_dir: Path,
    session: requests.Session,
    grid: str = "global.0p25",
    include_partitions: bool = False,
) -> xr.Dataset:
    """Download (or load cached) subset GFS-Wave GRIB2 for one (cycle, hour) and decode."""
    var_list = GFS_PARTITION_VARS if include_partitions else GFS_BENCH_VARS
    keys = list(gfswave_names(var_list))
    suffix = ".parts.grib2" if include_partitions else ".grib2"
    path = cache_dir / f"{cycle:%Y%m%d%H}" / f"{grid}.f{hour:03d}{suffix}"
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        blob = gfswave.fetch_fields(gfswave.grib_url(cycle, hour, grid), keys, session)
        path.write_bytes(blob)
    return gfswave.decode(path)


def _coarsen_for_resolution(raw: xr.Dataset, resolution: float) -> xr.Dataset:
    """Coarsen a 0.25 deg GFS-Wave grid to `resolution` (0.25, 0.5, or 1.0 deg)."""
    factor = round(resolution / 0.25)
    if factor <= 1:
        # Drop the 721st south-pole row so latitude count is 720 (even for SHT).
        if raw.sizes["latitude"] == 721:
            return raw.isel(latitude=slice(0, 720))
        return raw
    return era5.coarsen(raw, factor)


def fetch_gfs_cycle_1deg(
    cycle: datetime,
    max_lead_hours: int = 168,
    step_hours: int = 6,
    cache_dir: str | Path | None = None,
    include_partitions: bool = False,
    resolution: float = 1.0,
) -> tuple[xr.Dataset, xr.Dataset]:
    """Fetch a GFS-Wave forecast cycle (0..max_lead_hours) + prior t-step analysis.

    Returns:
      - ds_prev: analysis at cycle - step_hours at `resolution` deg (for SFNO state_prev)
      - ds_fcst: (hour, H, W) GFS-Wave forecast + GFS winds at 0..max_lead_hours
    """
    session = requests.Session()
    tmp_ctx = tempfile.TemporaryDirectory() if cache_dir is None else None
    cdir = Path(cache_dir) if cache_dir is not None else Path(tmp_ctx.name)  # type: ignore[union-attr]

    try:
        prev_cycle = cycle - timedelta(hours=step_hours)
        prev_raw = _fetch_gfs_step(
            prev_cycle, 0, cdir, session, include_partitions=include_partitions
        )
        prev_grid = _coarsen_for_resolution(prev_raw, resolution)

        hours = list(range(0, max_lead_hours + 1, step_hours))
        steps_grid = []
        for h in hours:
            raw = _fetch_gfs_step(cycle, h, cdir, session, include_partitions=include_partitions)
            steps_grid.append(_coarsen_for_resolution(raw, resolution))
        fcst_grid = xr.concat(steps_grid, dim=pd.Index(hours, name="hour"))
        fcst_grid.attrs["cycle"] = f"{cycle:%Y%m%d_%HZ}"
        return prev_grid, fcst_grid
    finally:
        if tmp_ctx is not None:
            tmp_ctx.cleanup()


def rollout_sfno_with_gfs_winds(
    checkpoint_path: str | Path,
    static_dir: str | Path,
    prev_1deg: xr.Dataset,
    fcst_1deg: xr.Dataset,
    device: str = "cpu",
) -> xr.Dataset:
    """Run operational 7-day SFNO rollout initialized from GFS f000 and forced by GFS winds.

    Zero ERA5 data is used at inference time: initial states come from GFS-Wave
    f000 at t-6h and t, and wind forcing comes from GFS u10/v10 over t-6h..t+168h.
    """
    import torch

    from .sfno.train import load_model_from_checkpoint

    static_dir = Path(static_dir)
    static_np = np.load(static_dir / "static.npy")
    ocean_mask = np.load(static_dir / "ocean_mask.npy")
    lat = np.load(static_dir / "lat.npy")
    lon = np.load(static_dir / "lon.npy")

    dev = torch.device(device)
    model = load_model_from_checkpoint(checkpoint_path, device=dev)
    model.eval()

    # Build initial states for t-6h and t=0 from GFS-Wave analyses.
    # zero_missing_ocean=True prevents calm-ocean NaNs in GFS wind-sea (hw/pw)
    # and empty swell partitions from being filled with stormy neighbor values.
    include_parts = model.cfg.out_chans >= 20
    prev_t = prev_1deg.expand_dims("time")
    f000_t = fcst_1deg.sel(hour=0, drop=True).expand_dims("time")
    state_prev_np = encode_wave_state(
        prev_t, ocean_mask, land_fill_iters=8, include_partitions=include_parts, zero_missing_ocean=True
    )[0]
    state_curr_np = encode_wave_state(
        f000_t, ocean_mask, land_fill_iters=8, include_partitions=include_parts, zero_missing_ocean=True
    )[0]

    # Build forcing sequence (T_all, 3, H, W) covering t-6h, t=0, t=6h .. t=max_lead.
    f_prev_np = encode_forcing(prev_t)  # (1, 3, H, W)
    f_fcst_np = encode_forcing(fcst_1deg)  # (N_hours, 3, H, W)
    forcing_seq_np = np.concatenate([f_prev_np, f_fcst_np], axis=0)

    n_steps = fcst_1deg.sizes["hour"] - 1  # hours[1:] are 6..max_lead
    with torch.no_grad():
        s_prev = torch.from_numpy(state_prev_np).unsqueeze(0).to(dev)
        s_curr = torch.from_numpy(state_curr_np).unsqueeze(0).to(dev)
        f_seq = torch.from_numpy(forcing_seq_np).unsqueeze(0).to(dev)
        static_t = torch.from_numpy(static_np).to(dev)
        ocean_t = torch.from_numpy(ocean_mask).to(dev)
        preds = model.rollout(s_prev, s_curr, f_seq, static_t, steps=n_steps, ocean_mask=ocean_t)
        preds_np = preds[0].float().cpu().numpy()  # (n_steps, 8, H, W)

    # Prepend f000 initial state so output covers all hours [0, 6, ..., max_lead].
    full_encoded = np.concatenate([state_curr_np[None, ...], preds_np], axis=0)
    phys = decode_wave_state(full_encoded, ocean_mask=ocean_mask)

    hours = fcst_1deg["hour"].values
    data_vars = {
        k: (("hour", "latitude", "longitude"), v.astype(np.float32)) for k, v in phys.items()
    }
    data_vars["u10"] = (("hour", "latitude", "longitude"), fcst_1deg["u10"].values.astype(np.float32))
    data_vars["v10"] = (("hour", "latitude", "longitude"), fcst_1deg["v10"].values.astype(np.float32))
    return xr.Dataset(
        data_vars,
        coords={"hour": hours, "latitude": lat, "longitude": lon},
        attrs=dict(fcst_1deg.attrs),
    )


def benchmark_vs_gfswave_at_buoys(
    checkpoint_path: str | Path,
    static_dir: str | Path,
    cycles: list[datetime],
    cache_dir: str | Path,
    *,
    max_lead_hours: int = 168,
    max_buoys: int = 40,
    device: str = "cpu",
) -> dict:
    """Score GFS-wind-forced SFNO and NOAA GFS-Wave side-by-side against NDBC buoys."""
    cache_dir = Path(cache_dir)
    gfs_cache = cache_dir / "gfswave_bench"
    ndbc_cache = cache_dir / "ndbc_bench"
    ndbc_cache.mkdir(parents=True, exist_ok=True)

    # Select active NDBC wave buoys within 100 km of surf spots.
    session = requests.Session()
    stations = ndbc.fetch_stations(session)
    buoys = stations[(stations["type"] == "buoy") & stations["met"]]
    near = nearest(load_spots(), buoys, max_km=100.0)
    buoy_ids = sorted(near["target"].unique())

    years = sorted({(c + timedelta(hours=h)).year for c in cycles for h in (0, max_lead_hours)})
    usable_ids = []
    for st in buoy_ids:
        if len(usable_ids) >= max_buoys:
            break
        has_wave = False
        for yr in years:
            p = ndbc_cache / f"{st}_{yr}.parquet"
            if p.exists():
                has_wave = True
                continue
            try:
                df = ndbc.fetch_stdmet(st, yr, session)
            except (requests.RequestException, ValueError, OSError) as exc:
                print(f"[bench] skipping NDBC {st}/{yr}: {exc}", flush=True)
                continue
            if df is not None and df["WVHT"].notna().sum() > 200:
                df.to_parquet(p)
                has_wave = True
        if has_wave:
            usable_ids.append(st)

    buoy_obs = eval_mod.load_ndbc_observations(ndbc_cache, stations=usable_ids)
    buoy_pts = buoys.loc[buoys.index.isin(usable_ids), ["lat", "lon"]]
    print(f"[bench] loaded {len(buoy_obs)} synoptic obs from {len(buoy_pts)} NDBC wave buoys", flush=True)

    sfno_rows = []
    gfs_rows = []

    import torch

    ckpt_meta = torch.load(checkpoint_path, map_location="cpu", weights_only=True)
    mcfg = ckpt_meta["model_config"]
    include_parts = int(mcfg.get("out_chans", 8)) >= 20
    nlat = int(mcfg.get("nlat", 180))
    resolution = round(180.0 / max(1, nlat), 2)
    del ckpt_meta

    for cycle in cycles:
        print(
            f"[bench] fetching & rolling out cycle {cycle:%Y-%m-%d %HZ} ({resolution:g} deg)...",
            flush=True,
        )
        prev_1deg, gfs_1deg = fetch_gfs_cycle_1deg(
            cycle,
            max_lead_hours=max_lead_hours,
            cache_dir=gfs_cache,
            include_partitions=include_parts,
            resolution=resolution,
        )
        sfno_1deg = rollout_sfno_with_gfs_winds(
            checkpoint_path, static_dir, prev_1deg, gfs_1deg, device=device
        )

        # Sample both gridded forecasts at buoy coordinates.
        for label, ds, bucket in (
            ("sfno", sfno_1deg, sfno_rows),
            ("gfswave", gfs_1deg, gfs_rows),
        ):
            sampled = eval_mod.sample_grid_at_points(ds, buoy_pts, variables=("hs", "tp", "dp"))
            sampled["lead_hours"] = sampled["hour"].astype(int)
            sampled["time"] = pd.Timestamp(cycle, tz="UTC") + pd.to_timedelta(
                sampled["lead_hours"], unit="h"
            )
            merged = sampled.merge(
                buoy_obs,
                on=["station", "time"],
                suffixes=("_pred", "_obs"),
                how="inner",
            )
            merged = merged[merged["lead_hours"] > 0]
            bucket.append(merged)

    sfno_df = pd.concat(sfno_rows, ignore_index=True)
    gfs_df = pd.concat(gfs_rows, ignore_index=True)

    return {
        "cycles": [f"{c:%Y-%m-%dT%HZ}" for c in cycles],
        "n_buoys": int(buoy_pts.shape[0]),
        "n_pairs_sfno": len(sfno_df),
        "n_pairs_gfswave": len(gfs_df),
        "sfno_gfs_winds": eval_mod.score_buoy_table(sfno_df),
        "gfswave_1deg": eval_mod.score_buoy_table(gfs_df),
    }


def _render_heatmap_webp(
    hs_grid: np.ndarray,
    lat: np.ndarray,
    lon: np.ndarray,
    out_path: Path,
    rows_scale: float = 4.0,
) -> dict[str, float]:
    """Render a 1 deg Hs field into Web Mercator lossless WebP matching pipeline/gfs_to_contours.py."""
    from PIL import Image as PILImage

    # Clip to +-85 deg for Web Mercator.
    keep = (lat >= -85.0) & (lat <= 85.0)
    lats = lat[keep].astype(np.float64)
    grid = hs_grid[keep, :].astype(np.float32)
    lons = lon.astype(np.float64)

    # Smoothly fill land so vector land overlays cleanly without 1 deg stair-steps.
    ocean = np.isfinite(grid)
    grid = smooth_land_fill(grid, ocean, iters=12)

    # Roll 0..360 -> -180..180.
    if lons[-1] > 180.0:
        split = int(np.searchsorted(lons, 180.0))
        lons = np.concatenate([lons[split:] - 360.0, lons[:split]])
        grid = np.concatenate([grid[:, split:], grid[:, :split]], axis=1)
    if lats[0] < lats[-1]:
        lats = lats[::-1]
        grid = grid[::-1, :]

    def merc_y(lat_deg: np.ndarray) -> np.ndarray:
        return np.log(np.tan(np.pi / 4.0 + np.radians(lat_deg) / 2.0))

    n_rows = int(grid.shape[0] * rows_scale)
    y_targets = np.linspace(merc_y(lats[0]), merc_y(lats[-1]), n_rows)
    target_lats = np.degrees(2.0 * np.arctan(np.exp(y_targets)) - np.pi / 2.0)
    src_pos = np.interp(-target_lats, -lats, np.arange(lats.size, dtype=np.float64))
    lo = np.floor(src_pos).astype(np.intp)
    hi = np.minimum(lo + 1, grid.shape[0] - 1)
    frac = (src_pos - lo)[:, None].astype(np.float32)
    warped = grid[lo] * (1.0 - frac) + grid[hi] * frac

    # Upsample longitude 2x smoothly so 1 deg looks clean when zoomed on the map.
    w_src = warped.shape[1]
    x_dst = np.linspace(0.0, float(w_src), w_src * 2, endpoint=False, dtype=np.float32)
    warped_wrap = np.concatenate([warped, warped[:, :1]], axis=1)
    warped_hi = np.empty((n_rows, w_src * 2), dtype=np.float32)
    lo_x = np.floor(x_dst).astype(np.intp)
    fx = (x_dst - lo_x)[None, :]
    warped_hi = warped_wrap[:, lo_x] * (1.0 - fx) + warped_wrap[:, lo_x + 1] * fx

    colors = np.array([_hex_to_rgb(c) for c in HEATMAP_COLORS], dtype=np.float64)
    ramp_values = np.linspace(HEATMAP_ANCHORS[0], HEATMAP_ANCHORS[-1], HEATMAP_STEPS)
    palette = np.zeros((256, 3), dtype=np.uint8)
    for ch in range(3):
        palette[1 : HEATMAP_STEPS + 1, ch] = np.interp(
            ramp_values, HEATMAP_ANCHORS, colors[:, ch]
        ).astype(np.uint8)

    values = np.clip(warped_hi, HEATMAP_ANCHORS[0], HEATMAP_ANCHORS[-1])
    fraction = (values - HEATMAP_ANCHORS[0]) / (HEATMAP_ANCHORS[-1] - HEATMAP_ANCHORS[0])
    indices = (1 + np.round(fraction * (HEATMAP_STEPS - 1))).astype(np.uint8)
    alpha = np.full(indices.shape, 255, dtype=np.uint8)
    rgba = PILImage.fromarray(np.dstack([palette[indices], alpha]))
    rgba.save(out_path, lossless=True, quality=75, method=4)

    return {
        "west": float(lons[0]),
        "east": float(lons[-1]),
        "north": float(lats[0]),
        "south": float(lats[-1]),
    }


def _write_spot_forecasts(
    ds: xr.Dataset,
    ocean_mask: np.ndarray,
    out_path: Path,
    run_id: str,
) -> dict:
    """Sample SFNO forecast at every surf spot in pipeline/spots.json."""
    spots = load_spots()
    lats = ds["latitude"].values
    lons = ds["longitude"].values
    wet_i, wet_j = np.where(ocean_mask)
    wet_lats = lats[wet_i]
    wet_lons = ((lons[wet_j] + 180.0) % 360.0) - 180.0

    # Find nearest wet 1 deg cell for every spot (within 150 km).
    s_lats = spots["lat"].to_numpy()
    s_lons = spots["lon"].to_numpy()

    hours = [int(h) for h in ds["hour"].values]
    ws, wd = products.wind_speed_direction(ds["u10"].values, ds["v10"].values)
    hs_v = ds["hs"].values
    tp_v = ds["tp"].values
    dp_v = ds["dp"].values
    hw_v = ds["hw"].values
    pw_v = ds["pw"].values
    dw_v = ds["dw"].values
    has_parts = "h1" in ds
    p_vals = (
        {
            f"{f}{k}": ds[f"{f}{k}"].values
            for k in (1, 2, 3)
            for f in ("h", "p", "d")
        }
        if has_parts
        else {}
    )

    def _clean(arr: np.ndarray, decimals: int) -> list[float | None]:
        return [None if not np.isfinite(x) else round(float(x), decimals) for x in arr]

    spot_map: dict[str, dict] = {}
    skipped = 0
    # Compute in chunks of 512 spots to keep memory tiny.
    for start in range(0, len(spots), 512):
        end = min(len(spots), start + 512)
        d = haversine_km(
            s_lats[start:end, None], s_lons[start:end, None], wet_lats[None, :], wet_lons[None, :]
        )
        best = d.argmin(axis=1)
        km = d[np.arange(end - start), best]
        for k, spot_id in enumerate(spots.index[start:end]):
            if km[k] > 150.0:
                skipped += 1
                continue
            ci, cj = int(wet_i[best[k]]), int(wet_j[best[k]])
            nulls = [None] * len(hours)
            entry = {
                "cell": [round(float(wet_lats[best[k]]), 2), round(float(wet_lons[best[k]]), 2)],
                "km": round(float(km[k]), 1),
                "hs": _clean(hs_v[:, ci, cj], 2),
                "ws": _clean(ws[:, ci, cj], 1),
                "wd": _clean(wd[:, ci, cj], 0),
                "hw": _clean(hw_v[:, ci, cj], 2),
                "pw": _clean(pw_v[:, ci, cj], 1),
                "dw": _clean(dw_v[:, ci, cj], 0),
            }
            if has_parts:
                for p_idx in (1, 2, 3):
                    entry[f"h{p_idx}"] = _clean(p_vals[f"h{p_idx}"][:, ci, cj], 2)
                    entry[f"p{p_idx}"] = _clean(p_vals[f"p{p_idx}"][:, ci, cj], 1)
                    entry[f"d{p_idx}"] = _clean(p_vals[f"d{p_idx}"][:, ci, cj], 0)
            else:
                entry.update(
                    {
                        "h1": _clean(hs_v[:, ci, cj], 2),
                        "p1": _clean(tp_v[:, ci, cj], 1),
                        "d1": _clean(dp_v[:, ci, cj], 0),
                        "h2": _clean(hw_v[:, ci, cj], 2),
                        "p2": _clean(pw_v[:, ci, cj], 1),
                        "d2": _clean(dw_v[:, ci, cj], 0),
                        "h3": nulls,
                        "p3": nulls,
                        "d3": nulls,
                    }
                )
            spot_map[str(spot_id)] = entry

    payload = {
        "forecast_start": run_id,
        "hours": hours,
        "spots": spot_map,
    }
    with gzip.open(out_path, "wt", encoding="utf-8") as gz:
        json.dump(payload, gz, separators=(",", ":"))
    return {
        "file": out_path.name,
        "spots": len(spot_map),
        "spots_skipped": skipped,
        "max_distance_km": 150.0,
    }


def export_sfno_to_app_forecast(
    sfno_ds: xr.Dataset,
    ocean_mask: np.ndarray,
    cycle: datetime,
    out_dir: str | Path,
) -> Path:
    """Write a complete OpenSwells app forecast directory from an SFNO rollout."""
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    run_id = f"{cycle:%Y%m%d_%HZ}"
    hours = [int(h) for h in sfno_ds["hour"].values]

    # 1. Render Web Mercator lossless WebP heatmaps for every forecast hour.
    lat = sfno_ds["latitude"].values
    lon = sfno_ds["longitude"].values
    bounds = None
    for h in hours:
        hs_frame = sfno_ds["hs"].sel(hour=h).values
        bounds = _render_heatmap_webp(hs_frame, lat, lon, out_dir / f"heatmap_{h:03d}.webp")

    # 2. Write swell & wind bundles thinned to ~2 deg (close to MAP_SPACING_DEG=1.67).
    # Use true predicted swell partitions (h1..d3) when present (20-ch v2 model),
    # masking weak partitions < 0.20 m to NaN so the map only draws real swells.
    thin = sfno_ds.isel(latitude=slice(None, None, 2), longitude=slice(None, None, 2))
    if "h1" in thin:
        bundle_vars = {"u10": thin["u10"], "v10": thin["v10"]}
        for k in (1, 2, 3):
            valid = thin[f"h{k}"] >= (0.10 if k == 1 else 0.20)
            bundle_vars[f"h{k}"] = thin[f"h{k}"].where(valid)
            bundle_vars[f"p{k}"] = thin[f"p{k}"].where(valid)
            bundle_vars[f"d{k}"] = thin[f"d{k}"].where(valid)
        bundle_ds = xr.Dataset(bundle_vars, coords=thin.coords)
    else:
        nan_grid = xr.full_like(thin["hs"], np.nan)
        bundle_ds = xr.Dataset(
            {
                "h1": thin["hs"],
                "p1": thin["tp"],
                "d1": thin["dp"],
                "h2": thin["hw"].where(thin["hw"] >= 0.25),
                "p2": thin["pw"].where(thin["hw"] >= 0.25),
                "d2": thin["dw"].where(thin["hw"] >= 0.25),
                "h3": nan_grid,
                "p3": nan_grid,
                "d3": nan_grid,
                "u10": thin["u10"],
                "v10": thin["v10"],
            },
            coords=thin.coords,
        )
    bundles = products.write_run(bundle_ds, out_dir, run_id)

    # 3. Write spot_forecasts.json.gz for all surf spots.
    spot_meta = _write_spot_forecasts(sfno_ds, ocean_mask, out_dir / "spot_forecasts.json.gz", run_id)

    # 4. Write metadata.json matching app/server expectations.
    metadata = {
        "date": f"{cycle:%Y%m%d}",
        "hour": f"{cycle:%H}",
        "timestamp": datetime.now(UTC).isoformat(),
        "forecast_start": run_id,
        "hours_processed": len(hours),
        "hours_failed": 0,
        "hours": hours,
        "bundles": bundles,
        "heatmap_bounds": bounds,
        "spot_forecasts": spot_meta,
        "tide_stations": False,
    }
    (out_dir / "metadata.json").write_text(json.dumps(metadata, indent=2))
    return out_dir
