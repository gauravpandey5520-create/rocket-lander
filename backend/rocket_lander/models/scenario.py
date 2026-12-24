from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from .schema import F, Model


@dataclass(kw_only=True)
class Scenario(Model):
    """Initial conditions of a flight. The landing pad is always at the world origin."""

    id: str = "custom"
    name: str = "Custom Scenario"
    description: str = ""
    kind: Literal["descent", "reentry", "hover"] = "descent"
    planet: str = "earth"
    ship: str = "hopper"
    start_altitude: float = F(3000.0, ge=1.0, le=400_000.0, description="Altitude above the pad (m)")
    start_speed: float = F(100.0, ge=0.0, le=12_000.0, description="Initial speed (m/s)")
    flight_path_angle: float = F(-45.0, ge=-90.0, le=30.0, description="Velocity angle above the horizon (deg)")
    heading: float = F(90.0, ge=0.0, le=360.0, description="Direction of travel (deg, 0 = north, 90 = east)")
    start_downrange: float = F(1000.0, ge=0.0, le=5_000_000.0, description="Horizontal distance to the pad (m)")
    auto_downrange: bool = False
    start_attitude: Literal["retrograde", "upright", "prograde"] = "retrograde"
    legs_deployed: bool = False
    brakes_deployed: bool = False
    start_throttle: float = F(0.0, ge=0.0, le=1.0)
    autopilot: bool = False
    time_limit: float = F(3600.0, ge=10.0, le=36_000.0, description="Flight time limit (s)")
