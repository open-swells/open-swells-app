"""Operational SFNO wave forecast runner and product exporter for the pipeline.

Initializes the trained PyTorch SFNOWaveNet (v3 0.5-deg 20-ch multi-swell,
v2 1-deg 20-ch, or v1 1-deg 8-ch) from GFS-Wave f000 analyses at t-6h and t=0,
forces it with 6-hourly GFS 10 m winds out to 384 h (16 days), and writes the
exact OpenSwells forecast product layout into `<files_dir>/models/sfno/`:

  - heatmap_000.webp .. heatmap_384.webp  (Web Mercator lossless WebP)
  - swell_<run>.bin, wind_<run>.bin       (OSB1 grid bundles via bundle.py)
  - spot_forecasts.json.gz                (per-spot series via spot_forecasts.py)
  - metadata.json                         (written last, atomically)

Model weights (`best.pt`) and static tensors (`static.npy`, `ocean_mask.npy`,
`lat.npy`, `lon.npy`) live outside git in `$OPENSWELLS_DATA_DIR/reference/sfno/`
(overridable with `SFNO_MODEL_DIR`; set empty to disable).
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import tempfile
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pygrib
import requests
from PIL import Image as PILImage

from bundle import bundle_name, pack_grid, prune_bundles, write_bundle
from gribio import decode as decode_grib, retry_wait
from paths import pipeline_dir, reference_dir
from sfno_model import (
    decode_wave_state,
    encode_forcing,
    encode_wave_state,
    load_checkpoint,
    smooth_land_fill,
)
from spot_forecasts import (
    FIELDS as SPOT_FIELDS,
    load_spots,
    nearest_wet_cells,
    write_spot_forecasts,
)

logger = logging.getLogger("GFSWaveContours")

MODEL_ID = "sfno"
MODEL_NAME = "OpenSwells SFNO"
DEFAULT_MAX_LEAD_HOURS = int(os.environ.get("SFNO_MAX_LEAD_HOURS", "384"))
STEP_HOURS = 6
SFNO_SPOT_MAX_DISTANCE_KM = 150.0

NOMADS_BASE = "https://nomads.ncep.noaa.gov/pub/data/nccf/com/gfs/prod"
NODD_BASE = "https://noaa-gfs-bdp-pds.s3.amazonaws.com"

# Match gfs_to_contours.py's production color ramp and bundle var definitions.
HEATMAP_ANCHORS = np.array(
    [0.25, 0.75, 1.25, 1.75, 2.25, 2.75, 3.5, 4.5, 5.5, 7.0, 9.0, 12.0]
)
HEATMAP_COLORS = [
    "#a5d5f0", "#64a8e8", "#3178d2", "#15a3a3", "#2fb54e", "#a3c520",
    "#f2ce08", "#f59a0b", "#ea4b28", "#b31212", "#4a0a1e", "#9b3fd9",
]
HEATMAP_STEPS = 128

SWELL_VARS = [
    {"name": f"{field}{index}", "scale": scale}
    for index in (1, 2, 3)
    for field, scale in (("h", 0.01), ("p", 0.1), ("d", 1))
]
WIND_VARS = [
    {"name": "s", "scale": 0.1},
    {"name": "d", "scale": 1},
    {"name": "u", "scale": 0.1},
    {"name": "v", "scale": 0.1},
]

# GFS-Wave .idx keys needed for initialization and wind forcing.
GFS_INTEGRATED_KEYS = (
    "HTSGW:surface",
    "PERPW:surface",
    "DIRPW:surface",
    "WVHGT:surface",
    "WVPER:surface",
    "WVDIR:surface",
    "UGRD:surface",
    "VGRD:surface",
)
GFS_PARTITION_KEYS = (
    *GFS_INTEGRATED_KEYS,
    "SWELL:1 in sequence",
    "SWPER:1 in sequence",
    "SWDIR:1 in sequence",
    "SWELL:2 in sequence",
    "SWPER:2 in sequence",
    "SWDIR:2 in sequence",
    "SWELL:3 in sequence",
    "SWPER:3 in sequence",
    "SWDIR:3 in sequence",
)
GFS_WIND_ONLY_KEYS = ("UGRD:surface", "VGRD:surface")

_CIRCULAR_FIELDS = frozenset({"dp", "dw", "d1", "d2", "d3", "wd"})
_REQUIRED_MODEL_FILES = ("best.pt", "static.npy", "ocean_mask.npy", "lat.npy", "lon.npy")

# ecCodes shortName -> canonical name (for non-partition fields).
_SHORTNAME_MAP = {
    "swh": "hs",
    "perpw": "tp",
    "dirpw": "dp",
    "shww": "hw",
    "mpww": "pw",
    "wvdir": "dw",
    "u": "u10",
    "v": "v10",
}
_PARTITION_SHORTNAME_MAP = {"shts": "h", "mpts": "p", "swdir": "d"}


@dataclass(frozen=True)
class _IdxEntry:
    key: str
    start: int
    end: int | None


def resolve_sfno_dir(override: str | None = None) -> Path | None:
    """Return the SFNO model directory when configured and complete, else None.

    An explicit empty override (`SFNO_MODEL_DIR=""`) disables SFNO inference.
    When unset, uses `$OPENSWELLS_DATA_DIR/reference/sfno` if all required
    files (`best.pt`, `static.npy`, `ocean_mask.npy`, `lat.npy`, `lon.npy`)
    are present.
    """
    if override is not None:
        if not override.strip():
            return None
        candidate = Path(override)
    else:
        candidate = Path(reference_dir("sfno"))
    if all((candidate / name).is_file() for name in _REQUIRED_MODEL_FILES):
        return candidate
    if override:
        missing = [n for n in _REQUIRED_MODEL_FILES if not (candidate / n).is_file()]
        logger.warning("SFNO_MODEL_DIR=%s is missing %s; skipping SFNO", candidate, ", ".join(missing))
    return None


def parse_idx(text: str) -> list[_IdxEntry]:
    """Parse a wgrib2-style .idx sidecar into byte ranges per field."""
    rows: list[tuple[int, str]] = []
    for line in text.splitlines():
        if not line.strip():
            continue
        parts = line.split(":")
        if len(parts) < 5:
            continue
        rows.append((int(parts[1]), f"{parts[3]}:{parts[4]}"))
    entries: list[_IdxEntry] = []
    for i, (start, key) in enumerate(rows):
        end = rows[i + 1][0] if i + 1 < len(rows) else None
        entries.append(_IdxEntry(key, start, end))
    return entries


def gfs_0p25_urls(cycle: datetime, hour: int) -> tuple[str, str]:
    """Return (NOMADS URL, AWS NODD URL) for a GFS-Wave global.0p25 GRIB2."""
    rel = f"gfs.{cycle:%Y%m%d}/{cycle:%H}/wave/gridded/gfswave.t{cycle:%H}z.global.0p25.f{hour:03d}.grib2"
    return (f"{NOMADS_BASE}/{rel}", f"{NODD_BASE}/{rel}")


def fetch_grib_fields(
    session: requests.Session,
    cycle: datetime,
    hour: int,
    keys: tuple[str, ...],
    attempts: int = 3,
) -> bytes:
    """Download only the requested GRIB2 messages using .idx byte-range requests."""
    urls = gfs_0p25_urls(cycle, hour)
    last_err: Exception | None = None
    for url in urls:
        for attempt in range(1, attempts + 1):
            try:
                idx_resp = session.get(url + ".idx", timeout=30)
                idx_resp.raise_for_status()
                entries = {e.key: e for e in parse_idx(idx_resp.text)}
                missing = [k for k in keys if k not in entries]
                if missing:
                    raise KeyError(f"{url} missing fields: {missing}")
                chunks = []
                for key in keys:
                    e = entries[key]
                    rng = f"bytes={e.start}-" + ("" if e.end is None else str(e.end - 1))
                    r = session.get(url, headers={"Range": rng}, timeout=60)
                    r.raise_for_status()
                    chunks.append(r.content)
                return b"".join(chunks)
            except (requests.RequestException, KeyError, ValueError) as exc:
                last_err = exc
                logger.warning(
                    "SFNO GRIB fetch attempt %d/%d failed for %s: %s",
                    attempt,
                    attempts,
                    url,
                    exc,
                )
                retry_wait(attempt, attempts)
    raise RuntimeError(
        f"Failed to fetch GFS-Wave 0p25 cycle {cycle:%Y%m%d_%HZ} f{hour:03d}: {last_err}"
    )


def decode_gfs_0p25_grib(path: str | Path) -> dict[str, np.ndarray]:
    """Decode a GFS-Wave 0p25 GRIB2 file into canonical float32 (H, W) arrays."""
    out: dict[str, np.ndarray] = {}
    grbs = pygrib.open(str(path))
    try:
        for msg in grbs:
            short = getattr(msg, "shortName", "")
            if short in _SHORTNAME_MAP:
                vals, _ = decode_grib(msg)
                out[_SHORTNAME_MAP[short]] = vals
            elif short in _PARTITION_SHORTNAME_MAP:
                seq = int(getattr(msg, "level", 0) or 0)
                if 1 <= seq <= 3:
                    vals, _ = decode_grib(msg)
                    out[f"{_PARTITION_SHORTNAME_MAP[short]}{seq}"] = vals
    finally:
        grbs.close()
    return out


def coarsen_factor_for_grid(nlat: int) -> int:
    """Return block-coarsening factor from 0.25-deg GFS (720x1440) to model grid.

    720 -> 1 (0.25 deg), 360 -> 2 (0.5 deg), 180 -> 4 (1.0 deg).
    """
    if nlat <= 0 or 720 % nlat != 0:
        raise ValueError(f"Unsupported SFNO nlat={nlat}; expected a divisor of 720 (e.g. 180, 360, 720)")
    return 720 // nlat


def coarsen_0p25_to_1deg(fields: dict[str, np.ndarray], factor: int = 4) -> dict[str, np.ndarray]:
    """Block-mean 0.25-deg (721x1440) grids to model resolution (180x360 or 360x720).

    Drops the 721st latitude row (south pole) so 720 divides evenly by factor.
    Circular direction fields are averaged as unit vectors (sin/cos).
    """
    out: dict[str, np.ndarray] = {}
    for name, arr in fields.items():
        data = np.asarray(arr, dtype=np.float32)
        h, w = data.shape
        if h == 721 or (factor > 1 and h % factor == 1):
            data = data[:-1, :]
            h -= 1
        if factor == 1:
            out[name] = data
            continue
        if h % factor != 0 or w % factor != 0:
            raise ValueError(f"Grid {name} shape {arr.shape} not divisible by factor {factor}")
        nh, nw = h // factor, w // factor
        if name in _CIRCULAR_FIELDS:
            rad = np.deg2rad(data)
            s = np.sin(rad).reshape(nh, factor, nw, factor)
            c = np.cos(rad).reshape(nh, factor, nw, factor)
            with np.errstate(invalid="ignore"):
                s_mean = np.nanmean(s, axis=(1, 3))
                c_mean = np.nanmean(c, axis=(1, 3))
            ang = np.rad2deg(np.arctan2(s_mean, c_mean)) % 360.0
            valid = np.isfinite(s_mean) & np.isfinite(c_mean)
            out[name] = np.where(valid, ang, np.nan).astype(np.float32)
        else:
            blocks = data.reshape(nh, factor, nw, factor)
            with np.errstate(invalid="ignore"):
                out[name] = np.nanmean(blocks, axis=(1, 3)).astype(np.float32)
    return out


def wind_speed_direction(u: np.ndarray, v: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Return (speed m/s, direction wind comes from in deg true)."""
    speed = np.hypot(u, v)
    direction = np.rad2deg(np.arctan2(-u, -v)) % 360.0
    return speed, direction


def _hex_to_rgb(color: str) -> tuple[int, int, int]:
    c = color.lstrip("#")
    return (int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16))


def render_sfno_heatmap_webp(
    hs_grid: np.ndarray,
    lat: np.ndarray,
    lon: np.ndarray,
    out_path: Path,
    rows_scale: float | None = None,
) -> dict[str, float]:
    """Render an SFNO Hs field into Web Mercator lossless WebP matching NOAA heatmaps."""
    keep = (lat >= -85.0) & (lat <= 85.0)
    lats = lat[keep].astype(np.float64)
    grid = np.asarray(hs_grid[keep, :], dtype=np.float32)
    lons = lon.astype(np.float64)

    ocean = np.isfinite(grid)
    grid = smooth_land_fill(grid, ocean, iters=12)

    if lons[-1] > 180.0:
        split = int(np.searchsorted(lons, 180.0))
        lons = np.concatenate([lons[split:] - 360.0, lons[:split]])
        grid = np.concatenate([grid[:, split:], grid[:, :split]], axis=1)
    if lats[0] < lats[-1]:
        lats = lats[::-1]
        grid = grid[::-1, :]

    def merc_y(lat_deg: np.ndarray) -> np.ndarray:
        return np.log(np.tan(np.pi / 4.0 + np.radians(lat_deg) / 2.0))

    scale = rows_scale if rows_scale is not None else max(1.0, 720.0 / max(lat.size, 1))
    n_rows = int(round(grid.shape[0] * scale))
    y_targets = np.linspace(merc_y(lats[0]), merc_y(lats[-1]), n_rows)
    target_lats = np.degrees(2.0 * np.arctan(np.exp(y_targets)) - np.pi / 2.0)
    src_pos = np.interp(-target_lats, -lats, np.arange(lats.size, dtype=np.float64))
    lo = np.floor(src_pos).astype(np.intp)
    hi = np.minimum(lo + 1, grid.shape[0] - 1)
    frac = (src_pos - lo)[:, None].astype(np.float32)
    warped = grid[lo] * (1.0 - frac) + grid[hi] * frac

    w_src = warped.shape[1]
    if w_src <= 400:
        x_dst = np.linspace(0.0, float(w_src), w_src * 2, endpoint=False, dtype=np.float32)
        warped_wrap = np.concatenate([warped, warped[:, :1]], axis=1)
        lo_x = np.floor(x_dst).astype(np.intp)
        fx = (x_dst - lo_x)[None, :]
        warped_hi = warped_wrap[:, lo_x] * (1.0 - fx) + warped_wrap[:, lo_x + 1] * fx
    else:
        warped_hi = warped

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


def _write_sfno_bundles(
    fields: dict[str, np.ndarray],
    hours: list[int],
    lat: np.ndarray,
    lon: np.ndarray,
    out_dir: Path,
    run_id: str,
) -> dict[str, str]:
    """Write swell_<run>.bin and wind_<run>.bin thinned to ~2-deg spacing."""
    stride = max(2, int(round(lat.size / 90.0)))
    lat_thin = lat[::stride]
    lon_thin = lon[::stride]
    ws, wd = wind_speed_direction(fields["u10"], fields["v10"])
    has_parts = "h1" in fields

    swell_chunks: dict[int, dict[str, bytes]] = {}
    wind_chunks: dict[int, dict[str, bytes]] = {}
    for idx, hour in enumerate(hours):
        s_hour: dict[str, bytes] = {}
        for k in (1, 2, 3):
            if has_parts:
                hk = fields[f"h{k}"][idx, ::stride, ::stride]
                pk = fields[f"p{k}"][idx, ::stride, ::stride]
                dk = fields[f"d{k}"][idx, ::stride, ::stride]
                thresh = 0.10 if k == 1 else 0.20
                valid = np.isfinite(hk) & np.isfinite(pk) & np.isfinite(dk) & (hk >= thresh)
            elif k == 1:
                hk = fields["hs"][idx, ::stride, ::stride]
                pk = fields["tp"][idx, ::stride, ::stride]
                dk = fields["dp"][idx, ::stride, ::stride]
                valid = np.isfinite(hk) & np.isfinite(pk) & np.isfinite(dk)
            elif k == 2:
                hk = fields["hw"][idx, ::stride, ::stride]
                pk = fields["pw"][idx, ::stride, ::stride]
                dk = fields["dw"][idx, ::stride, ::stride]
                valid = np.isfinite(hk) & np.isfinite(pk) & np.isfinite(dk) & (hk >= 0.25)
            else:
                hk = np.full((lat_thin.size, lon_thin.size), np.nan, dtype=np.float32)
                pk = hk
                dk = hk
                valid = np.zeros(hk.shape, dtype=bool)
            s_hour[f"h{k}"] = pack_grid(hk, 0.01, valid)
            s_hour[f"p{k}"] = pack_grid(pk, 0.1, valid)
            s_hour[f"d{k}"] = pack_grid(np.round(dk) % 360.0, 1, valid)
        swell_chunks[hour] = s_hour

        ws_h = ws[idx, ::stride, ::stride]
        wd_h = wd[idx, ::stride, ::stride]
        u_h = fields["u10"][idx, ::stride, ::stride]
        v_h = fields["v10"][idx, ::stride, ::stride]
        w_valid = np.isfinite(ws_h) & np.isfinite(wd_h) & np.isfinite(u_h) & np.isfinite(v_h)
        wind_chunks[hour] = {
            "s": pack_grid(ws_h, 0.1, w_valid),
            "d": pack_grid(np.round(wd_h) % 360.0, 1, w_valid),
            "u": pack_grid(u_h, 0.1, w_valid),
            "v": pack_grid(v_h, 0.1, w_valid),
        }

    names: dict[str, str] = {}
    for product, variables, chunks in (
        ("swell", SWELL_VARS, swell_chunks),
        ("wind", WIND_VARS, wind_chunks),
    ):
        fname = bundle_name(product, run_id)
        write_bundle(
            str(out_dir / fname),
            kind="grid",
            hours=hours,
            variables=variables,
            chunks=chunks,
            lat=lat_thin,
            lon=lon_thin,
            run=run_id,
            axis_decimals=2,
        )
        names[product] = fname
    return names


def _write_sfno_spot_forecasts(
    fields: dict[str, np.ndarray],
    ocean_mask: np.ndarray,
    lat: np.ndarray,
    lon: np.ndarray,
    hours: list[int],
    spots_path: str | Path,
    out_dir: Path,
    run_id: str,
) -> dict:
    """Sample SFNO fields at every surf spot and write spot_forecasts.json.gz."""
    spot_ids, spot_lats, spot_lons = load_spots(str(spots_path))
    lat2d, lon2d = np.meshgrid(lat, lon, indexing="ij")
    cells, km = nearest_wet_cells(
        lat2d, lon2d, ocean_mask, spot_lats, spot_lons, max_km=SFNO_SPOT_MAX_DISTANCE_KM
    )
    found = cells >= 0
    take = np.where(found, cells, 0)
    cell_lat = np.where(found, lat2d.ravel()[take], np.nan).astype(np.float32)
    lon_flat = lon2d.ravel()[take]
    cell_lon = np.where(found, (lon_flat + 180.0) % 360.0 - 180.0, np.nan).astype(np.float32)

    ws, wd = wind_speed_direction(fields["u10"], fields["v10"])
    has_parts = "h1" in fields
    samples_by_pos: dict[int, dict] = {}
    for pos in range(len(hours)):
        cols: dict[str, np.ndarray] = {
            "hs": fields["hs"][pos],
            "ws": ws[pos],
            "wd": wd[pos],
            "hw": fields["hw"][pos],
            "pw": fields["pw"][pos],
            "dw": fields["dw"][pos],
        }
        if has_parts:
            for k in (1, 2, 3):
                cols[f"h{k}"] = fields[f"h{k}"][pos]
                cols[f"p{k}"] = fields[f"p{k}"][pos]
                cols[f"d{k}"] = fields[f"d{k}"][pos]
        else:
            cols["h1"] = fields["hs"][pos]
            cols["p1"] = fields["tp"][pos]
            cols["d1"] = fields["dp"][pos]
            cols["h2"] = fields["hw"][pos]
            cols["p2"] = fields["pw"][pos]
            cols["d2"] = fields["dw"][pos]

        values = np.full((len(spot_ids), len(SPOT_FIELDS)), np.nan, dtype=np.float32)
        for j, fname in enumerate(SPOT_FIELDS):
            grid = cols.get(fname)
            if grid is not None:
                values[:, j] = np.where(found, grid.ravel()[take], np.nan)
        samples_by_pos[pos] = {
            "values": values,
            "cells": cells,
            "km": km,
            "cell_lat": cell_lat,
            "cell_lon": cell_lon,
        }

    meta = write_spot_forecasts(str(out_dir), spot_ids, hours, samples_by_pos, run_id)
    meta["max_distance_km"] = SFNO_SPOT_MAX_DISTANCE_KM
    return meta


def export_sfno_products(
    fields: dict[str, np.ndarray],
    ocean_mask: np.ndarray,
    lat: np.ndarray,
    lon: np.ndarray,
    hours: list[int],
    cycle: datetime,
    out_dir: str | Path,
    spots_path: str | Path | None = None,
) -> Path:
    """Write complete OpenSwells forecast products for an SFNO rollout."""
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    run_id = f"{cycle:%Y%m%d_%HZ}"

    bounds: dict[str, float] | None = None
    for idx, hour in enumerate(hours):
        bounds = render_sfno_heatmap_webp(
            fields["hs"][idx], lat, lon, out_dir / f"heatmap_{hour:03d}.webp"
        )

    bundles = _write_sfno_bundles(fields, hours, lat, lon, out_dir, run_id)

    spot_meta = None
    if spots_path and Path(spots_path).is_file():
        spot_meta = _write_sfno_spot_forecasts(
            fields, ocean_mask, lat, lon, hours, spots_path, out_dir, run_id
        )

    pruned = prune_bundles(str(out_dir), run_id)
    if pruned:
        logger.info("Pruned older SFNO bundles: %s", ", ".join(pruned))

    metadata: dict = {
        "model": MODEL_ID,
        "model_name": MODEL_NAME,
        "date": f"{cycle:%Y%m%d}",
        "hour": f"{cycle:%H}",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "forecast_start": run_id,
        "hours_processed": len(hours),
        "hours_failed": 0,
        "hours": [int(h) for h in hours],
        "bundles": bundles,
        "heatmap_bounds": bounds,
        "tide_stations": False,
    }
    if spot_meta is not None:
        metadata["spot_forecasts"] = spot_meta

    tmp_meta = out_dir / ".metadata.json.tmp"
    tmp_meta.write_text(json.dumps(metadata, indent=2), encoding="utf-8")
    os.replace(tmp_meta, out_dir / "metadata.json")
    return out_dir


def run_sfno_for_cycle(
    session: requests.Session,
    date_str: str,
    run_hour: str,
    files_dir: str | Path,
    *,
    model_dir: str | Path | None = None,
    spots_path: str | Path | None = None,
    max_lead_hours: int = DEFAULT_MAX_LEAD_HOURS,
    device: str = "cpu",
) -> Path | None:
    """Fetch GFS-Wave 0p25 inputs, roll out SFNO, and export to `<files_dir>/models/sfno/`."""
    resolved = resolve_sfno_dir(str(model_dir) if model_dir is not None else os.environ.get("SFNO_MODEL_DIR"))
    if resolved is None:
        logger.info("SFNO model weights not found; skipping SFNO forecast generation")
        return None

    try:
        import torch
    except ImportError:
        logger.warning(
            "SFNO model directory present at %s but torch/torch-harmonics not installed "
            "(run `uv sync --extra sfno`); skipping SFNO",
            resolved,
        )
        return None

    cycle = datetime.strptime(f"{date_str}{run_hour}", "%Y%m%d%H")
    prev_cycle = cycle - timedelta(hours=STEP_HOURS)
    hours = list(range(0, max_lead_hours + 1, STEP_HOURS))

    static_np = np.load(resolved / "static.npy")
    ocean_mask = np.load(resolved / "ocean_mask.npy").astype(bool)
    lat = np.load(resolved / "lat.npy")
    lon = np.load(resolved / "lon.npy")

    dev = torch.device(device)
    model = load_checkpoint(resolved / "best.pt", device=device)
    include_parts = model.cfg.out_chans >= 20
    init_keys = GFS_PARTITION_KEYS if include_parts else GFS_INTEGRATED_KEYS
    coarsen_factor = coarsen_factor_for_grid(model.cfg.nlat)
    res_deg = 180.0 / model.cfg.nlat

    logger.info(
        "Running SFNO (%.2f-deg, %d-ch, v3_head=%s, %s) for cycle %s_%sZ out to f%03d",
        res_deg,
        model.cfg.out_chans,
        model.cfg.coastal_head_v3,
        device,
        date_str,
        run_hour,
        max_lead_hours,
    )

    with tempfile.TemporaryDirectory(prefix="sfno_grib_") as tmp_dir:
        tmp = Path(tmp_dir)

        def _fetch_and_coarsen(cyc: datetime, hr: int, keys: tuple[str, ...]) -> dict[str, np.ndarray]:
            blob = fetch_grib_fields(session, cyc, hr, keys)
            gpath = tmp / f"{cyc:%Y%m%d%H}_f{hr:03d}.grib2"
            gpath.write_bytes(blob)
            raw = decode_gfs_0p25_grib(gpath)
            return coarsen_0p25_to_1deg(raw, factor=coarsen_factor)

        prev_1deg = _fetch_and_coarsen(prev_cycle, 0, init_keys)
        f000_1deg = _fetch_and_coarsen(cycle, 0, init_keys)

        forcing_steps = [encode_forcing(prev_1deg), encode_forcing(f000_1deg)]
        u10_seq = [f000_1deg["u10"]]
        v10_seq = [f000_1deg["v10"]]
        for hr in hours[1:]:
            step_wind = _fetch_and_coarsen(cycle, hr, GFS_WIND_ONLY_KEYS)
            forcing_steps.append(encode_forcing(step_wind))
            u10_seq.append(step_wind["u10"])
            v10_seq.append(step_wind["v10"])

    state_prev_np = encode_wave_state(
        prev_1deg,
        ocean_mask,
        land_fill_iters=8,
        include_partitions=include_parts,
        zero_missing_ocean=True,
    )
    state_curr_np = encode_wave_state(
        f000_1deg,
        ocean_mask,
        land_fill_iters=8,
        include_partitions=include_parts,
        zero_missing_ocean=True,
    )
    forcing_seq_np = np.stack(forcing_steps, axis=0)  # (N_hours + 1, 3, H, W)

    n_steps = len(hours) - 1
    with torch.no_grad():
        s_prev = torch.from_numpy(state_prev_np).unsqueeze(0).to(dev)
        s_curr = torch.from_numpy(state_curr_np).unsqueeze(0).to(dev)
        f_seq = torch.from_numpy(forcing_seq_np).unsqueeze(0).to(dev)
        static_t = torch.from_numpy(static_np).to(dev)
        ocean_t = torch.from_numpy(ocean_mask).to(dev)
        preds = model.rollout(s_prev, s_curr, f_seq, static_t, steps=n_steps, ocean_mask=ocean_t)
        preds_np = preds[0].float().cpu().numpy()

    full_encoded = np.concatenate([state_curr_np[None, ...], preds_np], axis=0)
    phys = decode_wave_state(full_encoded, ocean_mask=ocean_mask)
    phys["u10"] = np.stack(u10_seq, axis=0).astype(np.float32)
    phys["v10"] = np.stack(v10_seq, axis=0).astype(np.float32)

    out_dir = Path(files_dir) / "models" / MODEL_ID
    export_sfno_products(
        phys,
        ocean_mask,
        lat,
        lon,
        hours,
        cycle,
        out_dir,
        spots_path=spots_path,
    )
    logger.info("SFNO forecast exported to %s (%d hours)", out_dir, len(hours))
    return out_dir


def main() -> None:
    parser = argparse.ArgumentParser(description="Run OpenSwells SFNO operational wave forecast")
    parser.add_argument("--date", required=True, help="Cycle date YYYYMMDD")
    parser.add_argument("--hour", required=True, help="Cycle hour (00, 06, 12, 18)")
    parser.add_argument("--files-dir", default=os.environ.get("FILES_DIR") or pipeline_dir("work"))
    parser.add_argument("--model-dir", default=os.environ.get("SFNO_MODEL_DIR"))
    parser.add_argument(
        "--spots",
        default=os.environ.get("SPOTS_PATH")
        or str(Path(__file__).resolve().parent / "spots.json"),
    )
    parser.add_argument("--max-lead-hours", type=int, default=DEFAULT_MAX_LEAD_HOURS)
    parser.add_argument("--device", default=os.environ.get("SFNO_DEVICE", "cpu"))
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    with requests.Session() as session:
        out = run_sfno_for_cycle(
            session,
            args.date,
            args.hour,
            args.files_dir,
            model_dir=args.model_dir,
            spots_path=args.spots,
            max_lead_hours=args.max_lead_hours,
            device=args.device,
        )
        if out is None:
            raise SystemExit("SFNO run skipped: model weights or torch unavailable")


if __name__ == "__main__":
    main()
