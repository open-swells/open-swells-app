"""Extract and publish wind fields carried inside GFS-Wave GRIB files."""

import logging

import numpy as np
import pygrib

from bundle import pack_grid
from gribio import decode, lat_lon_grid, select_messages

logger = logging.getLogger("GFSWaveContours")

WIND_NAMES = (
    "Wind speed",
    "Wind direction",
    "U component of wind",
    "V component of wind",
)


def extract_wind(filepath: str) -> dict:
    """Return the surface wind grid from a GFS-Wave GRIB2 file."""
    grbs = pygrib.open(filepath)
    try:
        found = select_messages(grbs, WIND_NAMES)
        if not all(found.values()):
            raise RuntimeError(f"Missing wind fields in {filepath}")
        messages = tuple(found[name][0] for name in WIND_NAMES)
        speed_msg, direction_msg, u_msg, v_msg = messages
        if len({message.validDate for message in messages}) != 1:
            raise ValueError("Mismatched valid times between wind fields")

        lons, lats = lat_lon_grid(speed_msg)
        speed, mask = decode(speed_msg)
        return {
            "lon": lons,
            "lat": lats,
            "speed": speed,
            "direction": decode(direction_msg)[0],
            "u": decode(u_msg)[0],
            "v": decode(v_msg)[0],
            "mask": mask,
            "valid_date": speed_msg.validDate,
        }
    finally:
        grbs.close()


def pack_wind(data: dict, *, stride: int = 10) -> dict[str, bytes]:
    """Pack coarse wind vectors for the wind bundle.

    Vars are ``s`` speed in m/s, ``d`` direction wind comes from in degrees
    true, and ``u``/``v`` vector components in m/s. A cell is stored only
    where all four are valid.
    """
    slices = np.s_[::stride, ::stride]
    speed = data["speed"][slices]
    direction = data["direction"][slices]
    u = data["u"][slices]
    v = data["v"][slices]
    valid = np.isfinite(speed) & np.isfinite(direction) & np.isfinite(u) & np.isfinite(v)
    mask = data.get("mask")
    if mask is not None:
        valid &= ~mask[slices]
    return {
        "s": pack_grid(speed, 0.1, valid),
        "d": pack_grid(np.round(direction) % 360, 1, valid),
        "u": pack_grid(u, 0.1, valid),
        "v": pack_grid(v, 0.1, valid),
    }
