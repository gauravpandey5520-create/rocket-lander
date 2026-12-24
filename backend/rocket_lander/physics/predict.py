"""Fast trajectory predictions (point-mass) used for auto-aiming scenarios and the autopilot."""

from __future__ import annotations

import math

import numpy as np

from .environment import Environment
from .forces import mach_factor
from .vessel import Vessel


def passive_cda(v: Vessel, brakes: bool, chutes: bool = False) -> float:
    """Drag area (Cd * A) of the ship falling engine/heat-shield first."""
    act = v.active
    cda = float((v.cd_bottom * v.exposed_bottom)[act].sum())
    if brakes:
        for i in v.airbrakes:
            if act[i]:
                spec = v.parts[i].pdef.airbrake
                cda += spec.cd * spec.area
        for i in v.fins:
            spec = v.parts[i].pdef.fin
            if act[i] and spec.deployable:
                cda += 0.8 * spec.area
    if chutes:
        for i in v.chutes:
            if act[i]:
                spec = v.parts[i].pdef.chute
                cda += spec.cd * math.pi * (0.5 * spec.canopy_diameter) ** 2
    return max(cda, 1e-3)


def powered_capable(v: Vessel, surface_pressure: float, surface_gravity: float) -> bool:
    """Could this ship land on its engines (now or after staging) at the surface?"""
    thrust = 0.0
    for i in v.engines:
        if v.active[i] and v.section_fuel(int(v.section[i])) > 0:
            spec = v.parts[i].pdef.engine
            thrust += max(0.0, spec.thrust_vac - surface_pressure * spec.exit_area)
    return thrust > 1.3 * v.mass * surface_gravity


def chute_plan(v: Vessel, powered: bool) -> list[tuple[float, float, float, float]]:
    """(Cd*A, max Mach, max q, deploy altitude) of parachutes the autopilot would use; open
    ones always count."""
    from .vessel import CHUTE_ARMED, CHUTE_DEPLOYING, CHUTE_OPEN, CHUTE_STOWED

    plan = []
    for k, i in enumerate(v.chutes):
        if not v.active[i]:
            continue
        spec = v.parts[i].pdef.chute
        cda = spec.cd * math.pi * (0.5 * spec.canopy_diameter) ** 2
        st = v.chute_state[k]
        if st in (CHUTE_DEPLOYING, CHUTE_OPEN):
            plan.append((cda, math.inf, math.inf, 0.0))
        elif st in (CHUTE_STOWED, CHUTE_ARMED) and (not powered or spec.max_mach > 1.2):
            plan.append((cda, spec.max_mach, spec.max_q, spec.deploy_altitude))
    return plan


def ballistic_range(env: Environment, mass: float, cda: float, altitude: float, speed: float,
                    fpa_deg: float, stop_altitude: float = 0.0, max_time: float = 7200.0,
                    chutes: list[tuple[float, float, float, float]] = ()) -> tuple[float, float]:
    """Horizontal distance flown (surface arc) and time until reaching stop_altitude.
    Parachutes in `chutes` open once below their Mach, dynamic-pressure and altitude limits."""
    g_r = env.radius
    fpa = math.radians(fpa_deg)
    vh = speed * math.cos(fpa)
    vy = speed * math.sin(fpa)
    y = altitude
    x = 0.0
    t = 0.0
    opened = [False] * len(chutes)
    while y > stop_altitude and t < max_time:
        atmo = env.atmosphere.at(y)
        s = math.hypot(vh, vy)
        dt = 0.02 if y < 2000 else 0.1 if atmo.density > 1e-4 else 0.5
        mach = s / atmo.speed_of_sound if atmo.density > 0 else 0.0
        mf = mach_factor(mach) if atmo.density > 0 else 1.0
        extra = 0.0
        for j, (c_area, c_mach, c_q, c_alt) in enumerate(chutes):
            if (not opened[j] and atmo.density > 1e-5 and mach < c_mach
                    and 0.5 * atmo.density * s * s < 0.9 * c_q and (c_alt <= 0.0 or y < c_alt)):
                opened[j] = True
            if opened[j]:
                extra += c_area
        k = 0.5 * atmo.density * s * (cda * mf + extra) / mass
        rr = g_r + y
        ah = -k * vh - vh * vy / rr
        ay = -k * vy - env.gravity(y) + vh * vh / rr
        vh += ah * dt
        vy += ay * dt
        x += vh * dt * g_r / rr
        y += vy * dt
        t += dt
        if vy > 0 and y > altitude + 50_000:
            break
    return x, t


def stopping_distance(speed: float, accel: float) -> float:
    return speed * speed / (2.0 * max(accel, 1e-6))


def horizontal(vec: np.ndarray) -> np.ndarray:
    return np.array([vec[0], 0.0, vec[2]])
