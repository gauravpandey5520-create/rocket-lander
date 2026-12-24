"""Shared helpers for the test-suite (run with: python -m unittest discover -s tests)."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from rocket_lander.models import PlanetConfig, Scenario, ShipDesign  # noqa: E402
from rocket_lander.ship.catalog import load_parts, load_planets, load_scenarios, load_ships  # noqa: E402


def planet(pid: str) -> PlanetConfig:
    return load_planets()[pid]


def ship(sid: str) -> ShipDesign:
    return load_ships()[sid]


def scenario(sid: str, **changes) -> Scenario:
    return load_scenarios()[sid].copy(**changes)


def parts():
    return load_parts()
