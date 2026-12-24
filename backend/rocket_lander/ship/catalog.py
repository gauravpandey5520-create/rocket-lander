"""Loads the built-in parts, planets, scenarios and ship presets from the data folder."""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

from ..models import PartDef, PlanetConfig, Scenario, ShipDesign

DATA_DIR = Path(__file__).resolve().parent.parent / "data"


def _read(path: Path):
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


@lru_cache(maxsize=1)
def load_parts() -> dict[str, PartDef]:
    parts = [PartDef.from_dict(p) for p in _read(DATA_DIR / "parts.json")]
    return {p.id: p for p in parts}


@lru_cache(maxsize=1)
def load_planets() -> dict[str, PlanetConfig]:
    planets = [PlanetConfig.from_dict(p) for p in _read(DATA_DIR / "planets.json")]
    return {p.id: p for p in planets}


@lru_cache(maxsize=1)
def load_scenarios() -> dict[str, Scenario]:
    scenarios = [Scenario.from_dict(s) for s in _read(DATA_DIR / "scenarios.json")]
    return {s.id: s for s in scenarios}


@lru_cache(maxsize=1)
def load_ships() -> dict[str, ShipDesign]:
    ships = {}
    for path in sorted((DATA_DIR / "ships").glob("*.json")):
        design = ShipDesign.from_dict(_read(path))
        ships[design.id] = design
    return ships
