import * as THREE from 'three';
import { api } from '../api/rest';
import { SimConnection } from '../api/sim';
import type { ControlInput, EndMessage, FlightResult, InitMessage, PartDef, SimEvent, StateMessage } from '../api/types';
import { Keyboard } from '../input/keyboard';
import { CAM_LABELS, CAM_MODES } from '../render/cameras';
import { LiveBuffer } from '../render/interp';
import type { Renderer } from '../render/renderer';
import { WorldView } from '../render/worldView';
import { state } from '../state';
import { fmtNum, h, promptName } from '../ui/dom';
import { FLIGHT_GRAPHS, Graphs } from '../ui/graphs';
import { chuteSummary, describeEvent, helpContent, Hud, Toasts } from '../ui/hud';
import type { Nav } from './nav';
import { resultsPanel } from './results';
import type { Screen } from './screen';

/** Live flight: streams the server simulation, renders it and sends pilot input. */
export class FlightScreen implements Screen {
  private nav: Nav;
  private view = new WorldView();
  private conn: SimConnection | null = null;
  private buffer = new LiveBuffer();
  private kb = new Keyboard();
  private hud: Hud;
  private toasts = new Toasts();
  private graphs: Graphs;
  private root!: HTMLElement;
  private overlay: HTMLElement | null = null;
  private loading: HTMLElement | null = null;
  private init: InitMessage | null = null;
  private latest: StateMessage | null = null;
  private temps: number[] | null = null;
  private result: FlightResult | null = null;
  private session: string | null = null;
  private pending: SimEvent[] = [];
  private throttle = 0;
  private warps = [0.1, 0.25, 0.5, 1, 2, 4, 10, 25, 50, 100];
  private paused = false;
  private hudTimer = 0;
  private graphTimer = 0;
  private lastGraphT = -1;
  private endTimer: number | null = null;
  // Ask before closing the tab mid-flight (Ctrl+W cannot be blocked and Ctrl is the throttle key).
  private leaveGuard = (e: BeforeUnloadEvent) => {
    if (!this.init || this.result) return;
    e.preventDefault();
    e.returnValue = '';
  };

  constructor(nav: Nav) {
    this.nav = nav;
    this.hud = new Hud({ onToggle: (a) => this.toggle(a) });
    this.graphs = new Graphs(FLIGHT_GRAPHS, { width: 344, height: 96, window: 180 });
  }

  async mount(ui: HTMLElement): Promise<void> {
    this.loading = h('div', { class: 'loading' }, 'Preparing the flight...');
    const menuBtn = h('button', { class: 'small', style: 'position:absolute;top:10px;left:50%;transform:translateX(-50%) translateY(54px);pointer-events:auto;opacity:0.8', onclick: () => this.openPause() }, '☰ Menu (Esc)');
    this.root = h('div', { style: 'position:absolute;inset:0;pointer-events:none' }, this.hud.root, this.graphs.root, this.toasts.root, menuBtn, this.loading);
    ui.append(this.root);
    this.view.cam.attach(this.nav.app.renderer.gl.domElement);
    this.kb.attach();
    this.kb.onPress = (code) => this.onKey(code);
    window.addEventListener('beforeunload', this.leaveGuard);
    this.conn = new SimConnection({
      init: (m) => this.onInit(m),
      state: (m) => this.onState(m),
      end: (m) => this.onEnd(m),
      error: (msg) => this.toasts.show(`Server: ${msg}`, 'bad', 6000),
      close: () => this.toasts.show('Disconnected from the simulation server', 'bad', 8000),
    });
    try {
      await this.conn.connect();
    } catch (err) {
      this.loading.textContent = (err as Error).message;
      return;
    }
    this.conn.start(state.planet, state.ship, state.scenario, state.autopilot);
  }

  // ------------------------------------------------------------------ server messages
  private onInit(m: InitMessage): void {
    this.init = m;
    this.session = m.session;
    state.lastSession = m.session;
    this.view.setPlanet(m.planet);
    this.view.setShip(m.layout, m.parts, m.indices);
    const byUid = new Map<number, PartDef>();
    for (const p of m.layout) byUid.set(p.uid, m.parts[p.part]);
    this.hud.setParts(byUid, m.planet.terrain.pad_radius);
    this.throttle = m.scenario.start_throttle;
    this.warps = m.warps;
    this.buffer.clear();
    this.latest = null;
    this.temps = null;
    this.graphs.reset();
    this.lastGraphT = -1;
    this.result = null;
    this.paused = false;
    this.pending = [];
    this.closeOverlay();
    this.loading?.remove();
    this.loading = null;
    this.toasts.show(`${m.scenario.name} — ${m.planet.name}`, '', 4000);
    if (m.start_downrange > 0) this.toasts.show(`The pad is ${fmtNum(m.start_downrange / 1000, 1)} km away. Press F1 for controls.`, '', 6000);
  }

  private onState(m: StateMessage): void {
    this.buffer.push(m);
    this.latest = m;
    if (m.temp) this.temps = m.temp;
    // While the autopilot flies, track its throttle so manual control resumes smoothly.
    if (m.ap.mode === 'land') this.throttle = m.tel.thr;
    for (const e of m.ev) {
      this.pending.push(e);
      this.toastFor(e);
    }
  }

  private onEnd(m: EndMessage): void {
    this.result = m.result;
    this.session = m.session;
    const ok = m.result.success;
    this.toasts.show(ok ? `Landed! Score ${m.result.score}` : m.result.reason, ok ? 'good' : 'bad', 5000);
    if (this.endTimer !== null) window.clearTimeout(this.endTimer);
    this.endTimer = window.setTimeout(() => this.showResults(), ok ? 2500 : 3500);
  }

  private toastFor(e: SimEvent): void {
    const d = describeEvent(e);
    if (d) this.toasts.show(d.text, d.kind);
  }

  // ------------------------------------------------------------------ input
  private toggle(action: string): void {
    const ap = this.latest?.ap.mode ?? 'off';
    if (action === 'autopilot') this.conn?.command('autopilot', ap === 'land' ? 'off' : 'land');
    else if (action === 'retro') this.conn?.command('autopilot', ap === 'retrograde' ? 'off' : 'retrograde');
    else this.conn?.command(action);
  }

  private onKey(code: string): void {
    if (code === 'Escape') {
      if (this.overlay) this.closeOverlay();
      else this.openPause();
      return;
    }
    if (code === 'F1' || code === 'Slash') return this.openHelp();
    if (this.overlay) return;
    const map: Record<string, string> = { KeyG: 'legs', KeyB: 'brakes', KeyR: 'rcs', KeyT: 'sas', KeyC: 'chutes', KeyP: 'autopilot', KeyV: 'retro' };
    if (code === 'Space') this.conn?.command('stage');
    else if (map[code]) this.toggle(map[code]);
    else if (code === 'KeyZ') this.throttle = 1;
    else if (code === 'KeyX') this.throttle = 0;
    else if (code === 'Comma' || code === 'Period') {
      const current = this.latest?.warp ?? 1;
      let i = this.warps.findIndex((w) => w >= current - 1e-9);
      if (i < 0) i = this.warps.length - 1;
      const j = Math.min(Math.max(i + (code === 'Period' ? 1 : -1), 0), this.warps.length - 1);
      const warp = this.warps[j];
      this.conn?.time({ warp });
      this.toasts.show(`Time warp ${warp}×`, '', 1500);
    } else if (code.startsWith('Digit')) {
      const mode = CAM_MODES[Number(code.slice(5)) - 1];
      if (mode) {
        this.view.cam.setMode(mode);
        this.toasts.show(`Camera: ${CAM_LABELS[mode]}`, '', 1200);
      }
    } else if (code === 'Tab') {
      this.graphs.root.classList.toggle('hidden');
    }
  }

  private controls(dt: number): ControlInput {
    const k = this.kb;
    const up = k.any('ShiftLeft', 'ShiftRight', 'ArrowUp') ? 1 : 0;
    const down = k.any('ControlLeft', 'ControlRight', 'ArrowDown') ? 1 : 0;
    this.throttle = Math.min(1, Math.max(0, this.throttle + (up - down) * 0.6 * dt));
    return {
      throttle: Math.round(this.throttle * 1000) / 1000,
      tilt_forward: k.axis('KeyS', 'KeyW'),
      tilt_right: k.axis('KeyA', 'KeyD'),
      roll: k.axis('KeyE', 'KeyQ'),
      translate_forward: k.axis('KeyK', 'KeyI'),
      translate_right: k.axis('KeyJ', 'KeyL'),
      translate_up: k.axis('KeyN', 'KeyH'),
      camera_heading: Math.round(this.view.cam.heading() * 100) / 100,
    };
  }

  // ------------------------------------------------------------------ overlays
  private closeOverlay(): void {
    this.overlay?.remove();
    this.overlay = null;
    if (this.paused) {
      this.paused = false;
      this.conn?.time({ paused: false });
    }
  }

  private showOverlay(content: HTMLElement, pause: boolean): void {
    this.overlay?.remove();
    this.overlay = h('div', { class: 'overlay', style: 'pointer-events:auto' }, h('div', { class: 'modal' }, content));
    this.root.append(this.overlay);
    if (pause && !this.paused && !this.result) {
      this.paused = true;
      this.conn?.time({ paused: true });
    }
  }

  private openPause(): void {
    const btn = (label: string, fn: () => void, cls = '') => h('button', { class: cls, style: 'width:100%', onclick: fn }, label);
    this.showOverlay(h('div', { class: 'col', style: 'min-width:280px' },
      h('h2', {}, 'Paused'),
      btn('Resume', () => this.closeOverlay(), 'primary'),
      btn('Restart flight', () => this.restart()),
      btn('Controls help', () => this.openHelp()),
      this.result ? btn('Show results', () => this.showResults()) : null,
      btn('Ship builder', () => this.nav.builder()),
      btn('Planet & scenario editor', () => this.nav.editor()),
      btn('Quit to menu', () => this.nav.menu(), 'danger')), true);
  }

  private openHelp(): void {
    this.showOverlay(h('div', { class: 'col' }, h('h2', {}, 'Controls'), helpContent(),
      h('div', { class: 'buttons' }, h('button', { class: 'primary', onclick: () => this.closeOverlay() }, 'Got it'))), true);
  }

  private restart(): void {
    this.closeOverlay();
    if (this.endTimer !== null) window.clearTimeout(this.endTimer);
    this.result = null;
    this.conn?.restart();
  }

  private showResults(): void {
    if (!this.result) return;
    const session = this.session;
    this.showOverlay(resultsPanel(this.result, {
      close: () => this.closeOverlay(),
      menu: () => this.nav.menu(),
      builder: () => this.nav.builder(),
      again: () => this.restart(),
      replay: session ? () => this.nav.replay({ session }) : undefined,
      saveReplay: session ? async () => {
        const name = await promptName('Save replay', `${state.scenario.name} ${new Date().toLocaleString()}`);
        if (!name) return;
        try {
          await api.saveReplay(session, name);
          this.toasts.show('Replay saved', 'good');
        } catch (err) {
          this.toasts.show(`Could not save: ${(err as Error).message}`, 'bad');
        }
      } : undefined,
    }), false);
  }

  // ------------------------------------------------------------------ frame
  frame(dt: number, renderer: Renderer): void {
    if (this.init && !this.overlay) this.conn?.controls(this.controls(dt));
    const vs = this.buffer.sample();
    const latest = this.latest;
    const vel = latest ? new THREE.Vector3(latest.v[0], latest.v[1], latest.v[2]) : null;
    this.view.update(dt, vs ? { vs, temps: this.temps, velocity: vel, events: this.pending.splice(0) } : null, renderer);
    this.view.render(renderer);
    if (!latest) return;
    this.hudTimer += dt;
    if (this.hudTimer > 1 / 15) {
      this.hudTimer = 0;
      const chutes = chuteSummary(latest.ch);
      const warpText = `Warp ${latest.warp}×${Math.abs(latest.actual_warp - latest.warp) > 0.2 * latest.warp ? ` (actual ${fmtNum(latest.actual_warp, 1)}×)` : ''}`;
      this.hud.update(latest.tel, latest.t, latest.ap, {
        chutes, warp: warpText, paused: latest.paused,
        pos: [latest.o[0], latest.o[2]], vel: [latest.v[0], latest.v[2]],
      });
    }
    this.graphTimer += dt;
    if (this.graphTimer > 0.25 && latest.t > this.lastGraphT) {
      this.graphTimer = 0;
      this.lastGraphT = latest.t;
      this.graphs.push(latest.t, latest.tel as unknown as Record<string, number>);
      if (!this.graphs.root.classList.contains('hidden')) this.graphs.redraw();
    }
  }

  unmount(): void {
    if (this.endTimer !== null) window.clearTimeout(this.endTimer);
    window.removeEventListener('beforeunload', this.leaveGuard);
    this.conn?.close();
    this.kb.detach();
    this.view.dispose();
    this.graphs.destroy();
  }
}
