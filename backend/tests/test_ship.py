import math
import unittest

import numpy as np

from helpers import parts, planet, ship
from rocket_lander.models import ShipDesign, ValidationError
from rocket_lander.physics.vessel import Vessel
from rocket_lander.ship.assembly import DesignError, build_layout, leg_foot, local_inertia, mass_properties
from rocket_lander.ship.stats import design_stats


class SchemaTests(unittest.TestCase):
    def test_rejects_bad_symmetry_and_ranges(self):
        with self.assertRaises(ValidationError):
            ShipDesign.from_dict({"stack": [{"part": "tank_xs", "radial": [{"part": "fin_s", "count": 5}]}]})
        with self.assertRaises(ValidationError):
            ShipDesign.from_dict({"stack": [{"part": "tank_xs", "fill": 1.5}]})
        with self.assertRaises(ValidationError):
            ShipDesign.from_dict({"stack": []})
        with self.assertRaises(ValidationError):
            ShipDesign.from_dict({"stack": [{"part": 3}]})

    def test_round_trip(self):
        d = ship("booster")
        self.assertEqual(ShipDesign.from_dict(d.to_dict()), d)


class AssemblyTests(unittest.TestCase):
    def test_stack_is_laid_out_top_to_bottom(self):
        lay = build_layout(ship("hopper"), parts())
        stack = [p for p in lay.parts if not p.is_radial]
        self.assertAlmostEqual(stack[-1].y_bot, 0.0)
        self.assertAlmostEqual(stack[0].y_top, lay.height)
        for upper, lower in zip(stack, stack[1:]):
            self.assertAlmostEqual(upper.y_bot, lower.y_top)

    def test_radial_parts_are_symmetric(self):
        v = Vessel(build_layout(ship("booster"), parts()))
        self.assertAlmostEqual(float(v.com[0]), 0.0, places=9)
        self.assertAlmostEqual(float(v.com[2]), 0.0, places=9)

    def test_cylinder_inertia(self):
        lay = build_layout(ShipDesign.from_dict({"stack": [{"part": "tank_s_long"}]}), parts())
        p = lay.parts[0]
        m = np.array([4050.0])
        total, com, inertia = mass_properties(np.array([p.center]), m, local_inertia(lay.parts, m))
        r, length = 0.625, 3.75
        self.assertAlmostEqual(inertia[0, 0], 4050.0 * (3 * r * r + length * length) / 12.0, places=6)
        self.assertAlmostEqual(inertia[1, 1], 0.5 * 4050.0 * r * r, places=6)

    def test_deployed_leg_reaches_below_the_engine(self):
        lay = build_layout(ship("hopper"), parts())
        legs = [p for p in lay.parts if p.pdef.leg is not None]
        self.assertEqual(len(legs), 4)
        for leg in legs:
            foot = leg_foot(leg, 1.0)
            self.assertLess(foot[1], 0.0)  # below the engine nozzle at y = 0
            self.assertGreater(math.hypot(foot[0], foot[2]), 1.5)

    def test_radial_part_in_stack_is_rejected(self):
        with self.assertRaises(DesignError):
            build_layout(ShipDesign.from_dict({"stack": [{"part": "leg_s"}]}), parts())


class StatsTests(unittest.TestCase):
    def test_booster_cannot_hover(self):
        st = design_stats(ship("booster"), planet("earth"))
        self.assertTrue(st["ok"])
        self.assertTrue(any("hoverslam" in w["text"] for w in st["warnings"]))
        self.assertGreater(st["stages"][0]["dv_surface"], 1000.0)

    def test_mars_lander_stages(self):
        st = design_stats(ship("mars_lander"), planet("mars"))
        self.assertEqual(len(st["stages"]), 2)
        self.assertIsNone(st["stages"][0]["engine"])  # engine blocked by the aeroshell
        self.assertIn("Entry Aeroshell (4.5 m)", st["stages"][0]["separation"]["drops"])
        self.assertGreater(st["stages"][1]["dv_vac"], 2000.0)

    def test_vacuum_engine_is_too_weak_at_sea_level(self):
        st = design_stats(ship("lunar_lander"), planet("earth"))
        self.assertTrue(any("too weak" in w["text"] for w in st["warnings"]))

    def test_huge_vacuum_nozzle_makes_no_thrust_on_venus(self):
        design = ShipDesign.from_dict({"stack": [{"part": "probe_core_s"}, {"part": "tank_m_short"}, {"part": "engine_m_vac"}]})
        st = design_stats(design, planet("venus"))
        self.assertTrue(any("no thrust" in w["text"] for w in st["warnings"]))

    def test_short_legs_warning(self):
        design = ShipDesign.from_dict({"stack": [
            {"part": "probe_core_s"},
            {"part": "tank_s_long", "radial": [{"part": "leg_s", "count": 4, "position": 0.2}]},
            {"part": "engine_s_sl"},
        ]})
        st = design_stats(design, planet("earth"))
        self.assertTrue(any("too short" in w["text"] for w in st["warnings"]))


if __name__ == "__main__":
    unittest.main()
