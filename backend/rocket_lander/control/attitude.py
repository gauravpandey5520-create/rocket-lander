"""Attitude control: rate damping and pointing the ship's nose (+Y body axis) at a target."""

from __future__ import annotations

import math

import numpy as np

from ..physics.math3d import cross3
from ..physics.vessel import Vessel
from .allocation import Effectiveness

K_RATE = 4.0  # 1/s, rate loop bandwidth
K_ATT = 1.2  # 1/s, attitude loop gain
DEFAULT_MAX_RATE = 0.5  # rad/s


def rate_command(v: Vessel, eff: Effectiveness, omega_des_body: np.ndarray) -> np.ndarray:
    """Normalised torque command that drives the body rates toward omega_des_body."""
    tau = v.inertia @ ((omega_des_body - v.omega) * K_RATE)
    return np.clip(tau / np.maximum(eff.tau_max, 1e-6), -1.0, 1.0)


def pointing_error(R: np.ndarray, target_world: np.ndarray) -> tuple[np.ndarray, float]:
    """Body-frame rotation vector that would turn the nose onto target_world, and its angle."""
    nose = R[:, 1]
    t = target_world / max(float(np.linalg.norm(target_world)), 1e-9)
    axis = cross3(nose, t)
    s = float(np.linalg.norm(axis))
    c = float(nose @ t)
    angle = math.atan2(s, c)
    if s < 1e-9:
        if c > 0:
            return np.zeros(3), 0.0
        axis = R[:, 0]
        s = 1.0
    return R.T @ (axis / s * angle), angle


def point_command(v: Vessel, R: np.ndarray, eff: Effectiveness, target_world: np.ndarray,
                  max_rate: float = DEFAULT_MAX_RATE, roll_rate: float = 0.0) -> np.ndarray:
    """Normalised torque command that turns the nose toward target_world without overshoot."""
    err, _ = pointing_error(R, target_world)
    diag = np.maximum(np.diag(v.inertia), 1e-6)
    alpha = eff.tau_max / diag
    w_des = np.zeros(3)
    for ax in (0, 2):
        e = float(err[ax])
        lim = math.sqrt(max(alpha[ax], 0.0) * abs(e))  # can still stop in time with ~50% authority
        w_des[ax] = math.copysign(min(K_ATT * abs(e), lim, max_rate), e)
    w_des[1] = roll_rate
    return rate_command(v, eff, w_des)
