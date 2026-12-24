import math
import unittest

import numpy as np

from helpers import planet
from rocket_lander.physics.environment import Atmosphere, Environment, gravity_at, planet_derived


class AtmosphereTests(unittest.TestCase):
    def test_scale_heights_match_known_values(self):
        expected = {"earth": 8_430, "mars": 10_860, "venus": 15_940}
        for pid, h in expected.items():
            with self.subTest(planet=pid):
                self.assertAlmostEqual(Atmosphere(planet(pid)).scale_height, h, delta=0.02 * h)

    def test_earth_sea_level_density_and_speed_of_sound(self):
        atmo = Atmosphere(planet("earth"))
        self.assertAlmostEqual(atmo.rho0, 1.225, delta=0.01)
        self.assertAlmostEqual(atmo.speed_of_sound, 340.0, delta=2.0)

    def test_pressure_falls_by_e_per_scale_height(self):
        atmo = Atmosphere(planet("earth"))
        st = atmo.at(atmo.scale_height)
        self.assertAlmostEqual(st.pressure, atmo.p0 / math.e, delta=1.0)

    def test_moon_has_no_air(self):
        atmo = Atmosphere(planet("moon"))
        self.assertFalse(atmo.has_air)
        self.assertEqual(atmo.at(0.0).density, 0.0)

    def test_derived_values(self):
        d = planet_derived(planet("earth"))
        self.assertAlmostEqual(d["orbital_velocity"], 7905.0, delta=20.0)
        self.assertAlmostEqual(d["escape_velocity"], 11180.0, delta=30.0)


class GravityAndWindTests(unittest.TestCase):
    def test_inverse_square_gravity(self):
        self.assertAlmostEqual(gravity_at(9.81, 6_371_000.0, 6_371_000.0), 9.81 / 4.0, places=6)
        self.assertAlmostEqual(gravity_at(9.81, 6_371_000.0, 0.0), 9.81, places=9)

    def test_wind_blows_from_the_configured_direction(self):
        p = planet("earth").copy(wind=planet("earth").wind.copy(speed=10.0, direction=270.0, gust_intensity=0.0))
        env = Environment(p)
        w = env.wind.at(10.0)
        # Wind from the west (270 deg) blows toward the east (+X).
        self.assertGreater(w[0], 9.0)
        self.assertAlmostEqual(float(np.linalg.norm(w)), 10.0, delta=0.5)

    def test_no_wind_without_air(self):
        p = planet("moon").copy(wind=planet("moon").wind.copy(speed=20.0))
        self.assertEqual(float(np.linalg.norm(Environment(p).wind.at(100.0))), 0.0)


if __name__ == "__main__":
    unittest.main()
