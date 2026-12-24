import type { Indices, LayoutPart, PartDef, VisualState } from '../api/types';

type Defs = Map<string, PartDef> | Record<string, PartDef>;

function def(defs: Defs, id: string): PartDef | undefined {
  return defs instanceof Map ? defs.get(id) : defs[id];
}

/** Actuator index lists (uid order), matching the backend's snapshot arrays. */
export function indicesFromLayout(layout: LayoutPart[], defs: Defs): Indices {
  const ids = (pick: (d: PartDef) => unknown) =>
    layout.filter((p) => { const d = def(defs, p.part); return d ? !!pick(d) : false; }).map((p) => p.uid).sort((a, b) => a - b);
  return {
    engines: ids((d) => d.engine),
    fins: ids((d) => d.fin),
    airbrakes: ids((d) => d.airbrake),
    legs: ids((d) => d.leg),
    chutes: ids((d) => d.chute),
    rcs: ids((d) => d.rcs),
    decouplers: ids((d) => d.decoupler),
  };
}

/** Lowest point of the ship in design coordinates (deployed feet or the stack bottom). */
export function lowestPoint(layout: LayoutPart[], defs: Defs, legsDeployed: boolean): number {
  let low = 0;
  for (const p of layout) {
    const d = def(defs, p.part);
    if (!d) continue;
    if (d.leg) {
      if (!legsDeployed) continue;
      const s = (d.leg.spread * Math.PI) / 180;
      low = Math.min(low, p.attach[1] - d.leg.length * Math.cos(s));
    } else {
      low = Math.min(low, p.radial ? p.y_bot : p.y_bot);
    }
  }
  return low;
}

/** A static visual state: upright at the pad (or at `position`), legs and brakes as given. */
export function restingState(layout: LayoutPart[], defs: Defs, opts: { legs: boolean; brakes: boolean; position?: [number, number, number] }): VisualState {
  const idx = indicesFromLayout(layout, defs);
  const low = lowestPoint(layout, defs, opts.legs);
  const pos = opts.position ?? [0, -low, 0];
  return {
    t: 0, st: 'landed', o: pos, q: [0, 0, 0, 1],
    thr: idx.engines.map(() => 0), gim: idx.engines.flatMap(() => [0, 0]),
    fin: idx.fins.map(() => 0),
    fdep: idx.fins.map((uid) => {
      const p = layout.find((l) => l.uid === uid);
      const d = p ? def(defs, p.part) : undefined;
      return d?.fin?.deployable ? (opts.brakes ? 1 : 0) : 1;
    }),
    ab: idx.airbrakes.map(() => (opts.brakes ? 1 : 0)),
    leg: idx.legs.map(() => (opts.legs ? 1 : 0)),
    ch: idx.chutes.map(() => [0, 0, 0, 1, 0]),
    rcs: idx.rcs.flatMap(() => [0, 0, 0, 0]),
    gone: [], deb: [], heat: 0, rho: 0,
  };
}
