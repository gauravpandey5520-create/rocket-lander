"""Ground contact: spring-damper landing legs, stiff hull contact and stick-slip friction.

Stiffness is scaled by the vessel mass so every ship (1 t probe or 40 t booster) settles
with similar, stable dynamics: legs compress about g / (2 pi 1.6 Hz)^2 under load.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np

from .math3d import cross_n
from .terrain import TerrainSampler
from .vessel import Vessel

MU = 0.7
LEG_OMEGA2 = (2.0 * math.pi * 1.6) ** 2
HULL_OMEGA2 = (2.0 * math.pi * 4.0) ** 2
ZETA = 0.6
TANGENT_STIFFNESS = 0.5
MAX_SPRING_PEN = 0.3  # m; deeper penetration is pushed out geometrically


@dataclass
class ContactResult:
    force: np.ndarray = field(default_factory=lambda: np.zeros(3))
    torque: np.ndarray = field(default_factory=lambda: np.zeros(3))
    impacts: list = field(default_factory=list)  # (part index, impact speed)
    touching: int = 0
    legs_touching: int = 0
    hull_touching: int = 0
    max_leg_compression: float = 0.0
    push_out: np.ndarray | None = None  # world-space correction for deep penetration


def contact_forces(v: Vessel, sampler: TerrainSampler, R: np.ndarray) -> ContactResult:
    res = ContactResult()
    hull = v.hull_points
    feet = v.leg_feet()
    nh = len(hull)
    legs = np.array(v.legs, dtype=int)
    act = v.active
    leg_enabled = act[legs] & (v.leg_deploy > 0.98) if len(legs) else np.zeros(0, dtype=bool)
    pts = np.vstack([hull, feet]) if len(feet) else hull
    owner = np.concatenate([v.hull_owner, legs]) if len(legs) else v.hull_owner
    is_leg = np.zeros(len(pts), dtype=bool)
    is_leg[nh:] = True
    enabled = np.concatenate([act[v.hull_owner], leg_enabled]) if len(legs) else act[v.hull_owner]
    if len(pts) == 0:
        return res

    rw = (pts - v.com) @ R.T
    P = v.pos + rw
    h, n = sampler.query(P[:, 0], P[:, 2])
    pen = (h - P[:, 1]) * n[:, 1]
    touching = enabled & (pen > 0.0)
    was = v.contact_active
    if not touching.any():
        was[:] = False
        return res

    m = v.mass
    n_legs = max(int(leg_enabled.sum()), 1)
    k_leg = m * LEG_OMEGA2 / n_legs
    c_leg = 2.0 * ZETA * math.sqrt(k_leg * m / n_legs)
    k_hull = m * HULL_OMEGA2 / 4.0
    c_hull = 2.0 * ZETA * math.sqrt(k_hull * m / 4.0)

    idx = np.nonzero(touching)[0]
    omega_w = R @ v.omega
    rwi = rw[idx]
    ni = n[idx]
    vp = v.vel + cross_n(omega_w, rwi)
    vn = (vp * ni).sum(axis=1)
    peni = pen[idx]
    legi = is_leg[idx]
    k = np.where(legi, k_leg, k_hull)
    c = np.where(legi, c_leg, c_hull)
    spring = k * np.minimum(peni, np.where(legi, np.inf, MAX_SPRING_PEN))
    # Bounded damping: a violent impact must not turn into a huge bounce.
    damp = np.clip(-c * vn, -k * MAX_SPRING_PEN, 3.0 * k * MAX_SPRING_PEN)
    fn = spring + damp
    if legi.any():
        stroke_all = np.zeros(len(pts))
        stroke_all[nh:] = v.leg_stroke
        over = np.where(legi, np.maximum(peni - stroke_all[idx], 0.0), 0.0)
        fn += k_hull * np.minimum(over, MAX_SPRING_PEN)
        res.max_leg_compression = float(np.max(np.where(legi, peni, 0.0)))
    # Deep penetration (violent impacts) is resolved geometrically instead of by a huge spring
    # force, which would otherwise catapult the wreck.
    hull_pen = np.where(~legi, peni, 0.0)
    if hull_pen.size and float(hull_pen.max()) > MAX_SPRING_PEN:
        j = int(np.argmax(hull_pen))
        res.push_out = (float(hull_pen[j]) - MAX_SPRING_PEN) * ni[j]
    fn = np.maximum(fn, 0.0)

    # Impacts: normal approach speed when a point first touches the ground.
    new = ~was[idx]
    for j in np.nonzero(new)[0]:
        speed = -float(vn[j])
        part = int(owner[idx[j]])
        if speed > v.max_impact[part]:
            res.impacts.append((part, speed))

    # Stick-slip friction using per-point anchors.
    anchors = v.contact_anchor
    Pi = P[idx]
    anchors[idx[new]] = Pi[new]
    delta = Pi - anchors[idx]
    delta -= (delta * ni).sum(axis=1)[:, None] * ni
    vt = vp - vn[:, None] * ni
    kt = TANGENT_STIFFNESS * k
    ft = -kt[:, None] * delta - c[:, None] * vt
    limit = MU * fn
    mag = np.sqrt((ft * ft).sum(axis=1))
    slip = mag > limit
    if slip.any():
        scale = np.where(slip, limit / np.maximum(mag, 1e-9), 1.0)
        ft *= scale[:, None]
        # Move the anchor so the spring force matches the friction limit (slipping).
        anchors[idx[slip]] = Pi[slip] + ft[slip] / kt[slip][:, None]

    f = fn[:, None] * ni + ft
    was[:] = False
    was[idx] = True
    res.force = f.sum(axis=0)
    res.torque = cross_n(rwi, f).sum(axis=0)
    res.touching = int(len(idx))
    res.legs_touching = int(legi.sum())
    res.hull_touching = int((~legi).sum())
    return res
