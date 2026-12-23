import gzip
import json
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import numpy as np

import bundle
import sfno_forecast
import sfno_model


class SFNOFeatureAndExportTests(unittest.TestCase):
    def test_encode_decode_20ch_roundtrip_and_partition_sorting(self):
        h, w = 8, 12
        ocean = np.ones((h, w), dtype=bool)
        ocean[:, :2] = False  # land strip

        fields = {
            "hs": np.full((h, w), 2.2, dtype=np.float32),
            "tp": np.full((h, w), 14.0, dtype=np.float32),
            "dp": np.full((h, w), 270.0, dtype=np.float32),
            "hw": np.full((h, w), np.nan, dtype=np.float32),  # calm ocean NaN
            "pw": np.full((h, w), np.nan, dtype=np.float32),
            "dw": np.full((h, w), np.nan, dtype=np.float32),
            # Deliberately unsorted partitions (p2 taller than p1)
            "h1": np.full((h, w), 0.6, dtype=np.float32),
            "p1": np.full((h, w), 10.0, dtype=np.float32),
            "d1": np.full((h, w), 180.0, dtype=np.float32),
            "h2": np.full((h, w), 1.8, dtype=np.float32),
            "p2": np.full((h, w), 15.0, dtype=np.float32),
            "d2": np.full((h, w), 295.0, dtype=np.float32),
            "h3": np.full((h, w), 0.3, dtype=np.float32),
            "p3": np.full((h, w), 8.0, dtype=np.float32),
            "d3": np.full((h, w), 45.0, dtype=np.float32),
        }
        encoded = sfno_model.encode_wave_state(
            fields, ocean, land_fill_iters=4, include_partitions=True, zero_missing_ocean=True
        )
        self.assertEqual(encoded.shape, (20, h, w))
        self.assertTrue(np.all(np.isfinite(encoded)))

        decoded = sfno_model.decode_wave_state(encoded, ocean_mask=ocean)
        # Land masked back to NaN
        self.assertTrue(np.all(np.isnan(decoded["hs"][:, :2])))
        # Ocean values recovered accurately, calm wind-sea zeroed not diffused
        self.assertAlmostEqual(float(decoded["hs"][4, 6]), 2.2, places=4)
        self.assertAlmostEqual(float(decoded["dp"][4, 6]), 270.0, places=2)
        self.assertAlmostEqual(float(decoded["hw"][4, 6]), 0.0, places=4)
        # Partitions sorted descending by height: h1=1.8 (295 deg), h2=0.6 (180 deg), h3=0.3
        self.assertAlmostEqual(float(decoded["h1"][4, 6]), 1.8, places=4)
        self.assertAlmostEqual(float(decoded["d1"][4, 6]), 295.0, places=2)
        self.assertAlmostEqual(float(decoded["h2"][4, 6]), 0.6, places=4)
        self.assertAlmostEqual(float(decoded["h3"][4, 6]), 0.3, places=4)

    def test_coarsen_0p25_to_1deg_handles_721_row_and_circular_angles(self):
        # 9 rows -> drops last row to 8 -> factor 4 -> 2 rows; 8 cols -> 2 cols.
        hs = np.ones((9, 8), dtype=np.float32) * 2.5
        dp = np.full((9, 8), 355.0, dtype=np.float32)
        dp[:, 2:4] = 5.0  # circular average of 355 and 5 should be ~0 / 360
        out = sfno_forecast.coarsen_0p25_to_1deg({"hs": hs, "dp": dp}, factor=4)
        self.assertEqual(out["hs"].shape, (2, 2))
        self.assertTrue(np.allclose(out["hs"], 2.5))
        # Circular mean of half 355° and half 5° is 0° (or 360° mod 360 -> ~0 or ~360)
        ang = float(out["dp"][0, 0])
        self.assertLess(min(ang, 360.0 - ang), 0.1)

    def test_coarsen_factor_and_0p5deg_coarsening(self):
        self.assertEqual(sfno_forecast.coarsen_factor_for_grid(180), 4)
        self.assertEqual(sfno_forecast.coarsen_factor_for_grid(360), 2)
        self.assertEqual(sfno_forecast.coarsen_factor_for_grid(720), 1)
        hs = np.ones((9, 8), dtype=np.float32) * 1.75
        out = sfno_forecast.coarsen_0p25_to_1deg({"hs": hs}, factor=2)
        self.assertEqual(out["hs"].shape, (4, 4))
        self.assertTrue(np.allclose(out["hs"], 1.75))

    def test_sfno_config_from_dict_supports_v3_and_ignores_unknown_keys(self):
        cfg = sfno_model.SFNOConfig.from_dict(
            {
                "nlat": 360,
                "nlon": 720,
                "in_chans": 66,
                "out_chans": 20,
                "static_chans": 17,
                "coastal_head_v3": True,
                "future_extra_key": 123,
            }
        )
        self.assertEqual((cfg.nlat, cfg.nlon, cfg.static_chans), (360, 720, 17))
        self.assertTrue(cfg.coastal_head_v3)

    def test_parse_idx(self):
        idx = (
            "1:0:d=2026120700:HTSGW:surface:anl:\n"
            "2:1024:d=2026120700:PERPW:surface:anl:\n"
            "3:2048:d=2026120700:SWELL:1 in sequence:anl:\n"
        )
        entries = sfno_forecast.parse_idx(idx)
        self.assertEqual(len(entries), 3)
        self.assertEqual((entries[0].key, entries[0].start, entries[0].end), ("HTSGW:surface", 0, 1024))
        self.assertEqual((entries[2].key, entries[2].start, entries[2].end), ("SWELL:1 in sequence", 2048, None))

    def test_reuses_the_noaa_stage_file_only_for_the_same_cycle(self):
        cycle = datetime(2026, 12, 22, 18)
        head = bytearray(b"GRIB" + bytes(31))
        head[20] = 1
        head[28:35] = (2026).to_bytes(2, "big") + bytes([12, 22, 18, 0, 0])
        winds = {"u10": np.ones((9, 8), dtype=np.float32)}
        with tempfile.TemporaryDirectory() as work, tempfile.TemporaryDirectory() as tmp:
            local = Path(work) / "gfswave.t18z.global.0p25.f006.grib2"
            local.write_bytes(head)
            with (
                patch.object(sfno_forecast, "decode_gfs_0p25_grib", return_value=winds) as decode,
                patch.object(sfno_forecast, "fetch_grib_fields", return_value=b"x") as fetch,
            ):
                for day, fetched in ((cycle, 0), (cycle - timedelta(days=1), 1)):
                    out = sfno_forecast.load_gfs_fields(day, 6, ("UGRD:surface",), 2, work, tmp)
                    self.assertEqual(out["u10"].shape, (4, 4))
                    self.assertEqual(fetch.call_count, fetched)
                    self.assertEqual(decode.call_args.args[0] == local, not fetched)

    def test_resolve_sfno_dir(self):
        self.assertIsNone(sfno_forecast.resolve_sfno_dir(""))
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            self.assertIsNone(sfno_forecast.resolve_sfno_dir(str(d)))
            for name in sfno_forecast._REQUIRED_MODEL_FILES:
                (d / name).write_bytes(b"stub")
            self.assertEqual(sfno_forecast.resolve_sfno_dir(str(d)), d)

    def test_export_sfno_products_creates_valid_app_layout(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            spots_file = root / "spots.json"
            spots_file.write_text(
                json.dumps(
                    [
                        {"id": "trestles", "name": "Trestles", "lat": 33.38, "lon": -117.59},
                        {"id": "inland", "name": "Inland Lake", "lat": 45.0, "lon": -100.0},
                    ]
                )
            )

            # Small synthetic global-ish 1-deg grid slice (20 x 36) for fast test
            lat = np.linspace(85.0, -85.0, 20, dtype=np.float32)
            lon = np.linspace(0.0, 350.0, 36, dtype=np.float32)
            ocean = np.ones((lat.size, lon.size), dtype=bool)
            # Mark land near (45, 260) so "inland" is skipped
            ocean[np.ix_((lat > 38) & (lat < 55), (lon > 240) & (lon < 280))] = False

            hours = [0, 6, 12]
            t_len = len(hours)
            shape = (t_len, lat.size, lon.size)
            fields = {
                "hs": np.where(ocean, 1.8, np.nan).astype(np.float32)[None].repeat(t_len, axis=0),
                "tp": np.where(ocean, 13.0, np.nan).astype(np.float32)[None].repeat(t_len, axis=0),
                "dp": np.where(ocean, 260.0, np.nan).astype(np.float32)[None].repeat(t_len, axis=0),
                "hw": np.where(ocean, 0.4, np.nan).astype(np.float32)[None].repeat(t_len, axis=0),
                "pw": np.where(ocean, 5.0, np.nan).astype(np.float32)[None].repeat(t_len, axis=0),
                "dw": np.where(ocean, 300.0, np.nan).astype(np.float32)[None].repeat(t_len, axis=0),
                "h1": np.where(ocean, 1.5, np.nan).astype(np.float32)[None].repeat(t_len, axis=0),
                "p1": np.where(ocean, 14.0, np.nan).astype(np.float32)[None].repeat(t_len, axis=0),
                "d1": np.where(ocean, 255.0, np.nan).astype(np.float32)[None].repeat(t_len, axis=0),
                "h2": np.where(ocean, 0.6, np.nan).astype(np.float32)[None].repeat(t_len, axis=0),
                "p2": np.where(ocean, 9.0, np.nan).astype(np.float32)[None].repeat(t_len, axis=0),
                "d2": np.where(ocean, 190.0, np.nan).astype(np.float32)[None].repeat(t_len, axis=0),
                "h3": np.where(ocean, 0.1, np.nan).astype(np.float32)[None].repeat(t_len, axis=0),
                "p3": np.where(ocean, 6.0, np.nan).astype(np.float32)[None].repeat(t_len, axis=0),
                "d3": np.where(ocean, 120.0, np.nan).astype(np.float32)[None].repeat(t_len, axis=0),
                "u10": np.full(shape, 3.0, dtype=np.float32),
                "v10": np.full(shape, -4.0, dtype=np.float32),
            }

            out_dir = sfno_forecast.export_sfno_products(
                fields,
                ocean,
                lat,
                lon,
                hours,
                datetime(2026, 12, 7, 12),
                root / "models" / "sfno",
                spots_path=spots_file,
            )

            meta = json.loads((out_dir / "metadata.json").read_text())
            self.assertEqual(meta["model"], "sfno")
            self.assertEqual(meta["forecast_start"], "20261207_12Z")
            self.assertEqual(meta["hours"], [0, 6, 12])
            self.assertIn("swell", meta["bundles"])
            self.assertIn("wind", meta["bundles"])
            for h in hours:
                self.assertTrue((out_dir / f"heatmap_{h:03d}.webp").is_file())

            # Verify OSB1 bundles decode cleanly
            s_hdr, s_hours = bundle.read_bundle(str(out_dir / meta["bundles"]["swell"]))
            self.assertEqual(s_hdr["hours"], [0, 6, 12])
            self.assertEqual(s_hdr["run"], "20261207_12Z")
            # Weak h3 (0.1 < 0.20) should be masked to NaN in the map bundle
            self.assertTrue(np.all(np.isnan(s_hours[0]["h3"])))
            self.assertTrue(np.any(np.isfinite(s_hours[0]["h1"])))

            # Verify spot_forecasts.json.gz
            with gzip.open(out_dir / "spot_forecasts.json.gz", "rt", encoding="utf-8") as f:
                sf = json.load(f)
            self.assertEqual(sf["forecast_start"], "20261207_12Z")
            self.assertEqual(sf["hours"], [0, 6, 12])
            # Spot within 150 km may or may not match on a 10-deg coarse test lattice,
            # so check structure regardless.
            self.assertIn("spots", sf)


if __name__ == "__main__":
    unittest.main()
