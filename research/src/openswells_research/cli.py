"""openswells-research: check data sources and build local datasets.

    uv run openswells-research inventory
    uv run openswells-research fetch-era5 --start 2020-01 --end 2020-12 --resolution 1.0
    uv run openswells-research fetch-ndbc --years 2021-2025
    uv run openswells-research fetch-gfswave --cycle 2025-01-01T00 --hours 0-120:6

Everything lands under $OPENSWELLS_DATA (default research/data/), which is
git-ignored. Fetches skip files that already exist, so they can be resumed.
"""

import argparse
import os
import sys
from datetime import datetime
from pathlib import Path

DATA_DIR = Path(os.environ.get("OPENSWELLS_DATA", Path(__file__).resolve().parents[2] / "data"))


def _years(spec: str) -> list[int]:
    a, _, b = spec.partition("-")
    return list(range(int(a), int(b or a) + 1))


def _hours(spec: str) -> list[int]:
    """'0-120:6' -> 0, 6, ..., 120; '0,3,6' -> 0, 3, 6."""
    if "," in spec:
        return [int(h) for h in spec.split(",")]
    rng, _, step = spec.partition(":")
    a, _, b = rng.partition("-")
    return list(range(int(a), int(b or a) + 1, int(step or 1)))


def cmd_inventory(args) -> int:
    """Confirm every source is reachable and report what it covers."""
    import requests

    from .sources import era5, gfswave, ndbc
    from .spots import load_spots, nearest
    from .variables import VARIABLES

    ok = True
    spots = load_spots()
    print(f"spots: {len(spots)} from pipeline/spots.json")

    ds = era5.open_arco()
    first, last = era5.valid_range(ds)
    missing = [v.era5 for v in VARIABLES.values() if v.era5 and v.era5 not in ds]
    print(f"ERA5 (ARCO): final data {first} .. {last}, "
          f"ERA5T to {ds.attrs.get('valid_time_stop_era5t')}")
    if missing:
        ok = False
        print(f"  MISSING variables: {missing}")
    else:
        print(f"  all {sum(1 for v in VARIABLES.values() if v.era5)} catalog variables present")

    cycle = datetime(args.gfs_cycle.year, args.gfs_cycle.month, args.gfs_cycle.day)
    url = gfswave.grib_url(cycle, 24)
    r = requests.get(url + ".idx", timeout=30)
    if r.ok:
        keys = {e.key for e in gfswave.parse_idx(r.text)}
        absent = [v.gfswave for v in VARIABLES.values() if v.gfswave and v.gfswave not in keys]
        print(f"GFS-Wave: {cycle:%Y-%m-%d %HZ} f024 found; archive starts "
              f"{gfswave.FIRST_CYCLE:%Y-%m-%d}" + (f"; MISSING {absent}" if absent else ""))
        ok &= not absent
    else:
        ok = False
        print(f"GFS-Wave: {url}.idx -> HTTP {r.status_code}")

    stations = ndbc.fetch_stations()
    buoys = stations[(stations["type"] == "buoy") & stations["met"]]
    near = nearest(spots, buoys, max_km=args.buoy_km)
    print(f"NDBC: {len(buoys)} active met buoys; {near['target'].nunique()} lie within "
          f"{args.buoy_km:.0f} km of {len(near)} spots ({len(near) / len(spots):.0%})")
    return 0 if ok else 1


def cmd_fetch_era5(args) -> int:
    """Write one zarr per month so a long pull can be resumed and parallelized.

    Coarsens each month in small time batches so raw 0.25 deg chunks are freed
    immediately after coarsening, keeping peak RAM under ~1 GB on 12 GB Colab VMs.
    """
    import shutil

    import pandas as pd

    from .sources import era5
    from .variables import STATIC, WAVE_STATE, WIND_FORCING

    names = args.vars.split(",") if args.vars else [*WAVE_STATE, *WIND_FORCING, "siconc"]
    out_dir = DATA_DIR / "era5" / f"{args.resolution:g}deg_{args.step}h"
    out_dir.mkdir(parents=True, exist_ok=True)
    # Open lazily without dask chunk graphs (chunks={} allocates graphs for all
    # 273 vars x 1.3M hourly steps and OOMs on 12 GB Colab VMs).
    ds = era5.open_arco(chunks=None)

    static_path = out_dir / "static.zarr"
    if not static_path.exists():
        static = era5.select(ds, STATIC, "2020-01-01T00", "2020-01-01T00", 1, args.resolution)
        static = static.isel(time=0, drop=True).compute()
        if static.sizes["latitude"] == 721:
            static = static.isel(latitude=slice(0, 720))
        static.to_zarr(static_path, mode="w")
        print(f"wrote {static_path}", flush=True)

    batch_steps = max(1, args.batch_steps)
    for month in pd.period_range(args.start, args.end, freq="M"):
        path = out_dir / f"{month}.zarr"
        if path.exists():
            continue
        start, end = month.start_time, month.end_time
        # Slice raw 0.25 deg lazily BEFORE coarsening: with chunks=None, calling
        # era5.select(..., resolution=1.0) on a full month eagerly loads all
        # circular variables (~5+ GB) inside np.deg2rad before batching.
        raw_month = era5.select(
            ds, names, f"{start:%Y-%m-%dT%H}", f"{end:%Y-%m-%dT%H}", args.step, 0.25
        )
        n_steps = raw_month.sizes["time"]
        factor = round(args.resolution / 0.25)
        tmp = path.with_suffix(".partial")
        if tmp.exists():
            shutil.rmtree(tmp)
        for i in range(0, n_steps, batch_steps):
            chunk = raw_month.isel(time=slice(i, i + batch_steps)).compute()
            if factor > 1:
                chunk = era5.coarsen(chunk, factor)
            elif chunk.sizes["latitude"] == 721:
                chunk = chunk.isel(latitude=slice(0, 720))
            chunk = chunk.chunk({"time": 1, "latitude": -1, "longitude": -1})
            for da in chunk.variables.values():
                da.encoding = {}
            if i == 0:
                chunk.to_zarr(tmp, mode="w")
            else:
                chunk.to_zarr(tmp, append_dim="time")
        tmp.rename(path)
        print(f"wrote {path} ({n_steps} steps, {len(names)} vars)", flush=True)
    return 0


def cmd_fetch_ndbc(args) -> int:
    import requests

    from .sources import ndbc
    from .spots import load_spots, nearest

    session = requests.Session()
    if args.stations:
        ids = args.stations.split(",")
    else:
        stations = ndbc.fetch_stations(session)
        buoys = stations[(stations["type"] == "buoy") & stations["met"]]
        ids = sorted(nearest(load_spots(), buoys, max_km=args.buoy_km)["target"].unique())
    out_dir = DATA_DIR / "ndbc" / "stdmet"
    out_dir.mkdir(parents=True, exist_ok=True)
    for station in ids:
        for year in _years(args.years):
            path = out_dir / f"{station}_{year}.parquet"
            if path.exists():
                continue
            df = ndbc.fetch_stdmet(station, year, session)
            if df is None or df["WVHT"].notna().sum() == 0:
                continue  # no file, or a met-only buoy with no wave sensor
            df.to_parquet(path)
            print(f"wrote {path} ({df['WVHT'].notna().sum()} wave obs)")
    return 0


def cmd_fetch_gfswave(args) -> int:
    import requests

    from .sources import gfswave
    from .variables import WAVE_STATE, WIND_FORCING, gfswave_names

    keys = list(gfswave_names([*WAVE_STATE, *WIND_FORCING]))
    cycle = args.cycle
    if cycle < gfswave.FIRST_CYCLE:
        print(f"GFS-Wave archive starts {gfswave.FIRST_CYCLE:%Y-%m-%d}", file=sys.stderr)
        return 1
    out_dir = DATA_DIR / "gfswave" / f"{cycle:%Y%m%d%H}"
    out_dir.mkdir(parents=True, exist_ok=True)
    session = requests.Session()
    for hour in _hours(args.hours):
        path = out_dir / f"{args.grid}.f{hour:03d}.grib2"
        if path.exists():
            continue
        blob = gfswave.fetch_fields(gfswave.grib_url(cycle, hour, args.grid), keys, session)
        path.write_bytes(blob)
        print(f"wrote {path} ({len(blob) / 1e6:.1f} MB)")
    return 0


def cmd_pack_era5(args) -> int:
    from .sfno.dataset import pack_era5_split

    era5_dir = Path(args.era5_dir) if args.era5_dir else (
        DATA_DIR / "era5" / f"{args.resolution:g}deg_{args.step}h"
    )
    out_dir = Path(args.out_dir) if args.out_dir else (
        DATA_DIR / "packed" / f"{args.resolution:g}deg_{args.step}h"
    )
    pack_era5_split(
        era5_dir=era5_dir,
        out_dir=out_dir,
        start=args.start,
        end=args.end,
        split_name=args.split,
        land_fill_iters=args.land_fill_iters,
        fit_stats=args.fit_stats,
        save_sufficient_stats=args.save_stats,
        dtype=args.dtype,
        include_partitions=args.partitions,
        coastal_km=args.coastal_km,
        directional_sheltering=args.directional_sheltering,
    )
    print(f"packed {args.split} ({args.start}..{args.end}) -> {out_dir}")
    return 0


def cmd_train_sfno(args) -> int:
    from .sfno.train import TrainConfig, train

    cfg = TrainConfig(
        packed_dir=args.packed_dir,
        checkpoint_dir=args.checkpoint_dir,
        train_split=args.train_split,
        val_split=args.val_split,
        embed_dim=args.embed_dim,
        num_layers=args.num_layers,
        lmax=args.lmax,
        coastal_head_v3=args.coastal_head_v3,
        rollout_steps=args.rollout_steps,
        train_stride=args.train_stride,
        val_rollout_steps=args.val_rollout_steps,
        epochs=args.epochs,
        batch_size=args.batch_size,
        grad_accum=args.grad_accum,
        lr=args.lr,
        coastal_weight=args.coastal_weight,
        partition_loss_weight=args.partition_loss_weight,
        hs_l1_weight=args.hs_l1_weight,
        init_noise_std=args.init_noise_std,
        wind_noise_std=args.wind_noise_std,
        wind_noise_growth=args.wind_noise_growth,
        calm_dropout_prob=args.calm_dropout_prob,
        grad_checkpoint=args.grad_checkpoint,
        block_checkpoint=args.block_checkpoint,
        num_workers=args.num_workers,
        init_from=args.init_from,
        max_minutes=args.max_minutes,
        device=args.device,
    )
    train(cfg)
    return 0


def cmd_eval_sfno(args) -> int:
    import json

    from .eval import evaluate_sfno_rollout

    report = evaluate_sfno_rollout(
        checkpoint_path=args.checkpoint,
        packed_dir=args.packed_dir,
        split_name=args.split,
        max_lead_hours=args.max_lead_hours,
        stride=args.stride,
        device=args.device,
    )
    text = json.dumps(report, indent=2)
    if args.out:
        Path(args.out).write_text(text)
        print(f"wrote {args.out}")
    else:
        print(text)
    return 0


def cmd_benchmark_gfs(args) -> int:
    import json

    from .benchmark import benchmark_vs_gfswave_at_buoys

    cycles = [datetime.fromisoformat(c.strip()) for c in args.cycles.split(",") if c.strip()]
    report = benchmark_vs_gfswave_at_buoys(
        checkpoint_path=args.checkpoint,
        static_dir=args.static_dir,
        cycles=cycles,
        cache_dir=Path(args.cache_dir) if args.cache_dir else DATA_DIR / "bench_cache",
        max_lead_hours=args.max_lead_hours,
        max_buoys=args.max_buoys,
        device=args.device,
    )
    text = json.dumps(report, indent=2)
    if args.out:
        Path(args.out).write_text(text)
        print(f"wrote {args.out}")
    else:
        print(text)
    return 0


def cmd_export_forecast(args) -> int:
    import numpy as np
    import torch

    from .benchmark import (
        export_sfno_to_app_forecast,
        fetch_gfs_cycle_1deg,
        rollout_sfno_with_gfs_winds,
    )

    ckpt_meta = torch.load(args.checkpoint, map_location="cpu", weights_only=True)
    mcfg = ckpt_meta["model_config"]
    include_parts = int(mcfg.get("out_chans", 8)) >= 20
    resolution = round(180.0 / max(1, int(mcfg.get("nlat", 180))), 2)
    del ckpt_meta

    cache_dir = Path(args.cache_dir) if args.cache_dir else DATA_DIR / "bench_cache" / "gfswave_live"
    prev_1deg, gfs_1deg = fetch_gfs_cycle_1deg(
        args.cycle,
        max_lead_hours=args.max_lead_hours,
        cache_dir=cache_dir,
        include_partitions=include_parts,
        resolution=resolution,
    )
    sfno_1deg = rollout_sfno_with_gfs_winds(
        args.checkpoint, args.static_dir, prev_1deg, gfs_1deg, device=args.device
    )
    ocean_mask = np.load(Path(args.static_dir) / "ocean_mask.npy")
    out_dir = export_sfno_to_app_forecast(sfno_1deg, ocean_mask, args.cycle, args.out_dir)
    print(f"exported SFNO forecast ({args.cycle:%Y%m%d_%HZ}) -> {out_dir}")
    return 0


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="openswells-research", description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("inventory", help="check every data source")
    s.add_argument("--gfs-cycle", type=datetime.fromisoformat, default=datetime(2026, 1, 1))
    s.add_argument("--buoy-km", type=float, default=100.0)
    s.set_defaults(func=cmd_inventory)

    s = sub.add_parser("fetch-era5", help="ERA5 wave state + forcing, monthly zarrs")
    s.add_argument("--start", required=True, help="first month, e.g. 2020-01")
    s.add_argument("--end", required=True, help="last month, inclusive")
    s.add_argument("--resolution", type=float, default=1.0, help="degrees (multiple of 0.25)")
    s.add_argument("--step", type=int, default=6, help="hours between steps")
    s.add_argument("--vars", help="comma-separated canonical names (default: wave state, wind, ice)")
    s.add_argument("--batch-steps", type=int, default=8,
                   help="time steps to coarsen per memory batch (default: 8)")
    s.set_defaults(func=cmd_fetch_era5)

    s = sub.add_parser("fetch-ndbc", help="NDBC stdmet for buoys near spots")
    s.add_argument("--years", default="2021-2025", help="e.g. 2021-2025 or 2024")
    s.add_argument("--stations", help="comma-separated ids (default: buoys near spots)")
    s.add_argument("--buoy-km", type=float, default=100.0)
    s.set_defaults(func=cmd_fetch_ndbc)

    s = sub.add_parser("fetch-gfswave", help="one archived GFS-Wave cycle (subset fields)")
    s.add_argument("--cycle", type=datetime.fromisoformat, required=True)
    s.add_argument("--hours", default="0-120:6")
    s.add_argument("--grid", default="global.0p25", choices=["global.0p25", "global.0p16"])
    s.set_defaults(func=cmd_fetch_gfswave)

    s = sub.add_parser("pack-era5", help="pack monthly ERA5 zarrs into fast .npy arrays")
    s.add_argument("--start", required=True, help="first month, e.g. 2020-01")
    s.add_argument("--end", required=True, help="last month, inclusive")
    s.add_argument("--split", required=True, help="split name: train, val, or test")
    s.add_argument("--resolution", type=float, default=1.0)
    s.add_argument("--step", type=int, default=6)
    s.add_argument("--era5-dir", help="override input ERA5 zarr directory")
    s.add_argument("--out-dir", help="override output packed directory")
    s.add_argument("--land-fill-iters", type=int, default=8)
    s.add_argument("--fit-stats", action="store_true", help="fit and save norm_stats.json")
    s.add_argument("--save-stats", action="store_true",
                   help="save per-shard sufficient stats (<split>_stats.json) for yearly combining")
    s.add_argument("--dtype", default="float16", choices=["float16", "float32"])
    s.add_argument("--partitions", action="store_true",
                   help="include 3 swell partitions (h1..d3 -> 20 wave channels)")
    s.add_argument("--coastal-km", type=float, default=None,
                   help="nearshore loss-mask width in km (scales cleanly across 1/0.5/0.25 deg)")
    s.add_argument("--directional-sheltering", action="store_true",
                   help="v3 nearshore static features: 8-compass open-water sheltering + shallow shelf")
    s.set_defaults(func=cmd_pack_era5)

    s = sub.add_parser("train-sfno", help="train or resume PyTorch SFNO wave model")
    s.add_argument("--packed-dir", required=True)
    s.add_argument("--checkpoint-dir", required=True)
    s.add_argument("--train-split", default="train")
    s.add_argument("--val-split", default="val")
    s.add_argument("--embed-dim", type=int, default=128)
    s.add_argument("--num-layers", type=int, default=6)
    s.add_argument("--lmax", type=int, default=None)
    s.add_argument("--coastal-head-v3", action="store_true",
                   help="use state- & wind-conditioned multi-scale CoastalRefinementHeadV3")
    s.add_argument("--rollout-steps", type=int, default=1)
    s.add_argument("--train-stride", type=int, default=1,
                   help="stride between training windows (e.g. 4 for non-overlapping 4-step rollouts)")
    s.add_argument("--val-rollout-steps", type=int, default=4)
    s.add_argument("--epochs", type=int, default=20)
    s.add_argument("--batch-size", type=int, default=8)
    s.add_argument("--grad-accum", type=int, default=1,
                   help="gradient accumulation micro-steps (keeps effective batch size on 0.5/0.25 deg)")
    s.add_argument("--lr", type=float, default=5e-4)
    s.add_argument("--coastal-weight", type=float, default=2.5,
                   help="loss multiplier for nearshore ocean cells (default: 2.5)")
    s.add_argument("--partition-loss-weight", type=float, default=0.5,
                   help="weight on Hungarian multi-swell partition loss when 20-ch")
    s.add_argument("--hs-l1-weight", type=float, default=0.0,
                   help="weight on coastal-weighted Hs L1 term (reduces <1m calm-sea bias)")
    s.add_argument("--init-noise-std", type=float, default=0.05,
                   help="Gaussian init-state noise (normalized units) for GFS-init robustness")
    s.add_argument("--wind-noise-std", type=float, default=0.05,
                   help="Gaussian wind-forcing noise (normalized units) for forecast-wind robustness")
    s.add_argument("--wind-noise-growth", type=float, default=0.0,
                   help="per-step growth factor for wind noise during multi-step rollouts (e.g. 0.15)")
    s.add_argument("--calm-dropout-prob", type=float, default=0.0,
                   help="probability of zeroing weak hw/h2/h3 cells in init state to mimic GFS f000")
    s.add_argument("--grad-checkpoint", action="store_true",
                   help="enable gradient checkpointing across rollout steps (auto on for >=4 steps)")
    s.add_argument("--block-checkpoint", action="store_true",
                   help="enable per-SFNO-block gradient checkpointing (cuts VRAM ~3x on 0.5/0.25 deg)")
    s.add_argument("--num-workers", type=int, default=2)
    s.add_argument("--init-from", default=None, help="pretrained checkpoint for rollout fine-tuning")
    s.add_argument("--max-minutes", type=float, default=None, help="stop cleanly after N minutes")
    s.add_argument("--device", default="auto")
    s.set_defaults(func=cmd_train_sfno)

    s = sub.add_parser("eval-sfno", help="evaluate an SFNO checkpoint via autoregressive rollouts")
    s.add_argument("--checkpoint", required=True)
    s.add_argument("--packed-dir", required=True)
    s.add_argument("--split", default="test")
    s.add_argument("--max-lead-hours", type=int, default=168)
    s.add_argument("--stride", type=int, default=4)
    s.add_argument("--device", default="auto")
    s.add_argument("--out", default=None, help="write JSON report to path")
    s.set_defaults(func=cmd_eval_sfno)

    s = sub.add_parser("benchmark-gfs", help="benchmark GFS-wind SFNO vs GFS-Wave at NDBC buoys")
    s.add_argument("--checkpoint", required=True)
    s.add_argument("--static-dir", required=True)
    s.add_argument("--cycles", required=True, help="comma-separated ISO cycles, e.g. 2024-03-15T00,2024-04-15T00")
    s.add_argument("--max-lead-hours", type=int, default=168)
    s.add_argument("--max-buoys", type=int, default=40)
    s.add_argument("--cache-dir", default=None)
    s.add_argument("--device", default="cpu")
    s.add_argument("--out", default=None)
    s.set_defaults(func=cmd_benchmark_gfs)

    s = sub.add_parser("export-forecast", help="export a 7-day SFNO forecast for the OpenSwells map")
    s.add_argument("--checkpoint", required=True)
    s.add_argument("--static-dir", required=True)
    s.add_argument("--cycle", type=datetime.fromisoformat, required=True)
    s.add_argument("--out-dir", required=True)
    s.add_argument("--max-lead-hours", type=int, default=168)
    s.add_argument("--cache-dir", default=None)
    s.add_argument("--device", default="cpu")
    s.set_defaults(func=cmd_export_forecast)

    args = p.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
