"""Design statistics and warnings shown in the ship builder."""

from __future__ import annotations

import math

import numpy as np

from ..models import PartDef, PlanetConfig, ShipDesign
from ..physics.constants import G0
from ..physics.forces import FIN_CN_SLOPE
from ..physics.vessel import Vessel
from .assembly import DesignError, build_layout, leg_foot
from .catalog import load_parts


def _stage_entry(v: Vessel, index: int, planet: PlanetConfig) -> dict:
    g = planet.surface_gravity
    p0 = planet.surface_pressure
    entry: dict = {"index": index, "mass_start": round(v.mass, 1), "engine": None}
    usable = [
        (k, i) for k, i in enumerate(v.engines)
        if v.active[i] and v.engine_unblocked[k] and v.section_fuel(int(v.section[i])) > 0
    ]
    if not usable:
        entry.update({"mass_end": round(v.mass, 1), "fuel": 0.0, "dv_vac": 0.0, "dv_surface": 0.0,
                      "twr_surface": 0.0, "twr_min": 0.0, "burn_time": 0.0})
        return entry
    _, i = usable[0]
    spec = v.parts[i].pdef.engine
    fuel = v.section_fuel(int(v.section[i]))
    m0 = v.mass
    m1 = max(m0 - fuel, 1e-6)
    thrust_surface = max(0.0, spec.thrust_vac - p0 * spec.exit_area)
    isp_surface = spec.isp_vac * thrust_surface / spec.thrust_vac
    entry.update({
        "engine": v.parts[i].pdef.name,
        "mass_end": round(m1, 1),
        "fuel": round(fuel, 1),
        "dv_vac": round(spec.isp_vac * G0 * math.log(m0 / m1), 1),
        "dv_surface": round(isp_surface * G0 * math.log(m0 / m1), 1),
        "thrust_surface": round(thrust_surface, 1),
        "twr_surface": round(thrust_surface / (m0 * g), 3),
        "twr_min": round(spec.min_throttle * thrust_surface / (m0 * g), 3),
        "twr_min_empty": round(spec.min_throttle * thrust_surface / (m1 * g), 3),
        "burn_time": round(fuel / (spec.thrust_vac / (spec.isp_vac * G0)), 1),
    })
    return entry


def _center_of_pressure(v: Vessel) -> float | None:
    """Height of the centre of lateral (side) force for small angles of attack."""
    act = v.active
    weights = []
    heights = []
    for i in np.nonzero(act)[0]:
        p = v.parts[i]
        if p.pdef.fin is not None:
            w = FIN_CN_SLOPE * 0.5 * p.pdef.fin.area
        elif p.is_radial:
            w = 0.5 * float(v.side_area[i]) * float(v.cd_side[i])
        else:
            w = float(v.side_area[i]) * float(v.cd_side[i])
        if w > 0:
            weights.append(w)
            heights.append(float(v.centers[i][1]))
    if not weights:
        return None
    return float(np.dot(weights, heights) / np.sum(weights))


def design_stats(design: ShipDesign, planet: PlanetConfig, catalog: dict[str, PartDef] | None = None) -> dict:
    catalog = catalog or load_parts()
    try:
        layout = build_layout(design, catalog)
    except DesignError as exc:
        return {"ok": False, "error": str(exc), "warnings": [{"level": "error", "text": str(exc)}]}

    v = Vessel(layout, ambient_temp=planet.surface_temperature)
    warnings: list[dict] = []

    def warn(level: str, text: str) -> None:
        warnings.append({"level": level, "text": text})

    has_air = planet.surface_pressure > 1e-6
    P = layout.parts
    total_fuel = float(v.fuel.sum())
    dry = float(v.dry.sum())
    cop = _center_of_pressure(v)
    com = v.com.copy()
    max_d = max((2.0 * p.r_max for p in P if not p.is_radial), default=1.0)

    # Stage-by-stage delta-v (decouplers fire from the bottom up).
    stages = []
    sim = Vessel(layout, ambient_temp=planet.surface_temperature)
    for index in range(len(sim.decouplers) + 1):
        entry = _stage_entry(sim, index, planet)
        idx = sim.next_decoupler()
        if idx is not None:
            act = sim.active
            cut = sim.parts[idx].stack_index
            above = act & (sim.stack_index < cut)
            below = act & (sim.stack_index > cut)
            keep = sim._keep_side(above, below)
            entry["separation"] = {
                "decoupler": sim.parts[idx].pdef.name,
                "drops": sorted({sim.parts[j].pdef.name for j in np.nonzero(act & ~keep)[0]}),
            }
        stages.append(entry)
        if idx is None:
            break
        sim.decouple(idx)
    final = sim  # the configuration that lands

    if not any(p.pdef.command for p in P):
        warn("error", "No command module or probe core: the ship cannot be controlled.")
    engines = [p for p in P if p.pdef.engine is not None]
    chutes = [p for p in P if p.pdef.chute is not None]
    if not engines and not chutes and not any(p.pdef.airbrake for p in P):
        warn("warn", "No engines, parachutes or airbrakes: nothing will slow this ship down.")
    for p in engines:
        spec = p.pdef.engine
        if spec.thrust_vac - planet.surface_pressure * spec.exit_area <= 0:
            warn("warn", f"{p.pdef.name} produces no thrust at {planet.name}'s surface pressure (its nozzle is too big).")
        below = [q for q in P if not q.is_radial and q.stack_index > p.stack_index]
        if below and not any(q.pdef.decoupler for q in below):
            warn("warn", f"{p.pdef.name} is blocked by the parts below it. Add a decoupler underneath so they can be dropped.")
    if engines and total_fuel <= 0:
        warn("warn", "There is no propellant on board.")
    powered = [s for s in stages if s.get("engine")]
    if powered:
        last = powered[-1]
        if last["twr_surface"] < 1.0:
            warn("warn", f"Landing engine too weak for {planet.name}: TWR {last['twr_surface']:.2f} < 1, it cannot stop a fall at the surface.")
        elif last.get("twr_min_empty", 0.0) > 1.0:
            warn("info", f"Minimum throttle TWR is {last['twr_min_empty']:.2f} > 1: this ship cannot hover and must land with a hoverslam.")
    if chutes and not has_air:
        warn("info", f"Parachutes do nothing on {planet.name}: there is no air.")
    rcs = [p for p in P if p.pdef.rcs is not None]
    if rcs and float(v.mono.sum()) <= 0:
        warn("warn", "RCS thrusters need monopropellant: add a probe core, capsule or RCS tank.")
    shields = [p for p in P if p.category == "heatshield"]
    bottom = max((p for p in P if not p.is_radial), key=lambda p: p.stack_index)
    if shields and bottom.category != "heatshield":
        warn("warn", "The heat shield is not at the bottom of the stack, so it will not face the airflow during re-entry.")

    # Landing gear check in the final (landing) configuration.
    act = final.active
    feet = [leg_foot(final.parts[i], 1.0) for i in final.legs if act[i]]
    landing: dict = {"legs": len(feet)}
    hull_y = [final.parts[i].y_bot for i in np.nonzero(act)[0] if final.parts[i].pdef.leg is None]
    if feet:
        feet_arr = np.array(feet)
        lowest_foot = float(feet_arr[:, 1].min())
        clearance = (min(hull_y) if hull_y else lowest_foot) - lowest_foot
        footprint = float(np.min(np.hypot(feet_arr[:, 0], feet_arr[:, 2])))
        com_height = float(final.com[1]) - lowest_foot
        landing.update({
            "clearance": round(clearance, 3),
            "footprint_radius": round(footprint, 3),
            "tip_angle": round(math.degrees(math.atan2(footprint, max(com_height, 1e-6))), 1),
        })
        if clearance < 0.05:
            lowest = min((final.parts[i] for i in np.nonzero(act)[0] if final.parts[i].pdef.leg is None),
                         key=lambda q: q.y_bot)
            warn("warn", f"Landing legs are too short: the {lowest.pdef.name} will hit the ground first. Move the legs lower or use longer legs.")
        if len(feet) < 3:
            warn("warn", "Fewer than 3 landing legs: the ship will fall over. Use 3 or more for stability.")
    elif engines:
        warn("info", "No landing legs: the ship will touch down on its hull. Fine for capsules, risky for rockets.")

    stable_retro = None
    if cop is not None:
        stable_retro = bool(cop > com[1])
        if has_air and not stable_retro and float(v.side_area.sum()) > 5.0:
            warn("info", "Aerodynamically unstable when falling engine-first (centre of pressure below the centre of mass). Fins or grid fins near the top help.")

    return {
        "ok": True,
        "mass_wet": round(v.mass, 1),
        "mass_dry": round(dry, 1),
        "fuel": round(total_fuel, 1),
        "mono": round(float(v.mono.sum()), 1),
        "height": round(layout.height, 3),
        "max_diameter": round(max_d, 3),
        "com": [round(float(x), 3) for x in com],
        "cop": round(cop, 3) if cop is not None else None,
        "stable_retrograde": stable_retro,
        "stability_margin": round((cop - com[1]) / max_d, 2) if cop is not None else None,
        "stages": stages,
        "dv_total_vac": round(sum(s["dv_vac"] for s in stages), 1),
        "dv_total_surface": round(sum(s["dv_surface"] for s in stages), 1),
        "landing": landing,
        "warnings": warnings,
        "layout": layout.to_json(),
    }
