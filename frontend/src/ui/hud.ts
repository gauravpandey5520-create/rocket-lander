import type { AutopilotStatus, PartDef, SimEvent, Telemetry } from '../api/types';
import { fmtDist, fmtForce, fmtMass, fmtNum, fmtPressure, fmtSpeed, fmtTime, h } from './dom';

export interface HudToggles {
  onToggle: (action: string) => void;
}

const TOGGLES: { key: string; label: string; kbd: string; action: string }[] = [
  { key: 'sas', label: 'SAS', kbd: 'T', action: 'sas' },
  { key: 'rcs', label: 'RCS', kbd: 'R', action: 'rcs' },
  { key: 'legs', label: 'Legs', kbd: 'G', action: 'legs' },
  { key: 'brakes', label: 'Brakes', kbd: 'B', action: 'brakes' },
  { key: 'chutes', label: 'Chutes', kbd: 'C', action: 'chutes' },
  { key: 'retro', label: 'Retro hold', kbd: 'V', action: 'retro' },
  { key: 'ap', label: 'Autopilot', kbd: 'P', action: 'autopilot' },
];

const CHUTE_NAMES = ['stowed', 'armed', 'deploying', 'open', 'cut', 'ripped'];
const CHUTE_PRIORITY = [3, 2, 1, 5, 4, 0];

/** One-word summary of the parachutes' states ([state, open, dx, dy, dz] per chute). */
export function chuteSummary(ch: number[][]): string {
  const states = new Set(ch.map((c) => c[0]));
  for (const s of CHUTE_PRIORITY) if (states.has(s)) return CHUTE_NAMES[s];
  return 'none';
}

/** Heads-up display for the flight and replay screens. */
export class Hud {
  readonly root: HTMLElement;
  private el: Record<string, HTMLElement> = {};
  private bars: Record<string, HTMLDivElement> = {};
  private toggles: Record<string, HTMLElement> = {};
  private warnings: HTMLElement;
  private status: HTMLElement;
  private radar: HTMLCanvasElement;
  private parts: Map<number, PartDef> = new Map();
  private padRadius = 20;

  constructor(opts: HudToggles | null) {
    const kv = (rows: [string, string][]) =>
      h('div', { class: 'kv' }, ...rows.flatMap(([k, id]) => [h('span', { class: 'k' }, k), (this.el[id] = h('span', { class: 'v' }, '-'))]));
    const bar = (id: string, cls: string) => h('div', { class: `bar ${cls}` }, (this.bars[id] = h('div', { style: 'width:0%' })));

    const tl = h('div', { class: 'box tl' },
      h('div', { class: 'big' }, (this.el.agl = h('span', {}, '-'))),
      h('div', { class: 'muted', style: 'font-size:11px;margin-bottom:4px' }, 'radar altitude'),
      kv([['Altitude', 'alt'], ['Vertical', 'vs'], ['Horizontal', 'hs'], ['Speed', 'spd'], ['To pad', 'dist'], ['Tilt', 'tilt'], ['Time', 'time']]));
    const tr = h('div', { class: 'box tr' },
      h('div', { class: 'kv' }, h('span', { class: 'k' }, 'Throttle'), (this.el.thr = h('span', { class: 'v' }, '-'))), bar('thr', ''),
      h('div', { class: 'kv' }, h('span', { class: 'k' }, 'Propellant'), (this.el.fuel = h('span', { class: 'v' }, '-'))), bar('fuel', 'fuel'),
      h('div', { class: 'kv' }, h('span', { class: 'k' }, 'RCS fuel'), (this.el.mono = h('span', { class: 'v' }, '-'))), bar('mono', ''),
      kv([['Delta-v', 'dv'], ['TWR', 'twr'], ['Thrust', 'thrust'], ['Mass', 'mass']]));
    const bl = h('div', { class: 'box bl' },
      kv([['Gravity', 'grav'], ['Pressure', 'p'], ['Mach', 'mach'], ['Dyn. press.', 'q'], ['G-load', 'g'], ['Heat flux', 'heat'], ['Wind', 'wind']]),
      h('div', { class: 'kv', style: 'margin-top:4px' }, h('span', { class: 'k' }, 'Hottest part'), (this.el.hot = h('span', { class: 'v' }, '-'))),
      bar('heat', 'heat'));
    const toggleRow = h('div', { class: 'toggles' }, ...TOGGLES.map((t) => {
      const b = h('span', { class: 'toggle', title: `${t.label} (${t.kbd})`, onclick: () => opts?.onToggle(t.action) }, t.label, h('kbd', {}, t.kbd));
      this.toggles[t.key] = b;
      return b;
    }));
    const br = h('div', { class: 'box br' }, toggleRow,
      h('div', { class: 'row', style: 'justify-content:flex-end;margin-top:6px;font-size:12px' }, (this.el.warp = h('span', { class: 'muted' }, ''))));
    this.status = h('div', { class: 'status' }, '');
    this.warnings = h('div', { class: 'warnings' });
    const tc = h('div', { class: 'box tc' }, this.status, this.warnings);
    this.radar = h('canvas', { class: 'radar', width: 360, height: 360 });
    this.root = h('div', { class: 'hud' }, tl, tr, bl, br, tc, this.radar);
  }

  setParts(parts: Map<number, PartDef>, padRadius: number): void {
    this.parts = parts;
    this.padRadius = padRadius;
  }

  update(tel: Telemetry, t: number, ap: AutopilotStatus, extras: { chutes: string; warp: string; paused: boolean; pos: [number, number]; vel: [number, number] }): void {
    const e = this.el;
    e.agl.textContent = fmtDist(Math.max(tel.agl, 0));
    e.alt.textContent = fmtDist(tel.alt);
    e.vs.innerHTML = `<span class="${tel.vs >= 0 ? 'vs-up' : 'vs-down'}">${tel.vs >= 0 ? '▲' : '▼'} ${fmtSpeed(Math.abs(tel.vs))}</span>`;
    e.hs.textContent = fmtSpeed(tel.hs);
    e.spd.textContent = fmtSpeed(tel.spd);
    e.dist.textContent = fmtDist(tel.dist);
    e.tilt.textContent = `${fmtNum(tel.tilt, 1)}°`;
    e.time.textContent = fmtTime(t);
    e.thr.textContent = `${fmtNum(tel.thr * 100, 0)} %`;
    this.bars.thr.style.width = `${tel.thr * 100}%`;
    e.fuel.textContent = fmtMass(tel.fuel);
    this.bars.fuel.style.width = `${tel.fuel_frac * 100}%`;
    e.mono.textContent = Number.isFinite(tel.mono_frac) ? `${fmtNum(tel.mono_frac * 100, 0)} %` : '-';
    this.bars.mono.style.width = `${tel.mono_frac * 100}%`;
    e.dv.textContent = `${fmtNum(tel.dv, 0)} m/s`;
    e.twr.textContent = fmtNum(tel.twr, 2);
    e.thrust.textContent = fmtForce(tel.thrust);
    e.mass.textContent = fmtMass(tel.mass);
    e.grav.textContent = `${fmtNum(tel.grav, 2)} m/s²`;
    e.p.textContent = fmtPressure(tel.p);
    e.mach.textContent = fmtNum(tel.mach, 2);
    e.q.textContent = fmtPressure(tel.q);
    e.g.textContent = `${fmtNum(tel.g, 2)} g`;
    e.heat.textContent = tel.heat >= 1000 ? `${fmtNum(tel.heat / 1000, 0)} kW/m²` : `${fmtNum(tel.heat, 0)} W/m²`;
    e.wind.textContent = fmtSpeed(tel.wind);
    const hot = this.parts.get(tel.hot);
    e.hot.textContent = `${hot ? hot.name.split(' (')[0] : '-'} ${fmtNum(tel.tmax * 100, 0)}%`;
    this.bars.heat.style.width = `${Math.min(tel.tmax, 1) * 100}%`;

    const on: Record<string, boolean> = {
      sas: tel.sas, rcs: tel.rcs, legs: tel.legs, brakes: tel.brakes,
      chutes: ['armed', 'deploying', 'open'].includes(extras.chutes), retro: ap.mode === 'retrograde', ap: ap.mode === 'land',
    };
    for (const [k, el] of Object.entries(this.toggles)) el.classList.toggle('on', !!on[k]);
    this.toggles.chutes.firstChild!.textContent = extras.chutes === 'none' || extras.chutes === 'stowed' ? 'Chutes' : `Chutes: ${extras.chutes}`;
    e.warp.textContent = extras.paused ? 'PAUSED' : extras.warp;

    this.status.textContent = ap.mode === 'land' ? ['AUTOPILOT', ap.phase, ap.msg].filter(Boolean).join(' · ') : ap.mode === 'retrograde' ? 'Holding retrograde' : 'Manual control';
    this.status.classList.toggle('ap', ap.mode !== 'off');

    const warns: [string, boolean][] = [];
    if (tel.tmax > 0.8) warns.push([`OVERHEATING ${fmtNum(tel.tmax * 100, 0)}%`, tel.tmax > 0.92]);
    if (tel.g > 8) warns.push([`HIGH G ${fmtNum(tel.g, 1)} g`, tel.g > 15]);
    if (tel.fuel_frac < 0.1 && tel.fuel_frac > 0) warns.push(['LOW PROPELLANT', tel.fuel_frac < 0.03]);
    if (tel.agl < 300 && tel.vs < -Math.max(15, tel.agl * 0.25)) warns.push(['SINK RATE', true]);
    if (tel.agl < 150 && !tel.legs && tel.vs < 0) warns.push(['LEGS NOT DEPLOYED (G)', false]);
    this.warnings.replaceChildren(...warns.map(([t, bad]) => h('div', { class: `warn${bad ? ' bad' : ''}` }, t)));
    this.drawRadar(extras.pos, extras.vel);
  }

  private drawRadar(pos: [number, number], vel: [number, number]): void {
    const c = this.radar;
    const g = c.getContext('2d')!;
    const W = c.width;
    const mid = W / 2;
    g.clearRect(0, 0, W, W);
    const d = Math.hypot(pos[0], pos[1]);
    const range = Math.max(this.padRadius * 4, d * 1.4, 60);
    const nice = Math.pow(10, Math.floor(Math.log10(range)));
    const scaleRange = Math.ceil(range / nice) * nice;
    const s = (mid - 14) / scaleRange;
    g.strokeStyle = 'rgba(120,160,220,0.25)';
    g.lineWidth = 2;
    for (const f of [0.5, 1]) {
      g.beginPath();
      g.arc(mid, mid, (mid - 14) * f, 0, Math.PI * 2);
      g.stroke();
    }
    g.fillStyle = 'rgba(138,154,181,0.9)';
    g.font = '20px Segoe UI';
    const label = fmtDist(scaleRange);
    g.fillText(label, mid - g.measureText(label).width / 2, W - 10);
    g.fillText('N', mid - g.measureText('N').width / 2, 26);
    g.fillStyle = '#f2c230';
    g.beginPath();
    g.arc(mid, mid, Math.max(this.padRadius * s, 4), 0, Math.PI * 2);
    g.fill();
    const x = mid + pos[0] * s;
    const y = mid + pos[1] * s;
    g.strokeStyle = '#4fc3ff';
    g.lineWidth = 3;
    g.beginPath();
    g.moveTo(x, y);
    const vs = Math.min(Math.hypot(vel[0], vel[1]) * s * 10, mid) / Math.max(Math.hypot(vel[0], vel[1]), 1e-6);
    g.lineTo(x + vel[0] * vs, y + vel[1] * vs);
    g.stroke();
    g.fillStyle = '#ffffff';
    g.beginPath();
    g.arc(x, y, 6, 0, Math.PI * 2);
    g.fill();
  }
}

/** Toast text for a simulation event (null = not worth a notification). */
export function describeEvent(e: SimEvent): { text: string; kind: '' | 'good' | 'bad' } | null {
  const name = typeof e.name === 'string' ? e.name.split(' (')[0] : 'Part';
  const vs = typeof e.vertical_speed === 'number' ? e.vertical_speed : NaN;
  switch (e.type) {
    case 'stage': return { text: 'Stage separated', kind: '' };
    case 'ripped': return { text: `${name} torn off (${e.reason})`, kind: 'bad' };
    case 'destroyed': return { text: `${name} destroyed (${e.reason})`, kind: 'bad' };
    case 'flameout': return { text: 'Flameout: out of propellant', kind: 'bad' };
    case 'chute': return { text: `Parachute ${e.state}`, kind: e.state === 'ripped' ? 'bad' : '' };
    case 'touchdown': return { text: `Touchdown at ${fmtNum(vs, 1)} m/s`, kind: vs < 3 ? 'good' : '' };
    case 'legs': return { text: e.deployed ? 'Landing legs deployed' : 'Landing legs retracted', kind: '' };
    case 'brakes': return { text: e.deployed ? 'Brakes deployed' : 'Brakes retracted', kind: '' };
    case 'autopilot':
      return { text: e.mode === 'land' ? 'Autopilot engaged' : e.mode === 'retrograde' ? 'Holding retrograde' : 'Manual control', kind: '' };
    default: return null;
  }
}

/** Short-lived notifications in the middle of the screen. */
export class Toasts {
  readonly root = h('div', { class: 'toasts' });

  show(text: string, kind: '' | 'good' | 'bad' = '', ms = 3500): void {
    const t = h('div', { class: `toast ${kind}` }, text);
    this.root.append(t);
    while (this.root.children.length > 5) this.root.firstChild?.remove();
    setTimeout(() => t.remove(), ms);
  }
}

export function helpContent(): HTMLElement {
  const rows: [string, string][] = [
    ['Shift / Ctrl', 'Throttle up / down'], ['↑ / ↓', 'Throttle up / down (arrow keys)'], ['Z / X', 'Full throttle / cut engines'],
    ['W A S D', 'Tilt the ship (relative to the camera)'], ['Q / E', 'Roll'],
    ['I J K L, H / N', 'RCS translate (forward/left/back/right, up/down)'],
    ['Space', 'Stage: fire the next decoupler (drops heat shield / spent stage)'],
    ['G', 'Landing legs'], ['B', 'Brakes: airbrakes and grid fins'], ['C', 'Arm parachutes (press again to cut them)'],
    ['T', 'SAS attitude hold'], ['R', 'RCS on/off'], ['V', 'Hold retrograde'], ['P', 'Auto-land autopilot'],
    [', / .', 'Slower / faster time warp'], ['Esc', 'Pause menu'], ['1 2 3 4', 'Chase / pad tower / onboard / free camera'],
    ['Mouse drag / wheel', 'Orbit / zoom the camera'], ['Tab', 'Show / hide telemetry graphs'], ['F1 or ?', 'This help'],
  ];
  return h('div', {},
    h('p', { class: 'muted' }, 'Land gently on the pad: touch down below ~2 m/s, upright, with the legs deployed. Tilting the ship is camera-relative: W leans away from the camera.'),
    h('div', { class: 'help-grid' }, ...rows.flatMap(([k, d]) => [h('span', {}, ...k.split(' / ').flatMap((x, i) => (i ? [' / ', h('kbd', {}, x)] : [h('kbd', {}, x)]))), h('span', {}, d)])));
}
