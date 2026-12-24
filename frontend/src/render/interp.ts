import type { Quat, StateMessage, VisualState } from '../api/types';

export function lerp(a: number, b: number, f: number): number {
  return a + (b - a) * f;
}

export function slerpQuat(a: Quat, b: Quat, f: number): Quat {
  let [bx, by, bz, bw] = b;
  let dot = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (dot < 0) {
    dot = -dot; bx = -bx; by = -by; bz = -bz; bw = -bw;
  }
  let s0: number;
  let s1: number;
  if (dot > 0.9995) {
    s0 = 1 - f;
    s1 = f;
  } else {
    const th = Math.acos(dot);
    const st = Math.sin(th);
    s0 = Math.sin((1 - f) * th) / st;
    s1 = Math.sin(f * th) / st;
  }
  const q: Quat = [s0 * a[0] + s1 * bx, s0 * a[1] + s1 * by, s0 * a[2] + s1 * bz, s0 * a[3] + s1 * bw];
  const n = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
}

function lerpArr(a: number[], b: number[], f: number): number[] {
  if (a.length !== b.length) return b;
  return a.map((v, i) => lerp(v, b[i], f));
}

/** Interpolate the continuous parts of two visual states; discrete parts come from `b`. */
export function lerpVisual(a: VisualState, b: VisualState, f: number): VisualState {
  if (f <= 0) return a;
  if (f >= 1) return b;
  const debA = new Map(a.deb.map((d) => [d.id, d]));
  return {
    ...b,
    t: lerp(a.t, b.t, f),
    o: [lerp(a.o[0], b.o[0], f), lerp(a.o[1], b.o[1], f), lerp(a.o[2], b.o[2], f)],
    q: slerpQuat(a.q, b.q, f),
    thr: lerpArr(a.thr, b.thr, f),
    gim: lerpArr(a.gim, b.gim, f),
    fin: lerpArr(a.fin, b.fin, f),
    fdep: lerpArr(a.fdep, b.fdep, f),
    ab: lerpArr(a.ab, b.ab, f),
    leg: lerpArr(a.leg, b.leg, f),
    ch: b.ch.map((c, i) => (a.ch[i] && a.ch[i][0] === c[0] ? lerpArr(a.ch[i], c, f) : c)),
    deb: b.deb.map((d) => {
      const p = debA.get(d.id);
      if (!p) return d;
      return { ...d, o: [lerp(p.o[0], d.o[0], f), lerp(p.o[1], d.o[1], f), lerp(p.o[2], d.o[2], f)], q: slerpQuat(p.q, d.q, f) };
    }),
    heat: lerp(a.heat, b.heat, f),
  };
}

/** Buffers live snapshots and plays them back slightly delayed for smooth motion. */
export class LiveBuffer {
  private items: (StateMessage & { recv: number })[] = [];
  private offset = Infinity;
  private offsetAge = 0;
  delay = 0.06;

  push(msg: StateMessage): void {
    const recv = performance.now() / 1000;
    const off = recv - msg.wall;
    // Track the smallest observed latency (+ clock offset); let it relax slowly upward.
    if (off < this.offset || recv - this.offsetAge > 3) {
      this.offset = Math.min(off, this.offset + 0.002);
      this.offsetAge = recv;
    }
    this.items.push({ ...msg, recv });
    if (this.items.length > 120) this.items.splice(0, this.items.length - 120);
  }

  clear(): void {
    this.items = [];
    this.offset = Infinity;
  }

  get latest(): StateMessage | null {
    return this.items.length ? this.items[this.items.length - 1] : null;
  }

  sample(): VisualState | null {
    const n = this.items.length;
    if (!n) return null;
    if (n === 1 || !Number.isFinite(this.offset)) return this.items[n - 1];
    const target = performance.now() / 1000 - this.offset - this.delay;
    if (target <= this.items[0].wall) return this.items[0];
    for (let i = n - 1; i > 0; i--) {
      const a = this.items[i - 1];
      const b = this.items[i];
      if (a.wall <= target && target <= b.wall) {
        const f = b.wall > a.wall ? (target - a.wall) / (b.wall - a.wall) : 1;
        if (a.t > b.t) return b; // restart in between
        return lerpVisual(a, b, f);
      }
    }
    return this.items[n - 1];
  }
}
