"""Runtime state of a ship in flight.

Per-part quantities live in numpy arrays indexed by part uid so the force models can be
vectorised. Parts can be *destroyed* (alive = False) or *detached* (attached = False, e.g.
dropped by a decoupler or ripped off); either way they stop contributing to this vessel.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

from ..ship.assembly import PartInstance, ShipLayout, leg_foot, mass_properties
from .math3d import cross3, quat_identity, quat_to_matrix

CHUTE_STOWED, CHUTE_ARMED, CHUTE_DEPLOYING, CHUTE_OPEN, CHUTE_CUT, CHUTE_RIPPED = range(6)
CHUTE_STATE_NAMES = ["stowed", "armed", "deploying", "open", "cut", "ripped"]

SKIN_AREAL_DENSITY = 15.0  # kg/m^2 of hull that heats up quickly
SKIN_HEAT_CAPACITY = 900.0  # J/(kg K)
RIM_POINTS = 8


@dataclass
class Detached:
    """A group of parts that left the vessel (becomes debris)."""

    uids: list[int]
    mass: float
    com: np.ndarray  # design coordinates
    reason: str


class Vessel:
    def __init__(self, layout: ShipLayout, ambient_temp: float = 288.0):
        self.layout = layout
        self.parts: list[PartInstance] = layout.parts
        P = self.parts
        n = len(P)
        self.n = n
        self.centers = np.array([p.center for p in P], dtype=float)
        self.is_radial = np.array([p.is_radial for p in P])
        self.stack_index = np.array([p.stack_index for p in P])
        self.alive = np.ones(n, dtype=bool)
        self.attached = np.ones(n, dtype=bool)
        self.dry = np.array([p.pdef.mass for p in P], dtype=float)
        self.fuel = np.array([p.fuel for p in P], dtype=float)
        self.fuel_capacity = np.array([p.pdef.fuel for p in P], dtype=float)
        self.mono = np.array([p.mono for p in P], dtype=float)
        self.mono_capacity = np.array([p.pdef.mono for p in P], dtype=float)
        self.ablator = np.array([p.pdef.ablator for p in P], dtype=float)
        self.temp = np.full(n, float(ambient_temp))
        self.max_temp = np.array([p.pdef.max_temp for p in P], dtype=float)
        self.max_q = np.array([p.pdef.max_q for p in P], dtype=float)
        self.max_g = np.array([p.pdef.max_g for p in P], dtype=float)
        self.max_impact = np.array([p.pdef.max_impact for p in P], dtype=float)
        self.is_command = np.array([p.pdef.command for p in P])
        self.is_heatshield = np.array([p.category == "heatshield" for p in P])
        self.initial_fuel = float(self.fuel.sum())
        self.initial_mono = float(self.mono.sum())

        # --- aerodynamic / thermal geometry ----------------------------------------------
        self.r_max = np.array([p.r_max for p in P])
        side = []
        surf = []
        inertia_f = []
        for p in P:
            d = p.pdef
            if p.is_radial:
                side.append(0.5 * d.span * d.length if d.fin is None and d.airbrake is None else 0.0)
                surf.append(2.0 * d.span * d.length + 0.1)
                v = (d.span ** 2 + d.length ** 2) / 12.0
                inertia_f.append((v, v, v))
            else:
                side.append(d.length * (p.r_top + p.r_bot))
                slant = math.hypot(d.length, p.r_bot - p.r_top)
                surf.append(math.pi * (p.r_top + p.r_bot) * slant + math.pi * (p.r_top ** 2 + p.r_bot ** 2))
                r = 0.5 * (p.r_top + p.r_bot)
                lat = (3.0 * r * r + d.length ** 2) / 12.0
                inertia_f.append((lat, 0.5 * r * r, lat))
        self.side_area = np.array(side)
        self.surface_area = np.array(surf)
        self.inertia_factors = np.array(inertia_f)
        self.radial_area = np.array([p.pdef.span * p.pdef.length if p.is_radial else 0.0 for p in P])
        self.cd_top = np.array([p.pdef.cd_top for p in P])
        self.cd_bottom = np.array([p.pdef.cd_bottom for p in P])
        self.cd_side = np.array([p.pdef.cd_side for p in P])
        self.nose_top = np.array([p.pdef.nose_radius_top or (0.15 if p.is_radial else max(p.r_max, 0.1)) for p in P])
        self.nose_bottom = np.array(
            [p.pdef.nose_radius_bottom or (0.15 if p.is_radial else max(p.r_max, 0.1)) for p in P]
        )
        skin = np.minimum(self.dry, SKIN_AREAL_DENSITY * self.surface_area)
        # Heat shields have a thicker ablative skin, but it still heats much faster than the bulk.
        skin = np.where(self.is_heatshield, np.minimum(self.dry, 2.0 * SKIN_AREAL_DENSITY * self.surface_area), skin)
        self.heat_capacity = SKIN_HEAT_CAPACITY * np.maximum(skin, 1.0)

        # --- actuators -----------------------------------------------------------------
        self.engines = [i for i, p in enumerate(P) if p.pdef.engine is not None]
        self.fins = [i for i, p in enumerate(P) if p.pdef.fin is not None]
        self.airbrakes = [i for i, p in enumerate(P) if p.pdef.airbrake is not None]
        self.legs = [i for i, p in enumerate(P) if p.pdef.leg is not None]
        self.chutes = [i for i, p in enumerate(P) if p.pdef.chute is not None]
        self.rcs = [i for i, p in enumerate(P) if p.pdef.rcs is not None]
        self.decouplers = [i for i, p in enumerate(P) if p.pdef.decoupler is not None]

        ne = len(self.engines)
        self.throttle = np.zeros(ne)
        self.gimbal = np.zeros((ne, 2))
        self.engine_thrust = np.zeros(ne)
        self.engine_ignited = np.zeros(ne, dtype=bool)
        self.fin_defl = np.zeros(len(self.fins))
        self.fin_deploy = np.array([0.0 if P[i].pdef.fin.deployable else 1.0 for i in self.fins])
        self.airbrake_deploy = np.zeros(len(self.airbrakes))
        self.leg_deploy = np.zeros(len(self.legs))
        self.leg_stroke = np.array([P[i].pdef.leg.stroke for i in self.legs], dtype=float)
        self.chute_state = np.full(len(self.chutes), CHUTE_STOWED)
        self.chute_open = np.zeros(len(self.chutes))
        self.chute_dir = np.tile(np.array([0.0, 1.0, 0.0]), (len(self.chutes), 1))
        self.rcs_out = np.zeros((len(self.rcs), 4))

        self.legs_target = False
        self.brakes_target = False
        self.rcs_enabled = True

        # --- rigid body state (world frame; omega in body frame) --------------------------
        self.pos = np.zeros(3)
        self.vel = np.zeros(3)
        self.q = quat_identity()
        self.omega = np.zeros(3)
        self.mass = 0.0
        self.com = np.zeros(3)
        self.inertia = np.eye(3)
        self.inv_inertia = np.eye(3)
        self.structure_version = 0
        self.update_structure()
        self._init_mass = True
        self.update_mass_properties()

    # ------------------------------------------------------------------------------------
    @property
    def has_command(self) -> bool:
        return bool((self.is_command & self.active).any())

    def rotation(self) -> np.ndarray:
        return quat_to_matrix(self.q)

    def design_to_world(self, p: np.ndarray, R: np.ndarray | None = None) -> np.ndarray:
        R = self.rotation() if R is None else R
        return self.pos + (np.asarray(p) - self.com) @ R.T

    @property
    def origin_world(self) -> np.ndarray:
        """World position of the design origin (bottom centre of the stack)."""
        return self.design_to_world(np.zeros(3))

    # ------------------------------------------------------------------------------------
    def update_structure(self) -> None:
        """Recompute everything that depends on which parts are still attached."""
        self.structure_version += 1
        # Cached mask of parts that still belong to this vessel (alive and attached).
        self.active = self.alive & self.attached
        act = self.active
        P = self.parts
        stack = sorted((i for i in range(self.n) if act[i] and not P[i].is_radial), key=lambda i: P[i].stack_index)
        self.active_stack = stack
        n = self.n
        exp_top = np.zeros(n)
        exp_bot = np.zeros(n)
        running = 0.0
        for i in stack:
            exp_top[i] = math.pi * max(0.0, self.r_max[i] ** 2 - running ** 2)
            running = max(running, self.r_max[i])
        running = 0.0
        for i in reversed(stack):
            exp_bot[i] = math.pi * max(0.0, self.r_max[i] ** 2 - running ** 2)
            running = max(running, self.r_max[i])
        # Generic small frontal area for radial parts (legs, RCS, chute canisters).
        for i in range(n):
            if P[i].is_radial and act[i]:
                d = P[i].pdef
                a = 0.25 * d.span * min(d.length, 0.5)
                exp_top[i] = exp_bot[i] = a
        self.exposed_top = exp_top
        self.exposed_bottom = exp_bot
        self.frontal_full = math.pi * self.r_max ** 2

        # Radial parts tucked behind a wider stack part are shielded from axial flow.
        shield_below = np.zeros(n, dtype=bool)
        shield_above = np.zeros(n, dtype=bool)
        for i in range(n):
            p = P[i]
            if not (act[i] and p.is_radial):
                continue
            r_out = float(math.hypot(p.attach[0], p.attach[2])) + p.pdef.span
            below = [self.r_max[j] for j in stack if P[j].stack_index > p.stack_index]
            above = [self.r_max[j] for j in stack if P[j].stack_index < p.stack_index]
            shield_below[i] = bool(below) and r_out <= max(below) + 0.02
            shield_above[i] = bool(above) and r_out <= max(above) + 0.02
        self.shield_below = shield_below
        self.shield_above = shield_above

        # Fuel sections: decouplers split the stack; radial parts belong to their parent.
        section_of_stack: dict[int, int] = {}
        sec = 0
        for i in stack:
            section_of_stack[P[i].stack_index] = sec
            if P[i].pdef.decoupler is not None:
                sec += 1
        self.section = np.array([section_of_stack.get(p.stack_index, -1) for p in P])
        bottom = stack[-1] if stack else -1
        self.engine_unblocked = np.array([e == bottom for e in self.engines], dtype=bool)

        # Hull contact points: rims at the top and bottom of stack parts, tips of radial parts.
        pts, owner = [], []
        for i in stack:
            p = P[i]
            for y, r in ((p.y_bot, p.r_bot), (p.y_top, p.r_top)):
                if r < 0.05:
                    pts.append((0.0, y, 0.0))
                    owner.append(i)
                    continue
                for k in range(RIM_POINTS):
                    a = 2.0 * math.pi * (k + 0.5) / RIM_POINTS
                    pts.append((r * math.cos(a), y, r * math.sin(a)))
                    owner.append(i)
        for i in range(n):
            p = P[i]
            if not (act[i] and p.is_radial) or p.pdef.leg is not None:
                continue
            tip = p.attach + p.outward * p.pdef.span
            for dy in (-0.5 * p.pdef.length, 0.5 * p.pdef.length):
                pts.append(tuple(tip + np.array([0.0, dy, 0.0])))
                owner.append(i)
        self.hull_points = np.array(pts, dtype=float).reshape(-1, 3)
        self.hull_owner = np.array(owner, dtype=int)
        n_contacts = len(self.hull_points) + len(self.legs)
        self.contact_anchor = np.zeros((n_contacts, 3))
        self.contact_active = np.zeros(n_contacts, dtype=bool)
        self.bound_radius = 1.0
        if len(self.hull_points):
            feet = [leg_foot(P[i], 1.0) for i in self.legs if act[i]]
            all_pts = np.vstack([self.hull_points] + ([np.array(feet)] if feet else []))
            mid = 0.5 * (all_pts.max(axis=0) + all_pts.min(axis=0))
            self.bound_radius = float(np.linalg.norm(all_pts - mid, axis=1).max()) + 0.5

    def leg_feet(self) -> np.ndarray:
        return np.array([leg_foot(self.parts[i], self.leg_deploy[k]) for k, i in enumerate(self.legs)]).reshape(-1, 3)

    def update_mass_properties(self) -> None:
        act = self.active
        m = (self.dry + self.fuel + self.mono) * act
        local = self.inertia_factors * m[:, None]
        total, com, inertia = mass_properties(self.centers, m, local)
        if total <= 0:
            return
        if not self._init_mass:
            shift = com - self.com
            if float(np.abs(shift).max()) > 0:
                R = self.rotation()
                ws = R @ shift
                self.pos = self.pos + ws
                self.vel = self.vel + cross3(R @ self.omega, ws)
        self._init_mass = False
        self.mass = total
        self.com = com
        self.inertia = inertia
        self.inv_inertia = np.linalg.inv(inertia)

    # ------------------------------------------------------------------------------------
    def section_fuel(self, section: int) -> float:
        sel = self.active & (self.section == section)
        return float(self.fuel[sel].sum())

    def draw_fuel(self, section: int, amount: float) -> float:
        """Remove propellant proportionally from the tanks of a section; returns what was drawn."""
        sel = self.active & (self.section == section) & (self.fuel > 0)
        avail = float(self.fuel[sel].sum())
        if avail <= 0 or amount <= 0:
            return 0.0
        take = min(amount, avail)
        self.fuel[sel] -= self.fuel[sel] * (take / avail)
        return take

    def mono_available(self) -> float:
        return float(self.mono[self.active].sum())

    def draw_mono(self, amount: float) -> float:
        sel = self.active & (self.mono > 0)
        avail = float(self.mono[sel].sum())
        if avail <= 0 or amount <= 0:
            return 0.0
        take = min(amount, avail)
        self.mono[sel] -= self.mono[sel] * (take / avail)
        return take

    def total_fuel(self) -> float:
        return float(self.fuel[self.active].sum())

    # ------------------------------------------------------------------------------------
    def next_decoupler(self) -> int | None:
        cands = [i for i in self.decouplers if self.active[i]]
        if not cands:
            return None
        return max(cands, key=lambda i: self.parts[i].stack_index)

    def _split(self, groups_keep: np.ndarray, reason: str) -> Detached | None:
        """Detach every live part not in groups_keep; returns the detached group."""
        act = self.alive & self.attached
        leaving = act & ~groups_keep
        if not leaving.any():
            self.update_structure()
            self.update_mass_properties()
            return None
        uids = [int(i) for i in np.nonzero(leaving)[0]]
        m = (self.dry + self.fuel + self.mono)[leaving]
        mass = float(m.sum())
        com = (m[:, None] * self.centers[leaving]).sum(axis=0) / max(mass, 1e-9)
        self.attached[leaving] = False
        self.update_structure()
        self.update_mass_properties()
        return Detached(uids=uids, mass=mass, com=com, reason=reason)

    def _keep_side(self, above: np.ndarray, below: np.ndarray) -> np.ndarray:
        cmd_above = bool((self.is_command & above).any())
        cmd_below = bool((self.is_command & below).any())
        if cmd_below and not cmd_above:
            return below
        if cmd_above and not cmd_below:
            return above
        mass = self.dry + self.fuel + self.mono
        return above if mass[above].sum() >= mass[below].sum() else below

    def decouple(self, idx: int) -> tuple[Detached | None, float]:
        """Fire a decoupler. Returns the detached group (which includes the decoupler) and the
        sign of the push along the ship axis for the remaining vessel (+1 = toward the nose)."""
        cut = self.parts[idx].stack_index
        act = self.alive & self.attached
        above = act & (self.stack_index < cut)
        below = act & (self.stack_index > cut)
        keep = self._keep_side(above, below)
        kept_above = keep is above
        det = self._split(keep, "staged")
        return det, (1.0 if kept_above else -1.0)

    def destroy_part(self, idx: int, reason: str) -> Detached | None:
        """Destroy a part. Destroying a stack part splits the ship at that point."""
        if not self.alive[idx]:
            return None
        self.alive[idx] = False
        p = self.parts[idx]
        if p.is_radial:
            self.update_structure()
            self.update_mass_properties()
            return None
        # Radial parts mounted on a destroyed stack part are destroyed with it.
        for j in range(self.n):
            if self.parts[j].is_radial and self.stack_index[j] == p.stack_index and self.alive[j]:
                self.alive[j] = False
        act = self.alive & self.attached
        above = act & (self.stack_index < p.stack_index)
        below = act & (self.stack_index > p.stack_index)
        if not above.any() and not below.any():
            self.update_structure()
            return None
        keep = self._keep_side(above, below)
        return self._split(keep, reason)

    def rip_off(self, idx: int, reason: str) -> Detached | None:
        """Tear a radial part off the hull (it flies away as debris)."""
        p = self.parts[idx]
        if not p.is_radial:
            return self.destroy_part(idx, reason)
        keep = self.alive & self.attached
        keep[idx] = False
        return self._split(keep, reason)
