"""Control allocation: maps a normalised torque command u in [-1, 1]^3 (body axes) onto the
available actuators: reaction wheels first, then engine gimbals and steerable fins, and
finally RCS thrusters for whatever is left.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

from ..physics.environment import AtmoState
from ..physics.forces import FIN_CN_SLOPE, reaction_wheel_max
from ..physics.math3d import cross_n
from ..physics.vessel import Vessel


@dataclass
class Effectiveness:
    gimbal: np.ndarray  # (ne, 2, 3) torque at full deflection of each gimbal axis
    fins: np.ndarray  # (nf, 3) torque at full fin deflection
    rcs: np.ndarray  # (nr, 4, 3) torque per nozzle at full thrust
    rw: float  # reaction wheel torque per axis
    tau_max: np.ndarray  # (3,) total torque authority per body axis


@dataclass
class Allocation:
    gimbal: np.ndarray  # (ne, 2) in [-1, 1]
    fins: np.ndarray  # (nf,) in [-1, 1]
    rcs: np.ndarray  # (nr, 4) in [0, 1]
    rw_torque: np.ndarray  # (3,)


def _static(v: Vessel) -> dict:
    """Per-actuator constants, cached on the vessel."""
    cache = getattr(v, "_alloc_static", None)
    if cache is not None:
        return cache
    P = v.parts
    cache = {
        "eng_y": np.array([P[i].y_bot for i in v.engines], dtype=float),
        "eng_gmax": np.array([math.radians(P[i].pdef.engine.gimbal) for i in v.engines], dtype=float),
        "fin_idx": np.array(v.fins, dtype=int),
        "fin_area": np.array([P[i].pdef.fin.area for i in v.fins], dtype=float),
        "fin_deployable": np.array([P[i].pdef.fin.deployable for i in v.fins], dtype=bool),
        "fin_dmax": np.array([math.radians(P[i].pdef.fin.max_deflection) for i in v.fins], dtype=float),
        "fin_tan": np.array([P[i].tangent for i in v.fins], dtype=float).reshape(-1, 3),
        "rcs_idx": np.array(v.rcs, dtype=int),
        "rcs_thrust": np.array([P[i].pdef.rcs.thrust for i in v.rcs], dtype=float),
    }
    v._alloc_static = cache
    return cache


def effectiveness(v: Vessel, w: np.ndarray, r: np.ndarray, atmo: AtmoState,
                  rcs_dirs: np.ndarray, rcs_pos: np.ndarray) -> Effectiveness:
    st = _static(v)
    act = v.active
    ne = len(v.engines)
    gimbal = np.zeros((ne, 2, 3))
    if ne:
        idx = np.array(v.engines)
        thrust = v.engine_thrust * act[idx] * (st["eng_gmax"] > 0)
        # Torque = p x F with p = (0, y - com_y, -com_z) roughly on the axis.
        py = st["eng_y"] - v.com[1]
        px, pz = -v.com[0], -v.com[2]
        g = st["eng_gmax"] * thrust
        # p x (0, 0, 1) = (py, -px, 0);  p x (-1, 0, 0) = (0, -pz, py)
        gimbal[:, 0, 0] = py * g
        gimbal[:, 0, 1] = -px * g
        gimbal[:, 1, 1] = -pz * g
        gimbal[:, 1, 2] = py * g

    nf = len(v.fins)
    fins = np.zeros((nf, 3))
    if nf and atmo.density > 0.0:
        fi = st["fin_idx"]
        wf = w[fi]
        s = np.sqrt((wf * wf).sum(axis=1))
        ok = act[fi] & (st["fin_dmax"] > 0) & (s > 1.0)
        if ok.any():
            area = np.where(st["fin_deployable"], st["fin_area"] * (0.1 + 0.9 * v.fin_deploy), st["fin_area"])
            q = 0.5 * atmo.density * s * s
            scale = np.where(ok, q * area * FIN_CN_SLOPE * wf[:, 1] / np.maximum(s, 1e-9) * st["fin_dmax"], 0.0)
            fins = cross_n(r[fi], st["fin_tan"] * scale[:, None])

    nr = len(v.rcs)
    rcs = np.zeros((nr, 4, 3))
    if nr and v.rcs_enabled and v.mono_available() > 0.0:
        ri = st["rcs_idx"]
        thr = st["rcs_thrust"] * act[ri]
        rcs = cross_n((rcs_pos - v.com)[:, None, :], rcs_dirs * thr[:, None, None])

    rw = reaction_wheel_max(v)
    tau_max = (
        np.abs(gimbal).sum(axis=(0, 1))
        + np.abs(fins).sum(axis=0)
        + 0.5 * np.abs(rcs).sum(axis=(0, 1))
        + rw
    )
    return Effectiveness(gimbal=gimbal, fins=fins, rcs=rcs, rw=rw, tau_max=tau_max)


def allocate(eff: Effectiveness, u: np.ndarray, trans: np.ndarray, rcs_dirs: np.ndarray) -> Allocation:
    ne = eff.gimbal.shape[0]
    nf = eff.fins.shape[0]
    nr = eff.rcs.shape[0]
    tau = np.clip(u, -1.0, 1.0) * eff.tau_max
    rw_t = np.clip(tau, -eff.rw, eff.rw)
    rem = tau - rw_t

    E = np.vstack([eff.gimbal.reshape(-1, 3), eff.fins]) if (ne or nf) else np.zeros((0, 3))
    cmd = np.zeros(len(E))
    if len(E):
        S = (E * E).sum(axis=0)
        coeff = np.where(S > 1e-9, rem / np.maximum(S, 1e-12), 0.0)
        cmd = np.clip(E @ coeff, -1.0, 1.0)
        rem = rem - cmd @ E

    act = np.zeros((nr, 4))
    if nr:
        Er = eff.rcs.reshape(-1, 3)
        Sr = (Er * Er).sum(axis=0)
        coeff = np.where(Sr > 1e-9, 2.0 * rem / np.maximum(Sr, 1e-12), 0.0)
        a = np.clip(Er @ coeff, 0.0, 1.0)
        if np.any(trans):
            a = a + np.clip(rcs_dirs.reshape(-1, 3) @ trans, 0.0, 1.0)
        act = np.clip(a, 0.0, 1.0).reshape(nr, 4)
    return Allocation(
        gimbal=cmd[: 2 * ne].reshape(ne, 2),
        fins=cmd[2 * ne:],
        rcs=act,
        rw_torque=rw_t,
    )
