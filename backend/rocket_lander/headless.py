"""Run scenarios headless (faster than real time), e.g. to validate the autopilot.

    python -m rocket_lander.headless                  # all preset scenarios, autopilot on
    python -m rocket_lander.headless lunar_landing -v # one scenario with a timeline
"""

from __future__ import annotations

import argparse
import time

from .physics.world import FLYING, World
from .ship.catalog import load_parts, load_planets, load_scenarios, load_ships

INTERESTING = {"stage", "destroyed", "ripped", "chute", "touchdown", "end", "flameout", "legs", "brakes"}


def run(scenario_id: str, autopilot: bool = True, verbose: bool = False, seed: int = 0,
        max_time: float | None = None, planet=None, ship=None) -> World:
    scen = load_scenarios()[scenario_id]
    planet = planet or load_planets()[scen.planet]
    ship = ship or load_ships()[scen.ship]
    world = World(planet, ship, scen, load_parts(), seed=seed)
    if autopilot:
        world.set_autopilot("land")
    limit = max_time if max_time is not None else scen.time_limit
    last_phase = None
    next_print = 0.0
    while world.status == FLYING and world.t < limit:
        world.advance(0.5)
        ap = world.autopilot.status()
        events = world.drain_events()
        if verbose:
            tel = world.telemetry()
            phase = ap.get("phase")
            if phase != last_phase or world.t >= next_print:
                print(
                    f"t={world.t:7.1f} {phase:>10s} alt={tel['alt']:9.0f} agl={tel['agl']:8.1f} vs={tel['vs']:8.1f} "
                    f"hs={tel['hs']:7.1f} q={tel['q']:7.0f} heat={tel['heat'] / 1000:6.0f}k g={tel['g']:5.2f} "
                    f"thr={tel['thr']:.2f} fuel={tel['fuel']:8.0f} dist={tel['dist']:8.0f} tilt={tel['tilt']:5.1f} | {ap.get('msg', '')}"
                )
                last_phase = phase
                next_print = world.t + (30.0 if tel["agl"] > 5000 else 5.0)
            for e in events:
                if e["type"] in INTERESTING:
                    print(f"    t={world.t:7.1f} EVENT {e}")
    return world


def summary(world: World) -> str:
    log = world.log
    td = log.first_touchdown or {}
    return (
        f"{world.scenario.id:16s} status={world.status:8s} reason={log.end_reason!r:28s} t={world.t:7.1f}s "
        f"td_v={td.get('vertical_speed', float('nan')):5.2f} td_h={td.get('horizontal_speed', float('nan')):5.2f} "
        f"dist={world.pad_distance():8.1f} m fuel={world.vessel.total_fuel():8.0f} kg peak_g={log.peak_g:5.2f} "
        f"peak_q={log.peak_q / 1000:6.1f} kPa lost={len(log.lost_parts)}"
    )


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("scenarios", nargs="*", help="scenario ids (default: all presets)")
    ap.add_argument("-v", "--verbose", action="store_true")
    ap.add_argument("--manual", action="store_true", help="do not engage the autopilot")
    ap.add_argument("--seed", type=int, default=0)
    args = ap.parse_args()
    ids = args.scenarios or list(load_scenarios())
    for sid in ids:
        t0 = time.perf_counter()
        world = run(sid, autopilot=not args.manual, verbose=args.verbose, seed=args.seed)
        print(summary(world) + f" wall={time.perf_counter() - t0:5.1f}s")


if __name__ == "__main__":
    main()
