"""A live simulation session driven over a WebSocket.

Client -> server messages
  {"type": "start", "planet": {...}, "ship": {...}, "scenario": {...}}
  {"type": "controls", "controls": {...ControlInput...}}
  {"type": "command", "action": "stage|legs|brakes|rcs|sas|chutes|autopilot", "value": ...}
  {"type": "time", "paused": bool, "warp": float}
  {"type": "restart"}

Server -> client messages
  {"type": "init", ...}     layout and settings of the new flight
  {"type": "state", ...}    ~60 Hz snapshots (pose, actuators, telemetry, events)
  {"type": "end", ...}      landing evaluation once the flight is over
  {"type": "error", "message": ...}
"""

from __future__ import annotations

import asyncio
import json
import logging
import secrets
import time
from collections import OrderedDict

from ..models import ControlInput, PlanetConfig, Scenario, ShipDesign, ValidationError
from ..physics.world import FLYING, World
from ..recording import Recorder
from ..scoring import evaluate
from ..ship.assembly import DesignError
from ..ship.catalog import load_parts
from .http import WebSocket

log = logging.getLogger("rocket_lander.session")

TICK = 1.0 / 60.0
PHYSICS_BUDGET = 0.011  # s of wall time per tick that physics may use
WARPS = [0.1, 0.25, 0.5, 1.0, 2.0, 4.0, 10.0, 25.0, 50.0, 100.0]
POST_END_TIME = 8.0  # keep simulating debris and settling for a few seconds after the end
TEMP_EVERY = 6  # include part temperatures in every Nth snapshot


class SessionRegistry:
    """Keeps the most recent sessions so their replays can be downloaded after the flight."""

    def __init__(self, keep: int = 8):
        self.keep = keep
        self.sessions: OrderedDict[str, "SimSession"] = OrderedDict()

    def add(self, session: "SimSession") -> None:
        self.sessions[session.id] = session
        while len(self.sessions) > self.keep:
            self.sessions.popitem(last=False)

    def get(self, sid: str) -> "SimSession | None":
        return self.sessions.get(sid)


class SimSession:
    def __init__(self, ws: WebSocket, registry: SessionRegistry):
        self.ws = ws
        self.registry = registry
        self.id = secrets.token_hex(6)
        self.world: World | None = None
        self.recorder: Recorder | None = None
        self.config: dict | None = None
        self.paused = False
        self.warp = 1.0
        self.actual_warp = 1.0
        self.result: dict | None = None
        self.closed = False
        self._ticks = 0

    # ------------------------------------------------------------------ lifecycle
    async def run(self) -> None:
        self.registry.add(self)
        receiver = asyncio.create_task(self._receive_loop())
        try:
            await self._sim_loop()
        finally:
            receiver.cancel()

    async def _send(self, obj: dict) -> None:
        if not self.ws.closed:
            try:
                await self.ws.send_text(json.dumps(obj, separators=(",", ":")))
            except ConnectionError:
                self.closed = True

    async def _receive_loop(self) -> None:
        while True:
            msg = await self.ws.recv()
            if msg is None:
                self.closed = True
                return
            try:
                data = json.loads(msg) if isinstance(msg, str) else json.loads(msg.decode("utf-8"))
                await self._handle(data)
            except (ValidationError, DesignError, ValueError, KeyError, TypeError) as exc:
                await self._send({"type": "error", "message": str(exc)})
            except Exception as exc:  # pragma: no cover - keep the session alive
                log.exception("bad message")
                await self._send({"type": "error", "message": f"internal error: {exc}"})

    async def _handle(self, data: dict) -> None:
        kind = data.get("type")
        if kind == "start":
            await self._start(data)
        elif kind == "restart":
            if self.config is None:
                raise ValueError("nothing to restart")
            await self._start(self.config)
        elif kind == "controls":
            if self.world is not None:
                self.world.set_controls(ControlInput.from_dict(data.get("controls") or {}))
        elif kind == "command":
            if self.world is not None:
                self.world.command(str(data["action"]), data.get("value"))
        elif kind == "time":
            if "paused" in data:
                self.paused = bool(data["paused"])
            if "warp" in data:
                w = float(data["warp"])
                self.warp = min(WARPS, key=lambda x: abs(x - w))
        elif kind == "ping":
            await self._send({"type": "pong", "t": data.get("t")})
        else:
            raise ValueError(f"unknown message type {kind!r}")

    async def _start(self, data: dict) -> None:
        planet = PlanetConfig.from_dict(data["planet"])
        ship = ShipDesign.from_dict(data["ship"])
        scenario = Scenario.from_dict(data["scenario"])
        world = World(planet, ship, scenario, load_parts(), seed=int(data.get("seed", 0)))
        if data.get("autopilot"):
            world.set_autopilot("land")
        self.recorder = Recorder()
        world.recorder = self.recorder
        self.world = world
        self.config = {k: data[k] for k in ("planet", "ship", "scenario")}
        self.config["autopilot"] = bool(data.get("autopilot"))
        self.result = None
        self.paused = False
        self._ticks = 0
        parts = load_parts()
        used = sorted({p.pdef.id for p in world.layout.parts})
        await self._send({
            "type": "init",
            "session": self.id,
            "planet": planet.to_dict(),
            "ship": ship.to_dict(),
            "scenario": scenario.to_dict(),
            "layout": world.layout.to_json(),
            "indices": world.actuator_indices(),
            "parts": {pid: parts[pid].to_dict() for pid in used},
            "start_downrange": round(world.start_downrange, 1),
            "warps": WARPS,
            "tick": TICK,
        })
        self.recorder.maybe_record(world)

    # ------------------------------------------------------------------ simulation loop
    async def _sim_loop(self) -> None:
        loop = asyncio.get_running_loop()
        next_tick = loop.time()
        while not self.closed:
            world = self.world
            if world is not None:
                if not self.paused:
                    wall0 = time.perf_counter()
                    target = TICK * self.warp
                    done = world.advance(target, deadline=wall0 + PHYSICS_BUDGET)
                    self.actual_warp += (done / TICK - self.actual_warp) * 0.1
                    if world.status != FLYING and self.result is None:
                        self.result = evaluate(world)
                        await self._send({"type": "end", "result": self.result, "session": self.id})
                    if self.result is not None and world.t > (world.log.end_time or world.t) + POST_END_TIME:
                        self.paused = True
                self._ticks += 1
                snap = world.snapshot(include_temps=self._ticks % TEMP_EVERY == 0)
                snap["type"] = "state"
                snap["wall"] = round(time.monotonic(), 4)
                snap["paused"] = self.paused
                snap["warp"] = self.warp
                snap["actual_warp"] = round(self.actual_warp, 2)
                snap["ev"] = world.drain_events()
                await self._send(snap)
            next_tick += TICK
            delay = next_tick - loop.time()
            if delay < -0.25:
                next_tick = loop.time()
                delay = 0.0
            await asyncio.sleep(max(delay, 0.0))

    def replay(self) -> dict | None:
        if self.world is None or self.recorder is None:
            return None
        result = self.result or evaluate(self.world)
        return self.recorder.export(self.world, result)
