#!/usr/bin/env python3
"""Turnkey Google Colab runner for fetching ERA5, packing tensors, and training SFNO.

Designed to be driven via `google-colab-cli` (`colab run` or `colab exec`):

1. Data prep on a cheap CPU runtime (saves to Drive):
     colab new -s prep
     colab drivemount -s prep
     colab exec -s prep -f research/colab/train_sfno.py -- --mode prep \\
       --repo-url https://github.com/<you>/open-swells-app.git \\
       --train-range 2022-01:2023-12 --val-range 2024-01:2024-06 --test-range 2024-07:2024-12
     colab stop -s prep

2. Smoke test or full training on L4 / A100 GPU (stages packed .npy to /content/ SSD,
   checkpoints back to Drive after every epoch):
     colab new -s sfno --gpu L4
     colab drivemount -s sfno
     colab exec -s sfno -f research/colab/train_sfno.py -- --mode train \\
       --run-name sfno_1deg_v1 --epochs 20 --batch-size 8 --rollout-steps 1
     colab stop -s sfno

3. Rollout fine-tuning (4 steps = 24h) resuming from best 1-step checkpoint:
     colab exec -s sfno -f research/colab/train_sfno.py -- --mode train \\
       --run-name sfno_1deg_v1_r4 --rollout-steps 4 --batch-size 4 --lr 1e-4 \\
       --epochs 10 --init-from /content/drive/MyDrive/openswells/runs/sfno_1deg_v1/best.pt

4. Evaluate 7-day rollouts on test split:
     colab exec -s sfno -f research/colab/train_sfno.py -- --mode eval \\
       --run-name sfno_1deg_v1_r4
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
from pathlib import Path

DEFAULT_DRIVE_ROOT = "/content/drive/MyDrive/openswells"
DEFAULT_REPO_DIR = "/content/open-swells-app"
DEFAULT_LOCAL_PACKED = "/content/packed_era5"


def run(cmd: list[str], cwd: str | None = None, env: dict[str, str] | None = None) -> None:
    print("+", " ".join(cmd), flush=True)
    subprocess.run(cmd, cwd=cwd, env=env, check=True)


def ensure_repo_and_deps(repo_dir: Path, repo_url: str | None, branch: str | None) -> None:
    if not repo_dir.exists():
        if not repo_url:
            raise SystemExit(
                f"{repo_dir} does not exist. Pass --repo-url https://github.com/... "
                "or clone the repo into /content/open-swells-app first."
            )
        cmd = ["git", "clone", "--depth", "1"]
        if branch:
            cmd += ["--branch", branch]
        cmd += [repo_url, str(repo_dir)]
        run(cmd)
    else:
        print(f"[repo] using existing {repo_dir}", flush=True)

    # Colab already ships CUDA PyTorch; install pure-PyTorch torch-harmonics 0.7.x
    # (<0.8 avoids precompiled C++ ABI mismatches with Colab's PyTorch version).
    pip = [sys.executable, "-m", "pip", "install", "-q"]
    run([*pip, "torch-harmonics>=0.7,<0.8", "zarr", "gcsfs", "xarray", "dask", "pyarrow", "requests"])
    run([*pip, "--no-deps", "-e", str(repo_dir / "research")])


def stage_packed_to_local(drive_packed: Path, local_packed: Path, *, no_stage: bool = False) -> Path:
    """Copy packed .npy files from Drive FUSE to /content/ NVMe for fast GPU I/O.

    Checks available local SSD space first so large 0.5 deg / 0.25 deg datasets
    don't crash mid-copy with ENOSPC; falls back to Drive mmap when needed.
    """
    if not drive_packed.exists():
        raise SystemExit(f"Packed dataset not found at {drive_packed}. Run --mode prep first.")
    if no_stage:
        print(f"[stage] --no-stage set; reading directly from {drive_packed}", flush=True)
        return drive_packed

    local_packed.mkdir(parents=True, exist_ok=True)
    needed_bytes = 0
    files = sorted(drive_packed.iterdir())
    for src in files:
        if not src.is_file():
            continue
        dst = local_packed / src.name
        if dst.exists() and dst.stat().st_size == src.stat().st_size:
            continue
        needed_bytes += src.stat().st_size

    free_bytes = shutil.disk_usage(local_packed).free
    # Keep 5 GB headroom on /content for checkpoints and OS scratch.
    if needed_bytes > max(0, free_bytes - 5 * 1024**3):
        print(
            f"[stage] WARNING: need {needed_bytes / 1e9:.1f} GB on {local_packed} "
            f"but only {free_bytes / 1e9:.1f} GB free; reading directly from Drive ({drive_packed}).",
            flush=True,
        )
        return drive_packed

    for src in files:
        if not src.is_file():
            continue
        dst = local_packed / src.name
        if dst.exists() and dst.stat().st_size == src.stat().st_size:
            continue
        print(f"[stage] {src.name} ({src.stat().st_size / 1e6:.1f} MB) -> {dst}", flush=True)
        shutil.copy2(src, dst)
    return local_packed


def split_range(spec: str) -> tuple[str, str]:
    a, sep, b = spec.partition(":")
    if not sep:
        raise ValueError(f"Expected START:END month range (e.g. 2022-01:2023-12), got {spec!r}")
    return a, b


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="OpenSwells SFNO Google Colab runner")
    p.add_argument("--mode", required=True, choices=["prep", "prep-yearly", "train", "eval", "benchmark"])
    p.add_argument("--drive-root", default=DEFAULT_DRIVE_ROOT)
    p.add_argument("--repo-dir", default=DEFAULT_REPO_DIR)
    p.add_argument("--repo-url", default=None)
    p.add_argument("--branch", default=None)
    p.add_argument("--skip-install", action="store_true")
    p.add_argument("--v3", action="store_true",
                   help="enable SFNO v3 preset (20-ch partitions, 8-dir coastal sheltering, "
                        "200km coastal band, CoastalRefinementHeadV3, Hs L1, calm dropout, "
                        "lead-growing wind noise, and block checkpointing on <=0.5 deg)")

    # Prep options
    p.add_argument("--resolution", type=float, default=1.0)
    p.add_argument("--step", type=int, default=6)
    p.add_argument("--train-range", default="2022-01:2023-12")
    p.add_argument("--val-range", default="2024-01:2024-06")
    p.add_argument("--test-range", default="2024-07:2024-12")
    p.add_argument("--ndbc-years", default="")
    p.add_argument("--partitions", action="store_true",
                   help="v2/v3 multi-swell mode: fetch all 18 ERA5 vars and pack 20-ch partitions")
    p.add_argument("--directional-sheltering", action="store_true",
                   help="v3 nearshore static features: 8-compass open-water sheltering + shallow shelf")
    p.add_argument("--coastal-km", type=float, default=None,
                   help="physical nearshore loss-mask width in km (e.g. 200 for v3)")
    p.add_argument("--all-vars", action="store_true",
                   help="fetch all 18 ERA5 vars including swell partitions")
    p.add_argument("--batch-steps", type=int, default=8,
                   help="time steps per memory batch during fetch-era5 (default: 8)")
    p.add_argument("--fetch-workers", type=int, default=None,
                   help="parallel month-range workers in prep-yearly (default: 3 @ 1deg, 2 @ 0.5deg, 1 @ 0.25deg)")
    p.add_argument("--local-era5", action="store_true",
                   help="stage raw monthly zarrs on /content/ SSD during prep (avoids Drive FUSE)")
    p.add_argument("--no-stage", action="store_true",
                   help="read packed .npy directly from Drive without copying to /content/ SSD")

    # Train / Eval / Benchmark options
    p.add_argument("--run-name", default="sfno_1deg_v1")
    p.add_argument("--embed-dim", type=int, default=128)
    p.add_argument("--num-layers", type=int, default=6)
    p.add_argument("--lmax", type=int, default=None)
    p.add_argument("--coastal-head-v3", action="store_true",
                   help="use state- & wind-conditioned multi-scale CoastalRefinementHeadV3")
    p.add_argument("--rollout-steps", type=int, default=1)
    p.add_argument("--train-stride", type=int, default=1)
    p.add_argument("--val-rollout-steps", type=int, default=4)
    p.add_argument("--epochs", type=int, default=20)
    p.add_argument("--batch-size", type=int, default=8)
    p.add_argument("--grad-accum", type=int, default=1)
    p.add_argument("--lr", type=float, default=5e-4)
    p.add_argument("--coastal-weight", type=float, default=2.5)
    p.add_argument("--partition-loss-weight", type=float, default=0.5)
    p.add_argument("--hs-l1-weight", type=float, default=0.0)
    p.add_argument("--init-noise-std", type=float, default=0.05)
    p.add_argument("--wind-noise-std", type=float, default=0.05)
    p.add_argument("--wind-noise-growth", type=float, default=0.0)
    p.add_argument("--calm-dropout-prob", type=float, default=0.0)
    p.add_argument("--block-checkpoint", action="store_true")
    p.add_argument("--init-from", default=None)
    p.add_argument("--max-minutes", type=float, default=None)
    p.add_argument("--max-lead-hours", type=int, default=168)
    p.add_argument("--bench-cycles", default="2024-03-15T00,2024-04-01T00,2024-04-15T00,2024-05-01T00")
    args = p.parse_args(argv)

    if args.v3:
        args.partitions = True
        args.directional_sheltering = True
        if args.coastal_km is None:
            args.coastal_km = 200.0
        args.coastal_head_v3 = True
        if args.hs_l1_weight == 0.0:
            args.hs_l1_weight = 0.1
        if args.wind_noise_growth == 0.0:
            args.wind_noise_growth = 0.15
        if args.calm_dropout_prob == 0.0:
            args.calm_dropout_prob = 0.35
        if args.resolution <= 0.25 or (args.resolution <= 0.5 and args.rollout_steps >= 4):
            args.block_checkpoint = True

    drive_root = Path(args.drive_root)
    repo_dir = Path(args.repo_dir)
    if not args.skip_install:
        ensure_repo_and_deps(repo_dir, args.repo_url, args.branch)

    data_root = drive_root / "data"
    tag = f"{args.resolution:g}deg_{args.step}h"
    if args.directional_sheltering:
        packed_tag = f"{tag}_parts_v3" if args.partitions else f"{tag}_v3"
    else:
        packed_tag = f"{tag}_parts" if args.partitions else tag
    era5_root = Path("/content/era5_local") if args.local_era5 else data_root
    era5_dir = era5_root / "era5" / tag
    drive_packed = data_root / "packed" / packed_tag
    run_dir = drive_root / "runs" / args.run_name

    env = {**os.environ, "OPENSWELLS_DATA": str(era5_root)}

    if args.mode == "prep-yearly":
        # Resumable year-by-year prep: fetches 1 year in 3 parallel workers on
        # /content/era5_local, packs with full land_fill_iters=8, saves only the
        # 4 compact files for that year to Drive, and frees local raw zarrs.
        import json

        import numpy as np

        src_dir = str(repo_dir / "research" / "src")
        if src_dir not in sys.path:
            sys.path.insert(0, src_dir)
        from openswells_research.sfno.dataset import combine_yearly_stats

        train_s, train_e = split_range(args.train_range)
        val_s, val_e = split_range(args.val_range)
        test_s, test_e = split_range(args.test_range)
        y_train = list(range(int(train_s[:4]), int(train_e[:4]) + 1))
        y_val = list(range(int(val_s[:4]), int(val_e[:4]) + 1))
        y_test = list(range(int(test_s[:4]), int(test_e[:4]) + 1))
        all_years = sorted(set(y_train + y_val + y_test))

        local_era5_root = Path("/content/era5_local")
        local_era5_dir = local_era5_root / "era5" / tag
        local_packed = Path(DEFAULT_LOCAL_PACKED)
        local_packed.mkdir(parents=True, exist_ok=True)
        drive_packed.mkdir(parents=True, exist_ok=True)
        local_env = {**os.environ, "OPENSWELLS_DATA": str(local_era5_root)}

        # Ensure static.zarr exists before spawning parallel month workers.
        if not (local_era5_dir / "static.zarr").exists():
            run(
                [
                    "openswells-research", "fetch-era5",
                    "--start", f"{all_years[0]}-01", "--end", f"{all_years[0]}-01",
                    "--resolution", str(args.resolution), "--step", str(args.step),
                    "--batch-steps", str(args.batch_steps),
                ]
                + ([] if (args.all_vars or args.partitions) else ["--vars", "hs,tp,dp,hw,pw,dw,u10,v10,siconc"]),
                env=local_env,
            )

        for yr in all_years:
            done_flag = drive_packed / f"{yr}_stats.json"
            wave_done = drive_packed / f"{yr}_wave.npy"
            if done_flag.exists() and wave_done.exists():
                print(f"[prep-yearly] {yr} already in Drive, skipping.", flush=True)
                continue

            n_workers = args.fetch_workers
            if n_workers is None:
                n_workers = 3 if args.resolution >= 1.0 else (2 if args.resolution >= 0.5 else 1)
            n_workers = max(1, min(4, n_workers))
            print(f"[prep-yearly] === Fetching {yr} ({n_workers} parallel worker(s)) ===", flush=True)
            base_fetch = [
                "openswells-research", "fetch-era5",
                "--resolution", str(args.resolution), "--step", str(args.step),
                "--batch-steps", str(args.batch_steps),
            ]
            if not (args.all_vars or args.partitions):
                base_fetch += ["--vars", "hs,tp,dp,hw,pw,dw,u10,v10,siconc"]

            month_slices = {
                1: [(1, 12)],
                2: [(1, 6), (7, 12)],
                3: [(1, 4), (5, 8), (9, 12)],
                4: [(1, 3), (4, 6), (7, 9), (10, 12)],
            }[n_workers]
            procs = [
                subprocess.Popen(
                    [*base_fetch, "--start", f"{yr}-{m0:02d}", "--end", f"{yr}-{m1:02d}"],
                    env=local_env,
                )
                for m0, m1 in month_slices
            ]
            codes = [p.wait() for p in procs]
            if any(c != 0 for c in codes):
                raise SystemExit(f"fetch-era5 failed for {yr} with exit codes {codes}")

            pack_cmd = [
                "openswells-research", "pack-era5",
                "--start", f"{yr}-01", "--end", f"{yr}-12",
                "--split", str(yr),
                "--era5-dir", str(local_era5_dir),
                "--out-dir", str(local_packed),
                "--save-stats",
            ]
            if args.partitions:
                pack_cmd.append("--partitions")
            if args.directional_sheltering:
                pack_cmd.append("--directional-sheltering")
            if args.coastal_km is not None:
                pack_cmd += ["--coastal-km", str(args.coastal_km)]
            run(pack_cmd, env=local_env)

            # Copy static metadata + this year's 4 shard files to Drive immediately.
            to_copy = [
                "static.npy", "ocean_mask.npy", "coastal_mask.npy", "lat.npy", "lon.npy",
                f"{yr}_wave.npy", f"{yr}_forcing.npy", f"{yr}_times.npy", f"{yr}_stats.json",
            ]
            for fn in to_copy:
                src = local_packed / fn
                dst = drive_packed / fn
                if src.exists() and (fn.startswith(str(yr)) or not dst.exists()):
                    print(f"[save] {fn} ({src.stat().st_size / 1e6:.1f} MB) -> {dst}", flush=True)
                    shutil.copy2(src, dst)

            # Free raw monthly zarrs and local packed shard for this year.
            for m in range(1, 13):
                zdir = local_era5_dir / f"{yr}-{m:02d}.zarr"
                if zdir.exists():
                    shutil.rmtree(zdir)
            for fn in (f"{yr}_wave.npy", f"{yr}_forcing.npy", f"{yr}_times.npy"):
                p_local = local_packed / fn
                if p_local.exists():
                    p_local.unlink()

        # Combine per-year sufficient statistics over train years into exact norm_stats.json.
        static_arr = np.load(drive_packed / "static.npy")
        ocean_mask = np.load(drive_packed / "ocean_mask.npy")
        coastal_mask = np.load(drive_packed / "coastal_mask.npy")
        lat = np.load(drive_packed / "lat.npy")
        lon = np.load(drive_packed / "lon.npy")
        stats = combine_yearly_stats(drive_packed, y_train, static_arr)
        stats.save(drive_packed / "norm_stats.json")

        meta = {
            "grid": {"nlat": len(lat), "nlon": len(lon)},
            "step_hours": args.step,
            "ocean_cells": int(ocean_mask.sum()),
            "coastal_cells": int(coastal_mask.sum()),
            "static_chans": int(static_arr.shape[0]),
            "directional_sheltering": bool(args.directional_sheltering),
            "wave_chans": 20 if args.partitions else 8,
            "include_partitions": bool(args.partitions),
            "splits": {
                "train": {"shards": [str(y) for y in y_train]},
                "val": {"shards": [str(y) for y in y_val]},
                "test": {"shards": [str(y) for y in y_test]},
            },
        }
        if args.coastal_km is not None:
            meta["coastal_km"] = float(args.coastal_km)
        (drive_packed / "meta.json").write_text(json.dumps(meta, indent=2))
        print("PREP_YEARLY_COMPLETE", json.dumps(meta), flush=True)

    elif args.mode == "prep":
        train_s, train_e = split_range(args.train_range)
        val_s, val_e = split_range(args.val_range)
        test_s, test_e = split_range(args.test_range)

        # Fetch all needed ERA5 months directly from GCS (resumable, low-RAM batched).
        all_start = min(train_s, val_s, test_s)
        all_end = max(train_e, val_e, test_e)
        fetch_cmd = [
            "openswells-research", "fetch-era5",
            "--start", all_start, "--end", all_end,
            "--resolution", str(args.resolution), "--step", str(args.step),
            "--batch-steps", str(args.batch_steps),
        ]
        if not (args.all_vars or args.partitions):
            fetch_cmd += ["--vars", "hs,tp,dp,hw,pw,dw,u10,v10,siconc"]
        run(fetch_cmd, env=env)
        # Pack into fast memmap .npy files on local /content/ SSD first (avoiding
        # mmap writes over Drive FUSE), then copy finished files to Drive.
        local_packed = Path(DEFAULT_LOCAL_PACKED)
        for split, (s, e), fit in (
            ("train", (train_s, train_e), True),
            ("val", (val_s, val_e), False),
            ("test", (test_s, test_e), False),
        ):
            cmd = [
                "openswells-research", "pack-era5",
                "--start", s, "--end", e, "--split", split,
                "--era5-dir", str(era5_dir), "--out-dir", str(local_packed),
            ]
            if fit:
                cmd.append("--fit-stats")
            if args.partitions:
                cmd.append("--partitions")
            if args.directional_sheltering:
                cmd.append("--directional-sheltering")
            if args.coastal_km is not None:
                cmd += ["--coastal-km", str(args.coastal_km)]
            run(cmd, env=env)
        drive_packed.mkdir(parents=True, exist_ok=True)
        for src in sorted(local_packed.iterdir()):
            dst = drive_packed / src.name
            print(f"[save] {src.name} ({src.stat().st_size / 1e6:.1f} MB) -> {dst}", flush=True)
            shutil.copy2(src, dst)

        if args.ndbc_years:
            run(
                ["openswells-research", "fetch-ndbc", "--years", args.ndbc_years],
                env={**os.environ, "OPENSWELLS_DATA": str(data_root)},
            )

    elif args.mode == "train":
        local_packed = stage_packed_to_local(
            drive_packed, Path(DEFAULT_LOCAL_PACKED), no_stage=args.no_stage
        )
        cmd = [
            "openswells-research", "train-sfno",
            "--packed-dir", str(local_packed),
            "--checkpoint-dir", str(run_dir),
            "--embed-dim", str(args.embed_dim),
            "--num-layers", str(args.num_layers),
            "--rollout-steps", str(args.rollout_steps),
            "--train-stride", str(args.train_stride),
            "--val-rollout-steps", str(args.val_rollout_steps),
            "--epochs", str(args.epochs),
            "--batch-size", str(args.batch_size),
            "--grad-accum", str(args.grad_accum),
            "--lr", str(args.lr),
            "--coastal-weight", str(args.coastal_weight),
            "--partition-loss-weight", str(args.partition_loss_weight),
            "--hs-l1-weight", str(args.hs_l1_weight),
            "--init-noise-std", str(args.init_noise_std),
            "--wind-noise-std", str(args.wind_noise_std),
            "--wind-noise-growth", str(args.wind_noise_growth),
            "--calm-dropout-prob", str(args.calm_dropout_prob),
        ]
        if args.lmax is not None:
            cmd += ["--lmax", str(args.lmax)]
        if args.coastal_head_v3:
            cmd.append("--coastal-head-v3")
        if args.block_checkpoint:
            cmd.append("--block-checkpoint")
        if args.init_from:
            cmd += ["--init-from", args.init_from]
        if args.max_minutes is not None:
            cmd += ["--max-minutes", str(args.max_minutes)]
        run(cmd, env=env)

    elif args.mode == "eval":
        local_packed = stage_packed_to_local(
            drive_packed, Path(DEFAULT_LOCAL_PACKED), no_stage=args.no_stage
        )
        ckpt = run_dir / "best.pt"
        if not ckpt.exists():
            ckpt = run_dir / "latest.pt"
        report_path = run_dir / f"eval_test_{args.max_lead_hours}h.json"
        run(
            [
                "openswells-research", "eval-sfno",
                "--checkpoint", str(ckpt),
                "--packed-dir", str(local_packed),
                "--split", "test",
                "--max-lead-hours", str(args.max_lead_hours),
                "--out", str(report_path),
            ],
            env=env,
        )
        print(report_path.read_text(), flush=True)

    elif args.mode == "benchmark":
        ckpt = run_dir / "best.pt"
        if not ckpt.exists():
            ckpt = run_dir / "latest.pt"
        report_path = run_dir / f"benchmark_gfs_vs_sfno_{args.max_lead_hours}h.json"
        run(
            [
                "openswells-research", "benchmark-gfs",
                "--checkpoint", str(ckpt),
                "--static-dir", str(drive_packed),
                "--cycles", args.bench_cycles,
                "--max-lead-hours", str(args.max_lead_hours),
                "--device", "cuda",
                "--out", str(report_path),
            ],
            env=env,
        )
        print(report_path.read_text(), flush=True)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
