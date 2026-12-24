import math
import unittest

import numpy as np

from helpers import parts, planet, scenario, ship
from rocket_lander.models import ControlInput, ShipDesign
from rocket_lander.physics.constants import G0
from rocket_lander.physics.forces import engine_forces
from rocket_lander.physics.vessel import Vessel
from rocket_lander.physics.world import CRASHED, LANDED, World
from rocket_lander.ship.assembly import build_layout


def moon_world(design: ShipDesign, altitude: float, speed: float = 0.0, **kw) -> World:
    sc = scenario("lunar_landing", start_altitude=altitude, start_speed=speed, flight_path_angle=-90.0,
                  start_downrange=0.0, start_attitude="upright", **kw)
    return World(planet("moon"), design, sc, parts())


class MotionTests(unittest.TestCase):
    def test_free_fall_in_vacuum_matches_kinematics(self):
        w = moon_world(ship("lunar_lander"), 2000.0)
        y0 = float(w.vessel.pos[1])
        w.advance(10.0)
        g = planet("moon").surface_gravity
        self.assertAlmostEqual(float(w.vessel.vel[1]), -g * 10.0, delta=0.05)
        self.assertAlmostEqual(float(w.vessel.pos[1]), y0 - 0.5 * g * 100.0, delta=0.5)

    def test_engine_thrust_drops_with_ambient_pressure(self):
        v = Vessel(build_layout(ship("hopper"), parts()))
        k = 0
        spec = v.parts[v.engines[k]].pdef.engine
        v.throttle[k] = 1.0
        f_vac, _ = engine_forces(v, 0.0, 1e-3, 1.0, np.zeros((1, 2)), [])
        f_sl, _ = engine_forces(v, 101_325.0, 1e-3, 1.0, np.zeros((1, 2)), [])
        self.assertAlmostEqual(float(f_vac[1]), spec.thrust_vac, delta=1.0)
        self.assertAlmostEqual(float(f_sl[1]), spec.thrust_vac - 101_325.0 * spec.exit_area, delta=1.0)

    def test_burn_follows_rocket_equation(self):
        # Full-throttle burn in vacuum, far from the ground: delta-v must match Tsiolkovsky.
        w = moon_world(ship("lunar_lander"), 300_000.0)
        w.pilot.sas = False
        w.set_controls(ControlInput(throttle=1.0))
        m0 = w.vessel.mass
        v0 = float(w.vessel.vel[1])
        w.advance(20.0)
        m1 = w.vessel.mass
        spec = w.vessel.parts[w.vessel.engines[0]].pdef.engine
        dv_expected = spec.isp_vac * G0 * math.log(m0 / m1)
        g_loss = w.env.gravity(300_000.0) * 20.0
        dv = float(w.vessel.vel[1]) - v0 + g_loss
        self.assertAlmostEqual(dv, dv_expected, delta=0.02 * dv_expected)
        self.assertAlmostEqual(m0 - m1, spec.thrust_vac / (spec.isp_vac * G0) * 20.0, delta=5.0)

    def test_torque_free_rotation_conserves_angular_momentum(self):
        w = moon_world(ship("booster"), 200_000.0)
        w.pilot.sas = False
        v = w.vessel
        v.omega = np.array([0.3, 0.05, -0.2])
        L0 = v.rotation() @ (v.inertia @ v.omega)
        w.advance(5.0)
        L1 = v.rotation() @ (v.inertia @ v.omega)
        self.assertLess(float(np.linalg.norm(L1 - L0) / np.linalg.norm(L0)), 2e-3)


class LandingTests(unittest.TestCase):
    def test_ship_settles_on_its_legs(self):
        w = World(planet("earth"), ship("hopper"),
                  scenario("hover_test", start_altitude=4.0, start_throttle=0.0, start_downrange=0.0), parts())
        w.advance(8.0)
        self.assertEqual(w.status, LANDED)
        self.assertLess(w.tilt_deg(), 3.0)
        self.assertGreaterEqual(w.contact.legs_touching, 3)
        self.assertEqual(w.contact.hull_touching, 0)

    def test_hard_impact_destroys_the_ship(self):
        w = World(planet("earth"), ship("hopper"),
                  scenario("hover_test", start_altitude=300.0, start_throttle=0.0, start_downrange=0.0), parts())
        w.advance(20.0)
        self.assertEqual(w.status, CRASHED)
        self.assertTrue(any(e["type"] == "destroyed" for e in w.event_log))

    def test_violent_impact_does_not_catapult_the_wreck(self):
        w = moon_world(ship("lunar_lander"), 3000.0, speed=500.0)
        w.advance(30.0)
        self.assertLess(float(w.vessel.pos[1]), 50.0)
        self.assertLess(float(np.linalg.norm(w.vessel.vel)), 60.0)


class FailureAndStagingTests(unittest.TestCase):
    def test_heat_shield_ablates_and_protects(self):
        sc = scenario("earth_capsule")
        w = World(planet("earth"), ship("capsule_return"), sc, parts())
        w.set_autopilot("retrograde")
        shield = next(i for i, p in enumerate(w.vessel.parts) if p.category == "heatshield")
        abl0 = float(w.vessel.ablator[shield])
        w.advance(240.0)
        self.assertLess(float(w.vessel.ablator[shield]), abl0)
        self.assertTrue(w.vessel.active[shield])
        self.assertGreater(w.log.peak_heat, 100e3)

    def test_capsule_without_heat_shield_burns_up(self):
        design = ShipDesign.from_dict({"stack": [{"part": "capsule_s"}]})
        w = World(planet("earth"), design, scenario("earth_capsule", auto_downrange=False), parts())
        w.set_autopilot("retrograde")
        w.advance(260.0)
        self.assertEqual(w.status, CRASHED)
        self.assertTrue(any(e["type"] == "destroyed" and e["reason"] == "overheated" for e in w.event_log))

    def test_staging_drops_the_aeroshell_and_unblocks_the_engine(self):
        w = moon_world(ship("mars_lander"), 5000.0)
        v = w.vessel
        self.assertFalse(v.engine_unblocked[0])
        m0 = v.mass
        self.assertTrue(w.stage())
        self.assertTrue(v.engine_unblocked[0])
        self.assertEqual(len(w.debris), 1)
        self.assertAlmostEqual(m0 - v.mass, w.debris[0].mass, delta=1e-6)
        names = {v.parts[i].pdef.category for i in w.debris[0].uids}
        self.assertEqual(names, {"decoupler", "heatshield"})

    def test_legs_rip_off_at_high_dynamic_pressure(self):
        w = World(planet("earth"), ship("hopper"),
                  scenario("hover_test", start_altitude=3000.0, start_speed=250.0, start_throttle=0.0), parts())
        w.advance(1.0)
        self.assertTrue(any(e["type"] == "ripped" for e in w.event_log))


if __name__ == "__main__":
    unittest.main()
