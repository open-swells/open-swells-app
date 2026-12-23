"""CPU inference path for SFNOWaveNet: same weights, same math, less work.

The pipeline host has no GPU and an Ivy Bridge Xeon (AVX, no AVX2/FMA).
There the straightforward model in sfno_model.py spends most of a step in
places that have nothing to do with the size of the network:

- The associated Legendre tables underflow towards the poles, and a matmul
  over denormal floats runs in microcode, ~10x slower. torch-harmonics also
  keeps the tables in float64 and converts them on every call.
- Half of each table is structurally zero (degree l < order m), and the rest
  is symmetric or antisymmetric about the equator, so a transform needs only
  about a quarter of the dense multiplications.
- Complex matmuls run at a third of the speed of the equivalent real ones.
- Full-grid 1x1 convolutions stream every intermediate through main memory;
  in bands of a few rows they stay in cache.

optimize_for_cpu() swaps in versions without those costs. Results agree with
the reference model to float32 rounding (tests/test_sfno_fast.py); training
and the checkpoint format are untouched.
"""

from __future__ import annotations

import torch
import torch.nn.functional as F
from torch import nn

# Legendre entries below this are dropped. They are ~18 orders of magnitude
# under the table's largest values, far below float32 resolution of any sum
# they take part in, but small enough to make products denormal.
LEGENDRE_FLOOR = 1e-20
# Orders m (or degrees l) are processed in batches padded to a common size;
# more batches waste less padding on the triangle but add call overhead.
SPECTRAL_BUCKETS = 10
# Grid rows per band in the pointwise layers.
BAND_ROWS = 8


def _buckets(size: int, count: int = SPECTRAL_BUCKETS) -> list[tuple[int, int]]:
    step = max(1, -(-size // count))
    return [(start, min(start + step, size)) for start in range(0, size, step)]


class FastSHT:
    """Real SHT and inverse over real-valued coefficient tensors.

    Coefficients are (mmax, 2 * channels, lmax) float32, with the real parts
    of all channels followed by the imaginary parts.
    """

    def __init__(self, sht: nn.Module, isht: nn.Module):
        self.nlat, self.nlon = sht.nlat, sht.nlon
        self.lmax, self.mmax = sht.lmax, sht.mmax
        if self.nlat % 2:
            raise ValueError("FastSHT needs an even number of latitudes")
        self.half = self.nlat // 2
        self.forward_tables = self._split(sht.weights.transpose(1, 2))  # (m, lat, l)
        self.inverse_tables = [
            (m0, m1, parity, first, table.transpose(1, 2).contiguous())
            for m0, m1, parity, first, table in self._split(isht.pct.transpose(1, 2))
        ]

    def _split(self, table: torch.Tensor) -> list[tuple[int, int, int, int, torch.Tensor]]:
        """Northern half of a (m, lat, l) table by bucket of m and parity.

        P_lm(-x) = (-1)^(l+m) P_lm(x), so degrees with l + m even need only
        the sum of the two hemispheres and the others only the difference.
        Degrees below the bucket's first are zero for all of its orders.
        parity is l + m0 mod 2; within a bucket m steps by 2 to share it.
        """
        flipped = table.flip(1)
        l_index = torch.arange(self.lmax)
        m_index = torch.arange(self.mmax)
        sign = 1.0 - 2.0 * ((l_index[None, :] + m_index[:, None]) % 2)
        error = (table - flipped * sign[:, None, :]).abs().max()
        if error > 1e-6 * table.abs().max():
            raise ValueError("Legendre table is not symmetric about the equator")
        out = []
        for m_start, m_stop in _buckets(self.mmax):
            for offset in (0, 1):
                m0 = m_start + offset
                if m0 >= m_stop:
                    continue
                for parity in (0, 1):
                    first = m0 + parity
                    if first >= self.lmax:
                        continue
                    part = table[m0:m_stop:2, : self.half, first::2].to(torch.float32)
                    part = torch.where(part.abs() < LEGENDRE_FLOOR, 0.0, part).contiguous()
                    out.append((m0, m_stop, parity, first, part))
        return out

    def analyze(self, x: torch.Tensor) -> torch.Tensor:
        """(channels, nlat, nlon) grid -> (mmax, 2 * channels, lmax)."""
        channels = x.shape[0]
        freq = torch.fft.rfft(x, dim=-1, norm="forward")[..., : self.mmax]
        # (m, re/im, channels, lat) -> (m, 2 * channels, lat)
        freq = torch.view_as_real(freq).permute(2, 3, 0, 1)
        freq = freq.reshape(self.mmax, 2 * channels, self.nlat)
        north, south = freq[..., : self.half], freq[..., self.half :].flip(-1)
        scale = 2.0 * torch.pi
        folded = (torch.add(north, south).mul_(scale), torch.sub(north, south).mul_(scale))
        coeff = x.new_zeros(self.mmax, 2 * channels, self.lmax)
        for m0, m1, parity, first, table in self.forward_tables:
            coeff[m0:m1:2, :, first::2] = torch.bmm(folded[parity][m0:m1:2], table)
        return coeff

    def synthesize(self, coeff: torch.Tensor) -> torch.Tensor:
        """(mmax, 2 * channels, lmax) -> (channels, nlat, nlon) grid."""
        channels = coeff.shape[1] // 2
        halves = [coeff.new_zeros(self.mmax, 2 * channels, self.half) for _ in range(2)]
        for m0, m1, parity, first, table in self.inverse_tables:
            halves[parity][m0:m1:2] = torch.bmm(coeff[m0:m1:2, :, first::2], table)
        even, odd = halves
        freq = torch.cat([even + odd, (even - odd).flip(-1)], dim=-1)
        freq = freq.view(self.mmax, 2, channels, self.nlat).permute(2, 3, 0, 1).contiguous()
        freq = torch.view_as_complex(freq)
        # Not every irfft backend ignores these imaginary parts by itself.
        freq[..., 0].imag.zero_()
        if self.nlon % 2 == 0 and self.nlon // 2 < self.mmax:
            freq[..., self.nlon // 2].imag.zero_()
        return torch.fft.irfft(freq, n=self.nlon, dim=-1, norm="forward")


class FastSpectralConv(nn.Module):
    """Drop-in for SphericalSpectralConv: grid -> SHT -> per-degree mix -> grid."""

    def __init__(self, spectral: nn.Module, transform: FastSHT):
        super().__init__()
        self.transform = transform
        real = spectral.weight_real.detach().permute(2, 1, 0)  # (l, in, out)
        imag = spectral.weight_imag.detach().permute(2, 1, 0)
        # Row vector [re, im] times this block matrix is the complex product.
        self.mix = torch.cat(
            [torch.cat([real, imag], dim=2), torch.cat([-imag, real], dim=2)], dim=1
        ).contiguous()

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return torch.stack([self._one(grid) for grid in x])

    def _one(self, x: torch.Tensor) -> torch.Tensor:
        t = self.transform
        coeff = t.analyze(x).permute(2, 0, 1).contiguous()  # (l, m, 2 * channels)
        mixed = torch.zeros_like(coeff)
        for l0, l1 in _buckets(t.lmax):
            orders = min(l1, t.mmax)  # m <= l
            mixed[l0:l1, :orders] = torch.bmm(coeff[l0:l1, :orders], self.mix[l0:l1])
        return t.synthesize(mixed.permute(1, 2, 0).contiguous())


class BandedConvs(nn.Module):
    """Run a stack of 1x1 convolutions and GELUs in bands of rows.

    A band's intermediates fit in cache, and staying in oneDNN's own memory
    layout between layers saves a reorder on each side of every convolution.
    With local, a depthwise PeriodicConv2d, that 3x3 layer runs first.
    """

    def __init__(self, layers: nn.Module, local: nn.Module | None = None, rows: int = BAND_ROWS):
        super().__init__()
        self.rows = rows
        self.pad = 0
        convs = list(layers) if isinstance(layers, nn.Sequential) else [layers]
        if local is not None:
            self.pad = local.dilation
            convs.insert(0, local.conv)
        self.ops: list[tuple | None] = []  # None is a GELU
        for layer in convs:
            if isinstance(layer, nn.Conv2d):
                weight, bias = layer.weight.detach(), layer.bias.detach()
                self.ops.append(
                    (weight.to_mkldnn(), bias.to_mkldnn(), layer.dilation, layer.groups)
                )
                self.out_channels = layer.out_channels
            elif isinstance(layer, nn.GELU):
                self.ops.append(None)
            elif not isinstance(layer, nn.Dropout):  # dropout is off in eval mode
                raise TypeError(f"BandedConvs cannot run {type(layer).__name__}")

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        height, pad = x.shape[2], self.pad
        out = x.new_empty(x.shape[0], self.out_channels, height, x.shape[3])
        if pad:
            x = F.pad(x, (pad, pad, 0, 0), mode="circular")
            x = F.pad(x, (0, 0, pad, pad), mode="replicate")
        for start in range(0, height, self.rows):
            stop = min(start + self.rows, height)
            band = x[:, :, start : stop + 2 * pad].contiguous().to_mkldnn()
            for op in self.ops:
                if op is None:
                    band = F.gelu(band)
                else:
                    weight, bias, dilation, groups = op
                    band = F.conv2d(band, weight, bias, dilation=dilation, groups=groups)
            out[:, :, start:stop] = band.to_dense()
        return out


def optimize_for_cpu(model: nn.Module) -> nn.Module:
    """Swap a loaded SFNOWaveNet's slow layers for the ones above, in place.

    For inference only: the new layers don't share the reference parameters.
    """
    model.eval()
    transform = FastSHT(model.sht, model.isht)
    for block in model.blocks:
        block.spectral = FastSpectralConv(block.spectral, transform)
        block.local = BandedConvs(block.local_proj, local=block.local)
        block.local_proj = nn.Identity()
        block.mlp = BandedConvs(block.mlp)
    model.encoder = BandedConvs(model.encoder)
    model.decoder = BandedConvs(model.decoder)
    # The float64 tables are only read by the layers just replaced.
    model.sht = model.isht = None
    return model
