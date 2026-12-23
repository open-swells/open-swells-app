"""Standalone PyTorch SFNO inference model and feature encoding for the pipeline.

Rewritten from research/src/openswells_research/sfno/ so the deployed pipeline
never imports from research/. Pure-numpy feature helpers work without PyTorch;
PyTorch and torch-harmonics are imported lazily when loading a checkpoint.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np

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
PARTITION_CHANNELS: tuple[str, ...] = (
    "h1",
    "p1",
    "d1_sin",
    "d1_cos",
    "h2",
    "p2",
    "d2_sin",
    "d2_cos",
    "h3",
    "p3",
    "d3_sin",
    "d3_cos",
)
FORCING_CHANNELS: tuple[str, ...] = ("u10", "v10", "siconc")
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

IN_CHANNELS = 2 * len(WAVE_CHANNELS) + 3 * len(FORCING_CHANNELS) + len(STATIC_CHANNELS)
OUT_CHANNELS = len(WAVE_CHANNELS)
NUM_STATIC_CHANNELS = len(STATIC_CHANNELS)

_NONNEG_IDX_8 = (0, 1, 4, 5)
_NONNEG_IDX_20 = (0, 1, 4, 5, 8, 9, 12, 13, 16, 17)


@dataclass
class SFNOConfig:
    nlat: int = 180
    nlon: int = 360
    in_chans: int = IN_CHANNELS
    out_chans: int = OUT_CHANNELS
    static_chans: int = NUM_STATIC_CHANNELS
    embed_dim: int = 128
    num_layers: int = 6
    lmax: int | None = None
    mmax: int | None = None
    mlp_ratio: float = 2.0
    drop_rate: float = 0.0
    rollout_land_fill_iters: int = 2
    coastal_head_v3: bool = False

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict) -> SFNOConfig:
        valid = {k: v for k, v in d.items() if k in cls.__dataclass_fields__}
        return cls(**valid)


def smooth_land_fill(field: np.ndarray, ocean_mask: np.ndarray, iters: int = 8) -> np.ndarray:
    """Smoothly extend ocean values into land cells to suppress SHT ringing.

    field: (..., H, W) array; NaNs or land cells are diffused from ocean neighbors.
    ocean_mask: (H, W) bool array, True on ocean cells.
    """
    out = np.array(field, dtype=np.float32, copy=True)
    valid = np.broadcast_to(ocean_mask, out.shape) & np.isfinite(out)
    ocean_vals = np.where(valid, out, 0.0)
    counts = valid.sum(axis=(-2, -1), keepdims=True).clip(min=1)
    mean_val = ocean_vals.sum(axis=(-2, -1), keepdims=True) / counts
    out = np.where(valid, out, mean_val)

    buf = np.empty_like(out)
    for _ in range(iters):
        np.add(np.roll(out, -1, axis=-1), np.roll(out, 1, axis=-1), out=buf)
        buf[..., 1:, :] += out[..., :-1, :]
        buf[..., 0, :] += out[..., 0, :]
        buf[..., :-1, :] += out[..., 1:, :]
        buf[..., -1, :] += out[..., -1, :]
        buf *= 0.25
        np.copyto(out, buf, where=~valid)
    return out


def _encode_triplet(
    fields: dict[str, np.ndarray],
    h_name: str,
    p_name: str,
    d_name: str,
    ocean_mask: np.ndarray,
    *,
    zero_missing_ocean: bool = False,
) -> list[np.ndarray]:
    """Encode (height, period, dir_deg) into [h, p, h*sin(d), h*cos(d)]."""
    h = np.asarray(fields[h_name], dtype=np.float32)
    p = np.asarray(fields[p_name], dtype=np.float32)
    d_rad = np.deg2rad(np.asarray(fields[d_name], dtype=np.float32))

    h_clean = np.where(np.isfinite(h), np.clip(h, 0.0, None), np.nan)
    d_sin = h_clean * np.sin(d_rad)
    d_cos = h_clean * np.cos(d_rad)
    if zero_missing_ocean:
        oc = np.broadcast_to(ocean_mask, h_clean.shape)
        h_clean = np.where(oc & ~np.isfinite(h_clean), 0.0, h_clean)
        p = np.where(oc & ~np.isfinite(p), 0.0, p)
        d_sin = np.where(oc & ~np.isfinite(d_sin), 0.0, d_sin)
        d_cos = np.where(oc & ~np.isfinite(d_cos), 0.0, d_cos)
    return [h_clean, p, d_sin, d_cos]


def encode_wave_state(
    fields: dict[str, np.ndarray],
    ocean_mask: np.ndarray,
    land_fill_iters: int = 8,
    *,
    include_partitions: bool = False,
    zero_missing_ocean: bool = True,
) -> np.ndarray:
    """Encode one timestep of physical wave grids (H, W) into (8 or 20, H, W) float32."""
    chans = [
        *_encode_triplet(fields, "hs", "tp", "dp", ocean_mask, zero_missing_ocean=False),
        *_encode_triplet(
            fields, "hw", "pw", "dw", ocean_mask, zero_missing_ocean=zero_missing_ocean
        ),
    ]
    if include_partitions:
        for k in (1, 2, 3):
            chans.extend(
                _encode_triplet(
                    fields,
                    f"h{k}",
                    f"p{k}",
                    f"d{k}",
                    ocean_mask,
                    zero_missing_ocean=zero_missing_ocean,
                )
            )
    channels = np.stack(chans, axis=0)
    if land_fill_iters > 0:
        channels = smooth_land_fill(channels, ocean_mask, iters=land_fill_iters)
    else:
        channels = np.nan_to_num(channels, nan=0.0)
    return channels.astype(np.float32)


def decode_wave_state(
    arr: np.ndarray,
    ocean_mask: np.ndarray | None = None,
) -> dict[str, np.ndarray]:
    """Decode (..., 8 or 20, H, W) back into physical wave fields, NaN on land."""
    hs = np.clip(arr[..., 0, :, :], 0.0, None)
    tp = np.clip(arr[..., 1, :, :], 0.0, None)
    dp = np.rad2deg(np.arctan2(arr[..., 2, :, :], arr[..., 3, :, :])) % 360.0
    hw = np.clip(arr[..., 4, :, :], 0.0, None)
    pw = np.clip(arr[..., 5, :, :], 0.0, None)
    dw = np.rad2deg(np.arctan2(arr[..., 6, :, :], arr[..., 7, :, :])) % 360.0

    out: dict[str, np.ndarray] = {
        "hs": hs,
        "tp": tp,
        "dp": dp,
        "hw": hw,
        "pw": pw,
        "dw": dw,
    }
    if arr.shape[-3] >= 20:
        hs_p = np.stack(
            [np.clip(arr[..., 8 + 4 * k, :, :], 0.0, None) for k in range(3)], axis=-3
        )
        ps_p = np.stack(
            [np.clip(arr[..., 9 + 4 * k, :, :], 0.0, None) for k in range(3)], axis=-3
        )
        ds_p = np.stack(
            [
                np.rad2deg(
                    np.arctan2(arr[..., 10 + 4 * k, :, :], arr[..., 11 + 4 * k, :, :])
                )
                % 360.0
                for k in range(3)
            ],
            axis=-3,
        )
        order = np.argsort(-hs_p, axis=-3)
        hs_s = np.take_along_axis(hs_p, order, axis=-3)
        ps_s = np.take_along_axis(ps_p, order, axis=-3)
        ds_s = np.take_along_axis(ds_p, order, axis=-3)
        for k in range(3):
            out[f"h{k + 1}"] = hs_s[..., k, :, :]
            out[f"p{k + 1}"] = ps_s[..., k, :, :]
            out[f"d{k + 1}"] = ds_s[..., k, :, :]

    if ocean_mask is not None:
        mask = np.broadcast_to(ocean_mask, hs.shape)
        out = {k: np.where(mask, v, np.nan) for k, v in out.items()}
    return out


def encode_forcing(fields: dict[str, np.ndarray]) -> np.ndarray:
    """Encode one timestep of (u10, v10, optional siconc) into (3, H, W) float32."""
    u10 = np.nan_to_num(np.asarray(fields["u10"], dtype=np.float32), nan=0.0)
    v10 = np.nan_to_num(np.asarray(fields["v10"], dtype=np.float32), nan=0.0)
    if "siconc" in fields:
        siconc = np.nan_to_num(np.asarray(fields["siconc"], dtype=np.float32), nan=0.0)
    else:
        siconc = np.zeros_like(u10)
    return np.stack([u10, v10, np.clip(siconc, 0.0, 1.0)], axis=0)


def _build_sfno_module(cfg: SFNOConfig):
    """Instantiate SFNOWaveNet (requires optional torch + torch-harmonics extras)."""
    import torch
    import torch.nn.functional as F
    from torch import nn
    from torch_harmonics import InverseRealSHT, RealSHT

    class PeriodicConv2d(nn.Module):
        def __init__(self, in_chans: int, out_chans: int, groups: int = 1, dilation: int = 1):
            super().__init__()
            self.dilation = dilation
            self.conv = nn.Conv2d(
                in_chans, out_chans, kernel_size=3, padding=0, groups=groups, dilation=dilation
            )

        def forward(self, x: torch.Tensor) -> torch.Tensor:
            p = self.dilation
            x = F.pad(x, (p, p, 0, 0), mode="circular")
            x = F.pad(x, (0, 0, p, p), mode="replicate")
            return self.conv(x)

    def smooth_land_fill_torch(
        x: torch.Tensor, ocean_mask: torch.Tensor, iters: int = 2
    ) -> torch.Tensor:
        if iters <= 0:
            return x
        mask = ocean_mask.view(1, 1, *ocean_mask.shape)
        out = x
        for _ in range(iters):
            east = torch.roll(out, shifts=-1, dims=-1)
            west = torch.roll(out, shifts=1, dims=-1)
            north = torch.cat([out[..., :1, :], out[..., :-1, :]], dim=-2)
            south = torch.cat([out[..., 1:, :], out[..., -1:, :]], dim=-2)
            blurred = 0.25 * (east + west + north + south)
            out = torch.where(mask, out, blurred)
        return out

    class SphericalSpectralConv(nn.Module):
        def __init__(self, channels: int, sht: RealSHT, isht: InverseRealSHT):
            super().__init__()
            self.sht = sht
            self.isht = isht
            lmax = sht.lmax
            scale = (1.0 / channels) ** 0.5
            self.weight_real = nn.Parameter(scale * torch.randn(channels, channels, lmax))
            self.weight_imag = nn.Parameter(scale * torch.randn(channels, channels, lmax))

        def forward(self, x: torch.Tensor) -> torch.Tensor:
            orig_dtype = x.dtype
            with torch.amp.autocast(device_type=x.device.type, enabled=False):
                x_fp32 = x.float()
                coeff = self.sht(x_fp32)
                w = torch.complex(self.weight_real, self.weight_imag)
                out_coeff = torch.einsum("bilm,oil->bolm", coeff, w)
                out = self.isht(out_coeff)
            return out.to(orig_dtype)

    class SFNOBlock(nn.Module):
        def __init__(
            self,
            embed_dim: int,
            sht: RealSHT,
            isht: InverseRealSHT,
            mlp_ratio: float = 2.0,
            drop_rate: float = 0.0,
        ):
            super().__init__()
            self.norm1 = nn.GroupNorm(8, embed_dim)
            self.spectral = SphericalSpectralConv(embed_dim, sht, isht)
            self.local = PeriodicConv2d(embed_dim, embed_dim, groups=embed_dim)
            self.local_proj = nn.Conv2d(embed_dim, embed_dim, kernel_size=1)

            self.norm2 = nn.GroupNorm(8, embed_dim)
            hidden = int(embed_dim * mlp_ratio)
            self.mlp = nn.Sequential(
                nn.Conv2d(embed_dim, hidden, kernel_size=1),
                nn.GELU(),
                nn.Dropout(drop_rate),
                nn.Conv2d(hidden, embed_dim, kernel_size=1),
                nn.Dropout(drop_rate),
            )

        def forward(self, x: torch.Tensor) -> torch.Tensor:
            h = self.norm1(x)
            x = x + self.spectral(h) + self.local_proj(self.local(h))
            x = x + self.mlp(self.norm2(x))
            return x

    class CoastalRefinementHead(nn.Module):
        def __init__(self, out_chans: int, static_chans: int, hidden: int = 32):
            super().__init__()
            self.in_proj = PeriodicConv2d(out_chans + static_chans, hidden)
            self.act = nn.GELU()
            self.dilated = PeriodicConv2d(hidden, hidden, dilation=2)
            self.out_proj = nn.Conv2d(hidden, out_chans, kernel_size=1)

        def forward(self, delta_n: torch.Tensor, static_n: torch.Tensor) -> torch.Tensor:
            h = self.act(self.in_proj(torch.cat([delta_n, static_n], dim=1)))
            h = h + self.act(self.dilated(h))
            return delta_n + self.out_proj(h)

    class CoastalRefinementHeadV3(nn.Module):
        def __init__(
            self,
            out_chans: int,
            static_chans: int,
            forcing_chans: int = 3,
            hidden: int = 64,
        ):
            super().__init__()
            in_c = 2 * out_chans + forcing_chans + static_chans
            groups = 8 if hidden % 8 == 0 else 4
            self.in_proj = PeriodicConv2d(in_c, hidden, dilation=1)
            self.norm1 = nn.GroupNorm(groups, hidden)
            self.d2 = PeriodicConv2d(hidden, hidden, dilation=2)
            self.norm2 = nn.GroupNorm(groups, hidden)
            self.d4 = PeriodicConv2d(hidden, hidden, dilation=4)
            self.norm3 = nn.GroupNorm(groups, hidden)
            self.act = nn.GELU()
            self.out_proj = nn.Conv2d(hidden, out_chans, kernel_size=1)

        def forward(
            self,
            delta_n: torch.Tensor,
            s_curr_n: torch.Tensor,
            f_next_n: torch.Tensor,
            static_n: torch.Tensor,
        ) -> torch.Tensor:
            x = torch.cat([delta_n, s_curr_n, f_next_n, static_n], dim=1)
            h = self.act(self.norm1(self.in_proj(x)))
            h = h + self.act(self.norm2(self.d2(h)))
            h = h + self.act(self.norm3(self.d4(h)))
            return delta_n + self.out_proj(h)

    class SFNOWaveNet(nn.Module):
        def __init__(self, config: SFNOConfig):
            super().__init__()
            self.cfg = config
            lmax = config.lmax or (config.nlat // 2)
            mmax = config.mmax or lmax
            self.sht = RealSHT(config.nlat, config.nlon, lmax=lmax, mmax=mmax, grid="equiangular")
            self.isht = InverseRealSHT(
                config.nlat, config.nlon, lmax=lmax, mmax=mmax, grid="equiangular"
            )

            self.encoder = nn.Sequential(
                nn.Conv2d(config.in_chans, config.embed_dim, kernel_size=1),
                nn.GELU(),
                nn.Conv2d(config.embed_dim, config.embed_dim, kernel_size=1),
            )
            self.blocks = nn.ModuleList(
                [
                    SFNOBlock(
                        config.embed_dim,
                        self.sht,
                        self.isht,
                        mlp_ratio=config.mlp_ratio,
                        drop_rate=config.drop_rate,
                    )
                    for _ in range(config.num_layers)
                ]
            )
            self.norm_out = nn.GroupNorm(8, config.embed_dim)
            self.decoder = nn.Sequential(
                nn.Conv2d(config.embed_dim, config.embed_dim, kernel_size=1),
                nn.GELU(),
                nn.Conv2d(config.embed_dim, config.out_chans, kernel_size=1),
            )
            head_hidden = min(64, max(16, config.embed_dim // 2))
            if config.coastal_head_v3:
                self.coastal_head: nn.Module = CoastalRefinementHeadV3(
                    config.out_chans,
                    config.static_chans,
                    forcing_chans=3,
                    hidden=head_hidden,
                )
            else:
                self.coastal_head = CoastalRefinementHead(
                    config.out_chans,
                    config.static_chans,
                    hidden=head_hidden,
                )

            self.register_buffer("wave_mean", torch.zeros(1, config.out_chans, 1, 1))
            self.register_buffer("wave_std", torch.ones(1, config.out_chans, 1, 1))
            self.register_buffer("delta_std", torch.ones(1, config.out_chans, 1, 1))
            self.register_buffer("forcing_mean", torch.zeros(1, 3, 1, 1))
            self.register_buffer("forcing_std", torch.ones(1, 3, 1, 1))
            self.register_buffer("static_mean", torch.zeros(1, config.static_chans, 1, 1))
            self.register_buffer("static_std", torch.ones(1, config.static_chans, 1, 1))

        @staticmethod
        def _enforce_physical_bounds(state: torch.Tensor) -> torch.Tensor:
            idxs = _NONNEG_IDX_20 if state.shape[1] >= 20 else _NONNEG_IDX_8
            chans = list(state.unbind(dim=1))
            for idx in idxs:
                chans[idx] = chans[idx].clamp(min=0.0)
            return torch.stack(chans, dim=1)

        def step(
            self,
            state_prev: torch.Tensor,
            state_curr: torch.Tensor,
            forcing_prev: torch.Tensor,
            forcing_curr: torch.Tensor,
            forcing_next: torch.Tensor,
            static: torch.Tensor,
            ocean_mask: torch.Tensor | None = None,
        ) -> torch.Tensor:
            b = state_curr.shape[0]
            if static.ndim == 3:
                static = static.unsqueeze(0).expand(b, -1, -1, -1)

            s_prev_n = (state_prev - self.wave_mean) / self.wave_std
            s_curr_n = (state_curr - self.wave_mean) / self.wave_std
            f_prev_n = (forcing_prev - self.forcing_mean) / self.forcing_std
            f_curr_n = (forcing_curr - self.forcing_mean) / self.forcing_std
            f_next_n = (forcing_next - self.forcing_mean) / self.forcing_std
            st_n = (static - self.static_mean) / self.static_std

            x = torch.cat([s_prev_n, s_curr_n, f_prev_n, f_curr_n, f_next_n, st_n], dim=1)
            h = self.encoder(x)
            for blk in self.blocks:
                h = blk(h)
            delta_n = self.decoder(self.norm_out(h))
            if self.cfg.coastal_head_v3:
                delta_n = self.coastal_head(delta_n, s_curr_n, f_next_n, st_n)
            else:
                delta_n = self.coastal_head(delta_n, st_n)
            next_state = self._enforce_physical_bounds(state_curr + delta_n * self.delta_std)
            if ocean_mask is not None and self.cfg.rollout_land_fill_iters > 0:
                next_state = smooth_land_fill_torch(
                    next_state, ocean_mask, iters=self.cfg.rollout_land_fill_iters
                )
            return next_state

        def rollout(
            self,
            state_prev: torch.Tensor,
            state_curr: torch.Tensor,
            forcing_seq: torch.Tensor,
            static: torch.Tensor,
            steps: int | None = None,
            ocean_mask: torch.Tensor | None = None,
        ) -> torch.Tensor:
            n_steps = steps if steps is not None else forcing_seq.shape[1] - 2
            preds = []
            s_prev, s_curr = state_prev, state_curr
            for k in range(n_steps):
                s_next = self.step(
                    s_prev,
                    s_curr,
                    forcing_seq[:, k],
                    forcing_seq[:, k + 1],
                    forcing_seq[:, k + 2],
                    static,
                    ocean_mask=ocean_mask,
                )
                preds.append(s_next)
                s_prev, s_curr = s_curr, s_next
            return torch.stack(preds, dim=1)

    return SFNOWaveNet(cfg)


def load_config(path: str | Path) -> SFNOConfig:
    """Read only a checkpoint's model configuration."""
    import torch

    ckpt = torch.load(path, map_location="cpu", weights_only=True, mmap=True)
    return SFNOConfig.from_dict(ckpt["model_config"])


def load_checkpoint(path: str | Path, device: str = "cpu"):
    """Load a trained SFNOWaveNet checkpoint in eval mode."""
    import torch

    dev = torch.device(device)
    # Mapped, so the optimizer state (2/3 of the file) is never read.
    ckpt = torch.load(path, map_location="cpu", weights_only=True, mmap=True)
    cfg = SFNOConfig.from_dict(ckpt["model_config"])
    model = _build_sfno_module(cfg)
    model.load_state_dict(ckpt["model_state"])
    model.to(dev)
    model.eval()
    return model
