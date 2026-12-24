"""Debris: parts that left the vessel (staged, ripped off or broken away).

Debris uses a cheap model: ballistic flight with drag, free tumbling with light damping,
and it comes to rest (or explodes) when it hits the ground.
"""

from __future__ import annotations

import math

import numpy as np

from ..ship.assembly import PartInstance
from .environment import Environment
from .math3d import cross3, quat_mul, quat_normalize, quat_to_matrix
from .terrain import Terrain, TerrainSampler
from .vessel import RIM_POINTS, Detached, Vessel

EXPLODE_SPEED = 15.0


def _points_for(parts: list[PartInstance]) -> np.ndarray:
    pts = []
    for p in parts:
        if p.is_radial:
            tip = p.attach + p.outward * p.pdef.span
            pts.append(tip)
            pts.append(p.attach)
            continue
        for y, r in ((p.y_bot, p.r_bot), (p.y_top, p.r_top)):
            if r < 0.05:
                pts.append(np.array([0.0, y, 0.0]))
                continue
            for k in range(RIM_POINTS):
                a = 2.0 * math.pi * (k + 0.5) / RIM_POINTS
                pts.append(np.array([r * math.cos(a), y, r * math.sin(a)]))
    return np.array(pts, dtype=float)


class Debris:
    _next_id = 1

    def __init__(self, vessel: Vessel, det: Detached, push: np.ndarray, spin: np.ndarray | None = None):
        self.id = Debris._next_id
        Debris._next_id += 1
        self.uids = list(det.uids)
        self.reason = det.reason
        self.mass = max(det.mass, 1.0)
        self.com = det.com.copy()
        R = vessel.rotation()
        self.pos = vessel.design_to_world(det.com, R)
        r = self.pos - vessel.pos
        self.vel = vessel.vel + cross3(R @ vessel.omega, r) + push
        self.q = vessel.q.copy()
        self.omega = R @ vessel.omega + (spin if spin is not None else np.zeros(3))
        parts = [vessel.parts[i] for i in self.uids]
        cda = 0.0
        for p in parts:
            if p.is_radial:
                cda += 0.8 * p.pdef.span * p.pdef.length
            else:
                cda += 0.8 * math.pi * p.r_max ** 2 + 0.3 * p.pdef.length * (p.r_top + p.r_bot)
        self.cda = max(cda, 0.05)
        self.points = _points_for(parts)
        self.bound = float(np.linalg.norm(self.points - self.com, axis=1).max()) + 0.2 if len(self.points) else 1.0
        self.resting = False
        self.exploded = False
        self._ground = -1e9
        self._ground_xz = (math.inf, math.inf)

    @property
    def origin(self) -> np.ndarray:
        return self.pos - quat_to_matrix(self.q) @ self.com

    def step(self, dt: float, env: Environment, terrain: Terrain, sampler: TerrainSampler) -> dict | None:
        """Advance the debris; returns an event when it hits the ground."""
        if self.resting or self.exploded:
            return None
        alt = float(self.pos[1])
        atmo = env.atmosphere.at(alt)
        g = env.gravity(alt)
        rel = self.vel - env.wind.at(max(alt, 0.0))
        speed = float(np.linalg.norm(rel))
        acc = -0.5 * atmo.density * speed * self.cda / self.mass * rel
        rr = env.radius + alt
        vx, vy, vz = self.vel
        acc = acc + np.array([-vx * vy / rr, -g + (vx * vx + vz * vz) / rr, -vz * vy / rr])
        self.vel = self.vel + acc * dt
        scale = env.radius / rr
        self.pos = self.pos + self.vel * dt * np.array([scale, 1.0, scale])
        damp = 0.05 + 2.0 * min(atmo.density, 1.0)
        self.omega = self.omega * max(0.0, 1.0 - damp * dt)
        rate = float(np.linalg.norm(self.omega))
        if rate > 1e-9:
            half = 0.5 * rate * dt
            axis = self.omega / rate
            dq = np.array([math.cos(half), *(axis * math.sin(half))])
            self.q = quat_normalize(quat_mul(dq, self.q))

        gx, gz = self._ground_xz
        if math.hypot(self.pos[0] - gx, self.pos[2] - gz) > max(20.0, 0.05 * (alt - self._ground)):
            self._ground = float(terrain.height(np.array([self.pos[0]]), np.array([self.pos[2]]), 50.0)[0])
            self._ground_xz = (float(self.pos[0]), float(self.pos[2]))
        if self.pos[1] - self.bound > self._ground + 60.0:
            return None
        R = quat_to_matrix(self.q)
        P = self.pos + (self.points - self.com) @ R.T
        h, _ = sampler.query(P[:, 0], P[:, 2])
        depth = float(np.max(h - P[:, 1]))
        if depth <= 0.0:
            return None
        impact = float(np.linalg.norm(self.vel))
        self.pos = self.pos + np.array([0.0, depth, 0.0])
        self.vel = np.zeros(3)
        self.omega = np.zeros(3)
        if impact > EXPLODE_SPEED:
            self.exploded = True
            return {"type": "debris_explode", "id": self.id, "speed": impact, "pos": [float(x) for x in self.pos]}
        self.resting = True
        return {"type": "debris_land", "id": self.id, "speed": impact}

    def snapshot(self) -> dict:
        o = self.origin
        return {
            "id": self.id,
            "o": [round(float(x), 3) for x in o],
            "q": [round(float(self.q[1]), 6), round(float(self.q[2]), 6), round(float(self.q[3]), 6), round(float(self.q[0]), 6)],
            "x": self.exploded,
        }
