from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from .schema import F, Model

TerrainType = Literal["flat", "hills", "mountains", "craters", "dunes", "canyon"]
TERRAIN_TYPES = ["flat", "hills", "mountains", "craters", "dunes", "canyon"]


@dataclass(kw_only=True)
class TerrainConfig(Model):
    type: Literal["flat", "hills", "mountains", "craters", "dunes", "canyon"] = "hills"
    amplitude: float = F(80.0, ge=0.0, le=3000.0, description="Typical relief height (m)")
    roughness: float = F(0.5, ge=0.0, le=1.0, description="Amount of small-scale detail (0..1)")
    seed: int = F(1, ge=0, le=1_000_000)
    pad_radius: float = F(20.0, ge=5.0, le=200.0, description="Radius of the flattened landing pad (m)")


@dataclass(kw_only=True)
class WindConfig(Model):
    speed: float = F(0.0, ge=0.0, le=100.0, description="Mean wind speed 10 m above ground (m/s)")
    direction: float = F(270.0, ge=0.0, le=360.0, description="Direction the wind blows FROM (deg, 0 = north)")
    gust_intensity: float = F(0.0, ge=0.0, le=1.0, description="Gust strength as a fraction of the mean speed")


@dataclass(kw_only=True)
class PlanetConfig(Model):
    id: str = "custom"
    name: str = "Custom"
    description: str = ""
    radius: float = F(6_371_000.0, ge=10_000.0, le=100_000_000.0, description="Planet radius (m)")
    surface_gravity: float = F(9.81, ge=0.01, le=100.0, description="Gravity at the surface (m/s^2)")
    surface_pressure: float = F(101_325.0, ge=0.0, le=20_000_000.0, description="Air pressure at the surface (Pa)")
    surface_temperature: float = F(288.0, ge=20.0, le=1000.0, description="Air temperature (K)")
    molar_mass: float = F(0.02897, ge=0.002, le=0.2, description="Mean molar mass of the air (kg/mol)")
    gamma: float = F(1.4, ge=1.0, le=1.7, description="Heat capacity ratio of the air")
    sky_color: str = "#3a78c9"
    horizon_color: str = "#a9c9e8"
    ground_color: str = "#5f7f3f"
    ground_color2: str = "#8a7a5a"
    terrain: TerrainConfig = F(default_factory=TerrainConfig)
    wind: WindConfig = F(default_factory=WindConfig)
