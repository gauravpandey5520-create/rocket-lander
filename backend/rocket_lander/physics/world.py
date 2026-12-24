"""The simulation world: one vessel, its debris, the planet and flight bookkeeping."""

from __future__ import annotations

import math
import time
from dataclasses import dataclass, field

import numpy as np

from ..control.allocation import allocate, effectiveness
from ..control.pilot import ManualPilot, PilotCommand
from ..models import ControlInput, PartDef, PlanetConfig, Scenario, ShipDesign
from ..ship.assembly import build_layout
from .constants import G0
from .contact import ContactResult, contact_forces
from .debris import Debris
from .environment import Environment
from .forces import aero_forces, chute_forces, engine_forces, part_air_velocity, rcs_forces, rcs_geometry
from .math3d import UP, cross3, heading_vector, quat_from_two_vectors, quat_integrate
from .predict import ballistic_range, chute_plan, passive_cda, powered_capable
from .terrain import Terrain, TerrainSampler
from .thermal import heat_step
from .vessel import (
    CHUTE_ARMED,
    CHUTE_CUT,
    CHUTE_DEPLOYING,
    CHUTE_OPEN,
    CHUTE_STOWED,
    Vessel,
)

FLYING, LANDED, CRASHED, TIMEOUT = "flying", "landed", "crashed", "timeout"
AP_MODES = ("off", "retrograde", "land")
SETTLE_SPEED = 0.3
SETTLE_RATE = 0.1
SETTLE_TIME = 2.0
TIPPED_ANGLE = 45.0
MAX_DEBRIS = 40


@dataclass
class FlightLog:
    peak_g: float = 0.0
    peak_q: float = 0.0
    peak_heat: float = 0.0
    peak_temp_ratio: float = 0.0
    first_touchdown: dict | None = None
    max_impact: float = 0.0
    lost_parts: list = field(default_factory=list)
    staged_parts: int = 0
    end_time: float | None = None
    end_reason: str = ""
    landing: dict | None = None


class World:
    def __init__(self, planet: PlanetConfig, design: ShipDesign, scenario: Scenario,
                 catalog: dict[str, PartDef] | None = None, seed: int = 0):
        self.planet = planet
        self.design = design
        self.scenario = scenario
        self.env = Environment(planet, seed)
        self.terrain = Terrain(planet.terrain)
        self.sampler = TerrainSampler(self.terrain)
        self.layout = build_layout(design, catalog)
        self.vessel = Vessel(self.layout, ambient_temp=planet.surface_temperature)
        self.rcs_dirs, self.rcs_pos = rcs_geometry(self.vessel)
        self.pilot = ManualPilot()
        self.ap_mode = "off"
        from ..control.autopilot import Autopilot

        self.autopilot = Autopilot(self)
        self.debris: list[Debris] = []
        self.t = 0.0
        self.events: list[dict] = []
        self.event_log: list[dict] = []
        self._stamped = 0
        self.status = FLYING
        self.log = FlightLog()
        self.recorder = None
        self.settle_time = 0.0
        self.contact = ContactResult()
        self.g_load = 0.0
        self.heat_flux = 0.0
        self.dyn_pressure = 0.0
        self.agl = 0.0
        self.radar_alt = 0.0
        self.ground_h = 0.0
        self._ground_xz = (math.inf, math.inf)
        self._ground_precise = False
        self.last_cmd = PilotCommand()
        self.ext_acc = np.zeros(3)
        self._thermal_dt = 0.0
        self._thermal_n = 0
        self.start_downrange = scenario.start_downrange
        self._place_vessel()

    # ------------------------------------------------------------------ setup
    def _place_vessel(self) -> None:
        sc = self.scenario
        v = self.vessel
        h = heading_vector(sc.heading)
        fpa = math.radians(sc.flight_path_angle)
        vel = sc.start_speed * (math.cos(fpa) * h + math.sin(fpa) * UP)
        downrange = sc.start_downrange
        drift = np.zeros(3)
        if sc.auto_downrange:
            cda = passive_cda(v, brakes=sc.brakes_deployed)
            powered = powered_capable(v, self.env.atmosphere.p0, self.env.g0)
            downrange, t_fall = ballistic_range(self.env, v.mass, cda, sc.start_altitude, sc.start_speed,
                                                sc.flight_path_angle, chutes=chute_plan(v, powered))
            downrange = max(0.0, downrange)
            # Start upwind so the mean wind carries the ship back over the pad.
            drift = self.env.wind.toward * self.env.wind.speed * 1.3 * min(t_fall, 3600.0)
        self.start_downrange = downrange
        v.pos = -h * downrange - drift + UP * sc.start_altitude
        v.vel = vel
        air = vel - self.env.wind.at(sc.start_altitude)
        speed = float(np.linalg.norm(air))
        if sc.start_attitude == "upright" or speed < 1.0:
            nose = UP
        elif sc.start_attitude == "retrograde":
            nose = -air / speed
        else:
            nose = air / speed
        v.q = quat_from_two_vectors(UP, nose)
        if sc.legs_deployed:
            v.legs_target = True
            v.leg_deploy[:] = 1.0
        if sc.brakes_deployed:
            v.brakes_target = True
            v.airbrake_deploy[:] = 1.0
            for k, i in enumerate(v.fins):
                if v.parts[i].pdef.fin.deployable:
                    v.fin_deploy[k] = 1.0
        self.pilot.input = ControlInput(throttle=sc.start_throttle)
        for k, i in enumerate(v.engines):
            if v.engine_unblocked[k] and sc.start_throttle > 0:
                v.throttle[k] = max(sc.start_throttle, v.parts[i].pdef.engine.min_throttle)
        if sc.autopilot:
            self.set_autopilot("land")
        self._update_ground(force=True)
        self.radar_alt = self.agl - self.lowest_point_offset(v.rotation())

    # ------------------------------------------------------------------ commands
    def set_controls(self, ci: ControlInput) -> None:
        self.pilot.set_input(ci)

    def set_autopilot(self, mode: str) -> None:
        if mode not in AP_MODES:
            raise ValueError(f"unknown autopilot mode {mode}")
        if mode != self.ap_mode:
            self.ap_mode = mode
            self.pilot.reset_hold()
            if mode == "land":
                self.autopilot.engage()
            self.events.append({"type": "autopilot", "mode": mode})

    def command(self, action: str, value=None) -> None:
        v = self.vessel
        if action == "stage":
            self.stage()
        elif action == "legs":
            v.legs_target = (not v.legs_target) if value is None else bool(value)
            self.events.append({"type": "legs", "deployed": v.legs_target})
        elif action == "brakes":
            v.brakes_target = (not v.brakes_target) if value is None else bool(value)
            self.events.append({"type": "brakes", "deployed": v.brakes_target})
        elif action == "rcs":
            v.rcs_enabled = (not v.rcs_enabled) if value is None else bool(value)
        elif action == "sas":
            self.pilot.sas = (not self.pilot.sas) if value is None else bool(value)
            self.pilot.reset_hold()
        elif action == "chutes":
            self.toggle_chutes(value)
        elif action == "autopilot":
            self.set_autopilot(str(value))
        else:
            raise ValueError(f"unknown command {action}")
        self._stamp_events()

    def toggle_chutes(self, value=None) -> None:
        """Arm stowed chutes; if none are stowed, cut deployed ones. value: 'arm' | 'cut'."""
        v = self.vessel
        live = [k for k, i in enumerate(v.chutes) if v.active[i]]
        stowed = [k for k in live if v.chute_state[k] == CHUTE_STOWED]
        if value == "arm" or (value is None and stowed):
            for k in stowed:
                v.chute_state[k] = CHUTE_ARMED
            if stowed:
                self.events.append({"type": "chute", "state": "armed"})
            return
        cut = [k for k in live if v.chute_state[k] in (CHUTE_DEPLOYING, CHUTE_OPEN, CHUTE_ARMED)]
        for k in cut:
            v.chute_state[k] = CHUTE_CUT
            v.chute_open[k] = 0.0
        if cut:
            self.events.append({"type": "chute", "state": "cut"})

    def stage(self) -> bool:
        v = self.vessel
        idx = v.next_decoupler()
        if idx is None:
            return False
        nose_w = v.rotation()[:, 1]
        det, sign = v.decouple(idx)
        if det is None:
            return False
        impulse = v.parts[idx].pdef.decoupler.impulse
        v.vel = v.vel + nose_w * (sign * impulse / v.mass)
        push = -nose_w * (sign * impulse / max(det.mass, 1.0))
        d = self._add_debris(det, push)
        self.log.staged_parts += len(det.uids)
        self.events.append({"type": "stage", "uid": idx, "debris": d.id, "parts": det.uids})
        self.pilot.reset_hold()
        return True

    # ------------------------------------------------------------------ helpers
    def _add_debris(self, det, push: np.ndarray, spin: np.ndarray | None = None) -> Debris:
        d = Debris(self.vessel, det, push, spin)
        self.debris.append(d)
        if len(self.debris) > MAX_DEBRIS:
            for old in self.debris:
                if old.resting or old.exploded:
                    self.debris.remove(old)
                    self.events.append({"type": "debris_remove", "id": old.id})
                    break
        return d

    def part_world_pos(self, idx: int) -> list[float]:
        p = self.vessel.design_to_world(self.vessel.centers[idx])
        return [round(float(x), 2) for x in p]

    def _lose_part(self, idx: int, reason: str, rip: bool = False) -> None:
        v = self.vessel
        if not v.active[idx]:
            return
        pos = self.part_world_pos(idx)
        name = v.parts[idx].pdef.name
        before = set(int(i) for i in np.nonzero(v.active)[0])
        if rip:
            det = v.rip_off(idx, reason)
            out = v.rotation() @ v.parts[idx].outward
            push = out * 4.0
            spin = np.random.default_rng(idx).standard_normal(3) * 2.0
            d = self._add_debris(det, push, spin) if det is not None else None
            self.events.append({"type": "ripped", "uid": idx, "name": name, "reason": reason, "pos": pos,
                                "debris": d.id if d else None, "parts": det.uids if det else []})
        else:
            det = v.destroy_part(idx, reason)
            d = None
            if det is not None:
                spin = np.random.default_rng(idx + 7).standard_normal(3) * 0.5
                d = self._add_debris(det, np.zeros(3), spin)
            self.events.append({"type": "destroyed", "uid": idx, "name": name, "reason": reason, "pos": pos,
                                "debris": d.id if d else None, "parts": det.uids if det else []})
        after = set(int(i) for i in np.nonzero(v.active)[0])
        for i in sorted(before - after):
            self.log.lost_parts.append({"uid": i, "name": v.parts[i].pdef.name, "reason": reason})
        self.pilot.reset_hold()
        if not v.has_command:
            self._end(CRASHED, "Command module lost" if reason == "impact" else f"Command module lost ({reason})")

    def _end(self, status: str, reason: str) -> None:
        if self.status != FLYING:
            return
        self.status = status
        self.log.end_time = self.t
        self.log.end_reason = reason
        self.events.append({"type": "end", "status": status, "reason": reason})

    def _update_ground(self, force: bool = False) -> None:
        v = self.vessel
        x, z = float(v.pos[0]), float(v.pos[2])
        precise = self.agl < 300.0
        lx, lz = self._ground_xz
        moved = math.hypot(x - lx, z - lz)
        threshold = 0.25 if precise else max(25.0, 0.02 * self.agl)
        if force or moved > threshold or precise != self._ground_precise:
            if precise:
                self.ground_h = self.sampler.height_at(x, z)
            else:
                self.ground_h = float(self.terrain.height(np.array([x]), np.array([z]), 20.0)[0])
            self._ground_xz = (x, z)
            self._ground_precise = precise
        self.agl = float(v.pos[1]) - self.ground_h

    def lowest_point_offset(self, R: np.ndarray) -> float:
        """How far below the CoM (world vertical) the lowest hull point or deployed foot is."""
        v = self.vessel
        pts = v.hull_points
        if len(v.legs):
            feet = v.leg_feet()[v.active[v.legs]]
            if len(feet):
                pts = np.vstack([pts, feet])
        if len(pts) == 0:
            return 0.0
        return float(-np.min((pts - v.com) @ R[1, :]))

    # ------------------------------------------------------------------ simulation
    def choose_dt(self) -> float:
        v = self.vessel
        if self.agl < v.bound_radius + 40.0 or self.contact.touching:
            return 1.0 / 240.0
        if self.agl < 3000.0 or self.dyn_pressure > 20_000.0:
            return 1.0 / 120.0
        return 1.0 / 60.0

    def advance(self, duration: float, max_steps: int = 100_000, deadline: float | None = None) -> float:
        """Advance the simulation by up to `duration` seconds using adaptive fixed steps.
        Stops early once the wall-clock `deadline` (time.perf_counter) passes. Returns the
        simulated time actually advanced."""
        remaining = duration
        steps = 0
        while remaining > 1e-9 and steps < max_steps:
            dt = min(self.choose_dt(), remaining)
            self.step(dt)
            remaining -= dt
            steps += 1
            if deadline is not None and (steps & 3) == 0 and time.perf_counter() > deadline:
                break
        return duration - remaining

    def step(self, dt: float) -> None:
        v = self.vessel
        if not v.active.any():
            # Nothing left of the ship: only the debris keeps moving.
            self._step_debris(dt)
            self.t += dt
            self._stamp_events()
            return
        env = self.env
        events = self.events
        R = v.rotation()
        alt = float(v.pos[1])
        atmo = env.atmosphere.at(alt)
        g = env.gravity(alt)
        self._update_ground()
        wind = env.wind.at(max(self.agl, 0.0))
        env.wind.step(dt)
        w, r = part_air_velocity(v, R, wind)
        eff = effectiveness(v, w, r, atmo, self.rcs_dirs, self.rcs_pos)

        if self.status in (FLYING, LANDED) and v.has_command:
            if self.ap_mode == "land":
                cmd = self.autopilot.update(R, eff, dt)
            elif self.ap_mode == "retrograde":
                air = v.vel - wind
                target = -air if float(np.linalg.norm(air)) > 2.0 else UP
                cmd = self.pilot.command(v, R, eff, retrograde_target=target)
            else:
                cmd = self.pilot.command(v, R, eff)
        else:
            cmd = PilotCommand()
        self.last_cmd = cmd
        alloc = allocate(eff, cmd.u, cmd.trans, self.rcs_dirs)
        self._update_deployables(dt, alloc.fins)

        fb = np.zeros(3)
        tb = np.zeros(3)
        f, t = engine_forces(v, atmo.pressure, dt, cmd.throttle, alloc.gimbal, events)
        fb += f
        tb += t
        f, t = rcs_forces(v, self.rcs_dirs, self.rcs_pos, alloc.rcs, dt)
        fb += f
        tb += t
        tb += alloc.rw_torque
        f, t, q_parts = aero_forces(v, w, r, atmo)
        fb += f
        tb += t
        f_ext = f
        f, t = chute_forces(v, w, r, atmo, dt, events, self.agl)
        fb += f
        tb += t
        f_ext = f_ext + f

        if self.agl - v.bound_radius < 5.0:
            self.contact = contact_forces(v, self.sampler, R)
        elif self.contact.touching:
            self.contact = ContactResult()
            v.contact_active[:] = False
        cres = self.contact

        m = v.mass
        force_w = R @ fb + cres.force
        torque_b = tb + R.T @ cres.torque
        rr = env.radius + alt
        vx, vy, vz = v.vel
        grav = np.array([-vx * vy / rr, -g + (vx * vx + vz * vz) / rr, -vz * vy / rr])
        self.ext_acc = R @ f_ext / m + grav
        acc = force_w / m + grav
        v.vel = v.vel + acc * dt
        scale = env.radius / rr
        v.pos = v.pos + v.vel * dt * np.array([scale, 1.0, scale])
        omega = v.omega
        wdot = v.inv_inertia @ (torque_b - cross3(omega, v.inertia @ omega))
        v.omega = omega + wdot * dt
        v.q = quat_integrate(v.q, v.omega, dt)
        if cres.push_out is not None:
            n = cres.push_out / max(float(np.linalg.norm(cres.push_out)), 1e-9)
            v.pos = v.pos + cres.push_out
            vn = float(v.vel @ n)
            if vn < 0.0:
                v.vel = v.vel - vn * n  # perfectly inelastic along the contact normal
            v.omega = v.omega * 0.5
        v.update_mass_properties()

        self._thermal_dt += dt
        self._thermal_n += 1
        if self._thermal_n >= 4:
            self.heat_flux = heat_step(v, w, atmo, env.sutton_graves_k, self._thermal_dt, events)
            self._thermal_dt = 0.0
            self._thermal_n = 0
        ng = float(np.linalg.norm(fb)) / max(m, 1e-9) / G0
        self.g_load += (ng - self.g_load) * min(1.0, dt / 0.25)
        air_speed = float(np.linalg.norm(v.vel - wind))
        self.dyn_pressure = 0.5 * atmo.density * air_speed * air_speed

        if self.status == FLYING or self.status == LANDED:
            self._check_failures(q_parts, cres)
        self._step_debris(dt)
        self._update_status(dt, R)
        self.t += dt
        self._stamp_events()
        if self.recorder is not None:
            self.recorder.maybe_record(self)

    def _update_deployables(self, dt: float, fin_cmd: np.ndarray) -> None:
        v = self.vessel
        for k, i in enumerate(v.legs):
            spec = v.parts[i].pdef.leg
            target = 1.0 if v.legs_target else 0.0
            v.leg_deploy[k] += min(max(target - v.leg_deploy[k], -dt / spec.deploy_time), dt / spec.deploy_time)
        for k, i in enumerate(v.fins):
            spec = v.parts[i].pdef.fin
            if spec.deployable:
                target = 1.0 if v.brakes_target else 0.0
                v.fin_deploy[k] += min(max(target - v.fin_deploy[k], -dt / spec.deploy_time), dt / spec.deploy_time)
            if spec.max_deflection > 0:
                tgt = float(fin_cmd[k]) * math.radians(spec.max_deflection) * v.fin_deploy[k]
                rate = math.radians(spec.deflection_rate) * dt
                v.fin_defl[k] += min(max(tgt - v.fin_defl[k], -rate), rate)
        for k, i in enumerate(v.airbrakes):
            spec = v.parts[i].pdef.airbrake
            target = 1.0 if v.brakes_target else 0.0
            v.airbrake_deploy[k] += min(max(target - v.airbrake_deploy[k], -dt / spec.deploy_time), dt / spec.deploy_time)

    def _check_failures(self, q_parts: np.ndarray, cres: ContactResult) -> None:
        v = self.vessel
        log = self.log
        log.peak_g = max(log.peak_g, self.g_load)
        log.peak_q = max(log.peak_q, self.dyn_pressure)
        log.peak_heat = max(log.peak_heat, self.heat_flux)
        act = v.active
        ratio = np.where(act, v.temp / v.max_temp, 0.0)
        log.peak_temp_ratio = max(log.peak_temp_ratio, float(ratio.max()))

        failures: list[tuple[int, str, bool]] = []
        for part, speed in cres.impacts:
            log.max_impact = max(log.max_impact, speed)
            failures.append((part, "impact", False))
        for i in np.nonzero(act & (v.temp > v.max_temp))[0]:
            failures.append((int(i), "overheated", False))
        qlim = self.part_q_limits()
        for i in np.nonzero(act & (q_parts > qlim))[0]:
            failures.append((int(i), "aerodynamic stress", bool(v.is_radial[i])))
        if self.g_load > 0:
            for i in np.nonzero(act & (self.g_load > v.max_g))[0]:
                failures.append((int(i), "g-force", False))
        seen = set()
        for i, reason, rip in failures:
            if i in seen or not v.active[i]:
                continue
            seen.add(i)
            self._lose_part(i, reason, rip)

    def _step_debris(self, dt: float) -> None:
        for d in self.debris:
            ev = d.step(dt, self.env, self.terrain, self.sampler)
            if ev is not None:
                self.events.append(ev)

    def _update_status(self, dt: float, R: np.ndarray) -> None:
        v = self.vessel
        cres = self.contact
        low = self.lowest_point_offset(R) if self.agl < 2.0 * v.bound_radius + 50.0 else v.bound_radius
        self.radar_alt = self.agl - low
        if self.status != FLYING:
            return
        if self.t >= self.scenario.time_limit:
            self._end(TIMEOUT, "Time limit reached")
            return
        if cres.touching and self.log.first_touchdown is None:
            self.log.first_touchdown = {
                "t": round(self.t, 2),
                "vertical_speed": round(float(-v.vel[1]), 2),
                "horizontal_speed": round(float(math.hypot(v.vel[0], v.vel[2])), 2),
                "tilt": round(self.tilt_deg(R), 1),
                "distance": round(self.pad_distance(), 1),
            }
            self.events.append({"type": "touchdown", **self.log.first_touchdown})
        speed = float(np.linalg.norm(v.vel))
        rate = float(np.linalg.norm(v.omega))
        if cres.touching and speed < SETTLE_SPEED and rate < SETTLE_RATE:
            self.settle_time += dt
        else:
            self.settle_time = 0.0
        if self.settle_time >= SETTLE_TIME:
            tilt = self.tilt_deg(R)
            if tilt > TIPPED_ANGLE and v.legs:
                self._end(CRASHED, "Tipped over")
            else:
                # Ships designed without legs (capsules) may come to rest on their side.
                self.log.landing = {
                    "t": round(self.t, 2),
                    "tilt": round(tilt, 1),
                    "distance": round(self.pad_distance(), 1),
                    "on_legs": bool(cres.legs_touching > 0 and cres.hull_touching == 0),
                }
                self._end(LANDED, "Landed" if tilt <= TIPPED_ANGLE else "Landed on its side")

    # ------------------------------------------------------------------ queries
    def part_q_limits(self, assume_deployed: bool = False) -> np.ndarray:
        """Dynamic-pressure limit of every part. Stowed legs, airbrakes and grid fins are
        protected (folded against the hull), so they tolerate several times more."""
        v = self.vessel
        qlim = v.max_q.copy()
        for k, i in enumerate(v.legs):
            qlim[i] *= 1.0 if (assume_deployed or v.leg_deploy[k] > 0.05) else 5.0
        for k, i in enumerate(v.airbrakes):
            qlim[i] *= 1.0 if (assume_deployed or v.airbrake_deploy[k] > 0.05) else 5.0
        for k, i in enumerate(v.fins):
            if v.parts[i].pdef.fin.deployable:
                qlim[i] *= 1.0 if (assume_deployed or v.fin_deploy[k] > 0.05) else 3.0
        return qlim

    def tilt_deg(self, R: np.ndarray | None = None) -> float:
        R = self.vessel.rotation() if R is None else R
        return math.degrees(math.acos(min(1.0, max(-1.0, float(R[1, 1])))))

    def pad_distance(self) -> float:
        return float(math.hypot(self.vessel.pos[0], self.vessel.pos[2]))

    def delta_v(self, pressure: float) -> float:
        """Remaining delta-v of the currently usable engine at the given ambient pressure."""
        v = self.vessel
        for k, i in enumerate(v.engines):
            if v.active[i] and v.engine_unblocked[k]:
                spec = v.parts[i].pdef.engine
                fuel = v.section_fuel(int(v.section[i]))
                thrust = max(0.0, spec.thrust_vac - pressure * spec.exit_area)
                isp = spec.isp_vac * thrust / spec.thrust_vac
                if fuel <= 0 or isp <= 0:
                    return 0.0
                return isp * G0 * math.log(v.mass / max(v.mass - fuel, 1e-6))
        return 0.0

    def max_thrust(self, pressure: float) -> float:
        v = self.vessel
        total = 0.0
        for k, i in enumerate(v.engines):
            if v.active[i] and v.engine_unblocked[k] and v.section_fuel(int(v.section[i])) > 0:
                spec = v.parts[i].pdef.engine
                total += max(0.0, spec.thrust_vac - pressure * spec.exit_area)
        return total

    def telemetry(self) -> dict:
        v = self.vessel
        R = v.rotation()
        alt = float(v.pos[1])
        atmo = self.env.atmosphere.at(alt)
        g = self.env.gravity(alt)
        wind = self.env.wind.at(max(self.agl, 0.0))
        air = v.vel - wind
        air_speed = float(np.linalg.norm(air))
        thrust = float(v.engine_thrust.sum()) if len(v.engines) else 0.0
        max_thrust = self.max_thrust(atmo.pressure)
        act = v.active
        ratio = np.where(act, v.temp / v.max_temp, 0.0)
        hot = int(np.argmax(ratio)) if v.n else 0
        fuel_cap = float(v.fuel_capacity[act].sum())
        mono_cap = float(v.mono_capacity[act].sum())
        return {
            "alt": round(alt, 2),
            "agl": round(self.radar_alt, 2),
            "vs": round(float(v.vel[1]), 2),
            "hs": round(float(math.hypot(v.vel[0], v.vel[2])), 2),
            "spd": round(float(np.linalg.norm(v.vel)), 2),
            "air": round(air_speed, 2),
            "mach": round(air_speed / atmo.speed_of_sound, 3) if atmo.density > 0 else 0.0,
            "q": round(self.dyn_pressure, 1),
            "g": round(self.g_load, 3),
            "grav": round(g, 4),
            "p": round(atmo.pressure, 3),
            "rho": float(f"{atmo.density:.5g}"),
            "thr": round(float(self.last_cmd.throttle), 3),
            "thrust": round(thrust, 1),
            "twr": round(max_thrust / max(v.mass * g, 1e-9), 3),
            "fuel": round(v.total_fuel(), 2),
            "fuel_frac": round(v.total_fuel() / fuel_cap, 4) if fuel_cap > 0 else 0.0,
            "mono_frac": round(v.mono_available() / mono_cap, 4) if mono_cap > 0 else 0.0,
            "dv": round(self.delta_v(atmo.pressure), 1),
            "mass": round(v.mass, 1),
            "dist": round(self.pad_distance(), 1),
            "heat": round(self.heat_flux, 1),
            "tmax": round(float(ratio[hot]), 4),
            "hot": hot,
            "tilt": round(self.tilt_deg(R), 2),
            "wind": round(float(np.linalg.norm(wind)), 2),
            "legs": bool(v.legs_target),
            "brakes": bool(v.brakes_target),
            "rcs": bool(v.rcs_enabled),
            "sas": bool(self.pilot.sas),
            "contact": int(self.contact.touching),
        }

    def visual_state(self) -> dict:
        """Everything the renderer needs to draw the ship and its debris at this instant."""
        v = self.vessel
        o = v.origin_world
        q = v.q
        return {
            "t": round(self.t, 4),
            "st": self.status,
            "o": [round(float(x), 4) for x in o],
            "q": [round(float(q[1]), 6), round(float(q[2]), 6), round(float(q[3]), 6), round(float(q[0]), 6)],
            "thr": [round(float(x), 3) for x in v.throttle],
            "gim": [round(float(x), 4) for x in v.gimbal.ravel()],
            "fin": [round(float(x), 4) for x in v.fin_defl],
            "fdep": [round(float(x), 3) for x in v.fin_deploy],
            "ab": [round(float(x), 3) for x in v.airbrake_deploy],
            "leg": [round(float(x), 3) for x in v.leg_deploy],
            "ch": [
                [int(v.chute_state[k]), round(float(v.chute_open[k]), 3)] + [round(float(c), 3) for c in v.chute_dir[k]]
                for k in range(len(v.chutes))
            ],
            "rcs": [round(float(x), 2) for x in v.rcs_out.ravel()],
            "gone": [int(i) for i in np.nonzero(~v.active)[0]],
            "deb": [d.snapshot() for d in self.debris],
            "heat": round(self.heat_flux, 1),
            "rho": float(f"{self.env.atmosphere.at(float(v.pos[1])).density:.4g}"),
        }

    def snapshot(self, include_temps: bool = True) -> dict:
        snap = self.visual_state()
        snap["v"] = [round(float(x), 3) for x in self.vessel.vel]
        snap["tel"] = self.telemetry()
        snap["ap"] = self.autopilot.status() if self.ap_mode == "land" else {"mode": self.ap_mode}
        if include_temps:
            snap["temp"] = [round(float(x)) for x in self.vessel.temp]
        return snap

    def actuator_indices(self) -> dict:
        """Part uids behind each per-actuator array in the snapshots."""
        v = self.vessel
        return {
            "engines": list(v.engines),
            "fins": list(v.fins),
            "airbrakes": list(v.airbrakes),
            "legs": list(v.legs),
            "chutes": list(v.chutes),
            "rcs": list(v.rcs),
            "decouplers": list(v.decouplers),
        }

    def drain_events(self) -> list[dict]:
        self._stamp_events()
        ev = self.events
        self.events = []
        self._stamped = 0
        return ev

    def _stamp_events(self) -> None:
        """Give new events their simulation time and keep them in the flight's event log."""
        for e in self.events[self._stamped:]:
            e.setdefault("t", round(self.t, 3))
            self.event_log.append(e)
        self._stamped = len(self.events)
