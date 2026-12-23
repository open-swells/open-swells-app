"""Shared helpers for reading GRIB2 messages with pygrib.

pygrib does not cache anything on a message: every ``.values`` access
decodes the JPEG2000 payload again (0.15-0.3 s for a global wave grid) and
every ``latlons()`` call rebuilds the lattice (~0.2 s). A forecast hour
reads 34 fields from two files and decoding them is most of its processing
time, so a field's values and mask come from one decode (decode) and a
lattice is built once per process (lat_lon_grid).

The OpenJPEG build inside pygrib's wheels is slow (0.6-1.4 s per field on
the pipeline host). decode() therefore unpacks the messages NOAA's wave
model uses itself, with imagecodecs' build of the same library, and leaves
anything else to pygrib. Both give bit-identical arrays.
"""

import struct
import time

import numpy as np

try:
    from imagecodecs import jpeg2k_decode
except ImportError:  # slower, same results
    jpeg2k_decode = None

# Grid definition -> (lon, lat) float32 2-D arrays. A run's files all share
# a few lattices, so each worker process builds each one once.
GRID_CACHE: dict[tuple, tuple[np.ndarray, np.ndarray]] = {}


def retry_wait(attempt: int, attempts: int, base_seconds: float = 3.0) -> None:
    """Pause before retrying a failed download: 3 s, 6 s, 12 s, ...

    NOMADS rate-limits bursts and drops connections for a few seconds at a
    time; retrying at once tends to fail the same way, and three failures
    cost the run that forecast hour. No wait after the last attempt.
    """
    if attempt < attempts:
        time.sleep(base_seconds * 2 ** (attempt - 1))


def _grid_cache_key(msg) -> tuple:
    keys = []
    for attr in (
        "gridType",
        "Ni",
        "Nj",
        "latitudeOfFirstGridPointInDegrees",
        "longitudeOfFirstGridPointInDegrees",
        "latitudeOfLastGridPointInDegrees",
        "longitudeOfLastGridPointInDegrees",
    ):
        try:
            value = msg[attr]
        except (KeyError, AttributeError, TypeError):
            value = getattr(msg, attr, None)
        if isinstance(value, (int, float)):
            keys.append(float(value))
        else:
            keys.append(value)
    return tuple(keys)


def lat_lon_grid(msg) -> tuple[np.ndarray, np.ndarray]:
    """The message's (lon, lat) lattice as float32 2-D arrays, cached."""
    key = _grid_cache_key(msg)
    cached = GRID_CACHE.get(key)
    if cached is not None:
        return cached
    lats, lons = msg.latlons()
    grid = (np.array(lons, dtype=np.float32), np.array(lats, dtype=np.float32))
    GRID_CACHE[key] = grid
    return grid


def select_messages(grbs, names) -> dict[str, list]:
    """Messages by name, in file order, from one pass over an open file.

    grbs.select() walks and re-parses the whole file on every call.
    """
    found: dict[str, list] = {name: [] for name in names}
    grbs.seek(0)
    for msg in grbs:
        name = msg.name
        if name in found:
            found[name].append(msg)
    return found


def _sign_magnitude(raw: int) -> int:
    """GRIB's 16-bit signed integers: a sign bit, then the magnitude."""
    return -(raw & 0x7FFF) if raw & 0x8000 else raw


def _decode_jpeg2000(message: bytes) -> tuple[np.ndarray, np.ndarray] | None:
    """Unpack a one-field GRIB2 message on a regular lat/lon grid, JPEG2000
    packed (data representation template 5.40), or None if it isn't one."""
    if message[:4] != b"GRIB" or message[7] != 2:
        return None
    sections: dict[int, memoryview] = {}
    view = memoryview(message)
    pos = 16
    while view[pos : pos + 4] != b"7777":
        length, number = struct.unpack_from(">IB", view, pos)
        if number in sections or length < 5:
            return None  # several fields in one message, or malformed
        sections[number] = view[pos : pos + length]
        pos += length
    grid, packing, bitmap, data = (sections.get(n) for n in (3, 5, 6, 7))
    if grid is None or packing is None or bitmap is None or data is None:
        return None

    if struct.unpack_from(">H", grid, 12)[0] != 0:  # not regular lat/lon
        return None
    ni, nj = struct.unpack_from(">II", grid, 30)
    if grid[71] != 0:  # rows not stored west -> east, north -> south
        return None
    count, template = struct.unpack_from(">IH", packing, 5)
    if template != 40:
        return None
    reference, binary, decimal, bits = struct.unpack_from(">fHHB", packing, 11)
    if bits == 0:  # constant field, no image
        return None

    if bitmap[5] == 0:
        present = np.unpackbits(np.frombuffer(bitmap, np.uint8, offset=6), count=ni * nj)
        present = present.astype(bool)
    elif bitmap[5] == 255:
        present = np.ones(ni * nj, dtype=bool)
    else:
        return None
    packed = jpeg2k_decode(data[5:], numthreads=1).ravel()
    if packed.size != count or np.count_nonzero(present) != count:
        return None

    # The same double-precision steps as ecCodes, so results match exactly.
    decimal = _sign_magnitude(decimal)
    decimal_factor = 1.0 / 10.0**decimal if decimal >= 0 else 10.0**-decimal
    unpacked = (packed * 2.0 ** _sign_magnitude(binary) + reference) * decimal_factor
    values = np.full(ni * nj, np.nan, dtype=np.float32)
    values[present] = unpacked
    return values.reshape(nj, ni), ~present.reshape(nj, ni)


def decode(msg) -> tuple[np.ndarray, np.ndarray]:
    """Decode a message once: (float32 values with NaN where masked, mask)."""
    if jpeg2k_decode is not None and hasattr(msg, "tostring"):
        decoded = _decode_jpeg2000(msg.tostring())
        if decoded is not None:
            return decoded
    values = msg.values
    return (
        np.ma.filled(values, np.nan).astype(np.float32),
        np.ma.getmaskarray(values),
    )
