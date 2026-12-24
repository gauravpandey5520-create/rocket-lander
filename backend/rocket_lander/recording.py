"""Flight recorder: compact frames for replays plus telemetry for the result graphs."""

from __future__ import annotations

from .physics.world import World

FRAME_LOW = 1.0 / 20.0  # s between frames near the ground
FRAME_HIGH = 1.0 / 4.0  # s between frames high up (smooth motion, interpolated on replay)
TEL_INTERVAL = 0.25
TEMP_INTERVAL = 1.0
MAX_FRAMES = 80_000

TEL_KEYS = ["alt", "agl", "vs", "hs", "spd", "mach", "q", "g", "thr", "fuel", "heat", "tmax", "dist", "tilt", "thrust", "dv"]


class Recorder:
    def __init__(self):
        self.frames: list[dict] = []
        self.telemetry: list[list[float]] = []
        self.temps: list[list] = []
        self.gone_changes: list[list] = []
        self._last_gone: list[int] | None = None
        self.next_frame = 0.0
        self.next_tel = 0.0
        self.next_temp = 0.0

    def maybe_record(self, world: World) -> None:
        t = world.t
        if t >= self.next_tel:
            self.next_tel = t + TEL_INTERVAL
            tel = world.telemetry()
            self.telemetry.append([round(t, 2)] + [tel[k] for k in TEL_KEYS])
        if t >= self.next_temp:
            self.next_temp = t + TEMP_INTERVAL
            self.temps.append([round(t, 2), [round(float(x)) for x in world.vessel.temp]])
        if t >= self.next_frame and len(self.frames) < MAX_FRAMES:
            low = world.agl < 5000.0 or world.contact.touching or world.status != "flying"
            self.next_frame = t + (FRAME_LOW if low else FRAME_HIGH)
            vis = world.visual_state()
            gone = vis.pop("gone")
            if gone != self._last_gone:
                self.gone_changes.append([round(t, 3), gone])
                self._last_gone = gone
            vis.pop("tel", None)
            vis.pop("ap", None)
            self.frames.append(vis)

    def export(self, world: World, result: dict | None) -> dict:
        return {
            "version": 1,
            "duration": round(world.t, 3),
            "design": world.design.to_dict(),
            "planet": world.planet.to_dict(),
            "scenario": world.scenario.to_dict(),
            "layout": world.layout.to_json(),
            "indices": world.actuator_indices(),
            "frames": self.frames,
            "gone": self.gone_changes,
            "telemetry_keys": ["t"] + TEL_KEYS,
            "telemetry": self.telemetry,
            "temps": self.temps,
            "events": world.event_log,
            "result": result,
        }
