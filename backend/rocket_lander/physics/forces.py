"""Force models: aerodynamics (hull, fins, grid fins, airbrakes, legs), parachutes,
engines and RCS. All forces and torques are returned in body coordinates about the
vessel's centre of mass.
"""

from __future__ import annotations

import math

import numpy as np

from .constants import G0
from .environment import AtmoState
from .math3d import cross3, cross_n
from .vessel import (
    CHUTE_ARMED,
    CHUTE_DEPLOYING,
    CHUTE_OPEN,
    CHUTE_RIPPED,
    Vessel,
)

# Transonic drag rise: multiplier on drag coefficients versus Mach number.
MACH_X = np.array([0.0, 0.8, 1.05, 1.2, 2.0, 3.0, 6.0])
MACH_F = np.array([1.0, 1.0, 1.9, 1.85, 1.5, 1.35, 1.3])
FIN_CN_SLOPE = 2.4  # normal-force slope of a fin per radian at small angles of attack
GRIDFIN_AXIAL_CD = 0.8
LEG_DRAG_WIDTH = 0.25  # m, effective width of a deployed leg in the flow


def mach_factor(mach: float) -> float:
    """Scalar version of the transonic drag-rise curve (fast, for predictors)."""
    if mach <= 0.8:
        return 1.0
    xs, fs = MACH_X, MACH_F
    for j in range(1, len(xs)):
        if mach <= xs[j]:
            x0, x1 = xs[j - 1], xs[j]
            return float(fs[j - 1] + (fs[j] - fs[j - 1]) * (mach - x0) / (x1 - x0))
    return float(fs[-1])


def part_air_velocity(v: Vessel, R: np.ndarray, wind_world: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Velocity of each part relative to the air (body frame) and part offsets from the CoM."""
    r = v.centers - v.com
    vb = R.T @ (v.vel - wind_world)
    return vb + cross_n(v.omega, r), r


def fin_normals(v: Vessel) -> np.ndarray:
    """Current (deflected) fin normals in body coordinates, (nf, 3)."""
    if not v.fins:
        return np.zeros((0, 3))
    t = np.array([v.parts[i].tangent for i in v.fins])
    c = np.cos(v.fin_defl)[:, None]
    s = np.sin(v.fin_defl)[:, None]
    return t * c - np.array([0.0, 1.0, 0.0]) * s


def aero_forces(v: Vessel, w: np.ndarray, r: np.ndarray, atmo: AtmoState):
    """Hull + appendage aerodynamics. Returns (force, torque, per-part dynamic pressure)."""
    n = v.n
    if atmo.density <= 0.0:
        return np.zeros(3), np.zeros(3), np.zeros(n)
    rho = atmo.density
    act = v.active
    s = np.sqrt((w * w).sum(axis=1))
    s_safe = np.maximum(s, 1e-9)
    mf = np.interp(s / atmo.speed_of_sound, MACH_X, MACH_F)
    half_rho_s = 0.5 * rho * s
    wy = w[:, 1]
    top = wy > 0.0
    area_ax = np.where(top, v.exposed_top, v.exposed_bottom)
    cd_ax = np.where(top, v.cd_top, v.cd_bottom)
    cda_ax = cd_ax * area_ax * mf
    cda_side = v.cd_side * v.side_area * (1.0 + 0.5 * (mf - 1.0))

    for k, i in enumerate(v.legs):
        a = v.parts[i].pdef.leg.length * LEG_DRAG_WIDTH * v.leg_deploy[k]
        cda_side[i] += a
        cda_ax[i] += 0.6 * a
    for k, i in enumerate(v.airbrakes):
        spec = v.parts[i].pdef.airbrake
        cda_ax[i] += spec.cd * spec.area * v.airbrake_deploy[k] * mf[i]
        cda_side[i] += 0.3 * spec.area * v.airbrake_deploy[k]

    F = np.empty((n, 3))
    F[:, 0] = -half_rho_s * w[:, 0] * cda_side
    F[:, 1] = -half_rho_s * wy * cda_ax
    F[:, 2] = -half_rho_s * w[:, 2] * cda_side

    if v.fins:
        idx = np.array(v.fins)
        normals = fin_normals(v)
        areas = np.array([v.parts[i].pdef.fin.area for i in v.fins])
        deployable = np.array([v.parts[i].pdef.fin.deployable for i in v.fins])
        eff_area = np.where(deployable, areas * (0.1 + 0.9 * v.fin_deploy), areas)
        wf = w[idx]
        sf = s_safe[idx]
        sin_a = np.clip((wf * normals).sum(axis=1) / sf, -1.0, 1.0)
        cos_a = np.sqrt(1.0 - sin_a * sin_a)
        cn = FIN_CN_SLOPE * sin_a * cos_a + 1.2 * sin_a * np.abs(sin_a)
        qf = 0.5 * rho * s[idx] ** 2
        F[idx] += (-(qf * cn * eff_area))[:, None] * normals
        grid_drag = np.where(deployable, GRIDFIN_AXIAL_CD * areas * v.fin_deploy, 0.0)
        F[idx, 1] += -half_rho_s[idx] * wy[idx] * grid_drag * mf[idx]

    F[~act] = 0.0
    torque = cross_n(r, F).sum(axis=0)
    q_parts = 0.5 * rho * s * s
    return F.sum(axis=0), torque, q_parts


def chute_forces(v: Vessel, w: np.ndarray, r: np.ndarray, atmo: AtmoState, dt: float, events: list,
                 agl: float = 0.0):
    """Parachute state machine and drag. Returns (force, torque)."""
    F = np.zeros(3)
    T = np.zeros(3)
    if not v.chutes:
        return F, T
    rho = atmo.density
    for k, i in enumerate(v.chutes):
        st = v.chute_state[k]
        if not v.active[i]:
            continue
        spec = v.parts[i].pdef.chute
        wi = w[i]
        s = float(math.sqrt(wi @ wi))
        q = 0.5 * rho * s * s
        mach = s / atmo.speed_of_sound if atmo.speed_of_sound > 0 else 0.0
        if st == CHUTE_ARMED:
            low_enough = spec.deploy_altitude <= 0.0 or agl < spec.deploy_altitude
            if rho > 1e-5 and q < 0.9 * spec.max_q and mach < spec.max_mach and low_enough:
                v.chute_state[k] = st = CHUTE_DEPLOYING
                v.chute_open[k] = 0.02
                events.append({"type": "chute", "uid": i, "state": "deploying"})
        if st in (CHUTE_DEPLOYING, CHUTE_OPEN):
            if st == CHUTE_DEPLOYING:
                v.chute_open[k] = min(1.0, v.chute_open[k] + dt / spec.deploy_time)
                if v.chute_open[k] >= 1.0:
                    v.chute_state[k] = st = CHUTE_OPEN
            if q > spec.max_q and v.chute_open[k] > 0.1:
                v.chute_state[k] = CHUTE_RIPPED
                v.chute_open[k] = 0.0
                events.append({"type": "chute", "uid": i, "state": "ripped", "q": q})
                continue
            if s > 1e-6:
                v.chute_dir[k] = -wi / s
            area = math.pi * (0.5 * spec.canopy_diameter) ** 2 * v.chute_open[k] ** 2
            f = -0.5 * rho * s * spec.cd * area * wi
            F += f
            T += cross3(r[i], f)
    return F, T


def engine_forces(v: Vessel, pressure: float, dt: float, throttle_cmd: float, gimbal_cmd: np.ndarray, events: list):
    """Advance engine throttle/gimbal states, burn propellant and return (force, torque)."""
    F = np.zeros(3)
    T = np.zeros(3)
    for k, i in enumerate(v.engines):
        spec = v.parts[i].pdef.engine
        usable = bool(v.active[i] and v.engine_unblocked[k])
        section = int(v.section[i])
        has_fuel = usable and v.section_fuel(section) > 1e-9
        target = throttle_cmd if (usable and has_fuel and throttle_cmd > 1e-3) else 0.0
        if usable and not has_fuel and v.throttle[k] > 0.0:
            v.throttle[k] = 0.0
            if v.engine_ignited[k]:
                events.append({"type": "flameout", "uid": i})
        if target > 0.0:
            target = max(target, spec.min_throttle)
            if v.throttle[k] < spec.min_throttle:
                v.throttle[k] = spec.min_throttle
        step = spec.throttle_rate * dt
        v.throttle[k] += min(max(target - v.throttle[k], -step), step)
        if target == 0.0 and v.throttle[k] < max(spec.min_throttle, 1e-3):
            v.throttle[k] = 0.0
        v.engine_ignited[k] = v.throttle[k] > 0.0

        gmax = math.radians(spec.gimbal)
        grate = math.radians(spec.gimbal_rate) * dt
        for a in range(2):
            tgt = float(gimbal_cmd[k, a]) * gmax if usable else 0.0
            v.gimbal[k, a] += min(max(tgt - v.gimbal[k, a], -grate), grate)

        if v.throttle[k] <= 0.0:
            v.engine_thrust[k] = 0.0
            continue
        mdot = spec.thrust_vac * v.throttle[k] / (spec.isp_vac * G0)
        need = mdot * dt
        got = v.draw_fuel(section, need)
        frac = got / need if need > 0 else 0.0
        thrust = max(0.0, spec.thrust_vac - pressure * spec.exit_area) * v.throttle[k] * frac
        v.engine_thrust[k] = thrust
        gx, gz = v.gimbal[k]
        d = np.array([-math.tan(gz), 1.0, math.tan(gx)])
        d /= math.sqrt(d @ d)
        f = thrust * d
        p = np.array([0.0, v.parts[i].y_bot, 0.0]) - v.com
        F += f
        T += cross3(p, f)
    return F, T


def rcs_geometry(v: Vessel) -> tuple[np.ndarray, np.ndarray]:
    """Nozzle force directions (nr, 4, 3) and positions (nr, 3) in design coordinates."""
    if not v.rcs:
        return np.zeros((0, 4, 3)), np.zeros((0, 3))
    dirs = []
    pos = []
    up = np.array([0.0, 1.0, 0.0])
    for i in v.rcs:
        t = v.parts[i].tangent
        dirs.append([t, -t, up, -up])
        pos.append(v.parts[i].center)
    return np.array(dirs), np.array(pos)


def rcs_forces(v: Vessel, dirs: np.ndarray, pos: np.ndarray, activation: np.ndarray, dt: float):
    """Fire RCS nozzles with activations in [0, 1]. Returns (force, torque)."""
    F = np.zeros(3)
    T = np.zeros(3)
    if not v.rcs:
        return F, T
    act_mask = np.array([v.active[i] for i in v.rcs])
    activation = activation * act_mask[:, None]
    if not v.rcs_enabled:
        activation = activation * 0.0
    thrusts = np.array([v.parts[i].pdef.rcs.thrust for i in v.rcs])
    isps = np.array([v.parts[i].pdef.rcs.isp for i in v.rcs])
    need = float((activation.sum(axis=1) * thrusts / (isps * G0)).sum() * dt)
    if need > 0:
        got = v.draw_mono(need)
        activation = activation * (got / need)
    v.rcs_out = activation
    if not activation.any():
        return F, T
    f = (activation * thrusts[:, None])[:, :, None] * dirs  # (nr, 4, 3)
    r = pos - v.com
    F = f.sum(axis=(0, 1))
    T = cross_n(r[:, None, :], f).sum(axis=(0, 1))
    return F, T


def reaction_wheel_max(v: Vessel) -> float:
    rw = getattr(v, "_rw_parts", None)
    if rw is None:
        rw = np.array([p.pdef.reaction_wheel if p.pdef.command else 0.0 for p in v.parts])
        v._rw_parts = rw
    return float(rw[v.active].sum())
