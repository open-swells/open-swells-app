"""Resumable PyTorch training loop for SFNOWaveNet.

Designed for Colab and rented GPUs:
  - Automatic AMP (bf16 on Ampere/Hopper, fp16 on T4, fp32 on CPU).
  - Resumes cleanly from `latest.pt` if a Colab session disconnects.
  - Supports single-step pretraining (`rollout_steps=1`) and multi-step
    autoregressive fine-tuning (`rollout_steps=2..8`) starting from a
    pretrained checkpoint (`init_from`).
  - Logs throughput (samples/s, peak VRAM) and validation Hs RMSE every epoch.
"""

from __future__ import annotations

import json
import math
import time
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np
import torch
from torch.utils.data import DataLoader

from .dataset import make_rollout_dataset
from .features import NormStats, in_channels_for
from .model import SFNOConfig, SFNOWaveNet, make_lat_weights, wave_loss


@dataclass
class TrainConfig:
    packed_dir: str
    checkpoint_dir: str
    train_split: str = "train"
    val_split: str = "val"
    embed_dim: int = 128
    num_layers: int = 6
    lmax: int | None = None
    coastal_head_v3: bool = False
    rollout_steps: int = 1
    train_stride: int = 1
    val_rollout_steps: int = 4
    epochs: int = 20
    batch_size: int = 8
    grad_accum: int = 1
    lr: float = 5e-4
    min_lr: float = 1e-5
    weight_decay: float = 1e-4
    warmup_steps: int = 100
    grad_clip: float = 1.0
    coastal_weight: float = 2.5
    partition_loss_weight: float = 0.5
    hs_l1_weight: float = 0.0
    init_noise_std: float = 0.05
    wind_noise_std: float = 0.05
    wind_noise_growth: float = 0.0
    calm_dropout_prob: float = 0.0
    grad_checkpoint: bool = False
    block_checkpoint: bool = False
    num_workers: int = 2
    seed: int = 42
    init_from: str | None = None
    max_minutes: float | None = None
    device: str = "auto"

    def to_dict(self) -> dict:
        return asdict(self)


def _select_device(requested: str) -> torch.device:
    if requested != "auto":
        return torch.device(requested)
    if torch.cuda.is_available():
        return torch.device("cuda")
    return torch.device("cpu")


def _select_amp_dtype(device: torch.device) -> torch.dtype | None:
    if device.type != "cuda":
        return None
    # Use native bf16 on Ampere+ (A100/L4/H100); use native fp16 tensor cores on Turing (T4).
    major, _ = torch.cuda.get_device_capability(device)
    if major >= 8 and torch.cuda.is_bf16_supported():
        return torch.bfloat16
    return torch.float16


def _lr_for_step(step: int, total_steps: int, base_lr: float, min_lr: float, warmup: int) -> float:
    if warmup > 0 and step < warmup:
        return base_lr * float(step + 1) / float(warmup)
    if total_steps <= warmup:
        return base_lr
    progress = min(1.0, (step - warmup) / max(1, total_steps - warmup))
    return min_lr + 0.5 * (base_lr - min_lr) * (1.0 + math.cos(math.pi * progress))


@torch.no_grad()
def evaluate_split(
    model: SFNOWaveNet,
    loader: DataLoader,
    static: torch.Tensor,
    ocean_mask: torch.Tensor,
    coastal_mask: torch.Tensor,
    lat_weights: torch.Tensor,
    coastal_weight: float,
    device: torch.device,
    amp_dtype: torch.dtype | None,
    partition_loss_weight: float = 0.5,
    hs_l1_weight: float = 0.0,
) -> dict[str, float]:
    """Compute ocean-masked normalized loss plus global & coastal Hs RMSE (m)."""
    model.eval()
    total_loss = 0.0
    total_hs_sq = 0.0
    total_weight = 0.0
    coastal_hs_sq = 0.0
    coastal_w_total = 0.0
    n_batches = 0

    mask_f = ocean_mask.to(device=device, dtype=torch.float32)
    coast_f = (coastal_mask & ocean_mask).to(device=device, dtype=torch.float32)
    lat_w = lat_weights.to(device=device, dtype=torch.float32)
    spatial_w = (mask_f * lat_w.squeeze(0).squeeze(0)).unsqueeze(0).unsqueeze(0)  # (1, 1, H, W)
    coastal_w = (coast_f * lat_w.squeeze(0).squeeze(0)).unsqueeze(0).unsqueeze(0)
    w_sum_per_step = float(spatial_w.sum().item())
    cw_sum_per_step = float(coastal_w.sum().item())

    for state_prev, state_curr, forcing_seq, target_seq in loader:
        state_prev = state_prev.to(device, non_blocking=True)
        state_curr = state_curr.to(device, non_blocking=True)
        forcing_seq = forcing_seq.to(device, non_blocking=True)
        target_seq = target_seq.to(device, non_blocking=True)

        with torch.amp.autocast(
            device_type=device.type,
            dtype=amp_dtype,
            enabled=amp_dtype is not None,
        ):
            preds = model.rollout(
                state_prev, state_curr, forcing_seq, static, ocean_mask=ocean_mask
            )
            loss = wave_loss(
                preds,
                target_seq,
                ocean_mask,
                lat_weights,
                channel_scale=model.delta_std,
                coastal_mask=coastal_mask,
                coastal_weight=coastal_weight,
                partition_loss_weight=partition_loss_weight,
                hs_l1_weight=hs_l1_weight,
            )

        total_loss += float(loss.item())
        n_batches += 1

        # Physical Hs RMSE (channel 0) across all rollout steps on ocean & coastal cells.
        hs_err = (preds[:, :, 0].float().clamp(min=0.0) - target_seq[:, :, 0].float()) ** 2
        total_hs_sq += float((hs_err * spatial_w).sum().item())
        total_weight += w_sum_per_step * preds.shape[0] * preds.shape[1]
        coastal_hs_sq += float((hs_err * coastal_w).sum().item())
        coastal_w_total += cw_sum_per_step * preds.shape[0] * preds.shape[1]

    val_loss = total_loss / max(1, n_batches)
    hs_rmse = math.sqrt(total_hs_sq / max(1.0, total_weight))
    coastal_hs_rmse = (
        math.sqrt(coastal_hs_sq / coastal_w_total) if coastal_w_total > 0 else math.nan
    )
    return {
        "val_loss": val_loss,
        "val_hs_rmse_m": hs_rmse,
        "val_coastal_hs_rmse_m": coastal_hs_rmse,
    }


def save_checkpoint(
    path: Path,
    model: SFNOWaveNet,
    optimizer: torch.optim.Optimizer,
    epoch: int,
    global_step: int,
    best_val_loss: float,
    train_cfg: TrainConfig,
) -> None:
    tmp = path.with_suffix(".pt.tmp")
    torch.save(
        {
            "model_config": model.cfg.to_dict(),
            "model_state": model.state_dict(),
            "optimizer_state": optimizer.state_dict(),
            "epoch": epoch,
            "global_step": global_step,
            "best_val_loss": best_val_loss,
            "train_config": train_cfg.to_dict(),
        },
        tmp,
    )
    tmp.replace(path)


def load_model_from_checkpoint(
    path: str | Path,
    device: str | torch.device = "cpu",
) -> SFNOWaveNet:
    ckpt = torch.load(path, map_location=device, weights_only=True)
    cfg = SFNOConfig.from_dict(ckpt["model_config"])
    model = SFNOWaveNet(cfg)
    model.load_state_dict(ckpt["model_state"])
    return model.to(device)


def _apply_calm_gfs_dropout(state: torch.Tensor, prob: float) -> torch.Tensor:
    """Simulate GFS-Wave f000 calm-sea NaN->0 masking on weak wind-sea & partitions.

    In ERA5, hw/pw and secondary swell partitions h2/h3 are small nonzero values
    almost everywhere, whereas GFS-Wave leaves calm cells NaN (encoded as 0 at
    operational inference). Randomly zeroing weak cells in the initial state
    reduces the +0.2-0.3m positive bias seen in <1m nearshore seas.
    """
    if prob <= 0.0 or torch.rand((), device=state.device).item() >= prob:
        return state
    out = state.clone()
    # Zero weak wind-sea cells (hw < 0.30 m): channels 4..7 = (hw, pw, dw_sin, dw_cos).
    weak_ws = out[:, 4:5] < 0.30
    out[:, 4:8] = torch.where(weak_ws, torch.zeros_like(out[:, 4:8]), out[:, 4:8])
    if out.shape[1] >= 20:
        # Zero weak secondary & tertiary swell partitions (<0.25 m).
        for base in (12, 16):
            weak_p = out[:, base : base + 1] < 0.25
            out[:, base : base + 4] = torch.where(
                weak_p, torch.zeros_like(out[:, base : base + 4]), out[:, base : base + 4]
            )
    return out


def train(cfg: TrainConfig) -> dict[str, float]:
    """Run (or resume) SFNO training and return final metrics."""
    torch.manual_seed(cfg.seed)
    np.random.seed(cfg.seed)

    packed_dir = Path(cfg.packed_dir)
    ckpt_dir = Path(cfg.checkpoint_dir)
    ckpt_dir.mkdir(parents=True, exist_ok=True)

    device = _select_device(cfg.device)
    if device.type == "cuda":
        # Enable TF32 on Ampere/Hopper (L4/A100/H100) for 2-4x faster fp32 SHT/einsum.
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True
        torch.set_float32_matmul_precision("high")
    amp_dtype = _select_amp_dtype(device)
    use_scaler = amp_dtype == torch.float16

    static_np = np.load(packed_dir / "static.npy")
    ocean_mask_np = np.load(packed_dir / "ocean_mask.npy")
    coastal_path = packed_dir / "coastal_mask.npy"
    coastal_mask_np = (
        np.load(coastal_path) if coastal_path.exists() else ocean_mask_np.copy()
    )
    lat_np = np.load(packed_dir / "lat.npy")
    stats = NormStats.load(packed_dir / "norm_stats.json")

    nlat, nlon = ocean_mask_np.shape
    out_chans = int(stats.wave_mean.shape[0])
    static_chans = int(static_np.shape[0])
    model_cfg = SFNOConfig(
        nlat=nlat,
        nlon=nlon,
        in_chans=in_channels_for(out_chans, static_chans),
        out_chans=out_chans,
        static_chans=static_chans,
        embed_dim=cfg.embed_dim,
        num_layers=cfg.num_layers,
        lmax=cfg.lmax,
        coastal_head_v3=cfg.coastal_head_v3,
    )
    model = SFNOWaveNet(model_cfg, stats=stats).to(device)
    n_params = sum(p.numel() for p in model.parameters())

    train_ds = make_rollout_dataset(
        packed_dir,
        cfg.train_split,
        rollout_steps=cfg.rollout_steps,
        stride=max(1, cfg.train_stride),
    )
    val_ds = make_rollout_dataset(
        packed_dir,
        cfg.val_split,
        rollout_steps=cfg.val_rollout_steps,
        stride=max(1, cfg.val_rollout_steps),
    )

    pin = device.type == "cuda"
    train_loader = DataLoader(
        train_ds,
        batch_size=cfg.batch_size,
        shuffle=True,
        num_workers=cfg.num_workers,
        pin_memory=pin,
        drop_last=len(train_ds) >= cfg.batch_size,
    )
    val_loader = DataLoader(
        val_ds,
        batch_size=cfg.batch_size,
        shuffle=False,
        num_workers=cfg.num_workers,
        pin_memory=pin,
    )

    optimizer = torch.optim.AdamW(
        model.parameters(), lr=cfg.lr, weight_decay=cfg.weight_decay
    )
    scaler = torch.amp.GradScaler(device.type, enabled=use_scaler)

    start_epoch = 0
    global_step = 0
    best_val_loss = float("inf")

    latest_path = ckpt_dir / "latest.pt"
    if latest_path.exists():
        ckpt = torch.load(latest_path, map_location=device, weights_only=True)
        model.load_state_dict(ckpt["model_state"])
        optimizer.load_state_dict(ckpt["optimizer_state"])
        start_epoch = int(ckpt["epoch"]) + 1
        global_step = int(ckpt["global_step"])
        best_val_loss = float(ckpt["best_val_loss"])
        print(f"[resume] loaded {latest_path} (next epoch={start_epoch}, best_val={best_val_loss:.4f})")
    elif cfg.init_from:
        ckpt = torch.load(cfg.init_from, map_location=device, weights_only=True)
        model.load_state_dict(ckpt["model_state"])
        print(f"[init] loaded weights from {cfg.init_from}")

    static_t = torch.from_numpy(static_np).to(device)
    ocean_mask_t = torch.from_numpy(ocean_mask_np).to(device)
    coastal_mask_t = torch.from_numpy(coastal_mask_np).to(device)
    lat_weights_t = make_lat_weights(lat_np).to(device)

    grad_accum = max(1, int(cfg.grad_accum))
    steps_per_epoch = max(1, math.ceil(len(train_loader) / grad_accum))
    total_steps = max(1, cfg.epochs * steps_per_epoch)
    history_path = ckpt_dir / "history.jsonl"
    t0_run = time.monotonic()

    print(
        f"[sfno] device={device} amp={amp_dtype} grid={nlat}x{nlon} "
        f"static={static_chans}ch head={'v3' if cfg.coastal_head_v3 else 'v2'} "
        f"params={n_params / 1e6:.2f}M train_samples={len(train_ds)} "
        f"val_samples={len(val_ds)} rollout={cfg.rollout_steps} "
        f"batch={cfg.batch_size}x{grad_accum}"
    )

    last_metrics: dict[str, float] = {"best_val_loss": best_val_loss}
    for epoch in range(start_epoch, cfg.epochs):
        t0_ep = time.monotonic()
        model.train()
        running_loss = 0.0
        n_batches = 0
        n_samples = 0
        optimizer.zero_grad(set_to_none=True)

        for batch_idx, (state_prev, state_curr, forcing_seq, target_seq) in enumerate(train_loader):
            if batch_idx % grad_accum == 0:
                lr = _lr_for_step(global_step, total_steps, cfg.lr, cfg.min_lr, cfg.warmup_steps)
                for pg in optimizer.param_groups:
                    pg["lr"] = lr

            state_prev = state_prev.to(device, non_blocking=True)
            state_curr = state_curr.to(device, non_blocking=True)
            forcing_seq = forcing_seq.to(device, non_blocking=True)
            target_seq = target_seq.to(device, non_blocking=True)

            # Simulate GFS-Wave f000 calm-sea NaN->0 masking on weak wind-sea/partitions.
            if cfg.calm_dropout_prob > 0.0:
                state_prev = _apply_calm_gfs_dropout(state_prev, cfg.calm_dropout_prob)
                state_curr = _apply_calm_gfs_dropout(state_curr, cfg.calm_dropout_prob)

            # Light init-state & lead-growing wind-forcing noise makes SFNO robust to
            # GFS-Wave f000 analysis offsets and growing multi-day forecast wind errors.
            if cfg.init_noise_std > 0.0:
                w_scale = model.wave_std * cfg.init_noise_std
                state_prev = state_prev + torch.randn_like(state_prev) * w_scale
                state_curr = state_curr + torch.randn_like(state_curr) * w_scale
            if cfg.wind_noise_std > 0.0:
                f_scale = model.forcing_std.unsqueeze(1) * cfg.wind_noise_std
                if cfg.wind_noise_growth > 0.0 and forcing_seq.shape[1] > 2:
                    t_len = forcing_seq.shape[1]
                    lead_idx = torch.arange(t_len, device=device, dtype=forcing_seq.dtype)
                    lead_ramp = (1.0 + cfg.wind_noise_growth * (lead_idx - 1.0).clamp(min=0.0)).view(
                        1, t_len, 1, 1, 1
                    )
                    f_scale = f_scale * lead_ramp
                forcing_seq = forcing_seq + torch.randn_like(forcing_seq) * f_scale

            use_ckpt = cfg.grad_checkpoint or (cfg.rollout_steps >= 4 and device.type == "cuda")
            with torch.amp.autocast(
                device_type=device.type,
                dtype=amp_dtype,
                enabled=amp_dtype is not None,
            ):
                preds = model.rollout(
                    state_prev,
                    state_curr,
                    forcing_seq,
                    static_t,
                    ocean_mask=ocean_mask_t,
                    grad_checkpoint=use_ckpt,
                    block_checkpoint=cfg.block_checkpoint,
                )
                loss = wave_loss(
                    preds,
                    target_seq,
                    ocean_mask_t,
                    lat_weights_t,
                    channel_scale=model.delta_std,
                    coastal_mask=coastal_mask_t,
                    coastal_weight=cfg.coastal_weight,
                    partition_loss_weight=cfg.partition_loss_weight,
                    hs_l1_weight=cfg.hs_l1_weight,
                )
                scaled_loss = loss / float(grad_accum)

            if use_scaler:
                scaler.scale(scaled_loss).backward()
            else:
                scaled_loss.backward()

            is_step = ((batch_idx + 1) % grad_accum == 0) or ((batch_idx + 1) == len(train_loader))
            if is_step:
                if use_scaler:
                    scaler.unscale_(optimizer)
                    torch.nn.utils.clip_grad_norm_(model.parameters(), cfg.grad_clip)
                    scaler.step(optimizer)
                    scaler.update()
                else:
                    torch.nn.utils.clip_grad_norm_(model.parameters(), cfg.grad_clip)
                    optimizer.step()
                optimizer.zero_grad(set_to_none=True)
                global_step += 1

            running_loss += float(loss.item())
            n_batches += 1
            n_samples += state_prev.shape[0]

        ep_sec = time.monotonic() - t0_ep
        train_loss = running_loss / max(1, n_batches)
        val_metrics = evaluate_split(
            model,
            val_loader,
            static_t,
            ocean_mask_t,
            coastal_mask_t,
            lat_weights_t,
            cfg.coastal_weight,
            device,
            amp_dtype,
            partition_loss_weight=cfg.partition_loss_weight,
            hs_l1_weight=cfg.hs_l1_weight,
        )

        vram_gb = (
            torch.cuda.max_memory_allocated(device) / 1e9 if device.type == "cuda" else 0.0
        )
        record = {
            "epoch": epoch,
            "global_step": global_step,
            "train_loss": train_loss,
            **val_metrics,
            "lr": optimizer.param_groups[0]["lr"],
            "sec": round(ep_sec, 2),
            "samples_per_sec": round(n_samples / max(1e-6, ep_sec), 1),
            "peak_vram_gb": round(vram_gb, 2),
        }
        with history_path.open("a") as f:
            f.write(json.dumps(record) + "\n")

        if val_metrics["val_loss"] < best_val_loss:
            best_val_loss = val_metrics["val_loss"]
            save_checkpoint(
                ckpt_dir / "best.pt",
                model,
                optimizer,
                epoch,
                global_step,
                best_val_loss,
                cfg,
            )
        save_checkpoint(
            latest_path, model, optimizer, epoch, global_step, best_val_loss, cfg
        )

        print(
            f"epoch {epoch:03d}/{cfg.epochs - 1:03d} | "
            f"train={train_loss:.4f} val={val_metrics['val_loss']:.4f} "
            f"hs_rmse={val_metrics['val_hs_rmse_m']:.3f}m "
            f"coastal_hs={val_metrics['val_coastal_hs_rmse_m']:.3f}m | "
            f"{record['samples_per_sec']:.1f} samp/s ({ep_sec:.1f}s) "
            f"vram={vram_gb:.2f}GB"
        )
        last_metrics = {**record, "best_val_loss": best_val_loss}

        if cfg.max_minutes is not None:
            elapsed_min = (time.monotonic() - t0_run) / 60.0
            if elapsed_min >= cfg.max_minutes:
                print(f"[budget] reached max_minutes={cfg.max_minutes:.1f}, stopping cleanly.")
                break

    return last_metrics
