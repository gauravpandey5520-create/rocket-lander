"""Manual piloting with optional SAS (fly-by-wire attitude hold)."""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np

from ..models import ControlInput
from ..physics.math3d import UP, cross3
from ..physics.vessel import Vessel
from .allocation import Effectiveness
from .attitude import point_command, rate_command

MANUAL_RATE = 0.6  # rad/s at full stick deflection


@dataclass
class PilotCommand:
    throttle: float = 0.0
    u: np.ndarray = field(default_factory=lambda: np.zeros(3))
    trans: np.ndarray = field(default_factory=lambda: np.zeros(3))


def camera_axes(heading: float) -> tuple[np.ndarray, np.ndarray]:
    """Horizontal forward and right vectors for a camera heading (0 = looking north / -Z)."""
    f = np.array([math.sin(heading), 0.0, -math.cos(heading)])
    r = np.array([math.cos(heading), 0.0, math.sin(heading)])
    return f, r


class ManualPilot:
    def __init__(self):
        self.input = ControlInput()
        self.sas = True
        self.hold: np.ndarray | None = None

    def set_input(self, ci: ControlInput) -> None:
        self.input = ci

    def reset_hold(self) -> None:
        self.hold = None

    def tilt_axis(self) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        ci = self.input
        f, r = camera_axes(ci.camera_heading)
        axis = ci.tilt_forward * cross3(UP, f) + ci.tilt_right * cross3(UP, r)
        trans = ci.translate_forward * f + ci.translate_right * r + ci.translate_up * UP
        return axis, f, trans

    def command(self, v: Vessel, R: np.ndarray, eff: Effectiveness,
                retrograde_target: np.ndarray | None = None) -> PilotCommand:
        ci = self.input
        axis, _, trans_w = self.tilt_axis()
        nose = R[:, 1]
        has_input = float(np.linalg.norm(axis)) > 0.02 or abs(ci.roll) > 0.02
        cmd = PilotCommand(throttle=ci.throttle, trans=R.T @ trans_w)
        if retrograde_target is not None:
            if has_input:
                w_world = axis * MANUAL_RATE + nose * (ci.roll * MANUAL_RATE)
                cmd.u = rate_command(v, eff, R.T @ w_world)
            else:
                cmd.u = point_command(v, R, eff, retrograde_target)
            return cmd
        if self.sas:
            if has_input:
                w_world = axis * MANUAL_RATE + nose * (ci.roll * MANUAL_RATE)
                cmd.u = rate_command(v, eff, R.T @ w_world)
                self.hold = None
            elif self.hold is None:
                cmd.u = rate_command(v, eff, np.zeros(3))
                if float(np.linalg.norm(v.omega)) < 0.03:
                    self.hold = nose.copy()
            else:
                cmd.u = point_command(v, R, eff, self.hold)
        else:
            raw = R.T @ (axis + nose * ci.roll)
            cmd.u = np.clip(raw, -1.0, 1.0)
        return cmd
