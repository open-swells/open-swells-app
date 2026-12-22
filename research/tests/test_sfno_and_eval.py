"""Tests for SFNO features, dataset packing, evaluation harness, and PyTorch training."""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest
import xarray as xr

from openswells_research import eval as eval_mod
from openswells_research.sfno.dataset import pack_era5_split
from openswells_research.sfno.features import (
    STATIC_CHANNELS_V3,
    NormStats,
    compute_coastal_features,
    compute_directional_sheltering,
    decode_wave_state,
    encode_forcing,
    encode_static,
    encode_wave_state,
    smooth_land_fill,
)


def _synthetic_era5(tmp_path, nlat: int = 16, nlon: int = 32):
    """Write a synthetic static.zarr and two contiguous monthly zarrs."""
    era5_dir = tmp_path / "era5"
    era5_dir.mkdir(parents=True)

    lat = np.linspace(84.375, -84.375, nlat)
    lon = np.linspace(0.0, 360.0 - 360.0 / nlon, nlon)

    lsm = np.zeros((nlat, nlon), dtype=np.float32)
    lsm[:, :4] = 1.0  # land strip
    depth = np.where(lsm < 0.5, 2000.0, np.nan).astype(np.float32)
    static_ds = xr.Dataset(
        {
            "lsm": (("latitude", "longitude"), lsm),
            "depth": (("latitude", "longitude"), depth),
        },
        coords={"latitude": lat, "longitude": lon},
    )
    static_ds.to_zarr(era5_dir / "static.zarr", mode="w")

    rng = np.random.default_rng(7)
    for month, start, end in (
        ("2024-01", "2024-01-01", "2024-01-04 18:00"),
        ("2024-02", "2024-01-05", "2024-01-08 18:00"),
    ):
        times = pd.date_range(start, end, freq="6h")
        shape = (len(times), nlat, nlon)
        ocean = lsm < 0.5
        hs = np.where(ocean, rng.uniform(0.5, 4.0, shape), np.nan)
        tp = np.where(ocean, rng.uniform(6.0, 16.0, shape), np.nan)
        dp = np.where(ocean, rng.uniform(0.0, 360.0, shape), np.nan)
        hw = np.where(ocean, rng.uniform(0.2, 2.0, shape), np.nan)
        pw = np.where(ocean, rng.uniform(3.0, 8.0, shape), np.nan)
        dw = np.where(ocean, rng.uniform(0.0, 360.0, shape), np.nan)
        u10 = rng.normal(0.0, 6.0, shape)
        v10 = rng.normal(0.0, 6.0, shape)
        siconc = np.zeros(shape, dtype=np.float32)
        h1 = np.where(ocean, rng.uniform(0.5, 3.0, shape), np.nan)
        p1 = np.where(ocean, rng.uniform(8.0, 16.0, shape), np.nan)
        d1 = np.where(ocean, rng.uniform(0.0, 360.0, shape), np.nan)
        h2 = np.where(ocean, rng.uniform(0.2, 1.5, shape), np.nan)
        p2 = np.where(ocean, rng.uniform(6.0, 14.0, shape), np.nan)
        d2 = np.where(ocean, rng.uniform(0.0, 360.0, shape), np.nan)
        h3 = np.where(ocean, rng.uniform(0.1, 0.8, shape), np.nan)
        p3 = np.where(ocean, rng.uniform(5.0, 12.0, shape), np.nan)
        d3 = np.where(ocean, rng.uniform(0.0, 360.0, shape), np.nan)

        ds = xr.Dataset(
            {
                k: (("time", "latitude", "longitude"), v.astype(np.float32))
                for k, v in (
                    ("hs", hs),
                    ("tp", tp),
                    ("dp", dp),
                    ("hw", hw),
                    ("pw", pw),
                    ("dw", dw),
                    ("h1", h1),
                    ("p1", p1),
                    ("d1", d1),
                    ("h2", h2),
                    ("p2", p2),
                    ("d2", d2),
                    ("h3", h3),
                    ("p3", p3),
                    ("d3", d3),
                    ("u10", u10),
                    ("v10", v10),
                    ("siconc", siconc),
                )
            },
            coords={"time": times, "latitude": lat, "longitude": lon},
        )
        ds.to_zarr(era5_dir / f"{month}.zarr", mode="w")

    return era5_dir


def test_smooth_land_fill_preserves_ocean_and_removes_nans():
    ocean = np.ones((8, 12), dtype=bool)
    ocean[2:5, 3:7] = False
    field = np.full((8, 12), 2.5, dtype=np.float32)
    field[~ocean] = np.nan

    filled = smooth_land_fill(field, ocean, iters=6)
    assert np.all(np.isfinite(filled))
    np.testing.assert_allclose(filled[ocean], 2.5)
    np.testing.assert_allclose(filled[~ocean], 2.5, atol=1e-5)


def test_coastal_features_wrap_across_longitude_seam():
    ocean = np.ones((8, 16), dtype=bool)
    ocean[:, 0] = False  # land on column 0 -> column 15 is 1 cell away across the seam
    log_depth = np.where(ocean, 7.0, 0.0).astype(np.float32)

    dist, open_frac, grad_lon, grad_lat, coastal_mask = compute_coastal_features(
        ocean, log_depth, coastal_cells=2.0
    )
    assert dist[4, 15] == pytest.approx(np.log1p(1.0), abs=1e-5)
    assert coastal_mask[4, 15] and coastal_mask[4, 1]
    assert not coastal_mask[4, 8]  # deep open ocean
    assert open_frac[4, 15] < open_frac[4, 8]
    assert np.isfinite(grad_lon).all() and np.isfinite(grad_lat).all()


def test_wave_state_encode_decode_round_trip(tmp_path):
    era5_dir = _synthetic_era5(tmp_path)
    static_ds = xr.open_zarr(era5_dir / "static.zarr")
    static_arr, ocean_mask, coastal_mask = encode_static(static_ds)
    assert static_arr.shape == (8, 16, 32)
    assert ocean_mask.sum() == 16 * 28
    assert 0 < coastal_mask.sum() < ocean_mask.sum()

    ds = xr.open_zarr(era5_dir / "2024-01.zarr")
    encoded = encode_wave_state(ds, ocean_mask, land_fill_iters=4)
    assert encoded.shape == (16, 8, 16, 32)
    assert np.all(np.isfinite(encoded))

    decoded = decode_wave_state(encoded, ocean_mask=ocean_mask)
    np.testing.assert_allclose(decoded["hs"][:, ocean_mask], ds["hs"].values[:, ocean_mask], atol=1e-5)
    np.testing.assert_allclose(decoded["tp"][:, ocean_mask], ds["tp"].values[:, ocean_mask], atol=1e-5)
    diff = eval_mod.circular_diff_deg(decoded["dp"][:, ocean_mask], ds["dp"].values[:, ocean_mask])
    assert np.max(np.abs(diff)) < 1e-3
    assert np.all(np.isnan(decoded["hs"][:, ~ocean_mask]))

    forcing = encode_forcing(ds)
    stats = NormStats.fit(encoded, forcing, static_arr, ocean_mask)
    stats_path = tmp_path / "stats.json"
    stats.save(stats_path)
    loaded = NormStats.load(stats_path)
    np.testing.assert_allclose(loaded.wave_mean, stats.wave_mean)
    np.testing.assert_allclose(loaded.delta_std, stats.delta_std)


def test_streaming_pack_stats_match_in_memory_fit(tmp_path):
    era5_dir = _synthetic_era5(tmp_path)
    packed_dir = tmp_path / "packed"
    pack_era5_split(
        era5_dir, packed_dir, "2024-01", "2024-02", "train", fit_stats=True, dtype="float32"
    )
    streamed = NormStats.load(packed_dir / "norm_stats.json")
    wave = np.load(packed_dir / "train_wave.npy")
    forcing = np.load(packed_dir / "train_forcing.npy")
    static = np.load(packed_dir / "static.npy")
    ocean_mask = np.load(packed_dir / "ocean_mask.npy")
    expected = NormStats.fit(wave, forcing, static, ocean_mask)

    np.testing.assert_allclose(streamed.wave_mean, expected.wave_mean, rtol=1e-5, atol=1e-5)
    np.testing.assert_allclose(streamed.wave_std, expected.wave_std, rtol=1e-5, atol=1e-5)
    np.testing.assert_allclose(streamed.delta_std, expected.delta_std, rtol=1e-5, atol=1e-5)
    np.testing.assert_allclose(streamed.forcing_mean, expected.forcing_mean, rtol=1e-5, atol=1e-5)
    np.testing.assert_allclose(streamed.forcing_std, expected.forcing_std, rtol=1e-5, atol=1e-5)


def test_eval_metrics_and_buoy_table():
    diff = eval_mod.circular_diff_deg(np.array([5.0, 355.0]), np.array([355.0, 5.0]))
    np.testing.assert_allclose(diff, [10.0, -10.0])

    df = pd.DataFrame(
        {
            "lead_hours": [6, 6, 24, 24],
            "hs_obs": [0.8, 1.5, 2.5, 4.5],
            "hs_pred": [0.9, 1.4, 2.7, 4.2],
            "tp_obs": [10.0, 12.0, 14.0, 16.0],
            "tp_pred": [10.5, 11.5, 14.5, 15.5],
            "dp_obs": [355.0, 180.0, 270.0, 10.0],
            "dp_pred": [5.0, 190.0, 260.0, 350.0],
        }
    )
    report = eval_mod.score_buoy_table(df)
    assert report["overall"]["hs"]["n"] == 4
    assert report["overall"]["dp"]["mae_deg"] == pytest.approx(12.5)
    assert set(report["by_lead_hours"]) == {"6", "24"}
    assert report["by_hs_bin"]["<1m"]["hs"]["n"] == 1


def test_sample_grid_at_points_handles_negative_longitudes():
    lat = np.array([35.0, 34.0, 33.0])
    lon = np.array([240.0, 241.0, 242.0])  # -120, -119, -118
    hs = np.arange(9, dtype=np.float32).reshape(1, 3, 3)
    ds = xr.Dataset(
        {"hs": (("time", "latitude", "longitude"), hs)},
        coords={"time": [pd.Timestamp("2024-01-01")], "latitude": lat, "longitude": lon},
    )
    pts = pd.DataFrame({"lat": [34.1], "lon": [-118.9]}, index=["46025"])
    out = eval_mod.sample_grid_at_points(ds, pts, variables=("hs",))
    assert len(out) == 1
    assert out["hs"].iloc[0] == pytest.approx(4.0)  # lat=34, lon=241


def test_sfno_pack_train_resume_and_eval(tmp_path):
    pytest.importorskip("torch")
    pytest.importorskip("torch_harmonics")

    from openswells_research.sfno.train import TrainConfig, train

    era5_dir = _synthetic_era5(tmp_path)
    packed_dir = tmp_path / "packed"
    pack_era5_split(era5_dir, packed_dir, "2024-01", "2024-01", "train", fit_stats=True)
    pack_era5_split(era5_dir, packed_dir, "2024-02", "2024-02", "val", fit_stats=False)

    ckpt_dir = tmp_path / "ckpt"
    cfg = TrainConfig(
        packed_dir=str(packed_dir),
        checkpoint_dir=str(ckpt_dir),
        embed_dim=16,
        num_layers=2,
        lmax=8,
        rollout_steps=1,
        val_rollout_steps=2,
        epochs=1,
        batch_size=4,
        num_workers=0,
        device="cpu",
    )
    metrics1 = train(cfg)
    assert np.isfinite(metrics1["train_loss"])
    assert np.isfinite(metrics1["val_coastal_hs_rmse_m"])
    assert (ckpt_dir / "best.pt").exists()
    assert (ckpt_dir / "latest.pt").exists()

    # Resume for a second epoch.
    cfg.epochs = 2
    metrics2 = train(cfg)
    assert metrics2["epoch"] == 1

    # Rollout evaluation on val split.
    report = eval_mod.evaluate_sfno_rollout(
        checkpoint_path=ckpt_dir / "best.pt",
        packed_dir=packed_dir,
        split_name="val",
        max_lead_hours=24,
        stride=2,
        device="cpu",
    )
    assert set(report["by_lead_hours"]) == {"6", "12", "18", "24"}
    assert np.isfinite(report["by_lead_hours"]["24"]["hs_rmse_m"])
    assert np.isfinite(report["by_lead_hours"]["24"]["coastal_hs_rmse_m"])


def test_coastal_loss_upweights_nearshore_cells():
    torch = pytest.importorskip("torch")
    pytest.importorskip("torch_harmonics")
    from openswells_research.sfno.model import ocean_lat_weighted_mse

    ocean = torch.ones((4, 8), dtype=torch.bool)
    coastal = torch.zeros((4, 8), dtype=torch.bool)
    coastal[:, 0] = True
    lat_w = torch.ones((1, 1, 4, 1))

    target = torch.zeros((1, 1, 1, 4, 8))
    pred = torch.zeros((1, 1, 1, 4, 8))
    pred[:, :, :, :, 0] = 2.0  # error strictly on coastal column

    loss_uniform = ocean_lat_weighted_mse(pred, target, ocean, lat_w, coastal_mask=coastal, coastal_weight=1.0)
    loss_coastal = ocean_lat_weighted_mse(pred, target, ocean, lat_w, coastal_mask=coastal, coastal_weight=3.0)
    assert float(loss_coastal) > float(loss_uniform)


def test_hungarian_partition_loss_is_permutation_invariant():
    torch = pytest.importorskip("torch")
    pytest.importorskip("torch_harmonics")
    from openswells_research.sfno.model import partition_hungarian_mse

    ocean = torch.ones((4, 8), dtype=torch.bool)
    lat_w = torch.ones((1, 1, 4, 1))
    torch.manual_seed(0)
    parts = torch.randn(1, 2, 3, 4, 4, 8)
    # Permute partitions (0, 1, 2) -> (2, 0, 1)
    perm_parts = parts[:, :, [2, 0, 1], :, :, :]
    loss = partition_hungarian_mse(
        parts.reshape(1, 2, 12, 4, 8),
        perm_parts.reshape(1, 2, 12, 4, 8),
        ocean,
        lat_w,
    )
    assert float(loss) == pytest.approx(0.0, abs=1e-6)


def test_multiswell_20ch_pack_train_and_eval(tmp_path):
    pytest.importorskip("torch")
    pytest.importorskip("torch_harmonics")
    from openswells_research.sfno.train import TrainConfig, train

    era5_dir = _synthetic_era5(tmp_path)
    packed_dir = tmp_path / "packed_v2"
    pack_era5_split(
        era5_dir, packed_dir, "2024-01", "2024-01", "train", fit_stats=True, include_partitions=True
    )
    pack_era5_split(
        era5_dir, packed_dir, "2024-02", "2024-02", "val", fit_stats=False, include_partitions=True
    )

    ckpt_dir = tmp_path / "ckpt_v2"
    cfg = TrainConfig(
        packed_dir=str(packed_dir),
        checkpoint_dir=str(ckpt_dir),
        embed_dim=16,
        num_layers=2,
        lmax=8,
        rollout_steps=2,
        val_rollout_steps=2,
        epochs=1,
        batch_size=4,
        init_noise_std=0.05,
        wind_noise_std=0.05,
        grad_checkpoint=True,
        num_workers=0,
        device="cpu",
    )
    metrics = train(cfg)
    assert np.isfinite(metrics["train_loss"])
    assert (ckpt_dir / "best.pt").exists()

    report = eval_mod.evaluate_sfno_rollout(
        checkpoint_path=ckpt_dir / "best.pt",
        packed_dir=packed_dir,
        split_name="val",
        max_lead_hours=24,
        stride=2,
        device="cpu",
    )
    assert np.isfinite(report["by_lead_hours"]["24"]["coastal_hs_rmse_m"])


def test_v3_directional_sheltering_and_static_features(tmp_path):
    # Land strip on columns 0..3 -> column 4 is open to the East (idx 2) and blocked to the West (idx 6).
    ocean = np.ones((12, 24), dtype=bool)
    ocean[:, :4] = False
    shelter = compute_directional_sheltering(ocean, radius_cells=3)
    assert shelter.shape == (8, 12, 24)
    assert shelter[2, 6, 4] == pytest.approx(1.0)  # East is open ocean
    assert shelter[6, 6, 4] == pytest.approx(0.0)  # West is blocked by land strip
    # Column 23 wraps across 0/360 to land on columns 0..2 -> blocked to the East (idx 2), open West (idx 6).
    assert shelter[2, 6, 23] == pytest.approx(0.0)
    assert shelter[6, 6, 23] == pytest.approx(1.0)

    era5_dir = _synthetic_era5(tmp_path)
    static_ds = xr.open_zarr(era5_dir / "static.zarr")
    static_v3, ocean_mask, coastal_mask = encode_static(
        static_ds, coastal_km=1500.0, directional_sheltering=True
    )
    assert static_v3.shape == (len(STATIC_CHANNELS_V3), 16, 32)
    assert static_v3.shape[0] == 17
    assert np.isfinite(static_v3).all()
    assert 0 < coastal_mask.sum() <= ocean_mask.sum()

    packed_dir = tmp_path / "packed_v3"
    pack_era5_split(
        era5_dir,
        packed_dir,
        "2024-01",
        "2024-01",
        "train",
        fit_stats=True,
        include_partitions=True,
        coastal_km=1500.0,
        directional_sheltering=True,
    )
    import json

    meta = json.loads((packed_dir / "meta.json").read_text())
    assert meta["static_chans"] == 17
    assert meta["directional_sheltering"] is True
    assert meta["coastal_km"] == 1500.0


def test_sfno_v3_coastal_head_grad_accum_and_augmentations(tmp_path):
    pytest.importorskip("torch")
    pytest.importorskip("torch_harmonics")
    from openswells_research.sfno.train import TrainConfig, train

    era5_dir = _synthetic_era5(tmp_path)
    packed_dir = tmp_path / "packed_v3_train"
    pack_era5_split(
        era5_dir,
        packed_dir,
        "2024-01",
        "2024-01",
        "train",
        fit_stats=True,
        include_partitions=True,
        coastal_km=1500.0,
        directional_sheltering=True,
    )
    pack_era5_split(
        era5_dir,
        packed_dir,
        "2024-02",
        "2024-02",
        "val",
        fit_stats=False,
        include_partitions=True,
        coastal_km=1500.0,
        directional_sheltering=True,
    )

    ckpt_dir = tmp_path / "ckpt_v3"
    cfg = TrainConfig(
        packed_dir=str(packed_dir),
        checkpoint_dir=str(ckpt_dir),
        embed_dim=16,
        num_layers=2,
        lmax=8,
        coastal_head_v3=True,
        rollout_steps=2,
        val_rollout_steps=2,
        epochs=1,
        batch_size=2,
        grad_accum=2,
        hs_l1_weight=0.1,
        init_noise_std=0.05,
        wind_noise_std=0.05,
        wind_noise_growth=0.15,
        calm_dropout_prob=0.5,
        grad_checkpoint=True,
        block_checkpoint=True,
        num_workers=0,
        device="cpu",
    )
    metrics = train(cfg)
    assert np.isfinite(metrics["train_loss"])
    assert (ckpt_dir / "best.pt").exists()

    report = eval_mod.evaluate_sfno_rollout(
        checkpoint_path=ckpt_dir / "best.pt",
        packed_dir=packed_dir,
        split_name="val",
        max_lead_hours=24,
        stride=2,
        device="cpu",
    )
    assert np.isfinite(report["by_lead_hours"]["24"]["coastal_hs_rmse_m"])
