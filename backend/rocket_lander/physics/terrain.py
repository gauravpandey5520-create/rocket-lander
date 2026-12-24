"""Procedural terrain shared by the physics (contact) and the renderer (height grids).

Heights are relative to the landing pad, which sits at the world origin at height 0. The
renderer draws grids of samples produced by :meth:`Terrain.grid`; the physics samples the
finest grid lattice through :class:`TerrainSampler` and triangulates each cell exactly like the
renderer does, so landing legs touch the ground exactly where it is drawn.
"""

from __future__ import annotations

import math
from collections import OrderedDict

import numpy as np

from ..models.planet import TerrainConfig

_M32 = np.int64(0xFFFFFFFF)
_GX = np.cos(np.arange(16) * (2.0 * math.pi / 16.0))
_GZ = np.sin(np.arange(16) * (2.0 * math.pi / 16.0))


def _hash(ix: np.ndarray, iz: np.ndarray, seed: int) -> np.ndarray:
    h = (ix * np.int64(374761393) + iz * np.int64(668265263) + np.int64(seed) * np.int64(1442695041)) & _M32
    h = ((h ^ (h >> np.int64(13))) * np.int64(1274126177)) & _M32
    return h ^ (h >> np.int64(16))


def _unit(h: np.ndarray) -> np.ndarray:
    return h.astype(np.float64) / 4294967296.0


def perlin(x: np.ndarray, z: np.ndarray, seed: int) -> np.ndarray:
    """2D gradient noise in roughly [-1, 1]."""
    x0 = np.floor(x)
    z0 = np.floor(z)
    fx = x - x0
    fz = z - z0
    ix = x0.astype(np.int64)
    iz = z0.astype(np.int64)

    def corner(ox: int, oz: int) -> np.ndarray:
        h = _hash(ix + ox, iz + oz, seed) & np.int64(15)
        return _GX[h] * (fx - ox) + _GZ[h] * (fz - oz)

    n00 = corner(0, 0)
    n10 = corner(1, 0)
    n01 = corner(0, 1)
    n11 = corner(1, 1)
    u = fx * fx * fx * (fx * (fx * 6.0 - 15.0) + 10.0)
    v = fz * fz * fz * (fz * (fz * 6.0 - 15.0) + 10.0)
    a = n00 + u * (n10 - n00)
    b = n01 + u * (n11 - n01)
    return (a + v * (b - a)) * 1.4


def _band(wavelength: float, min_wavelength: float) -> float:
    """Fade out octaves that a grid with the given sample spacing cannot represent."""
    if min_wavelength <= 0:
        return 1.0
    return min(max(wavelength / min_wavelength - 1.0, 0.0), 1.0)


def _smoothstep(e0: float, e1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def fbm(x, z, wavelength, octaves, gain, seed, min_wl=0.0) -> np.ndarray:
    total = np.zeros_like(x, dtype=np.float64)
    amp, norm, wl = 1.0, 0.0, wavelength
    for i in range(octaves):
        norm += amp
        w = _band(wl, min_wl)
        if w > 0:
            total += (amp * w) * perlin(x / wl, z / wl, seed + 101 * i)
        amp *= gain
        wl *= 0.5
    return total / norm


def ridged(x, z, wavelength, octaves, gain, seed, min_wl=0.0) -> np.ndarray:
    total = np.zeros_like(x, dtype=np.float64)
    amp, norm, wl = 1.0, 0.0, wavelength
    for i in range(octaves):
        norm += amp
        w = _band(wl, min_wl)
        if w > 0:
            n = 1.0 - np.abs(perlin(x / wl, z / wl, seed + 31 * i))
            total += (amp * w) * (n * n - 0.45)
        amp *= gain
        wl *= 0.5
    return total / norm


class Terrain:
    """Deterministic height field h(x, z) in metres for a terrain configuration."""

    OCTAVES = 10

    def __init__(self, cfg: TerrainConfig):
        self.cfg = cfg
        self.amp = cfg.amplitude
        self.gain = 0.30 + 0.32 * cfg.roughness
        self.seed = cfg.seed
        self.pad_radius = cfg.pad_radius
        self._offset = 0.0
        self._offset = float(self._natural(np.zeros(1), np.zeros(1), 0.0)[0])

    # -- terrain types -------------------------------------------------------------------
    def _natural(self, x: np.ndarray, z: np.ndarray, min_wl: float) -> np.ndarray:
        t = self.cfg.type
        a, g, s, o = self.amp, self.gain, self.seed, self.OCTAVES
        if t == "flat":
            return a * 0.15 * fbm(x, z, 3000.0, o, g, s, min_wl)
        if t == "hills":
            return a * 1.3 * fbm(x, z, 2500.0, o, g, s, min_wl)
        if t == "mountains":
            return a * (2.2 * ridged(x, z, 7000.0, o, g, s, min_wl) + 0.5 * fbm(x, z, 1200.0, o, g, s + 7, min_wl))
        if t == "craters":
            base = a * 0.35 * fbm(x, z, 2000.0, o, g, s, min_wl)
            return base + self._craters(x, z, min_wl)
        if t == "dunes":
            return self._dunes(x, z, min_wl)
        if t == "canyon":
            return self._canyon(x, z, min_wl)
        raise ValueError(f"unknown terrain type {t}")

    def _craters(self, x, z, min_wl) -> np.ndarray:
        out = np.zeros_like(x, dtype=np.float64)
        depth_scale = self.amp / 150.0
        rough = 0.5 + self.cfg.roughness
        for layer, cell in enumerate((1600.0, 420.0, 110.0, 30.0)):
            if cell < 2.0 * min_wl:
                break
            density = min(0.85, 0.35 * rough + 0.1 * layer)
            seed = self.seed * 7 + 1000 * (layer + 1)
            cx = np.floor(x / cell).astype(np.int64)
            cz = np.floor(z / cell).astype(np.int64)
            for ox in (-1, 0, 1):
                for oz in (-1, 0, 1):
                    ix = cx + ox
                    iz = cz + oz
                    h1 = _unit(_hash(ix, iz, seed))
                    present = h1 < density
                    if not present.any():
                        continue
                    px = (ix + 0.25 + 0.5 * _unit(_hash(ix, iz, seed + 1))) * cell
                    pz = (iz + 0.25 + 0.5 * _unit(_hash(ix, iz, seed + 2))) * cell
                    radius = cell * (0.10 + 0.17 * _unit(_hash(ix, iz, seed + 3)))
                    d = np.hypot(x - px, z - pz) / radius
                    bowl = np.where(d < 1.0, d * d - 1.0, 0.0)
                    rim = 0.22 * np.exp(-(((d - 1.0) / 0.35) ** 2))
                    out += np.where(present, (0.7 * bowl + rim) * radius * 0.45 * depth_scale, 0.0)
        return out

    def _dunes(self, x, z, min_wl) -> np.ndarray:
        theta = (self.seed * 0.618) % math.pi
        wl = 320.0
        warp = 0.6 * fbm(x, z, 1500.0, 3, 0.5, self.seed + 5, min_wl)
        s = (x * math.cos(theta) + z * math.sin(theta)) / wl + warp
        f = s - np.floor(s)
        p = np.where(f < 0.72, f / 0.72, (1.0 - f) / 0.28)
        p = p * p * (3.0 - 2.0 * p)
        weight = _band(wl, min_wl) if min_wl > 0 else 1.0
        return self.amp * ((p - 0.5) * weight + 0.5 * fbm(x, z, 2200.0, self.OCTAVES, self.gain, self.seed, min_wl))

    def _canyon(self, x, z, min_wl) -> np.ndarray:
        hills = self.amp * 0.7 * fbm(x, z, 2500.0, self.OCTAVES, self.gain, self.seed, min_wl)
        centre = 650.0 + 380.0 * np.sin(x / 2300.0 + self.seed) + 500.0 * fbm(x, z * 0.0, 6000.0, 3, 0.5, self.seed + 9, min_wl)
        d = np.abs(z - centre)
        width = 260.0
        cut = 1.0 - _smoothstep(width * 0.35, width, d)
        terraces = np.floor(cut * 4.0) / 4.0 * 0.35 + cut * 0.65
        return hills - self.amp * 2.8 * terraces

    # -- public API ----------------------------------------------------------------------
    def height(self, x, z, min_wavelength: float = 0.0) -> np.ndarray:
        x = np.asarray(x, dtype=np.float64)
        z = np.asarray(z, dtype=np.float64)
        h = self._natural(x, z, min_wavelength) - self._offset
        r = np.hypot(x, z)
        w = _smoothstep(self.pad_radius * 1.5, self.pad_radius * 10.0, r)
        return h * w

    def grid(self, x0: float, z0: float, step: float, n: int) -> np.ndarray:
        """(n+1) x (n+1) heights, row-major with rows along +Z and columns along +X."""
        xs = x0 + step * np.arange(n + 1)
        zs = z0 + step * np.arange(n + 1)
        gx, gz = np.meshgrid(xs, zs)
        return self.height(gx, gz, min_wavelength=2.0 * step).astype(np.float32)


class TerrainSampler:
    """Exact height/normal queries on the finest render lattice (cached in blocks)."""

    RES = 2.0
    BLOCK = 32
    MAX_BLOCKS = 512

    def __init__(self, terrain: Terrain):
        self.terrain = terrain
        self._blocks: OrderedDict[tuple[int, int], np.ndarray] = OrderedDict()

    def _block(self, bx: int, bz: int) -> np.ndarray:
        key = (bx, bz)
        blk = self._blocks.get(key)
        if blk is not None:
            self._blocks.move_to_end(key)
            return blk
        n = self.BLOCK
        x0 = bx * n * self.RES
        z0 = bz * n * self.RES
        blk = self.terrain.grid(x0, z0, self.RES, n).astype(np.float64)
        self._blocks[key] = blk
        if len(self._blocks) > self.MAX_BLOCKS:
            self._blocks.popitem(last=False)
        return blk

    def _nodes(self, ix: np.ndarray, iz: np.ndarray) -> np.ndarray:
        n = self.BLOCK
        bx = ix // n
        bz = iz // n
        out = np.empty(ix.shape, dtype=np.float64)
        keys = bx * 1_000_003 + bz
        for key in np.unique(keys):
            sel = keys == key
            bxi = int(bx[sel][0])
            bzi = int(bz[sel][0])
            blk = self._block(bxi, bzi)
            out[sel] = blk[iz[sel] - bzi * n, ix[sel] - bxi * n]
        return out

    def query(self, x, z) -> tuple[np.ndarray, np.ndarray]:
        """Heights (N,) and unit normals (N, 3) at points (x, z)."""
        x = np.atleast_1d(np.asarray(x, dtype=np.float64))
        z = np.atleast_1d(np.asarray(z, dtype=np.float64))
        s = self.RES
        gx = x / s
        gz = z / s
        ix = np.floor(gx).astype(np.int64)
        iz = np.floor(gz).astype(np.int64)
        u = gx - ix
        v = gz - iz
        h00 = self._nodes(ix, iz)
        h10 = self._nodes(ix + 1, iz)
        h01 = self._nodes(ix, iz + 1)
        h11 = self._nodes(ix + 1, iz + 1)
        upper = u >= v  # triangle (00, 10, 11); otherwise triangle (00, 11, 01)
        h = np.where(upper, h00 + u * (h10 - h00) + v * (h11 - h10), h00 + v * (h01 - h00) + u * (h11 - h01))
        nx = np.where(upper, -(h10 - h00), -(h11 - h01))
        nz = np.where(upper, -(h11 - h10), -(h01 - h00))
        normals = np.stack([nx, np.full_like(nx, s), nz], axis=-1)
        normals /= np.linalg.norm(normals, axis=-1, keepdims=True)
        return h, normals

    def height_at(self, x: float, z: float) -> float:
        return float(self.query(np.array([x]), np.array([z]))[0][0])
