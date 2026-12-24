"""Planet environment: gravity, isothermal atmosphere and wind with gusts."""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

from ..models.planet import PlanetConfig
from .constants import R_GAS


def gravity_at(surface_gravity: float, radius: float, altitude: float) -> float:
    """Inverse-square gravity: g(h) = g0 * (R / (R + h))^2."""
    r = radius + max(altitude, -0.5 * radius)
    return surface_gravity * (radius / r) ** 2


@dataclass(frozen=True)
class AtmoState:
    pressure: float
    density: float
    temperature: float
    speed_of_sound: float


class Atmosphere:
    """Isothermal exponential atmosphere: P = P0 * exp(-h / H) with H = R T / (M g0)."""

    def __init__(self, planet: PlanetConfig):
        self.p0 = planet.surface_pressure
        self.temperature = planet.surface_temperature
        self.molar_mass = planet.molar_mass
        self.gamma = planet.gamma
        self.g0 = planet.surface_gravity
        self.scale_height = R_GAS * self.temperature / (self.molar_mass * self.g0)
        self.rho0 = self.p0 * self.molar_mass / (R_GAS * self.temperature)
        self.speed_of_sound = math.sqrt(self.gamma * R_GAS * self.temperature / self.molar_mass)
        self.has_air = self.p0 > 1e-6

    def at(self, altitude: float) -> AtmoState:
        if not self.has_air:
            return AtmoState(0.0, 0.0, self.temperature, self.speed_of_sound)
        h = max(altitude, -3.0 * self.scale_height)
        f = math.exp(-h / self.scale_height)
        return AtmoState(self.p0 * f, self.rho0 * f, self.temperature, self.speed_of_sound)

    def altitude_for_density(self, density: float) -> float:
        if not self.has_air or density <= 0:
            return math.inf
        return -self.scale_height * math.log(density / self.rho0)


def wind_toward_vector(direction_from_deg: float) -> np.ndarray:
    """Unit vector the wind blows toward, for a meteorological 'from' direction (0 = from north)."""
    d = math.radians(direction_from_deg)
    return np.array([-math.sin(d), 0.0, math.cos(d)])


class Wind:
    """Mean wind with a power-law altitude profile plus Ornstein-Uhlenbeck gusts."""

    GUST_TIME = 3.0

    def __init__(self, planet: PlanetConfig, seed: int = 0):
        self.speed = planet.wind.speed if planet.surface_pressure > 1e-6 else 0.0
        self.toward = wind_toward_vector(planet.wind.direction)
        self.sigma = planet.wind.gust_intensity * self.speed
        self.rng = np.random.default_rng(seed)
        self.gust = np.zeros(3)

    def step(self, dt: float) -> None:
        if self.sigma <= 0:
            return
        tau = self.GUST_TIME
        noise = self.rng.standard_normal(3) * np.array([1.0, 0.3, 1.0])
        self.gust += -self.gust * (dt / tau) + self.sigma * math.sqrt(2.0 * dt / tau) * noise

    @staticmethod
    def profile(altitude_agl: float) -> float:
        return min(max((max(altitude_agl, 0.5) / 10.0) ** (1.0 / 7.0), 0.25), 2.0)

    def at(self, altitude_agl: float) -> np.ndarray:
        if self.speed <= 0:
            return np.zeros(3)
        return (self.toward * self.speed + self.gust) * self.profile(altitude_agl)


class Environment:
    """Bundles everything the planet contributes to the simulation."""

    def __init__(self, planet: PlanetConfig, seed: int = 0):
        self.planet = planet
        self.radius = planet.radius
        self.g0 = planet.surface_gravity
        self.atmosphere = Atmosphere(planet)
        self.wind = Wind(planet, seed)
        # Sutton-Graves constant: ~1.74e-4 for N2/O2 air, ~1.90e-4 for CO2.
        frac = (planet.molar_mass - 0.029) / (0.044 - 0.029)
        self.sutton_graves_k = 1.7415e-4 + min(max(frac, 0.0), 1.0) * (1.9027e-4 - 1.7415e-4)

    def gravity(self, altitude: float) -> float:
        return gravity_at(self.g0, self.radius, altitude)


def planet_derived(planet: PlanetConfig) -> dict:
    """Handy derived quantities shown in the planet editor."""
    atmo = Atmosphere(planet)
    g, r = planet.surface_gravity, planet.radius
    return {
        "scale_height": atmo.scale_height if atmo.has_air else None,
        "surface_density": atmo.rho0,
        "speed_of_sound": atmo.speed_of_sound if atmo.has_air else None,
        "escape_velocity": math.sqrt(2.0 * g * r),
        "orbital_velocity": math.sqrt(g * r),
        "pressure_atm": planet.surface_pressure / 101_325.0,
    }
