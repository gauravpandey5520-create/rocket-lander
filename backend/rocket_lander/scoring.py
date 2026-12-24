"""Landing evaluation: success criteria, score breakdown and grade."""

from __future__ import annotations

from .physics.world import LANDED, World

MAX_SCORE = 1000


def _clamp01(x: float) -> float:
    return max(0.0, min(1.0, x))


def evaluate(world: World) -> dict:
    log = world.log
    v = world.vessel
    td = log.first_touchdown or {}
    landing = log.landing or {}
    success = world.status == LANDED
    pad_r = world.planet.terrain.pad_radius
    fuel_left = v.total_fuel()
    fuel_start = v.initial_fuel

    vs = float(td.get("vertical_speed", 0.0))
    hs = float(td.get("horizontal_speed", 0.0))
    tilt = float(landing.get("tilt", world.tilt_deg()))
    dist = float(landing.get("distance", world.pad_distance()))
    lost = [p for p in log.lost_parts]

    def comp(key: str, label: str, value: float, unit: str, frac: float, weight: int, note: str = "") -> dict:
        pts = round(weight * _clamp01(frac)) if success else 0
        return {"key": key, "label": label, "value": round(value, 2), "unit": unit,
                "points": pts, "max": weight, "note": note}

    components = [
        comp("vertical", "Touchdown speed", vs, "m/s", 1.0 - (vs - 1.0) / 5.0, 300, "full marks at 1 m/s or less"),
        comp("horizontal", "Sideways speed", hs, "m/s", 1.0 - hs / 3.0, 150, "full marks at 0 m/s"),
        comp("tilt", "Final tilt", tilt, "deg", 1.0 - tilt / 20.0, 100, "upright is best"),
        comp("distance", "Distance to pad", dist, "m", 1.0 - max(dist - pad_r, 0.0) / 500.0, 250,
             f"full marks inside the {pad_r:.0f} m pad"),
        comp("fuel", "Propellant left", 100.0 * fuel_left / fuel_start if fuel_start > 0 else 100.0, "%",
             fuel_left / fuel_start if fuel_start > 0 else 1.0, 100, "save propellant for next time"),
        comp("g", "Peak g-load", log.peak_g, "g", 1.0 - (log.peak_g - 3.0) / 7.0, 50, "gentle rides score more"),
        comp("heat", "Peak temperature", 100.0 * log.peak_temp_ratio, "% of limit",
             (1.0 - log.peak_temp_ratio) / 0.5, 50, "stay well below part limits"),
    ]
    penalty = 40 * len(lost) if success else 0
    score = max(0, sum(c["points"] for c in components) - penalty) if success else 0
    if not success:
        grade = "F"
    elif score >= 900:
        grade = "S"
    elif score >= 800:
        grade = "A"
    elif score >= 650:
        grade = "B"
    elif score >= 500:
        grade = "C"
    elif score >= 300:
        grade = "D"
    else:
        grade = "E"
    return {
        "success": success,
        "status": world.status,
        "reason": log.end_reason or world.status,
        "score": int(score),
        "max_score": MAX_SCORE,
        "grade": grade,
        "components": components,
        "penalty": {"label": "Parts lost", "count": len(lost), "points": -penalty, "parts": lost},
        "touchdown": td,
        "landing": landing,
        "flight_time": round(log.end_time if log.end_time is not None else world.t, 2),
        "stats": {
            "peak_g": round(log.peak_g, 2),
            "peak_q": round(log.peak_q, 1),
            "peak_heat": round(log.peak_heat, 1),
            "peak_temp_ratio": round(log.peak_temp_ratio, 3),
            "max_impact": round(log.max_impact, 2),
            "fuel_used": round(max(fuel_start - fuel_left, 0.0), 1),
            "fuel_left": round(fuel_left, 1),
            "staged_parts": log.staged_parts,
        },
    }
