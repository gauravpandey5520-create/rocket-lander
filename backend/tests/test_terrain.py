import unittest

import numpy as np

from rocket_lander.models import TerrainConfig
from rocket_lander.physics.terrain import Terrain, TerrainSampler


class TerrainTests(unittest.TestCase):
    def test_grid_is_deterministic(self):
        cfg = TerrainConfig.from_dict({"type": "craters", "amplitude": 150, "seed": 9})
        a = Terrain(cfg).grid(-500.0, 300.0, 8.0, 32)
        b = Terrain(cfg).grid(-500.0, 300.0, 8.0, 32)
        np.testing.assert_array_equal(a, b)
        self.assertEqual(a.shape, (33, 33))

    def test_different_seeds_differ(self):
        a = Terrain(TerrainConfig.from_dict({"type": "hills", "seed": 1})).grid(1000.0, 1000.0, 16.0, 16)
        b = Terrain(TerrainConfig.from_dict({"type": "hills", "seed": 2})).grid(1000.0, 1000.0, 16.0, 16)
        self.assertFalse(np.allclose(a, b))

    def test_landing_pad_is_flat_at_zero(self):
        for kind in ("flat", "hills", "mountains", "craters", "dunes", "canyon"):
            with self.subTest(kind=kind):
                t = Terrain(TerrainConfig.from_dict({"type": kind, "amplitude": 300, "pad_radius": 20}))
                r = np.linspace(0.0, 20.0, 9)[:, None]
                a = np.linspace(0.0, 2.0 * np.pi, 16, endpoint=False)[None, :]
                h = t.height(r * np.cos(a), r * np.sin(a))
                self.assertLess(float(np.abs(h).max()), 1e-9)

    def test_sampler_matches_render_triangulation(self):
        t = Terrain(TerrainConfig.from_dict({"type": "mountains", "amplitude": 400, "seed": 4}))
        s = TerrainSampler(t)
        grid = t.grid(200.0, 400.0, TerrainSampler.RES, 8).astype(float)
        # Lattice nodes reproduce the renderer's grid exactly.
        h, _ = s.query(np.array([200.0, 216.0, 202.0]), np.array([400.0, 400.0, 416.0]))
        np.testing.assert_allclose(h, [grid[0, 0], grid[0, 8], grid[8, 1]], atol=1e-3)
        # Inside a cell, heights follow the triangles (00,10,11) and (00,11,01).
        u, v = 0.75, 0.25  # u >= v -> first triangle
        expect = grid[0, 0] + u * (grid[0, 1] - grid[0, 0]) + v * (grid[1, 1] - grid[0, 1])
        h, n = s.query(np.array([200.0 + 2.0 * u]), np.array([400.0 + 2.0 * v]))
        self.assertAlmostEqual(float(h[0]), float(expect), places=3)
        self.assertAlmostEqual(float(np.linalg.norm(n[0])), 1.0, places=9)
        self.assertGreater(float(n[0][1]), 0.0)


if __name__ == "__main__":
    unittest.main()
