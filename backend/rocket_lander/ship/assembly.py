"""Turns a ShipDesign into placed part instances and computes mass properties.

Design coordinates: +Y runs along the ship axis (nose up) with y = 0 at the bottom of the
stack; X and Z are lateral. Radial parts are spread evenly around their parent stack part.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np

from ..models import PartDef, ShipDesign
from .catalog import load_parts


class DesignError(ValueError):
    pass


@dataclass
class PartInstance:
    uid: int
    pdef: PartDef
    stack_index: int
    is_radial: bool
    center: np.ndarray
    y_top: float
    y_bot: float
    r_top: float = 0.0
    r_bot: float = 0.0
    group_index: int = -1
    copy_index: int = 0
    angle: float = 0.0
    outward: np.ndarray = field(default_factory=lambda: np.array([1.0, 0.0, 0.0]))
    tangent: np.ndarray = field(default_factory=lambda: np.array([0.0, 0.0, 1.0]))
    attach: np.ndarray = field(default_factory=lambda: np.zeros(3))
    fuel: float = 0.0
    mono: float = 0.0

    @property
    def r_max(self) -> float:
        return max(self.r_top, self.r_bot)

    @property
    def category(self) -> str:
        return self.pdef.category

    def to_json(self) -> dict:
        p = self.pdef
        return {
            "uid": self.uid,
            "part": p.id,
            "name": p.name,
            "category": p.category,
            "radial": self.is_radial,
            "stack_index": self.stack_index,
            "group_index": self.group_index,
            "center": [round(float(v), 4) for v in self.center],
            "y_top": round(self.y_top, 4),
            "y_bot": round(self.y_bot, 4),
            "r_top": round(self.r_top, 4),
            "r_bot": round(self.r_bot, 4),
            "angle": round(self.angle, 5),
            "attach": [round(float(v), 4) for v in self.attach],
            "length": p.length,
            "span": p.span,
            "color": p.color,
        }


@dataclass
class ShipLayout:
    design: ShipDesign
    parts: list[PartInstance]
    height: float
    stack_count: int

    def to_json(self) -> list[dict]:
        return [p.to_json() for p in self.parts]


def frustum_centroid_y(y_bot: float, length: float, r_bot: float, r_top: float) -> float:
    denom = r_bot * r_bot + r_bot * r_top + r_top * r_top
    if denom <= 1e-12:
        return y_bot + 0.5 * length
    return y_bot + length * (r_bot * r_bot + 2.0 * r_bot * r_top + 3.0 * r_top * r_top) / (4.0 * denom)


def build_layout(design: ShipDesign, catalog: dict[str, PartDef] | None = None) -> ShipLayout:
    catalog = catalog or load_parts()
    stack_defs: list[PartDef] = []
    for i, entry in enumerate(design.stack):
        pdef = catalog.get(entry.part)
        if pdef is None:
            raise DesignError(f"Unknown part '{entry.part}' at stack position {i + 1}")
        if pdef.attach != "stack":
            raise DesignError(f"'{pdef.name}' is a radial part and cannot be placed in the stack")
        stack_defs.append(pdef)

    total = sum(p.length for p in stack_defs)
    parts: list[PartInstance] = []
    radial: list[PartInstance] = []
    y = total
    uid = 0
    for si, (entry, pdef) in enumerate(zip(design.stack, stack_defs)):
        y_top, y_bot = y, y - pdef.length
        y = y_bot
        r_top, r_bot = pdef.diameter_top / 2.0, pdef.diameter_bottom / 2.0
        cy = frustum_centroid_y(y_bot, pdef.length, r_bot, r_top)
        parts.append(
            PartInstance(
                uid=uid,
                pdef=pdef,
                stack_index=si,
                is_radial=False,
                center=np.array([0.0, cy, 0.0]),
                y_top=y_top,
                y_bot=y_bot,
                r_top=r_top,
                r_bot=r_bot,
                attach=np.array([0.0, cy, 0.0]),
                fuel=pdef.fuel * entry.fill,
                mono=pdef.mono,
            )
        )
        uid += 1
        for gi, grp in enumerate(entry.radial):
            rdef = catalog.get(grp.part)
            if rdef is None:
                raise DesignError(f"Unknown radial part '{grp.part}'")
            if rdef.attach != "radial":
                raise DesignError(f"'{rdef.name}' is a stack part and cannot be attached radially")
            ya = y_top - grp.position * pdef.length
            ra = r_top + (r_bot - r_top) * grp.position
            for k in range(grp.count):
                ang = math.radians(grp.angle) + 2.0 * math.pi * k / grp.count
                out = np.array([math.cos(ang), 0.0, math.sin(ang)])
                tan = np.array([-math.sin(ang), 0.0, math.cos(ang)])
                attach = out * ra + np.array([0.0, ya, 0.0])
                center = attach + out * (0.5 * rdef.span)
                if rdef.leg is not None:
                    # Legs are hinged at the attach point and fold upward along the hull when stowed.
                    center = center + np.array([0.0, 0.5 * rdef.leg.length, 0.0])
                radial.append(
                    PartInstance(
                        uid=-1,
                        pdef=rdef,
                        stack_index=si,
                        is_radial=True,
                        center=center,
                        y_top=ya + 0.5 * rdef.length,
                        y_bot=ya - 0.5 * rdef.length,
                        group_index=gi,
                        copy_index=k,
                        angle=ang,
                        outward=out,
                        tangent=tan,
                        attach=attach,
                        fuel=rdef.fuel,
                        mono=rdef.mono,
                    )
                )
    for p in radial:
        p.uid = uid
        uid += 1
    parts.extend(radial)
    return ShipLayout(design=design, parts=parts, height=total, stack_count=len(stack_defs))


def local_inertia(parts: list[PartInstance], masses: np.ndarray) -> np.ndarray:
    """Diagonal inertia of each part about its own centre, (N, 3)."""
    out = np.zeros((len(parts), 3))
    for i, p in enumerate(parts):
        m = masses[i]
        if p.is_radial:
            s, length = p.pdef.span, p.pdef.length
            v = m * (s * s + length * length) / 12.0
            out[i] = (v, v, v)
        else:
            r = 0.5 * (p.r_top + p.r_bot)
            length = p.pdef.length
            lat = m * (3.0 * r * r + length * length) / 12.0
            out[i] = (lat, 0.5 * m * r * r, lat)
    return out


def mass_properties(centers: np.ndarray, masses: np.ndarray, local_diag: np.ndarray):
    """Total mass, centre of mass and 3x3 inertia tensor about the centre of mass."""
    total = float(masses.sum())
    if total <= 0:
        return 0.0, np.zeros(3), np.eye(3)
    com = (masses[:, None] * centers).sum(axis=0) / total
    d = centers - com
    d2 = (d * d).sum(axis=1)
    inertia = np.diag(local_diag.sum(axis=0)) + float((masses * d2).sum()) * np.eye(3)
    inertia -= (masses[:, None] * d).T @ d
    return total, com, inertia


def leg_foot(p: PartInstance, deploy: float) -> np.ndarray:
    """Foot position of a leg in design coordinates for a deploy fraction 0 (stowed) .. 1."""
    spec = p.pdef.leg
    assert spec is not None
    phi = deploy * math.radians(180.0 - spec.spread)
    direction = np.array([0.0, math.cos(phi), 0.0]) + p.outward * math.sin(phi)
    return p.attach + spec.length * direction
