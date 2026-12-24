from __future__ import annotations

from dataclasses import dataclass

from .schema import F, Model


@dataclass(kw_only=True)
class ControlInput(Model):
    """Pilot input as sent by the client.

    Tilt axes are camera-relative: ``tilt_forward`` > 0 tilts the nose away from the camera,
    ``tilt_right`` > 0 tilts it to the camera's right. ``camera_heading`` is the camera's
    horizontal look direction (radians, 0 = looking north / -Z, increasing toward east / +X).
    """

    throttle: float = F(0.0, ge=0.0, le=1.0)
    tilt_forward: float = F(0.0, ge=-1.0, le=1.0)
    tilt_right: float = F(0.0, ge=-1.0, le=1.0)
    roll: float = F(0.0, ge=-1.0, le=1.0)
    translate_forward: float = F(0.0, ge=-1.0, le=1.0)
    translate_right: float = F(0.0, ge=-1.0, le=1.0)
    translate_up: float = F(0.0, ge=-1.0, le=1.0)
    camera_heading: float = 0.0
