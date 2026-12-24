import os
import tempfile
import unittest

from helpers import parts, planet, scenario, ship
from rocket_lander.models import ValidationError
from rocket_lander.physics.world import World
from rocket_lander.scoring import evaluate
from rocket_lander import storage


class ScoringTests(unittest.TestCase):
    def test_gentle_landing_scores_high(self):
        w = World(planet("earth"), ship("hopper"),
                  scenario("hover_test", start_altitude=4.0, start_throttle=0.0, start_downrange=0.0), parts())
        w.advance(8.0)
        res = evaluate(w)
        self.assertTrue(res["success"])
        self.assertGreater(res["score"], 850)
        self.assertIn(res["grade"], ("S", "A"))

    def test_crash_scores_zero(self):
        w = World(planet("earth"), ship("hopper"),
                  scenario("hover_test", start_altitude=300.0, start_throttle=0.0, start_downrange=0.0), parts())
        w.advance(20.0)
        res = evaluate(w)
        self.assertFalse(res["success"])
        self.assertEqual(res["score"], 0)
        self.assertEqual(res["grade"], "F")


class StorageTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.environ["ROCKET_LANDER_SAVES"] = self.tmp.name

    def tearDown(self):
        os.environ.pop("ROCKET_LANDER_SAVES", None)
        self.tmp.cleanup()

    def test_round_trip_and_delete(self):
        info = storage.write_save("ships", "My Ship!", ship("hopper").to_dict())
        self.assertEqual(info["id"], "my-ship")
        listed = storage.list_saves("ships")
        self.assertEqual([s["id"] for s in listed], ["my-ship"])
        loaded = storage.load_save("ships", "my-ship")
        self.assertEqual(loaded["stack"], ship("hopper").to_dict()["stack"])
        self.assertTrue(storage.delete_save("ships", "my-ship"))
        self.assertEqual(storage.list_saves("ships"), [])

    def test_invalid_content_and_names_are_rejected(self):
        with self.assertRaises(ValidationError):
            storage.write_save("planets", "bad", {"surface_gravity": -1})
        with self.assertRaises(ValidationError):
            storage.write_save("ships", "../../evil", {"stack": []})
        with self.assertRaises(ValidationError):
            storage.write_save("secrets", "x", {})
        # Path tricks are neutralised by slugification.
        self.assertEqual(storage.slugify("../../evil"), "evil")


if __name__ == "__main__":
    unittest.main()
