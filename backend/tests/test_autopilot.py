"""Autopilot validation: every preset scenario must end in a safe landing.

These runs simulate whole flights (minutes of simulated time each) and take a while; set
ROCKET_LANDER_QUICK=1 to skip them.
"""

import os
import unittest

from rocket_lander.headless import run
from rocket_lander.physics.world import LANDED
from rocket_lander.ship.catalog import load_scenarios

QUICK = os.environ.get("ROCKET_LANDER_QUICK") == "1"

# Max distance from the pad (m) that counts as a good landing for each preset.
TARGETS = {
    "hover_test": 5.0,
    "lunar_landing": 10.0,
    "booster_landing": 250.0,
    "mars_edl": 50.0,
    "titan_descent": 50.0,
    "earth_capsule": 5000.0,
    "venus_descent": 2000.0,
}


@unittest.skipIf(QUICK, "ROCKET_LANDER_QUICK=1")
class AutopilotLandingTests(unittest.TestCase):
    def test_every_preset_lands(self):
        for sid in load_scenarios():
            with self.subTest(scenario=sid):
                world = run(sid, autopilot=True)
                self.assertEqual(world.status, LANDED, f"{sid}: {world.log.end_reason}")
                td = world.log.first_touchdown
                self.assertIsNotNone(td)
                self.assertLess(td["vertical_speed"], 8.0)
                self.assertLess(world.pad_distance(), TARGETS.get(sid, 1000.0))
                self.assertEqual(
                    [p for p in world.log.lost_parts if p["reason"] != "staged"], [],
                    f"{sid}: parts lost {world.log.lost_parts}",
                )


if __name__ == "__main__":
    unittest.main()
