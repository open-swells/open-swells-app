import struct
import unittest
from unittest.mock import patch

import numpy as np
import pygrib

try:
    import imagecodecs
except ImportError:
    imagecodecs = None

import gribio
import wind


class CountingMessage:
    """A pygrib message stand-in that counts its (expensive) decodes."""

    def __init__(self, values, valid_date="t0"):
        self._values = values
        self.validDate = valid_date
        self.decodes = 0
        self.lattices = 0

    @property
    def values(self):
        self.decodes += 1
        return self._values

    def __getitem__(self, key):
        return {"Ni": 2, "Nj": 2, "gridType": "regular_ll"}.get(key, 0.0)

    def latlons(self):
        self.lattices += 1
        return (
            np.array([[1.0, 1.0], [0.0, 0.0]]),
            np.array([[10.0, 11.0], [10.0, 11.0]]),
        )


class DecodeTests(unittest.TestCase):
    def test_values_and_mask_come_from_one_decode(self):
        message = CountingMessage(
            np.ma.array([[1.5, 2.0], [3.0, 4.0]], mask=[[False, True], [False, False]])
        )
        values, mask = gribio.decode(message)
        self.assertEqual(message.decodes, 1)
        self.assertEqual(values.dtype, np.float32)
        self.assertTrue(np.isnan(values[0, 1]))
        self.assertEqual(float(values[0, 0]), 1.5)
        np.testing.assert_array_equal(mask, [[False, True], [False, False]])

    def test_unmasked_field_has_an_all_false_mask(self):
        values, mask = gribio.decode(CountingMessage(np.ones((2, 2))))
        self.assertEqual(mask.shape, (2, 2))
        self.assertFalse(mask.any())
        self.assertEqual(values.dtype, np.float32)


def jpeg2000_message(coded, bitmap, shape, *, reference=1.5, binary=-1, decimal=2, scan=0):
    """A minimal GRIB2 message packed the way NOAA's wave model packs one:
    the unmasked cells as a one-row JPEG2000 image."""
    nj, ni = shape
    image = imagecodecs.jpeg2k_encode(
        np.asarray(coded, dtype=np.uint16)[None, :], codecformat="j2k", reversible=True, level=0
    )

    def signed(value):
        return abs(value) | (0x8000 if value < 0 else 0)

    def section(number, body):
        return struct.pack(">IB", len(body) + 5, number) + body

    grid = bytearray(72 - 5)
    struct.pack_into(">I", grid, 6 - 5, ni * nj)
    struct.pack_into(">II", grid, 30 - 5, ni, nj)
    grid[71 - 5] = scan
    sections = (
        section(1, struct.pack(">HHBBBHBBBBBBB", 7, 0, 2, 1, 1, 2026, 12, 22, 18, 0, 0, 0, 1))
        + section(3, bytes(grid))
        + section(4, bytes(29))
        + section(5, struct.pack(">IHfHHBBBB", len(coded), 40, reference,
                                 signed(binary), signed(decimal), 16, 0, 0, 255))
        + section(6, b"\x00" + np.packbits(bitmap).tobytes())
        + section(7, bytes(image))
    )
    return b"GRIB\x00\x00\x00\x02" + struct.pack(">Q", 20 + len(sections)) + sections + b"7777"


@unittest.skipIf(gribio.jpeg2k_decode is None, "needs imagecodecs")
class Jpeg2000Tests(unittest.TestCase):
    BITMAP = np.array([[1, 0, 1, 1], [0, 1, 1, 0], [1, 1, 0, 1]], dtype=bool)
    CODED = np.arange(8) * 101 + 7

    def message(self, **options):
        return jpeg2000_message(self.CODED, self.BITMAP, self.BITMAP.shape, **options)

    def test_matches_eccodes_exactly(self):
        raw = self.message()
        values, mask = gribio._decode_jpeg2000(raw)
        reference = pygrib.fromstring(raw).values
        np.testing.assert_array_equal(mask, ~self.BITMAP)
        np.testing.assert_array_equal(np.ma.getmaskarray(reference), mask)
        np.testing.assert_array_equal(
            values, np.ma.filled(reference, np.nan).astype(np.float32)
        )
        self.assertEqual(values.dtype, np.float32)

    def test_other_layouts_are_left_to_pygrib(self):
        self.assertIsNone(gribio._decode_jpeg2000(self.message(scan=64)))  # south -> north
        simple = bytearray(self.message())
        at = simple.index(struct.pack(">IH", len(self.CODED), 40))
        simple[at + 5] = 0  # simple packing
        self.assertIsNone(gribio._decode_jpeg2000(bytes(simple)))


class FakeGribFile:
    def __init__(self, messages):
        self.messages = messages

    def seek(self, position):
        pass

    def __iter__(self):
        for name, message in self.messages.items():
            message.name = name
            yield message

    def close(self):
        pass


class ExtractWindTests(unittest.TestCase):
    def test_each_field_is_decoded_once_and_the_lattice_is_shared(self):
        def grib():
            field = np.ma.array([[1.0, 2.0], [3.0, 4.0]], mask=[[False, False], [True, False]])
            return {
                name: CountingMessage(field)
                for name in (
                    "Wind speed", "Wind direction",
                    "U component of wind", "V component of wind",
                )
            }

        gribio.GRID_CACHE.clear()
        self.addCleanup(gribio.GRID_CACHE.clear)
        first, second = grib(), grib()
        with patch.object(wind.pygrib, "open", side_effect=[FakeGribFile(first), FakeGribFile(second)]):
            data = wind.extract_wind("a.grib2")
            again = wind.extract_wind("b.grib2")

        for message in list(first.values()) + list(second.values()):
            self.assertEqual(message.decodes, 1)
        # The second file is on the same lattice: no rebuild.
        self.assertEqual(sum(m.lattices for m in first.values()), 1)
        self.assertEqual(sum(m.lattices for m in second.values()), 0)
        self.assertIs(again["lat"], data["lat"])
        self.assertEqual(data["lon"].dtype, np.float32)
        self.assertEqual(float(data["lon"][0, 1]), 11.0)
        self.assertTrue(np.isnan(data["speed"][1, 0]))
        self.assertTrue(data["mask"][1, 0])
        self.assertEqual(float(data["u"][1, 1]), 4.0)


class RetryWaitTests(unittest.TestCase):
    def test_backs_off_between_attempts_but_not_after_the_last(self):
        with patch.object(gribio.time, "sleep") as sleep:
            for attempt in (1, 2, 3):
                gribio.retry_wait(attempt, 3)
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [3.0, 6.0])


if __name__ == "__main__":
    unittest.main()
