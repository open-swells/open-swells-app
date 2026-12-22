"""PyTorch Spherical Fourier Neural Operator (SFNO) for global & nearshore ocean waves.

Uses torch-harmonics RealSHT / InverseRealSHT for global spherical spectral
convolutions (capturing basin-scale swell propagation in one step) paired with:
  - A periodic-longitude local convolution branch inside each SFNO block.
  - A CoastalRefinementHead conditioned on normalized coastal geometry
    (land-sea mask, bathymetry, distance to coast, open-water sheltering,
    and shelf slope) to suppress spherical-harmonic Gibbs ringing near coasts.
  - Physical non-negativity constraints (hs, tp, hw, pw >= 0) and differentiable
    land-cell smoothing between autoregressive rollout steps so land drift
    doesn't contaminate coastal ocean cells over multi-day forecasts.
  - Coastal-weighted, ocean-masked cos(lat)-weighted MSE loss so nearshore
    cells aren't drowned out by deep open ocean during training.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass

import numpy as np
import torch
import torch.nn.functional as F
from torch import nn
from torch.utils.checkpoint import checkpoint
from torch_harmonics import InverseRealSHT, RealSHT

from .features import IN_CHANNELS, NUM_STATIC_CHANNELS, OUT_CHANNELS, NormStats

# Indices of wave channels that must remain non-negative in physical space:
# integrated: hs (0), tp (1), hw (4), pw (5);
# partitions (when 20-ch): h1 (8), p1 (9), h2 (12), p2 (13), h3 (16), p3 (17).
_NONNEG_IDX_8 = (0, 1, 4, 5)
_NONNEG_IDX_20 = (0, 1, 4, 5, 8, 9, 12, 13, 16, 17)
# All 3! = 6 permutations of 3 swell partitions for exact GPU-vectorized Hungarian matching.
_PARTITION_PERMS = (
    (0, 1, 2),
    (0, 2, 1),
    (1, 0, 2),
    (1, 2, 0),
    (2, 0, 1),
    (2, 1, 0),
)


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


class PeriodicConv2d(nn.Module):
    """3x3 conv with periodic padding in longitude and replicate padding at poles."""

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
    x: torch.Tensor,
    ocean_mask: torch.Tensor,
    iters: int = 2,
) -> torch.Tensor:
    """Differentiable periodic-lon diffusion on land cells only (ocean cells exact).

    Prevents land cells from drifting during autoregressive rollouts and causing
    coastal Gibbs ringing when passed into the next step's RealSHT.
    """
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
    """Isotropic spherical harmonic convolution: RealSHT -> mode-wise mixing -> ISHT.

    Weights are indexed by spherical degree l (C_out, C_in, lmax), making the
    global spectral filter SO(3)-equivariant and compact in parameter count.
    SHT/ISHT always execute in float32 for numerical stability under AMP.
    """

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
            coeff = self.sht(x_fp32)  # (B, C, lmax, mmax) complex64
            w = torch.complex(self.weight_real, self.weight_imag)  # (C_out, C_in, lmax)
            out_coeff = torch.einsum("bilm,oil->bolm", coeff, w)
            out = self.isht(out_coeff)
        return out.to(orig_dtype)


class SFNOBlock(nn.Module):
    """Pre-norm SFNO block combining global spectral + local coastal conv + MLP."""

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
    """Local multi-scale spatial head conditioned on coastal static geometry.

    Operates directly on the decoded delta + normalized coastal static features
    (lsm, bathymetry, distance to coast, open-water fraction, shelf slope) to
    correct nearshore shoaling/shadowing and suppress spectral ringing.
    """

    def __init__(self, out_chans: int, static_chans: int, hidden: int = 32):
        super().__init__()
        self.in_proj = PeriodicConv2d(out_chans + static_chans, hidden)
        self.act = nn.GELU()
        self.dilated = PeriodicConv2d(hidden, hidden, dilation=2)
        self.out_proj = nn.Conv2d(hidden, out_chans, kernel_size=1)
        # Zero-init final projection so training starts cleanly from the SFNO backbone.
        nn.init.zeros_(self.out_proj.weight)
        nn.init.zeros_(self.out_proj.bias)

    def forward(self, delta_n: torch.Tensor, static_n: torch.Tensor) -> torch.Tensor:
        h = self.act(self.in_proj(torch.cat([delta_n, static_n], dim=1)))
        h = h + self.act(self.dilated(h))
        return delta_n + self.out_proj(h)


class CoastalRefinementHeadV3(nn.Module):
    """State- & forcing-conditioned multi-scale nearshore head (SFNO v3).

    Sees the backbone delta, current wave state (incoming swells), target-step
    wind/ice forcing, and full coastal static geometry (8-direction sheltering,
    bathymetry, shelf slope, shallow-shelf mask) across dilations 1, 2, and 4
    so it can model nearshore shoaling, land shadowing, and local wind-sea
    damping directly at the coast.
    """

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
        nn.init.zeros_(self.out_proj.weight)
        nn.init.zeros_(self.out_proj.bias)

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
    """Autoregressive 6h wave forecast model with nearshore refinement & norm buffers."""

    def __init__(self, cfg: SFNOConfig, stats: NormStats | None = None):
        super().__init__()
        self.cfg = cfg
        lmax = cfg.lmax or (cfg.nlat // 2)
        mmax = cfg.mmax or lmax
        self.sht = RealSHT(cfg.nlat, cfg.nlon, lmax=lmax, mmax=mmax, grid="equiangular")
        self.isht = InverseRealSHT(cfg.nlat, cfg.nlon, lmax=lmax, mmax=mmax, grid="equiangular")

        self.encoder = nn.Sequential(
            nn.Conv2d(cfg.in_chans, cfg.embed_dim, kernel_size=1),
            nn.GELU(),
            nn.Conv2d(cfg.embed_dim, cfg.embed_dim, kernel_size=1),
        )
        self.blocks = nn.ModuleList(
            [
                SFNOBlock(
                    cfg.embed_dim,
                    self.sht,
                    self.isht,
                    mlp_ratio=cfg.mlp_ratio,
                    drop_rate=cfg.drop_rate,
                )
                for _ in range(cfg.num_layers)
            ]
        )
        self.norm_out = nn.GroupNorm(8, cfg.embed_dim)
        self.decoder = nn.Sequential(
            nn.Conv2d(cfg.embed_dim, cfg.embed_dim, kernel_size=1),
            nn.GELU(),
            nn.Conv2d(cfg.embed_dim, cfg.out_chans, kernel_size=1),
        )
        head_hidden = min(64, max(16, cfg.embed_dim // 2))
        if cfg.coastal_head_v3:
            self.coastal_head: nn.Module = CoastalRefinementHeadV3(
                cfg.out_chans, cfg.static_chans, forcing_chans=3, hidden=head_hidden
            )
        else:
            self.coastal_head = CoastalRefinementHead(
                cfg.out_chans, cfg.static_chans, hidden=head_hidden
            )

        # Register normalization stats as buffers so checkpoints are self-contained.
        self.register_buffer("wave_mean", torch.zeros(1, cfg.out_chans, 1, 1))
        self.register_buffer("wave_std", torch.ones(1, cfg.out_chans, 1, 1))
        self.register_buffer("delta_std", torch.ones(1, cfg.out_chans, 1, 1))
        self.register_buffer("forcing_mean", torch.zeros(1, 3, 1, 1))
        self.register_buffer("forcing_std", torch.ones(1, 3, 1, 1))
        self.register_buffer("static_mean", torch.zeros(1, cfg.static_chans, 1, 1))
        self.register_buffer("static_std", torch.ones(1, cfg.static_chans, 1, 1))
        if stats is not None:
            self.set_norm_stats(stats)

    def set_norm_stats(self, stats: NormStats) -> None:
        self.wave_mean.copy_(torch.from_numpy(stats.wave_mean).view(1, -1, 1, 1))
        self.wave_std.copy_(torch.from_numpy(stats.wave_std).view(1, -1, 1, 1))
        self.delta_std.copy_(torch.from_numpy(stats.delta_std).view(1, -1, 1, 1))
        self.forcing_mean.copy_(torch.from_numpy(stats.forcing_mean).view(1, -1, 1, 1))
        self.forcing_std.copy_(torch.from_numpy(stats.forcing_std).view(1, -1, 1, 1))
        self.static_mean.copy_(torch.from_numpy(stats.static_mean).view(1, -1, 1, 1))
        self.static_std.copy_(torch.from_numpy(stats.static_std).view(1, -1, 1, 1))

    @staticmethod
    def _enforce_physical_bounds(state: torch.Tensor) -> torch.Tensor:
        """Clamp non-negative physical channels (heights and periods) to >= 0."""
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
        block_checkpoint: bool = False,
    ) -> torch.Tensor:
        """Predict next wave state (physical units) from two prior states and forcing."""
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
        use_blk_ckpt = block_checkpoint and self.training and torch.is_grad_enabled()
        for blk in self.blocks:
            if use_blk_ckpt:
                h = checkpoint(blk, h, use_reentrant=False)
            else:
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
        grad_checkpoint: bool = False,
        block_checkpoint: bool = False,
    ) -> torch.Tensor:
        """Autoregressively roll forward for `steps` 6h intervals.

        forcing_seq: (B, steps + 2, 3, H, W) covering t-1, t, t+1 .. t+steps.
        Returns: (B, steps, C, H, W) predicted wave states in physical units.
        """
        n_steps = steps if steps is not None else forcing_seq.shape[1] - 2
        preds = []
        s_prev, s_curr = state_prev, state_curr
        use_ckpt = grad_checkpoint and self.training and torch.is_grad_enabled()
        for k in range(n_steps):
            if use_ckpt:
                s_next = checkpoint(
                    self.step,
                    s_prev,
                    s_curr,
                    forcing_seq[:, k],
                    forcing_seq[:, k + 1],
                    forcing_seq[:, k + 2],
                    static,
                    ocean_mask,
                    block_checkpoint,
                    use_reentrant=False,
                )
            else:
                s_next = self.step(
                    s_prev,
                    s_curr,
                    forcing_seq[:, k],
                    forcing_seq[:, k + 1],
                    forcing_seq[:, k + 2],
                    static,
                    ocean_mask=ocean_mask,
                    block_checkpoint=block_checkpoint,
                )
            preds.append(s_next)
            s_prev, s_curr = s_curr, s_next
        return torch.stack(preds, dim=1)


def make_lat_weights(lat_deg: np.ndarray) -> torch.Tensor:
    """Normalized cos(lat) quadrature weights of shape (1, 1, H, 1)."""
    w = np.cos(np.deg2rad(lat_deg.astype(np.float64))).clip(min=0.0)
    w = w / w.mean()
    return torch.from_numpy(w.astype(np.float32)).view(1, 1, -1, 1)


def ocean_lat_weighted_mse(
    pred: torch.Tensor,
    target: torch.Tensor,
    ocean_mask: torch.Tensor,
    lat_weights: torch.Tensor,
    channel_scale: torch.Tensor | None = None,
    coastal_mask: torch.Tensor | None = None,
    coastal_weight: float = 1.0,
) -> torch.Tensor:
    """Ocean-masked, cos(lat)-weighted MSE with optional coastal upweighting.

    pred, target: (B, K, C, H, W) or (B, C, H, W).
    ocean_mask: (H, W) bool tensor.
    lat_weights: (1, 1, H, 1) float tensor.
    coastal_mask: optional (H, W) bool tensor; nearshore ocean cells receive
      `coastal_weight` relative to 1.0 for deep open ocean.
    """
    diff = pred - target
    if channel_scale is not None:
        scale = channel_scale.view(*([1] * (diff.ndim - 3)), -1, 1, 1)
        diff = diff / scale
    sq = diff * diff

    spatial = ocean_mask.to(dtype=sq.dtype)
    if coastal_mask is not None and coastal_weight != 1.0:
        spatial = torch.where(coastal_mask & ocean_mask, spatial * coastal_weight, spatial)
    mask = spatial.view(*([1] * (sq.ndim - 2)), *ocean_mask.shape)
    lat_w = lat_weights.to(dtype=sq.dtype).view(*([1] * (sq.ndim - 2)), ocean_mask.shape[0], 1)
    weights = mask * lat_w
    denom = weights.sum().clamp(min=1.0) * (sq.numel() / (sq.shape[-2] * sq.shape[-1]))
    return (sq * weights).sum() / denom


def partition_hungarian_mse(
    pred_parts: torch.Tensor,
    target_parts: torch.Tensor,
    ocean_mask: torch.Tensor,
    lat_weights: torch.Tensor,
    channel_scale: torch.Tensor | None = None,
    coastal_mask: torch.Tensor | None = None,
    coastal_weight: float = 1.0,
) -> torch.Tensor:
    """Exact permutation-invariant Hungarian MSE over 3 swell partitions (GPU-vectorized).

    pred_parts, target_parts: (..., 12, H, W) representing 3 partitions x 4 features
    ([h, p, h*sin(d), h*cos(d)]). Evaluates all 3! = 6 permutations per grid cell
    and takes the minimum cost, preventing label-swap penalties when swells cross.
    """
    lead_shape = pred_parts.shape[:-3]
    h, w = pred_parts.shape[-2], pred_parts.shape[-1]
    p = pred_parts.reshape(*lead_shape, 3, 4, h, w)
    t = target_parts.reshape(*lead_shape, 3, 4, h, w)
    if channel_scale is not None:
        sc = channel_scale.reshape(*([1] * len(lead_shape)), 3, 4, 1, 1)
    else:
        sc = None

    # Cost per permutation: mean over (3 partitions x 4 features) at each (..., H, W) cell.
    perm_costs = []
    for perm in _PARTITION_PERMS:
        t_perm = t[..., list(perm), :, :, :]
        diff = p - t_perm
        if sc is not None:
            diff = diff / sc
        perm_costs.append((diff * diff).mean(dim=(-4, -3)))  # (..., H, W)
    min_cost = torch.stack(perm_costs, dim=0).min(dim=0).values  # (..., H, W)

    spatial = ocean_mask.to(dtype=min_cost.dtype)
    if coastal_mask is not None and coastal_weight != 1.0:
        spatial = torch.where(coastal_mask & ocean_mask, spatial * coastal_weight, spatial)
    mask = spatial.view(*([1] * (min_cost.ndim - 2)), h, w)
    lat_w = lat_weights.to(dtype=min_cost.dtype).view(*([1] * (min_cost.ndim - 2)), h, 1)
    weights = mask * lat_w
    denom = weights.sum().clamp(min=1.0) * (min_cost.numel() / (h * w))
    return (min_cost * weights).sum() / denom


def wave_loss(
    pred: torch.Tensor,
    target: torch.Tensor,
    ocean_mask: torch.Tensor,
    lat_weights: torch.Tensor,
    channel_scale: torch.Tensor | None = None,
    coastal_mask: torch.Tensor | None = None,
    coastal_weight: float = 1.0,
    partition_loss_weight: float = 0.5,
    hs_l1_weight: float = 0.0,
) -> torch.Tensor:
    """Combined integrated + (when 20-ch) Hungarian multi-swell partition loss.

    When `hs_l1_weight > 0`, adds a coastal- & cos(lat)-weighted L1 term on
    normalized significant wave height (`hs`, channel 0) to reduce calm-sea
    positive bias and preserve sharp swell peaks.
    """
    n_ch = pred.shape[-3]
    if n_ch <= 8:
        total = ocean_lat_weighted_mse(
            pred,
            target,
            ocean_mask,
            lat_weights,
            channel_scale=channel_scale,
            coastal_mask=coastal_mask,
            coastal_weight=coastal_weight,
        )
    else:
        scale_int = channel_scale.reshape(-1)[:8] if channel_scale is not None else None
        scale_part = channel_scale.reshape(-1)[8:20] if channel_scale is not None else None
        loss_int = ocean_lat_weighted_mse(
            pred[..., :8, :, :],
            target[..., :8, :, :],
            ocean_mask,
            lat_weights,
            channel_scale=scale_int,
            coastal_mask=coastal_mask,
            coastal_weight=coastal_weight,
        )
        loss_part = partition_hungarian_mse(
            pred[..., 8:20, :, :],
            target[..., 8:20, :, :],
            ocean_mask,
            lat_weights,
            channel_scale=scale_part,
            coastal_mask=coastal_mask,
            coastal_weight=coastal_weight,
        )
        total = loss_int + partition_loss_weight * loss_part

    if hs_l1_weight > 0.0:
        hs_diff = (pred[..., 0, :, :] - target[..., 0, :, :]).abs()
        if channel_scale is not None:
            hs_diff = hs_diff / channel_scale.reshape(-1)[0]
        h, w = ocean_mask.shape
        spatial = ocean_mask.to(dtype=hs_diff.dtype)
        if coastal_mask is not None and coastal_weight != 1.0:
            spatial = torch.where(coastal_mask & ocean_mask, spatial * coastal_weight, spatial)
        mask = spatial.view(*([1] * (hs_diff.ndim - 2)), h, w)
        lat_w = lat_weights.to(dtype=hs_diff.dtype).view(*([1] * (hs_diff.ndim - 2)), h, 1)
        weights = mask * lat_w
        denom = weights.sum().clamp(min=1.0) * (hs_diff.numel() / (h * w))
        total = total + hs_l1_weight * ((hs_diff * weights).sum() / denom)
    return total
