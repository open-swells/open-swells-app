"""Feature encoding, smooth land extension, coastal context, and normalization.

Approach 3 in docs/approaches.md starts with integrated wave targets (option a):
hs, tp, dp, hw, pw, dw. Circular directions (dp, dw) are encoded as height-
weighted sin/cos pairs so calm cells with noisy directions don't dominate loss.

Nearshore additions:
  - Static coastal geometry derived from lsm & bathymetry: log distance to
    coast (periodic in longitude), local open-water fraction (sheltering), and
    bathymetry gradients (shelf slope for shoaling/refraction).
  - Coastal mask (`coastal_mask`) identifying nearshore/shelf ocean cells for
    coastal-weighted loss and dedicated nearshore validation metrics.

SFNO operates on the full global lat/lon grid, so sharp coastline NaN->0 steps
cause spherical harmonic ringing. smooth_land_fill iteratively diffuses ocean
values across land cells (periodic in longitude) while leaving ocean cells
exact; the training loss is strictly masked back to ocean cells.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import xarray as xr
from scipy.ndimage import distance_transform_edt, uniform_filter

# Integrated wave state channels (8 total).
WAVE_CHANNELS: tuple[str, ...] = (
    "hs",
    "tp",
    "dp_sin",
    "dp_cos",
    "hw",
    "pw",
    "dw_sin",
    "dw_cos",
)
# Per-timestep atmospheric/ice forcing channels (3 total).
FORCING_CHANNELS: tuple[str, ...] = ("u10", "v10", "siconc")
# Static geographic, coastal, and bathymetric channels (8 total).
STATIC_CHANNELS: tuple[str, ...] = (
    "lsm",
    "log_depth",
    "dist_to_coast",
    "open_water_frac",
    "grad_depth_lon",
    "grad_depth_lat",
    "cos_lat",
    "sin_lat",
)

# Inputs per autoregressive step: state[t-1], state[t], forcing[t-1, t, t+1], static.
IN_CHANNELS = 2 * len(WAVE_CHANNELS) + 3 * len(FORCING_CHANNELS) + len(STATIC_CHANNELS)
OUT_CHANNELS = len(WAVE_CHANNELS)
NUM_STATIC_CHANNELS = len(STATIC_CHANNELS)


def smooth_land_fill(field: np.ndarray, ocean_mask: np.ndarray, iters: int = 8) -> np.ndarray:
    """Smoothly extend ocean values into land cells to reduce SFNO Gibbs ringing.

    field: (..., H, W) array; NaNs or land cells are filled.
    ocean_mask: (H, W) bool array, True on ocean cells.
    """
    out = np.array(field, dtype=np.float32, copy=True)
    valid = np.broadcast_to(ocean_mask, out.shape) & np.isfinite(out)
    # Initialize missing/land cells to the ocean mean per leading slice.
    ocean_vals = np.where(valid, out, 0.0)
    counts = valid.sum(axis=(-2, -1), keepdims=True).clip(min=1)
    mean_val = ocean_vals.sum(axis=(-2, -1), keepdims=True) / counts
    out = np.where(valid, out, mean_val)

    for _ in range(iters):
        # 4-neighbor average: periodic in longitude (axis -1), clamped at poles (axis -2).
        east = np.roll(out, -1, axis=-1)
        west = np.roll(out, 1, axis=-1)
        north = np.concatenate([out[..., :1, :], out[..., :-1, :]], axis=-2)
        south = np.concatenate([out[..., 1:, :], out[..., -1:, :]], axis=-2)
        blurred = 0.25 * (east + west + north + south)
        out = np.where(valid, out, blurred)
    return out


def compute_coastal_features(
    ocean_mask: np.ndarray,
    log_depth: np.ndarray,
    coastal_cells: float = 3.0,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Derive nearshore static features and coastal mask from ocean_mask & log_depth.

    Returns:
      - dist_to_coast: (H, W) float32, log1p(distance in grid cells to nearest land)
      - open_water_frac: (H, W) float32, local 5x5 ocean fraction (periodic in lon)
      - grad_depth_lon: (H, W) float32, central-difference zonal bathymetry slope
      - grad_depth_lat: (H, W) float32, central-difference meridional bathymetry slope
      - coastal_mask: (H, W) bool, ocean cells within `coastal_cells` of land
    """
    h, w = ocean_mask.shape
    # Tile 3x in longitude so distance_transform_edt is periodic across 0/360 deg.
    if np.all(ocean_mask):
        dist_cells = np.full((h, w), float(max(h, w)), dtype=np.float32)
    else:
        tiled = np.tile(ocean_mask, (1, 3))
        dist_tiled = distance_transform_edt(tiled)
        dist_cells = dist_tiled[:, w : 2 * w].astype(np.float32)

    dist_to_coast = np.log1p(dist_cells).astype(np.float32)

    # Local 5x5 open-water fraction (periodic in longitude, nearest at poles).
    open_water_frac = uniform_filter(
        ocean_mask.astype(np.float32),
        size=5,
        mode=("nearest", "wrap"),
    ).astype(np.float32)

    # Bathymetry gradients (central difference, periodic in lon, edge-clamped in lat).
    east = np.roll(log_depth, -1, axis=-1)
    west = np.roll(log_depth, 1, axis=-1)
    grad_depth_lon = (0.5 * (east - west)).astype(np.float32)

    north = np.concatenate([log_depth[:1, :], log_depth[:-1, :]], axis=0)
    south = np.concatenate([log_depth[1:, :], log_depth[-1:, :]], axis=0)
    grad_depth_lat = (0.5 * (south - north)).astype(np.float32)

    # Nearshore ocean cells: within `coastal_cells` grid cells of any land cell.
    coastal_mask = ocean_mask & (dist_cells <= coastal_cells)
    return dist_to_coast, open_water_frac, grad_depth_lon, grad_depth_lat, coastal_mask


def encode_wave_state(
    ds: xr.Dataset,
    ocean_mask: np.ndarray,
    land_fill_iters: int = 8,
) -> np.ndarray:
    """Encode an xarray Dataset (time, lat, lon) into (T, 8, H, W) float32."""
    hs = ds["hs"].values.astype(np.float32)
    tp = ds["tp"].values.astype(np.float32)
    dp_rad = np.deg2rad(ds["dp"].values.astype(np.float32))
    hw = ds["hw"].values.astype(np.float32)
    pw = ds["pw"].values.astype(np.float32)
    dw_rad = np.deg2rad(ds["dw"].values.astype(np.float32))

    # Height-weighted direction vectors avoid singularities when wave height ~ 0.
    hs_clean = np.where(np.isfinite(hs), np.clip(hs, 0.0, None), np.nan)
    hw_clean = np.where(np.isfinite(hw), np.clip(hw, 0.0, None), np.nan)
    channels = np.stack(
        [
            hs_clean,
            tp,
            hs_clean * np.sin(dp_rad),
            hs_clean * np.cos(dp_rad),
            hw_clean,
            pw,
            hw_clean * np.sin(dw_rad),
            hw_clean * np.cos(dw_rad),
        ],
        axis=1,
    )
    if land_fill_iters > 0:
        channels = smooth_land_fill(channels, ocean_mask, iters=land_fill_iters)
    else:
        channels = np.nan_to_num(channels, nan=0.0)
    return channels.astype(np.float32)


def decode_wave_state(
    arr: np.ndarray,
    ocean_mask: np.ndarray | None = None,
) -> dict[str, np.ndarray]:
    """Decode (..., 8, H, W) back into physical wave fields, NaN on land."""
    hs = np.clip(arr[..., 0, :, :], 0.0, None)
    tp = np.clip(arr[..., 1, :, :], 0.0, None)
    dp = np.rad2deg(np.arctan2(arr[..., 2, :, :], arr[..., 3, :, :])) % 360.0
    hw = np.clip(arr[..., 4, :, :], 0.0, None)
    pw = np.clip(arr[..., 5, :, :], 0.0, None)
    dw = np.rad2deg(np.arctan2(arr[..., 6, :, :], arr[..., 7, :, :])) % 360.0

    out = {"hs": hs, "tp": tp, "dp": dp, "hw": hw, "pw": pw, "dw": dw}
    if ocean_mask is not None:
        mask = np.broadcast_to(ocean_mask, hs.shape)
        out = {k: np.where(mask, v, np.nan) for k, v in out.items()}
    return out


def encode_forcing(ds: xr.Dataset) -> np.ndarray:
    """Encode (time, lat, lon) forcing into (T, 3, H, W) float32."""
    u10 = np.nan_to_num(ds["u10"].values.astype(np.float32), nan=0.0)
    v10 = np.nan_to_num(ds["v10"].values.astype(np.float32), nan=0.0)
    if "siconc" in ds:
        siconc = np.nan_to_num(ds["siconc"].values.astype(np.float32), nan=0.0)
    else:
        siconc = np.zeros_like(u10)
    return np.stack([u10, v10, np.clip(siconc, 0.0, 1.0)], axis=1)


def encode_static(
    static_ds: xr.Dataset,
    coastal_cells: float = 3.0,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Encode static.zarr into ((8, H, W) float32, ocean_mask bool, coastal_mask bool)."""
    lsm = np.nan_to_num(static_ds["lsm"].values.astype(np.float32), nan=1.0)
    depth_raw = static_ds["depth"].values.astype(np.float32)
    # Ocean cell: mostly water (lsm < 0.5) and valid bathymetry.
    ocean_mask = (lsm < 0.5) & np.isfinite(depth_raw) & (depth_raw > 0.0)
    log_depth = np.where(ocean_mask, np.log1p(np.clip(depth_raw, 0.0, None)), 0.0).astype(
        np.float32
    )
    dist_to_coast, open_water_frac, grad_lon, grad_lat, coastal_mask = compute_coastal_features(
        ocean_mask, log_depth, coastal_cells=coastal_cells
    )

    lat = static_ds["latitude"].values.astype(np.float32)
    lon = static_ds["longitude"].values.astype(np.float32)
    lat_rad = np.deg2rad(lat)[:, None] * np.ones((1, len(lon)), dtype=np.float32)
    static = np.stack(
        [
            lsm,
            log_depth,
            dist_to_coast,
            open_water_frac,
            grad_lon,
            grad_lat,
            np.cos(lat_rad),
            np.sin(lat_rad),
        ],
        axis=0,
    )
    return static.astype(np.float32), ocean_mask, coastal_mask


@dataclass
class NormStats:
    """Per-channel mean and std for wave state, 6h deltas, forcing, and static."""

    wave_mean: np.ndarray  # (8,)
    wave_std: np.ndarray  # (8,)
    delta_std: np.ndarray  # (8,)
    forcing_mean: np.ndarray  # (3,)
    forcing_std: np.ndarray  # (3,)
    static_mean: np.ndarray  # (8,)
    static_std: np.ndarray  # (8,)

    @classmethod
    def fit(
        cls,
        wave: np.ndarray,
        forcing: np.ndarray,
        static: np.ndarray,
        ocean_mask: np.ndarray,
    ) -> NormStats:
        """Compute normalization stats on the training split.

        wave: (T, 8, H, W), forcing: (T, 3, H, W), static: (8, H, W).
        """
        # Use ocean cells only for wave and delta statistics.
        w_ocean = wave[:, :, ocean_mask]  # (T, 8, N_ocean)
        wave_mean = w_ocean.mean(axis=(0, 2), dtype=np.float64).astype(np.float32)
        wave_std = w_ocean.std(axis=(0, 2), dtype=np.float64).astype(np.float32).clip(min=1e-4)

        deltas = wave[1:, :, ocean_mask] - wave[:-1, :, ocean_mask]
        delta_std = deltas.std(axis=(0, 2), dtype=np.float64).astype(np.float32).clip(min=1e-4)

        forcing_mean = forcing.mean(axis=(0, 2, 3), dtype=np.float64).astype(np.float32)
        forcing_std = (
            forcing.std(axis=(0, 2, 3), dtype=np.float64).astype(np.float32).clip(min=1e-4)
        )

        static_mean = static.mean(axis=(1, 2), dtype=np.float64).astype(np.float32)
        static_std = static.std(axis=(1, 2), dtype=np.float64).astype(np.float32).clip(min=1e-4)

        return cls(
            wave_mean=wave_mean,
            wave_std=wave_std,
            delta_std=delta_std,
            forcing_mean=forcing_mean,
            forcing_std=forcing_std,
            static_mean=static_mean,
            static_std=static_std,
        )

    def to_dict(self) -> dict[str, list[float]]:
        return {
            "wave_mean": self.wave_mean.tolist(),
            "wave_std": self.wave_std.tolist(),
            "delta_std": self.delta_std.tolist(),
            "forcing_mean": self.forcing_mean.tolist(),
            "forcing_std": self.forcing_std.tolist(),
            "static_mean": self.static_mean.tolist(),
            "static_std": self.static_std.tolist(),
        }

    @classmethod
    def from_dict(cls, d: dict[str, list[float]]) -> NormStats:
        return cls(**{k: np.asarray(v, dtype=np.float32) for k, v in d.items()})

    def save(self, path: str | Path) -> None:
        Path(path).write_text(json.dumps(self.to_dict(), indent=2))

    @classmethod
    def load(cls, path: str | Path) -> NormStats:
        return cls.from_dict(json.loads(Path(path).read_text()))
