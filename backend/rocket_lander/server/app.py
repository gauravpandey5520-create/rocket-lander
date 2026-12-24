"""HTTP routes: catalog, ship statistics, terrain grids, saves, replays and the sim WebSocket."""

from __future__ import annotations

import asyncio
import math
from functools import lru_cache
from pathlib import Path

import numpy as np

from .. import __version__
from ..models import PlanetConfig, Scenario, ShipDesign, TerrainConfig, ValidationError, WindConfig
from ..models.planet import TERRAIN_TYPES
from ..physics.environment import planet_derived
from ..physics.terrain import Terrain
from ..ship.catalog import load_parts, load_planets, load_scenarios, load_ships
from ..ship.stats import design_stats
from ..storage import KINDS, delete_save, list_saves, load_save, write_save
from .http import HttpError, HttpServer, Request, Response, Router, json_response
from .session import SessionRegistry, SimSession

MAX_GRID = 256


@lru_cache(maxsize=1)
def _catalog() -> dict:
    return {
        "version": __version__,
        "parts": [p.to_dict() for p in load_parts().values()],
        "planets": [p.to_dict() for p in load_planets().values()],
        "scenarios": [s.to_dict() for s in load_scenarios().values()],
        "ships": [s.to_dict() for s in load_ships().values()],
        "terrain_types": TERRAIN_TYPES,
        "schema": {
            "planet": PlanetConfig.describe(),
            "terrain": TerrainConfig.describe(),
            "wind": WindConfig.describe(),
            "scenario": Scenario.describe(),
        },
    }


@lru_cache(maxsize=32)
def _terrain(kind: str, amplitude: float, roughness: float, seed: int, pad_radius: float) -> Terrain:
    cfg = TerrainConfig.from_dict(
        {"type": kind, "amplitude": amplitude, "roughness": roughness, "seed": seed, "pad_radius": pad_radius}
    )
    return Terrain(cfg)


def _float(q: dict, key: str, default: float | None = None) -> float:
    if key not in q:
        if default is None:
            raise HttpError(400, f"missing query parameter '{key}'")
        return default
    try:
        val = float(q[key])
    except ValueError as exc:
        raise HttpError(400, f"bad number for '{key}'") from exc
    if not math.isfinite(val):
        raise HttpError(400, f"bad number for '{key}'")
    return val


def build_router(registry: SessionRegistry) -> Router:
    r = Router()

    r.add("GET", "/api/health", lambda req: json_response({"ok": True, "version": __version__}))
    r.add("GET", "/api/catalog", lambda req: json_response(_catalog()))

    async def ship_stats(req: Request) -> Response:
        body = req.json() or {}
        design = ShipDesign.from_dict(body.get("ship"))
        planet = PlanetConfig.from_dict(body.get("planet") or load_planets()["earth"].to_dict())
        stats = await asyncio.to_thread(design_stats, design, planet)
        return json_response(stats)

    r.add("POST", "/api/ship/stats", ship_stats)

    def derived(req: Request) -> Response:
        planet = PlanetConfig.from_dict((req.json() or {}).get("planet"))
        return json_response(planet_derived(planet))

    r.add("POST", "/api/planet/derived", derived)

    async def terrain_grid(req: Request) -> Response:
        q = req.query
        kind = q.get("type", "hills")
        if kind not in TERRAIN_TYPES:
            raise HttpError(400, f"unknown terrain type {kind}")
        n = int(_float(q, "n", 128))
        if not 2 <= n <= MAX_GRID:
            raise HttpError(400, f"n must be between 2 and {MAX_GRID}")
        step = _float(q, "step")
        if not 0.5 <= step <= 100_000:
            raise HttpError(400, "step out of range")
        terrain = _terrain(kind, _float(q, "amplitude", 80.0), _float(q, "roughness", 0.5),
                           int(_float(q, "seed", 1)), _float(q, "pad_radius", 20.0))
        grid = await asyncio.to_thread(terrain.grid, _float(q, "x0"), _float(q, "z0"), step, n)
        return Response(200, np.ascontiguousarray(grid, dtype="<f4").tobytes(), "application/octet-stream",
                        {"Cache-Control": "public, max-age=3600"})

    r.add("GET", "/api/terrain", terrain_grid)

    def check_kind(kind: str) -> str:
        if kind not in KINDS:
            raise HttpError(404, f"unknown save kind {kind}")
        return kind

    r.add("GET", "/api/saves/{kind}", lambda req: json_response(list_saves(check_kind(req.params["kind"]))))
    r.add("GET", "/api/saves/{kind}/{name}",
          lambda req: json_response(load_save(check_kind(req.params["kind"]), req.params["name"])))

    def put_save(req: Request) -> Response:
        kind = check_kind(req.params["kind"])
        if kind == "replays":
            raise HttpError(400, "save replays with POST /api/replay/{session}/save")
        return json_response(write_save(kind, req.params["name"], req.json()))

    r.add("PUT", "/api/saves/{kind}/{name}", put_save)

    def del_save(req: Request) -> Response:
        if not delete_save(check_kind(req.params["kind"]), req.params["name"]):
            raise HttpError(404, "no such save")
        return json_response({"deleted": True})

    r.add("DELETE", "/api/saves/{kind}/{name}", del_save)

    def session_replay(sid: str) -> dict:
        session = registry.get(sid)
        data = session.replay() if session else None
        if data is None:
            raise HttpError(404, "no replay for this session (it may have expired)")
        return data

    async def get_replay(req: Request) -> Response:
        data = await asyncio.to_thread(session_replay, req.params["session"])
        return json_response(data)

    r.add("GET", "/api/replay/{session}", get_replay)

    async def save_replay(req: Request) -> Response:
        body = req.json() or {}
        name = str(body.get("name") or "replay")
        data = await asyncio.to_thread(session_replay, req.params["session"])
        data["name"] = name
        return json_response(await asyncio.to_thread(write_save, "replays", name, data))

    r.add("POST", "/api/replay/{session}/save", save_replay)

    async def sim_socket(ws, req: Request) -> None:
        await SimSession(ws, registry).run()

    r.websocket("/ws/sim", sim_socket)
    return r


def create_server(static_dir: Path | None) -> HttpServer:
    return HttpServer(build_router(SessionRegistry()), static_dir)
