"""Auto-land autopilot.

Phases
  coast       hold retrograde (heat shield / engines first), steer with fins, manage brakes
  entry burn  burn retrograde while an unpowered fall would overheat or overstress the ship
  descent     no usable engine: let heat shields, airbrakes and parachutes do the work
  braking     landing burn. A drag-aware point-mass prediction decides when to light the
              engine and how hard to burn; ships that cannot hover finish with a continuous
              "suicide burn" law and cut the engine at touchdown
  approach    ships that can hover fly to the pad along a descent-rate profile
  terminal    last metres at a constant, gentle speed
  touchdown   engine off, hold upright until the ship settles
"""

from __future__ import annotations

import math

import numpy as np

from ..physics.constants import G0, SIGMA
from ..physics.forces import FIN_CN_SLOPE, mach_factor
from ..physics.math3d import UP
from ..physics.predict import ballistic_range, chute_plan, passive_cda, powered_capable
from ..physics.vessel import CHUTE_ARMED, CHUTE_DEPLOYING, CHUTE_OPEN, CHUTE_STOWED
from .attitude import point_command
from .pilot import PilotCommand

ETA_IGNITE = 0.75  # throttle assumed when deciding to light the landing burn
V_TOUCH = 1.5  # m/s touchdown speed target
TERMINAL_HEIGHT = 3.0  # m above ground (lowest point) where the terminal phase starts
APPROACH_SPEED = 25.0  # m/s: below this, hover-capable ships switch to approach guidance
PRED_INTERVAL = 0.2  # s between landing-burn re-plans
SLAM_HEIGHT = 150.0  # m: below this a hoverslam uses the continuous suicide-burn law


def _horiz(vec: np.ndarray) -> np.ndarray:
    return np.array([vec[0], 0.0, vec[2]])


def _unit(vec: np.ndarray) -> np.ndarray:
    n = float(np.linalg.norm(vec))
    return vec / n if n > 1e-9 else np.zeros(3)


def _limit_tilt(vec: np.ndarray, max_tilt_deg: float) -> np.ndarray:
    """Clamp the angle between vec and vertical; keeps the vertical component."""
    vy = max(float(vec[1]), 1e-6)
    h = _horiz(vec)
    hn = float(np.linalg.norm(h))
    lim = vy * math.tan(math.radians(max_tilt_deg))
    if hn > lim:
        h = h * (lim / hn)
    return np.array([h[0], vy, h[2]])


class Autopilot:
    def __init__(self, world):
        self.world = world
        self.engage()
        self.phase = "idle"

    def engage(self) -> None:
        self.phase = "coast"
        self.message = "Holding retrograde"
        self.burn = False
        self.entry_burn = False
        self.peak_heat = 0.0
        self._next_plan = -1.0
        self._planned_throttle = 0.0
        self._pred_stop_x: float | None = None
        self._next_entry_check = -1.0
        self._last_stage_t = -10.0
        self._cut_chutes_on_burn = None
        self._next_impact = -1.0
        self._impact_err = np.zeros(3)

    def status(self) -> dict:
        return {"mode": "land", "phase": self.phase, "msg": self.message}

    # ------------------------------------------------------------------ vessel capabilities
    def _usable_engines(self):
        v = self.world.vessel
        out = []
        for k, i in enumerate(v.engines):
            if v.active[i] and v.engine_unblocked[k] and v.section_fuel(int(v.section[i])) > 0:
                out.append((i, v.parts[i].pdef.engine))
        return out

    def _powered_capable(self) -> bool:
        """Could this ship land on its engines (now or after staging) at the surface?"""
        w = self.world
        return powered_capable(w.vessel, w.env.atmosphere.p0, w.env.g0)

    @staticmethod
    def _thrust(specs, pressure: float) -> float:
        return sum(max(0.0, s.thrust_vac - pressure * s.exit_area) for _, s in specs)

    @staticmethod
    def _min_throttle(specs) -> float:
        return max((s.min_throttle for _, s in specs), default=0.0)

    def _fuel(self, specs) -> float:
        v = self.world.vessel
        sections = {int(v.section[i]) for i, _ in specs}
        return sum(v.section_fuel(s) for s in sections)

    def _chute_cda(self) -> float:
        v = self.world.vessel
        cda = 0.0
        for k, i in enumerate(v.chutes):
            if v.active[i] and v.chute_state[k] in (CHUTE_DEPLOYING, CHUTE_OPEN):
                spec = v.parts[i].pdef.chute
                cda += spec.cd * math.pi * (0.5 * spec.canopy_diameter) ** 2 * v.chute_open[k] ** 2
        return cda

    def _chutes_open(self) -> bool:
        v = self.world.vessel
        return any(v.active[i] and v.chute_state[k] in (CHUTE_DEPLOYING, CHUTE_OPEN) for k, i in enumerate(v.chutes))

    # ------------------------------------------------------------------ prediction
    def _predict(self, specs, throttle: float, cda: float, v_stop: float) -> tuple[float, float, float]:
        """Point-mass retrograde burn at a fixed throttle. Returns (height above ground where
        the speed drops to v_stop, horizontal distance flown, time)."""
        w = self.world
        v = w.vessel
        atmo = w.env.atmosphere
        ground = w.ground_h
        y = w.radar_alt
        offset = float(v.pos[1]) - ground - y
        vh = float(math.hypot(v.vel[0], v.vel[2]))
        vy = float(v.vel[1])
        m = v.mass
        fuel = self._fuel(specs)
        mdot = sum(s.thrust_vac / (s.isp_vac * G0) for _, s in specs) * throttle
        g = w.env.gravity(float(v.pos[1]))
        x = t = 0.0
        thrust_vac = sum(s.thrust_vac for _, s in specs) * throttle
        exit_area = sum(s.exit_area for _, s in specs) * throttle
        for _ in range(4000):
            s = math.hypot(vh, vy)
            if s <= v_stop or y <= 0.0 or t > 900.0:
                break
            dt = min(0.5, max(0.02, 0.01 * y / max(s, 1.0)))
            st = atmo.at(ground + y + offset)
            thrust = max(0.0, thrust_vac - st.pressure * exit_area) if fuel > 0 else 0.0
            drag = 0.5 * st.density * s * cda * (mach_factor(s / st.speed_of_sound) if st.density > 0 else 1.0)
            k = (thrust / s + drag) / m
            vh = max(0.0, vh - k * vh * dt)
            vy += (-k * vy - g) * dt
            x += vh * dt
            y += vy * dt
            t += dt
            if fuel > 0:
                fuel -= mdot * dt
                m -= mdot * dt
        return y, x, t

    def _solve_throttle(self, specs, cda, tau_lo, target_h, d_along, v_stop):
        """Lowest throttle that stops above target_h and, when d_along is given, before
        passing the pad. Returns (throttle, stop height, stop distance) at that throttle."""
        y1, x1, _ = self._predict(specs, 1.0, cda, v_stop)
        if y1 < target_h:
            return 1.0, y1, x1
        y_lo, x_lo, _ = self._predict(specs, tau_lo, cda, v_stop)
        tau = tau_lo
        if y_lo < target_h:
            lo, hi = tau_lo, 1.0
            for _ in range(7):
                mid = 0.5 * (lo + hi)
                if self._predict(specs, mid, cda, v_stop)[0] >= target_h:
                    hi = mid
                else:
                    lo = mid
            tau = hi
        if d_along is not None and d_along > 0 and x_lo > d_along and x1 <= d_along:
            lo, hi = tau, 1.0
            if self._predict(specs, tau, cda, v_stop)[1] > d_along:
                for _ in range(7):
                    mid = 0.5 * (lo + hi)
                    if self._predict(specs, mid, cda, v_stop)[1] <= d_along:
                        hi = mid
                    else:
                        lo = mid
                tau = hi
        y, x, _ = self._predict(specs, tau, cda, v_stop)
        return tau, y, x

    def _passive_peaks(self, cda: float) -> tuple[float, float]:
        """Peak dynamic pressure and stagnation heat flux of an unpowered fall from here."""
        w = self.world
        v = w.vessel
        env = w.env
        atmo = env.atmosphere
        rn = float(v.nose_bottom[v.active_stack[-1]]) if v.active_stack else 1.0
        y = float(v.pos[1])
        vh = float(math.hypot(v.vel[0], v.vel[2]))
        vy = float(v.vel[1])
        m = v.mass
        peak_q = peak_h = 0.0
        for _ in range(20000):
            if y < max(w.ground_h, 0.0) + 500.0:
                break
            st = atmo.at(y)
            s = math.hypot(vh, vy)
            peak_q = max(peak_q, 0.5 * st.density * s * s)
            peak_h = max(peak_h, env.sutton_graves_k * math.sqrt(st.density / rn) * s ** 3)
            dt = 0.25 if st.density > 1e-4 else 1.0
            mf = mach_factor(s / st.speed_of_sound) if st.density > 0 else 1.0
            k = 0.5 * st.density * s * cda * mf / m
            rr = env.radius + y
            vh += (-k * vh - vh * vy / rr) * dt
            vy += (-k * vy - env.gravity(y) + vh * vh / rr) * dt
            y += vy * dt
        return peak_q, peak_h

    # ------------------------------------------------------------------ discrete actions
    def _manage_brakes(self) -> None:
        w = self.world
        v = w.vessel
        parts = [i for i in v.airbrakes if v.active[i]]
        parts += [i for i in v.fins if v.active[i] and v.parts[i].pdef.fin.deployable]
        if not parts or not w.env.atmosphere.has_air:
            return
        limit = min(v.max_q[i] for i in parts)
        q = w.dyn_pressure
        if not v.brakes_target and q < 0.6 * limit:
            w.command("brakes", True)
        elif v.brakes_target and q > 0.85 * limit:
            w.command("brakes", False)

    def _manage_chutes(self, heat: float, h: float, mach: float) -> None:
        """Drogue / supersonic chutes are armed once slow and cool enough; main chutes only
        when the ship cannot land on its engines."""
        w = self.world
        v = w.vessel
        if not v.chutes or not w.env.atmosphere.has_air:
            return
        if self.burn or v.vel[1] >= 0 or h < 30.0 or heat > 20e3:
            return
        powered = self._powered_capable()
        armed = False
        for k, i in enumerate(v.chutes):
            if not v.active[i] or v.chute_state[k] != CHUTE_STOWED:
                continue
            spec = v.parts[i].pdef.chute
            if powered and spec.max_mach <= 1.2:
                continue
            if mach < spec.max_mach * 1.1:
                v.chute_state[k] = CHUTE_ARMED
                armed = True
        if armed:
            w.events.append({"type": "chute", "state": "armed"})
            self.message = "Parachutes armed"

    def _staging_plan(self):
        """(decoupler index, kept engines) if staging would help, else None."""
        v = self.world.vessel
        idx = v.next_decoupler()
        if idx is None:
            return None
        act = v.active
        cut = v.parts[idx].stack_index
        above = act & (v.stack_index < cut)
        below = act & (v.stack_index > cut)
        keep = v._keep_side(above, below)
        drop = act & ~keep
        drops_shield = bool((drop & v.is_heatshield).any())
        kept = [(i, v.parts[i].pdef.engine) for i in v.engines if keep[i]]
        kept_fuel = float(v.fuel[keep].sum()) > 0
        if drops_shield or (not self._usable_engines() and kept and kept_fuel):
            return idx, kept if kept_fuel else []
        return None

    def _manage_staging(self, heat: float, h: float, need_engine_now: bool, air_speed: float) -> None:
        w = self.world
        v = w.vessel
        if w.t - self._last_stage_t < 2.0:
            return
        if self._staging_plan() is None:
            return
        has_air = w.env.atmosphere.has_air
        powered = self._powered_capable()
        chute_pending = has_air and any(
            v.active[i]
            and (
                v.chute_state[k] == CHUTE_ARMED
                or (v.chute_state[k] == CHUTE_STOWED and (not powered or v.parts[i].pdef.chute.max_mach > 1.2))
            )
            for k, i in enumerate(v.chutes)
        )
        # Keep heat shields until the entry is over: slow, cool and low dynamic pressure.
        safe = (not has_air) or (
            air_speed < 800.0
            and heat < max(10e3, 0.1 * self.peak_heat)
            and w.dyn_pressure < 6000.0
            and v.vel[1] < 0
        )
        if (safe and not chute_pending and h > 200.0) or need_engine_now:
            if w.stage():
                self._last_stage_t = w.t
                self.message = "Stage separated"

    def _manage_legs(self, h: float, vy: float) -> None:
        w = self.world
        v = w.vessel
        if not v.legs or v.legs_target:
            return
        legs = [i for i in v.legs if v.active[i]]
        if not legs:
            return
        qlim = float(min(w.part_q_limits(assume_deployed=True)[i] for i in legs))
        if self._staging_plan() is not None and h > 30.0:
            return
        if (h < max(150.0, 8.0 * abs(vy)) and w.dyn_pressure < 0.5 * qlim) or h < 25.0:
            w.command("legs", True)

    # ------------------------------------------------------------------ main update
    def update(self, R: np.ndarray, eff, dt: float) -> PilotCommand:
        w = self.world
        v = w.vessel
        env = w.env
        alt = float(v.pos[1])
        atmo = env.atmosphere.at(alt)
        g = env.gravity(alt)
        wind = env.wind.at(max(w.agl, 0.0))
        air = v.vel - wind
        air_speed = float(np.linalg.norm(air))
        mach = air_speed / atmo.speed_of_sound if atmo.density > 0 else 0.0
        h = w.radar_alt
        vy = float(v.vel[1])
        heat = w.heat_flux
        self.peak_heat = max(self.peak_heat, heat)
        retro = -air / air_speed if air_speed > 2.0 else UP

        self._manage_brakes()
        self._manage_chutes(heat, h, mach)

        # Touchdown: engines off, stay upright.
        if w.contact.touching or self.phase == "touchdown":
            if self.phase != "touchdown":
                self.phase = "touchdown"
                self.message = "Touchdown"
                if self._chutes_open():
                    w.toggle_chutes("cut")
            return PilotCommand(throttle=0.0, u=point_command(v, R, eff, UP, max_rate=0.3))

        specs = self._usable_engines()
        thrust_max = self._thrust(specs, atmo.pressure)
        a_max = thrust_max / v.mass
        tau_min = self._min_throttle(specs)
        can_hover = bool(specs) and tau_min * a_max < 0.97 * g
        powered = bool(specs) and a_max > 1.1 * g

        need_engine_now = False
        if not specs and h < 5000.0 and h / max(-vy, 1.0) < 60.0:
            plan = self._staging_plan()
            if plan is not None and plan[1]:
                cda = passive_cda(v, v.brakes_target) + self._chute_cda()
                y_e, _, _ = self._predict(plan[1], ETA_IGNITE, cda, V_TOUCH)
                need_engine_now = y_e <= 60.0 + 2.0 * abs(vy)
        self._manage_staging(heat, h, need_engine_now, air_speed)
        self._manage_legs(h, vy)

        if not powered:
            self.burn = False
            self.phase = "descent" if h < 20_000 else "coast"
            if self._staging_plan() is not None:
                self.message = "Waiting to drop the heat shield"
            elif self._chutes_open():
                self.message = "Descending under parachute"
            else:
                self.message = "Unpowered descent"
            target = retro + self._aero_steer(retro, np.zeros(3))
            return PilotCommand(throttle=0.0, u=point_command(v, R, eff, target))

        # Entry burn: protect the ship from heating/aerodynamic overload.
        if env.atmosphere.has_air and air_speed > 500.0 and h > 8000.0 and not self.burn:
            if w.t >= self._next_entry_check:
                self._next_entry_check = w.t + 1.0
                self.entry_burn = self._entry_burn_needed(atmo.pressure)
            if self.entry_burn:
                self.phase = "entry burn"
                self.message = "Entry burn"
                return PilotCommand(throttle=1.0 * self._alignment(R, retro), u=point_command(v, R, eff, retro))
        else:
            self.entry_burn = False

        speed = float(np.linalg.norm(v.vel))
        vh_now = float(math.hypot(v.vel[0], v.vel[2]))
        descent_cap = min(5.0 + 0.06 * h, 50.0) + 10.0
        slow_enough = speed < APPROACH_SPEED or (vh_now < APPROACH_SPEED and -vy < descent_cap)
        if can_hover and (self.phase in ("approach", "terminal") or (slow_enough and h < 3000.0)):
            if self._chutes_open() and self._chute_descent_speed() > 6.0:
                w.toggle_chutes("cut")
            return self._approach(R, eff, g, a_max, tau_min)
        return self._braking(R, eff, specs, g, a_max, can_hover, tau_min, retro)

    def _chute_descent_speed(self) -> float:
        w = self.world
        v = w.vessel
        cda = passive_cda(v, v.brakes_target) + self._chute_cda()
        rho0 = max(w.env.atmosphere.rho0, 1e-9)
        return math.sqrt(2.0 * v.mass * w.env.g0 / (rho0 * cda))

    def _entry_burn_needed(self, pressure: float) -> bool:
        w = self.world
        v = w.vessel
        cda = passive_cda(v, v.brakes_target)
        peak_q, peak_h = self._passive_peaks(cda)
        act = v.active
        qlim = float(np.min(np.where(act, w.part_q_limits(), np.inf)))
        lead = v.active_stack[-1] if v.active_stack else 0
        tlim = 0.85 * v.max_temp[lead]
        hlim = 0.8 * SIGMA * tlim ** 4
        # Keep enough delta-v for the landing burn (terminal velocity at the surface plus margin).
        rho0 = w.env.atmosphere.rho0
        v_term = math.sqrt(2.0 * v.mass * w.env.g0 / max(rho0 * cda, 1e-6)) if rho0 > 0 else 1000.0
        reserve = 1.5 * min(v_term, 1500.0) + 150.0
        if w.delta_v(pressure) < reserve:
            return False
        return peak_q > 0.75 * qlim or peak_h > hlim

    def _braking(self, R, eff, specs, g, a_max, can_hover, tau_min, retro) -> PilotCommand:
        w = self.world
        v = w.vessel
        h = w.radar_alt
        vel = v.vel
        vy = float(vel[1])
        speed = float(np.linalg.norm(vel))
        vh_vec = _horiz(vel)
        vh = float(np.linalg.norm(vh_vec))
        pad = -_horiz(v.pos)
        d = float(np.linalg.norm(pad))
        u_h = vh_vec / vh if vh > 1e-6 else _unit(pad)
        d_along = float(pad @ u_h) if vh > 5.0 else None
        cross = pad - u_h * float(pad @ u_h) if vh > 5.0 else np.zeros(3)

        chute_open = self._chute_cda() > 0
        if chute_open and self._cut_chutes_on_burn is None:
            self._cut_chutes_on_burn = self._chute_descent_speed() > 6.0
        keep_chutes = chute_open and not self._cut_chutes_on_burn
        cda = passive_cda(v, v.brakes_target) + (self._chute_cda() if keep_chutes else 0.0)

        gate = max(25.0, 1.5 * v.bound_radius) if can_hover else 0.5
        v_stop = 3.0 if can_hover else V_TOUCH
        lo = max(tau_min, 0.05)
        use_h = can_hover and d_along is not None and d_along > 300.0 and h > 300.0
        if w.t >= self._next_plan:
            self._next_plan = w.t + PRED_INTERVAL
            if not self.burn:
                margin = abs(vy) * 1.0 + 5.0
                y_e, x_e, _ = self._predict(specs, ETA_IGNITE, cda, v_stop)
                vertical = y_e <= gate + margin
                horizontal = use_h and x_e >= d_along - max(20.0, 0.02 * d_along)
                if vertical or horizontal:
                    self.burn = True
                    if chute_open and self._cut_chutes_on_burn:
                        w.toggle_chutes("cut")
                        cda = passive_cda(v, v.brakes_target)
            if self.burn and (can_hover or h > SLAM_HEIGHT):
                tau, y_stop, x_stop = self._solve_throttle(specs, cda, lo, gate, d_along if use_h else None, v_stop)
                if tau <= lo and y_stop > 1.5 * gate + 50.0 and speed > 40.0 and not use_h:
                    self.burn = False  # still too high: coast a little longer
                    tau = 0.0
                self._planned_throttle = tau
                self._pred_stop_x = x_stop
            elif self.burn and d_along is not None:
                self._pred_stop_x = self._predict(specs, max(self._planned_throttle, lo), cda, v_stop)[1]

        if not self.burn:
            self.phase = "coast"
            self.message = "Coasting to the landing burn"
            target = retro + self._aero_steer(retro, pad)
            return PilotCommand(throttle=0.0, u=point_command(v, R, eff, target))

        self.phase = "braking"
        self.message = "Landing burn"
        if not can_hover:
            return self._hoverslam(R, eff, a_max, tau_min)
        # Thrust against the velocity, nudged to fix along-track and cross-track errors.
        bias = np.zeros(3)
        scale = 300.0 + 0.3 * max(h, 0.0)
        cn = float(np.linalg.norm(cross))
        if cn > 1.0:
            bias += cross / cn * math.tan(min(math.radians(10.0), cn / scale))
        if d_along is not None and self._pred_stop_x is not None:
            err = d_along - self._pred_stop_x
            bias += u_h * float(np.clip(err / scale, -0.18, 0.18))
        elif d > 1.0:
            bias += pad / d * min(math.tan(math.radians(8.0)), d / scale)
        if speed < 15.0:
            direction = UP + bias + (-vh_vec * 0.05)
        else:
            direction = -vel / max(speed, 1e-6) + bias
        direction[1] = max(direction[1], 0.05)
        max_tilt = 8.0 if h < 30.0 else 20.0 if h < SLAM_HEIGHT else 75.0
        direction = _limit_tilt(_unit(direction), max_tilt)
        throttle = self._planned_throttle * self._alignment(R, direction)
        return PilotCommand(throttle=throttle, u=point_command(v, R, eff, direction, max_rate=0.6))

    def _hoverslam(self, R, eff, a_max: float, tau_min: float) -> PilotCommand:
        """Landing burn for ships that cannot hover: a continuous suicide-burn law sets the
        vertical thrust; the remaining authority (within a tilt limit) flies toward the pad."""
        w = self.world
        v = w.vessel
        h = w.radar_alt
        vel = v.vel
        vy = float(vel[1])
        vh_vec = _horiz(vel)
        pad = -_horiz(v.pos)
        d = float(np.linalg.norm(pad))
        ext = w.ext_acc
        h_td = 0.3
        a_req = (vy * vy - V_TOUCH ** 2) / (2.0 * max(h - h_td, 0.3)) if vy < -V_TOUCH else 0.0
        need_y = a_req - float(ext[1])
        # Desired sideways speed toward the pad, fading to zero at touchdown.
        vh_mag = min(0.15 * d, math.sqrt(2.0 * 3.0 * d), 0.08 * max(h, 0.0), 30.0)
        vh_des = pad / d * vh_mag if d > 1e-6 else np.zeros(3)
        a_h = (vh_des - vh_vec) * 0.6 - _horiz(ext)
        max_tilt = 6.0 if h < 15.0 else 12.0 if h < 60.0 else 25.0
        thr = math.hypot(max(need_y, 0.0), float(np.linalg.norm(a_h))) / max(a_max, 1e-6)
        if h > SLAM_HEIGHT and need_y > 0.0:
            # Up high, drag still helps a lot but fades as we slow: trust the drag-aware plan.
            thr = max(thr, self._planned_throttle)
        if need_y <= 0.0 or thr < 0.9 * tau_min:
            thr = 0.0
        elif thr < tau_min:
            thr = tau_min
        speed = float(np.linalg.norm(vel))
        base = -vel / speed if speed > 20.0 else UP
        base = _limit_tilt(base, max_tilt)
        direction = self._steer_direction(_unit(base), a_h, min(thr, 1.0) * a_max * v.mass, max_tilt)
        thr = min(thr, 1.0) * self._alignment(R, direction)
        return PilotCommand(throttle=thr, u=point_command(v, R, eff, direction, max_rate=0.6))

    def _k_lift(self) -> float:
        """Net side-force coefficient area (cross-flow minus axial). Positive for slender
        bodies, which lift *away* from the direction their nose tilts when flying tail-first."""
        v = self.world.vessel
        act = v.active
        side = float((v.cd_side * v.side_area)[act].sum())
        for i in v.fins:
            if act[i]:
                side += FIN_CN_SLOPE * 0.5 * v.parts[i].pdef.fin.area
        axial = float((v.cd_bottom * v.exposed_bottom)[act].sum())
        return side - axial

    def _steer_direction(self, base: np.ndarray, a_h: np.ndarray, thrust: float, max_tilt: float) -> np.ndarray:
        """Tilt away from `base` so the net lateral force (thrust plus aerodynamic body lift)
        produces the horizontal acceleration a_h. At high dynamic pressure body lift wins and
        the ship has to lean the 'wrong' way, just like a real returning booster."""
        w = self.world
        v = w.vessel
        gain = thrust - w.dyn_pressure * self._k_lift()  # N of side force per radian of tilt
        a_perp = a_h - base * float(a_h @ base)
        mag = float(np.linalg.norm(a_perp))
        if mag < 1e-3 or abs(gain) < 1.0:
            return base
        sin_a = min(v.mass * mag / abs(gain), math.sin(math.radians(max_tilt)))
        tilt_dir = a_perp / mag * (1.0 if gain > 0 else -1.0)
        return _unit(base * math.sqrt(1.0 - sin_a * sin_a) + tilt_dir * sin_a)

    def _aero_steer(self, retro: np.ndarray, pad: np.ndarray) -> np.ndarray:
        """Tilt the ship slightly so aerodynamic lift moves the predicted impact point onto the
        pad. Slender bodies falling engine-first lift *away* from the tilt (cross-flow drag),
        blunt capsules lift toward it, so the sign comes from the ship's drag areas."""
        w = self.world
        v = w.vessel
        if w.dyn_pressure < 300.0 or w.radar_alt < 500.0 or w.vessel.vel[1] > 0:
            return np.zeros(3)
        if w.t >= self._next_impact:
            self._next_impact = w.t + 1.0
            self._impact_err = self._impact_error()
        err = self._impact_err
        en = float(np.linalg.norm(err))
        if en < 30.0:
            return np.zeros(3)
        act = v.active
        side = float((v.cd_side * v.side_area)[act].sum())
        for i in v.fins:
            if act[i]:
                side += FIN_CN_SLOPE * 0.5 * v.parts[i].pdef.fin.area
        axial = float((v.cd_bottom * v.exposed_bottom)[act].sum())
        k_lift = side - axial
        if abs(k_lift) < 0.2 * max(side, axial, 1e-6):
            return np.zeros(3)
        lift_dir = err / en
        lift_dir = _unit(lift_dir - retro * float(lift_dir @ retro))
        k = math.tan(math.radians(8.0)) * min(en / 2000.0, 1.0)
        return -lift_dir * k if k_lift > 0 else lift_dir * k

    def _impact_error(self) -> np.ndarray:
        """Pad position minus the predicted unpowered impact point (horizontal)."""
        w = self.world
        v = w.vessel
        vh_vec = _horiz(v.vel)
        vh = float(np.linalg.norm(vh_vec))
        speed = float(np.linalg.norm(v.vel))
        if speed < 1.0:
            return -_horiz(v.pos)
        fpa = math.degrees(math.atan2(float(v.vel[1]), vh))
        cda = passive_cda(v, v.brakes_target)
        plan = chute_plan(v, self._powered_capable())
        rng, _ = ballistic_range(w.env, v.mass, cda, float(v.pos[1]) - w.ground_h, speed, fpa, chutes=plan)
        u_h = vh_vec / vh if vh > 1e-6 else np.zeros(3)
        impact = _horiz(v.pos) + u_h * rng
        return -impact

    def _approach(self, R, eff, g, a_max, tau_min) -> PilotCommand:
        w = self.world
        v = w.vessel
        h = w.radar_alt
        vel = v.vel
        vy = float(vel[1])
        vh_vec = _horiz(vel)
        pad = -_horiz(v.pos)
        d = float(np.linalg.norm(pad))
        self.burn = True
        a_up = max(a_max - g, 0.3)
        terminal = h < TERMINAL_HEIGHT
        tilt_now = 6.0 if terminal else (30.0 if h > 30.0 else 12.0)
        # Plan horizontal braking with what the tilt limit can actually deliver.
        a_h_plan = min(max(0.5 * g * math.tan(math.radians(tilt_now)), 0.1), 0.25 * a_up, 2.0)
        a_ff = 0.0
        if terminal:
            self.phase = "terminal"
            self.message = "Terminal descent"
            vy_des = -V_TOUCH
            vh_des = pad * 0.15
            vmax_h = 0.8
        else:
            self.phase = "approach"
            self.message = "Approach" if d > 5.0 else "Descending over the pad"
            a_plan = min(max(0.4 * a_up, 0.3), 5.0)
            prof = math.sqrt(V_TOUCH ** 2 + 2.0 * a_plan * max(h - TERMINAL_HEIGHT, 0.0))
            cap = min(5.0 + 0.06 * h, 50.0)
            if prof < cap:
                # Feedforward of the profile's deceleration, scaled by how fast we actually descend.
                vy_des, a_ff = -prof, a_plan * min(max(-vy, 0.0) / prof, 1.5)
            else:
                vy_des, a_ff = -cap, 0.06 * max(-vy, 0.0)
            vmax_h = min(max(2.0 + 0.15 * h, 2.0), 50.0)
            vh_mag = min(math.sqrt(2.0 * a_h_plan * d), 0.4 * d, vmax_h)
            vh_des = pad / d * vh_mag if d > 1e-6 else np.zeros(3)
            if d > 5.0:
                # Keep ~30 m of clearance over rough terrain until the pad is close: descend no
                # faster than needed to arrive over the pad, and climb if the ground rises.
                t_h = d / max(vh_mag, 0.5) + 2.0
                if h < 30.0:
                    floor = min((30.0 - h) * 0.5, 5.0)
                else:
                    floor = -max(h - 30.0, 0.0) / t_h
                if vy_des < floor:
                    vy_des, a_ff = floor, 0.0
        max_tilt = tilt_now
        n = float(np.linalg.norm(vh_des))
        if n > vmax_h:
            vh_des = vh_des * (vmax_h / n)
        a_cmd = (vh_des - vh_vec) * 1.0
        a_cmd[1] = a_ff + (vy_des - vy) * 1.5
        acc = a_cmd - w.ext_acc
        horiz_need = float(np.linalg.norm(_horiz(acc)))
        if acc[1] <= 0.3 and horiz_need < 0.3:
            # Falling slower than wanted and nothing to correct sideways: engine off, stay upright.
            return PilotCommand(throttle=0.0, u=point_command(v, R, eff, UP))
        acc[1] = max(acc[1], 0.3)
        acc = _limit_tilt(acc, max_tilt)
        throttle = float(np.linalg.norm(acc)) / max(a_max, 1e-6)
        if throttle < tau_min:
            throttle = tau_min if (vy < vy_des - 2.0 or horiz_need >= 0.3) else 0.0
        throttle = min(throttle, 1.0) * self._alignment(R, _unit(acc))
        return PilotCommand(throttle=throttle, u=point_command(v, R, eff, _unit(acc), max_rate=0.6))

    @staticmethod
    def _alignment(R: np.ndarray, direction: np.ndarray) -> float:
        """Throttle scale: full when the nose points along the desired thrust direction."""
        c = float(R[:, 1] @ direction)
        ang = math.degrees(math.acos(min(1.0, max(-1.0, c))))
        if ang <= 10.0:
            return 1.0
        return max(0.0, 1.0 - (ang - 10.0) / 30.0)
