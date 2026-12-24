import * as THREE from 'three';
import { api } from '../api/rest';
import type { AutopilotStatus, PartDef, ReplayData, SimEvent, Telemetry, Vec3, VisualState } from '../api/types';
import { Keyboard } from '../input/keyboard';
import { CAM_LABELS, CAM_MODES, type CamMode } from '../render/cameras';
import { lerp, lerpVisual } from '../render/interp';
import type { Renderer } from '../render/renderer';
import { WorldView } from '../render/worldView';
import { state } from '../state';
import { deepCopy, fmtTime, h, promptName } from '../ui/dom';
import { FLIGHT_GRAPHS, Graphs } from '../ui/graphs';
import { chuteSummary, describeEvent, Hud, Toasts } from '../ui/hud';
import type { Nav } from './nav';
import { resultsPanel } from './results';
import type { Screen } from './screen';

export interface ReplaySource { session?: string; saved?: string; data?: ReplayData }

const SPEEDS = [0.25, 0.5, 1, 2, 4, 8, 16];

/** Largest index i with timeOf(i) <= t (0 if t is before the first entry). */
function indexAt(n: number, timeOf: (i: number) => number, t: number): number {
  if (n <= 1 || t <= timeOf(0)) return 0;
  let lo = 0;
  let hi = n - 1;
  if (t >= timeOf(hi)) return hi;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (timeOf(mid) <= t) lo = mid;
    else hi = mid;
  }
  return lo;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/** Plays back a recorded flight with a timeline scrubber, speed control and free cameras. */
export class ReplayScreen implements Screen {
  private nav: Nav;
  private source: ReplaySource;
  private data: ReplayData | null = null;
  private view = new WorldView();
  private hud = new Hud(null);
  private toasts = new Toasts();
  private graphs = new Graphs(FLIGHT_GRAPHS, { width: 344, height: 96 });
  private kb = new Keyboard();
  private root!: HTMLElement;
  private overlay: HTMLElement | null = null;
  private slider!: HTMLInputElement;
  private timeLabel!: HTMLElement;
  private playBtn!: HTMLButtonElement;
  private speedSel!: HTMLSelectElement;
  private camSel!: HTMLSelectElement;
  private tcol: Record<string, number> = {};
  private fuel0 = 0;
  private t = 0;
  private eventIdx = 0;
  private seeking = true;
  private playing = true;
  private speed = 1;
  private scrubbing = false;
  private hudTimer = 0;
  private shownResults = false;
  private saved = false;

  constructor(nav: Nav, source: ReplaySource) {
    this.nav = nav;
    this.source = source;
    this.saved = !source.session;
  }

  async mount(ui: HTMLElement): Promise<void> {
    const loading = h('div', { class: 'loading' }, 'Loading replay...');
    ui.append(loading);
    let data: ReplayData;
    try {
      const src = this.source;
      if (src.data) data = src.data;
      else if (src.session) data = await api.replay(src.session);
      else if (src.saved) data = await api.loadSave<ReplayData>('replays', src.saved);
      else throw new Error('No replay selected');
      if (!data.frames?.length) throw new Error('This replay contains no frames');
    } catch (err) {
      loading.replaceChildren(h('div', { class: 'col', style: 'align-items:center;pointer-events:auto' },
        h('div', { class: 'error-box' }, `Could not load the replay: ${(err as Error).message}`),
        h('button', { onclick: () => this.nav.menu() }, 'Back to menu')));
      return;
    }
    loading.remove();
    this.data = data;
    data.telemetry_keys.forEach((k, i) => (this.tcol[k] = i));
    const fuelCol = this.tcol.fuel;
    if (fuelCol !== undefined) for (const row of data.telemetry) this.fuel0 = Math.max(this.fuel0, row[fuelCol] ?? 0);

    this.view.setPlanet(data.planet);
    this.view.setShip(data.layout, state.parts, data.indices);
    const byUid = new Map<number, PartDef>();
    for (const p of data.layout) {
      const def = state.parts.get(p.part);
      if (def) byUid.set(p.uid, def);
    }
    this.hud.setParts(byUid, data.planet.terrain.pad_radius);

    const columns: Record<string, number[]> = {};
    for (const [k, j] of Object.entries(this.tcol)) columns[k] = data.telemetry.map((r) => r[j]);
    this.graphs.setAll(columns.t ?? [], columns);

    this.root = h('div', { class: 'replay', style: 'position:absolute;inset:0;pointer-events:none' },
      this.hud.root, this.graphs.root, this.toasts.root, this.buildTimeline(data));
    ui.append(this.root);
    this.view.cam.attach(this.nav.app.renderer.gl.domElement);
    this.kb.attach();
    this.kb.onPress = (code) => this.onKey(code);
    const title = data.name ? `${data.name} — ` : '';
    this.toasts.show(`Replay: ${title}${data.scenario.name} on ${data.planet.name}`, '', 4000);
  }

  private buildTimeline(data: ReplayData): HTMLElement {
    this.playBtn = h('button', { class: 'small icon', title: 'Play / pause (Space)', onclick: () => this.setPlaying(!this.playing) }, '❚❚');
    this.slider = h('input', { type: 'range', min: '0', max: String(data.duration), step: '0.01', value: '0', title: 'Drag to scrub (← / → jump 5 s)' });
    this.slider.addEventListener('input', () => {
      this.scrubbing = true;
      this.seek(Number(this.slider.value));
    });
    this.slider.addEventListener('change', () => {
      this.scrubbing = false;
      this.slider.blur();
    });
    this.timeLabel = h('span', { class: 'time' }, '');
    this.speedSel = h('select', { title: 'Playback speed (, / .)' },
      ...SPEEDS.map((s) => h('option', { value: String(s), selected: s === this.speed }, `${s}×`)));
    this.speedSel.addEventListener('change', () => {
      this.speed = Number(this.speedSel.value);
      this.speedSel.blur();
    });
    this.camSel = h('select', { title: 'Camera (1-4)' }, ...CAM_MODES.map((m, i) => h('option', { value: m }, `${i + 1} ${CAM_LABELS[m]}`)));
    this.camSel.addEventListener('change', () => {
      this.view.cam.setMode(this.camSel.value as CamMode);
      this.camSel.blur();
    });
    const btn = (label: string, title: string, fn: () => void, cls = 'small') => h('button', { class: cls, title, onclick: fn }, label);
    return h('div', { class: 'timeline panel' },
      h('span', { class: 'label' }, 'REPLAY'),
      btn('⏮', 'Restart (Home)', () => this.restart(), 'small icon'),
      this.playBtn, this.slider, this.timeLabel, this.speedSel, this.camSel,
      data.result ? btn('Results', 'Score card', () => this.showResults()) : null,
      this.saved ? null : btn('Save', 'Save this replay', () => void this.saveReplay()),
      btn('Fly again', 'Fly this setup yourself', () => this.flyAgain()),
      btn('Menu', 'Back to the main menu', () => this.nav.menu()));
  }

  // ------------------------------------------------------------------ playback control
  private setPlaying(on: boolean): void {
    const d = this.data;
    if (!d) return;
    if (on && this.t >= d.duration - 1e-6) this.seek(0);
    this.playing = on;
    this.playBtn.textContent = on ? '❚❚' : '▶';
  }

  private restart(): void {
    this.seek(0);
    this.setPlaying(true);
  }

  /** Jump to replay time t; separation events are re-applied silently. */
  private seek(t: number): void {
    const d = this.data;
    if (!d) return;
    t = clamp(t, 0, d.duration);
    const back = t < this.t;
    this.view.jump(back);
    if (back) this.eventIdx = 0;
    this.t = t;
    this.seeking = true;
  }

  private changeSpeed(dir: number): void {
    const i = SPEEDS.indexOf(this.speed);
    this.speed = SPEEDS[clamp((i < 0 ? 2 : i) + dir, 0, SPEEDS.length - 1)];
    this.speedSel.value = String(this.speed);
  }

  private onKey(code: string): void {
    if (code === 'Escape') {
      this.closeOverlay();
      return;
    }
    if (this.overlay) return;
    if (code === 'Space') this.setPlaying(!this.playing);
    else if (code === 'ArrowLeft') this.seek(this.t - 5);
    else if (code === 'ArrowRight') this.seek(this.t + 5);
    else if (code === 'Home') this.restart();
    else if (code === 'Comma') this.changeSpeed(-1);
    else if (code === 'Period') this.changeSpeed(1);
    else if (code === 'Tab') this.graphs.root.classList.toggle('hidden');
    else if (code.startsWith('Digit')) {
      const mode = CAM_MODES[Number(code.slice(5)) - 1];
      if (mode) {
        this.view.cam.setMode(mode);
        this.camSel.value = mode;
      }
    }
  }

  // ------------------------------------------------------------------ overlays and actions
  private closeOverlay(): void {
    this.overlay?.remove();
    this.overlay = null;
  }

  private showResults(): void {
    const r = this.data?.result;
    if (!r) return;
    this.setPlaying(false);
    this.closeOverlay();
    this.overlay = h('div', { class: 'overlay', style: 'pointer-events:auto' }, h('div', { class: 'modal' }, resultsPanel(r, {
      close: () => this.closeOverlay(),
      menu: () => this.nav.menu(),
      builder: () => {
        this.adoptSetup();
        this.nav.builder();
      },
      replay: () => {
        this.closeOverlay();
        this.restart();
      },
      again: () => this.flyAgain(),
      saveReplay: this.saved ? undefined : () => void this.saveReplay(),
    })));
    this.root.append(this.overlay);
  }

  private async saveReplay(): Promise<void> {
    const d = this.data;
    const session = this.source.session;
    if (!d || !session) return;
    const name = await promptName('Save replay', `${d.scenario.name} ${new Date().toLocaleString()}`);
    if (!name) return;
    try {
      await api.saveReplay(session, name);
      this.saved = true;
      this.toasts.show('Replay saved', 'good');
    } catch (err) {
      this.toasts.show(`Could not save: ${(err as Error).message}`, 'bad');
    }
  }

  /** Make the replay's planet, ship and scenario the current selection. */
  private adoptSetup(): void {
    const d = this.data;
    if (!d) return;
    state.planet = deepCopy(d.planet);
    state.ship = deepCopy(d.design);
    state.scenario = deepCopy(d.scenario);
    state.save();
  }

  private flyAgain(): void {
    this.adoptSetup();
    this.nav.fly();
  }

  // ------------------------------------------------------------------ sampling the recording
  private frameAt(t: number): VisualState {
    const fr = this.data!.frames;
    const i = indexAt(fr.length, (k) => fr[k].t, t);
    const a = fr[i];
    const b = fr[Math.min(i + 1, fr.length - 1)];
    const f = b.t > a.t ? clamp((t - a.t) / (b.t - a.t), 0, 1) : 0;
    const vs = lerpVisual(a, b, f);
    const gone = this.data!.gone;
    const gi = indexAt(gone.length, (k) => gone[k][0], t);
    return { ...vs, gone: gone.length && gone[gi][0] <= t ? gone[gi][1] : [] };
  }

  private velocityAt(t: number): Vec3 {
    const fr = this.data!.frames;
    if (fr.length < 2) return [0, 0, 0];
    const i = Math.min(indexAt(fr.length, (k) => fr[k].t, t), fr.length - 2);
    const a = fr[i];
    const b = fr[i + 1];
    const dt = b.t - a.t;
    if (dt <= 1e-6) return [0, 0, 0];
    return [(b.o[0] - a.o[0]) / dt, (b.o[1] - a.o[1]) / dt, (b.o[2] - a.o[2]) / dt];
  }

  private tempsAt(t: number): number[] | null {
    const T = this.data!.temps;
    if (!T.length) return null;
    const i = indexAt(T.length, (k) => T[k][0], t);
    const a = T[i];
    const b = T[Math.min(i + 1, T.length - 1)];
    if (b[0] <= a[0] || t <= a[0]) return a[1];
    const f = Math.min((t - a[0]) / (b[0] - a[0]), 1);
    return a[1].map((v, k) => lerp(v, b[1][k] ?? v, f));
  }

  /** HUD telemetry at time t; values the recording does not keep are NaN (shown as "-"). */
  private telemetryAt(t: number, vs: VisualState): Telemetry {
    const d = this.data!;
    const rows = d.telemetry;
    const tc = this.tcol.t;
    const timeOf = (k: number) => (tc === undefined ? (k * d.duration) / Math.max(rows.length - 1, 1) : rows[k][tc]);
    const i = indexAt(rows.length, timeOf, t);
    const j = Math.min(i + 1, rows.length - 1);
    const a = rows[i] ?? [];
    const b = rows[j] ?? a;
    const ta = rows.length ? timeOf(i) : 0;
    const tb = rows.length ? timeOf(j) : 0;
    const f = tb > ta ? clamp((t - ta) / (tb - ta), 0, 1) : 0;
    const get = (key: string): number => {
      const c = this.tcol[key];
      if (c === undefined || a[c] === undefined) return NaN;
      return lerp(a[c], b[c] ?? a[c], f);
    };
    const p = d.planet;
    const alt = get('alt');
    const fuel = get('fuel');
    return {
      alt, agl: get('agl'), vs: get('vs'), hs: get('hs'), spd: get('spd'), air: NaN, mach: get('mach'),
      q: get('q'), g: get('g'), grav: p.surface_gravity * (p.radius / (p.radius + Math.max(alt, 0))) ** 2,
      p: NaN, rho: vs.rho, thr: get('thr'), thrust: get('thrust'), twr: NaN,
      fuel, fuel_frac: this.fuel0 > 0 ? fuel / this.fuel0 : 0, mono_frac: NaN, dv: get('dv'), mass: NaN,
      dist: get('dist'), heat: get('heat'), tmax: get('tmax'), hot: -1, tilt: get('tilt'), wind: NaN,
      legs: vs.leg.some((x) => x > 0.5), brakes: vs.ab.some((x) => x > 0.5) || vs.fdep.some((x) => x > 0.5),
      rcs: false, sas: false, contact: 0,
    };
  }

  private autopilotAt(t: number): AutopilotStatus {
    let mode: AutopilotStatus['mode'] = 'off';
    for (const e of this.data!.events) {
      if (e.t > t) break;
      if (e.type === 'autopilot') mode = e.mode as AutopilotStatus['mode'];
    }
    return { mode };
  }

  /** Apply events up to time t. Returns events that should play their visual effects now. */
  private syncEvents(t: number): SimEvent[] {
    const events = this.data!.events;
    const live: SimEvent[] = [];
    const silent: SimEvent[] = [];
    while (this.eventIdx < events.length && events[this.eventIdx].t <= t) {
      const e = events[this.eventIdx++];
      if (this.seeking) {
        silent.push(e);
      } else {
        live.push(e);
        const desc = describeEvent(e);
        if (desc) this.toasts.show(desc.text, desc.kind, 2500);
      }
    }
    if (silent.length) this.view.handleEvents(silent, false);
    this.seeking = false;
    return live;
  }

  // ------------------------------------------------------------------ frame
  frame(dt: number, renderer: Renderer): void {
    const d = this.data;
    if (!d) return;
    let simDt = 0;
    if (this.playing && !this.scrubbing && !this.overlay) {
      simDt = dt * this.speed;
      this.t += simDt;
      if (this.t >= d.duration) {
        this.t = d.duration;
        this.setPlaying(false);
        if (!this.shownResults && d.result) {
          this.shownResults = true;
          window.setTimeout(() => {
            if (this.root.isConnected && !this.overlay) this.showResults();
          }, 800);
        }
      }
    }
    const t = this.t;
    const live = this.syncEvents(t);
    const vs = this.frameAt(t);
    const v = this.velocityAt(t);
    this.view.update(simDt, { vs, temps: this.tempsAt(t), velocity: new THREE.Vector3(v[0], v[1], v[2]), events: live }, renderer);
    this.view.render(renderer);

    this.hudTimer += dt;
    if (this.hudTimer > 1 / 15) {
      this.hudTimer = 0;
      this.hud.update(this.telemetryAt(t, vs), t, this.autopilotAt(t), {
        chutes: chuteSummary(vs.ch), warp: `Replay ${this.speed}×`, paused: !this.playing,
        pos: [vs.o[0], vs.o[2]], vel: [v[0], v[2]],
      });
      if (!this.scrubbing) this.slider.value = String(t);
      this.timeLabel.textContent = `${fmtTime(t)} / ${fmtTime(d.duration)}`;
    }
  }

  unmount(): void {
    this.kb.detach();
    this.view.dispose();
    this.graphs.destroy();
  }
}
