import * as THREE from 'three';
import { api } from '../api/rest';
import type {
  Indices, LayoutPart, PartCategory, PartDef, PlanetConfig, RadialGroup, SaveInfo, ShipDesign, ShipStats,
  StackEntry, StageInfo, VisualState, Warning,
} from '../api/types';
import { curveUniforms } from '../render/curvature';
import type { Renderer } from '../render/renderer';
import { ShipModel } from '../render/shipModel';
import { state } from '../state';
import { deepCopy, fmtForce, fmtMass, fmtNum, fmtSpeed, h, modal, promptName } from '../ui/dom';
import type { Nav } from './nav';
import type { Screen } from './screen';
import './builder.css';

const CATEGORY_ORDER: PartCategory[] = [
  'command', 'nose', 'tank', 'adapter', 'engine', 'heatshield', 'decoupler',
  'parachute', 'fin', 'gridfin', 'airbrake', 'leg', 'rcs',
];
const CATEGORY_LABEL: Record<PartCategory, string> = {
  command: 'Command', nose: 'Nose cones', tank: 'Tanks', adapter: 'Adapters', engine: 'Engines',
  heatshield: 'Heat shields', decoupler: 'Decouplers', parachute: 'Parachutes', fin: 'Fins',
  gridfin: 'Grid fins', airbrake: 'Airbrakes', leg: 'Landing legs', rcs: 'RCS',
};
const SYMMETRY = [1, 2, 3, 4, 6, 8];
const MAX_STACK = 40;
const MAX_RADIAL = 8;
const STATS_DELAY_MS = 250;
const CURRENT_PLANET = '__current__';
const HIGHLIGHT = 0x2a6cff;
const COM_COLOR = '#ffd23f';
const COP_COLOR = '#3fe0ff';
const BACKGROUND = 0x0a0f18;
const ORIGIN = new THREE.Vector3();

type NoticeLevel = 'info' | 'warn' | 'error';
type Where = 'left' | 'right';

interface Listener { target: EventTarget; type: string; fn: EventListener; opts?: AddEventListenerOptions }

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const meters = (v: number, digits = 2): string => `${fmtNum(v, digits)} m`;
const shortName = (name: string): string => name.replace(/\s*\([^)]*\)\s*$/, '') || name;
const ease = (t: number): number => t * t * (3 - 2 * t);

function toNumber(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function shipId(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'custom';
}

function nearestSymmetry(n: number): number {
  return SYMMETRY.reduce((best, s) => (Math.abs(s - n) < Math.abs(best - n) ? s : best), 4);
}

function defaultStackPart(): string {
  if (state.parts.get('probe_core_s')?.attach === 'stack') return 'probe_core_s';
  const parts = state.catalog.parts;
  return (parts.find((p) => p.command && p.attach === 'stack') ?? parts.find((p) => p.attach === 'stack'))?.id ?? 'probe_core_s';
}

/** Copy of a design that the backend accepts (bounded values, allowed symmetry, id from the name). */
function normalizeDesign(raw: Partial<ShipDesign> | null | undefined): ShipDesign {
  const src = raw ?? {};
  const name = (typeof src.name === 'string' && src.name.trim() ? src.name : 'Custom Ship').slice(0, 120);
  const stack: StackEntry[] = (Array.isArray(src.stack) ? src.stack : []).slice(0, MAX_STACK).map((e) => ({
    part: String(e?.part ?? ''),
    fill: clamp(toNumber(e?.fill, 1), 0, 1),
    radial: (Array.isArray(e?.radial) ? e.radial : []).slice(0, MAX_RADIAL).map((g) => ({
      part: String(g?.part ?? ''),
      count: nearestSymmetry(toNumber(g?.count, 4)),
      position: clamp(toNumber(g?.position, 0.5), 0, 1),
      angle: clamp(toNumber(g?.angle, 0), -360, 360),
    })),
  }));
  if (!stack.length) stack.push({ part: defaultStackPart(), fill: 1, radial: [] });
  const description = typeof src.description === 'string' ? src.description.slice(0, 2000) : '';
  return { id: shipId(name), name, description, stack };
}

function defaultGroup(def: PartDef): RadialGroup {
  return {
    part: def.id,
    count: def.category === 'parachute' ? 2 : 4,
    position: def.category === 'leg' ? 0.95 : def.category === 'gridfin' ? 0.2 : 0.5,
    angle: def.category === 'rcs' || def.category === 'gridfin' ? 45 : 0,
  };
}

/** Actuator index lists in uid order, as the backend builds them. */
function indicesFromLayout(layout: LayoutPart[], defs: Map<string, PartDef>): Indices {
  const out: Indices = { engines: [], fins: [], airbrakes: [], legs: [], chutes: [], rcs: [], decouplers: [] };
  for (const lp of [...layout].sort((a, b) => a.uid - b.uid)) {
    const d = defs.get(lp.part);
    if (!d) continue;
    if (d.engine) out.engines.push(lp.uid);
    if (d.fin) out.fins.push(lp.uid);
    if (d.airbrake) out.airbrakes.push(lp.uid);
    if (d.leg) out.legs.push(lp.uid);
    if (d.chute) out.chutes.push(lp.uid);
    if (d.rcs) out.rcs.push(lp.uid);
    if (d.decoupler) out.decouplers.push(lp.uid);
  }
  return out;
}

/** Vertical extent and horizontal radius of the visible geometry (world space). */
function measure(root: THREE.Object3D): { minY: number; maxY: number; maxR: number } {
  root.updateMatrixWorld(true);
  const v = new THREE.Vector3();
  let minY = Infinity;
  let maxY = -Infinity;
  let maxR2 = 0;
  root.traverseVisible((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const pos = mesh.geometry.getAttribute('position');
    if (!pos) return;
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
      if (v.y < minY) minY = v.y;
      if (v.y > maxY) maxY = v.y;
      const r2 = v.x * v.x + v.z * v.z;
      if (r2 > maxR2) maxR2 = r2;
    }
  });
  return { minY, maxY, maxR: Math.sqrt(maxR2) };
}

function partTooltip(def: PartDef): string {
  const lines: string[] = [];
  if (def.description) lines.push(def.description);
  const e = def.engine;
  if (e) {
    lines.push(`Thrust ${fmtForce(e.thrust_vac)} (vacuum) · Isp ${fmtNum(e.isp_vac, 0)} s (vacuum)`);
    lines.push(`Min throttle ${Math.round(e.min_throttle * 100)}% · gimbal ${fmtNum(e.gimbal, 0)}° · nozzle exit ${fmtNum(e.exit_area, 2)} m²`);
  }
  if (def.fuel > 0) lines.push(`Propellant ${fmtMass(def.fuel)}`);
  if (def.mono > 0) lines.push(`Monopropellant ${fmtMass(def.mono)}`);
  if (def.command) {
    const wheel = def.reaction_wheel > 0 ? ` · reaction wheel ${fmtNum(def.reaction_wheel / 1000, 1)} kN·m` : '';
    lines.push(`Command part · ${def.crew > 0 ? `${def.crew} crew` : 'uncrewed'}${wheel}`);
  }
  if (def.chute) {
    const c = def.chute;
    lines.push(`Canopy Ø ${fmtNum(c.canopy_diameter, 1)} m · opens below Mach ${fmtNum(c.max_mach, 1)} · rips above ${fmtNum(c.max_q / 1000, 1)} kPa`);
  }
  if (def.leg) lines.push(`Leg ${meters(def.leg.length, 1)} · spread ${fmtNum(def.leg.spread, 0)}° · stroke ${meters(def.leg.stroke)}`);
  if (def.fin) {
    const f = def.fin;
    lines.push(`Fin area ${fmtNum(f.area, 1)} m²${f.max_deflection > 0 ? ` · steers ±${fmtNum(f.max_deflection, 0)}°` : ' · fixed'}${f.deployable ? ' · deploys with the brakes' : ''}`);
  }
  if (def.airbrake) lines.push(`Drag area ${fmtNum(def.airbrake.area, 2)} m² · Cd ${fmtNum(def.airbrake.cd, 1)} · deploys with the brakes`);
  if (def.rcs) lines.push(`RCS ${fmtForce(def.rcs.thrust)} per nozzle · Isp ${fmtNum(def.rcs.isp, 0)} s`);
  if (def.decoupler) lines.push(`Separation impulse ${fmtNum(def.decoupler.impulse, 0)} N·s`);
  if (def.ablator > 0) lines.push(`Ablator ${fmtMass(def.ablator)}`);
  const size = def.attach === 'stack'
    ? `Ø ${fmtNum(def.diameter_top, 2)}${def.diameter_bottom !== def.diameter_top ? ` → ${fmtNum(def.diameter_bottom, 2)}` : ''} m × ${meters(def.length)}`
    : `${meters(def.length)} long, sticks out ${meters(def.span)}`;
  lines.push(`Mass ${fmtMass(def.mass)} · ${size} · max ${fmtNum(def.max_temp, 0)} K`);
  lines.push(def.attach === 'radial'
    ? 'Radial part: click to attach it to the selected stack part.'
    : 'Stack part: click to insert it below the selected part.');
  return lines.join('\n');
}

function warningEl(w: Warning): HTMLElement {
  const level = w.level === 'error' || w.level === 'warn' ? w.level : 'info';
  return h('div', { class: `warning ${level}` }, w.text);
}

function field(label: string, control: HTMLElement): HTMLElement {
  return h('label', { class: 'builder-field' }, h('span', {}, label), control);
}

function swatch(cls: string, color: string): HTMLElement {
  const el = h('span', { class: cls });
  el.style.backgroundColor = color;
  return el;
}

/** Ship builder: Kerbal-style vertical stack with symmetric radial attachments and a live 3D preview. */
export class BuilderScreen implements Screen {
  private readonly nav: Nav;
  private design: ShipDesign;
  private selected: number | null = null;
  private alive = true;
  private readonly radialParts: PartDef[];

  // DOM
  private viewport!: HTMLElement;
  private status!: HTMLElement;
  private noticeLeft!: HTMLElement;
  private noticeRight!: HTMLElement;
  private nameInput!: HTMLInputElement;
  private descInput!: HTMLTextAreaElement;
  private savesList!: HTMLElement;
  private stackCount!: HTMLElement;
  private stackList!: HTMLElement;
  private statsHead!: HTMLElement;
  private statsBox!: HTMLElement;
  private stackItems: HTMLElement[] = [];
  private noticeTimers = new Map<HTMLElement, number>();
  private listeners: Listener[] = [];

  // Stats
  private planetChoice: string;
  private presetPlanets = new Map<string, PlanetConfig>();
  private stats: ShipStats | null = null;
  private statsError: string | null = null;
  private statsPending = false;
  private statsSeq = 0;
  private statsTimer: number | null = null;

  // 3D preview
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(45, 1, 0.05, 5000);
  private readonly sun = new THREE.DirectionalLight(0xfff2e0, 2.6);
  private readonly fillLight = new THREE.DirectionalLight(0xa8bcff, 0.7);
  private readonly hemi = new THREE.HemisphereLight(0xd2deff, 0x2c241b, 0.9);
  private readonly fog = new THREE.Fog(BACKGROUND, 50, 400);
  private readonly ground = new THREE.Mesh(
    new THREE.CircleGeometry(4000, 96),
    new THREE.MeshStandardMaterial({ color: 0x151c27, roughness: 0.95, metalness: 0 }),
  );
  private readonly markerGeom = new THREE.SphereGeometry(1, 20, 14);
  private readonly comMarker: THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>;
  private readonly copMarker: THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>;
  private readonly target = new THREE.Vector3();
  private grid: THREE.GridHelper | null = null;
  private gridStep = 0;
  private model: ShipModel | null = null;
  private modelStats: ShipStats | null = null;
  private indices: Indices | null = null;
  private layoutKey = '';
  private showMarkers = true;
  private legsTarget = true;
  private brakesTarget = false;
  private legDeploy = 1;
  private brakeDeploy = 0;
  private poseDirty = false;
  private lift = 0;
  private shipH = 2;
  private shipR = 1;
  private shadowRange = 5;
  private fitDirty = true;
  private fitDist = 12;
  private zoom = 1;
  private dist = 12;
  private yaw = 0.7;
  private pitch = 0.28;
  private targetY = 1;
  private snapCamera = true;
  private idle = 0;
  private drag: { id: number; x: number; y: number } | null = null;

  constructor(nav: Nav) {
    this.nav = nav;
    this.design = normalizeDesign(deepCopy(state.ship));
    this.radialParts = state.catalog.parts.filter((p) => p.attach === 'radial');
    this.planetChoice = state.catalog.planets.some((p) => p.id === state.planet.id) ? state.planet.id : CURRENT_PLANET;
    // Drawn on top of the hull so they stay visible inside the ship.
    const markerMat = (color: string) => new THREE.MeshBasicMaterial({
      color, depthTest: false, depthWrite: false, transparent: true, opacity: 0.95, fog: false, toneMapped: false,
    });
    this.comMarker = new THREE.Mesh(this.markerGeom, markerMat(COM_COLOR));
    this.copMarker = new THREE.Mesh(this.markerGeom, markerMat(COP_COLOR));
  }

  mount(ui: HTMLElement): void {
    curveUniforms.uPlanetR.value = 0;
    this.setupScene();
    const left = this.buildLeft();
    this.viewport = this.buildViewport();
    const right = this.buildRight();
    const topbar = h('div', { class: 'topbar' },
      h('button', { onclick: () => this.nav.menu() }, '← Back'),
      h('button', { onclick: () => this.nav.editor() }, '🪐 Planet & scenario'),
      h('button', {
        title: 'Select this design for the next flight',
        onclick: () => { if (this.useShip()) this.notify(`"${this.design.name}" will be used for the next flight.`, 'info', 'right'); },
      }, 'Use this ship'),
      h('button', { class: 'primary', onclick: () => { if (this.useShip()) this.nav.fly(); } }, '🚀 Fly'));
    ui.append(h('div', { class: 'editor builder-screen' }, left, this.viewport, right, topbar));
    this.attachControls();
    this.renderStack();
    this.renderStats();
    this.renderStatus();
    void this.refreshSaves();
    this.scheduleStats(0);
  }

  // ------------------------------------------------------------------ layout
  private buildLeft(): HTMLElement {
    this.noticeLeft = this.noticeBox();
    const groups = new Map<string, PartDef[]>();
    for (const p of state.catalog.parts) {
      const list = groups.get(p.category);
      if (list) list.push(p);
      else groups.set(p.category, [p]);
    }
    const known: string[] = CATEGORY_ORDER;
    const order = [...known, ...[...groups.keys()].filter((c) => !known.includes(c))];
    const cats = order.filter((c) => groups.has(c)).map((c) => h('div', { class: 'palette-cat' },
      h('h4', {}, CATEGORY_LABEL[c as PartCategory] ?? c),
      ...groups.get(c)!.map((p) => this.paletteItem(p))));
    return h('div', { class: 'panel builder-left' },
      h('h2', {}, 'Parts'),
      h('div', { class: 'muted builder-help' },
        'Click a stack part (■) to insert it below the selected part, or at the bottom if nothing is selected. ' +
        'Click a radial part (●) to attach it symmetrically to the selected part. Hover a part for details.'),
      this.noticeLeft,
      ...cats);
  }

  private paletteItem(def: PartDef): HTMLElement {
    return h('div', {
      class: def.attach === 'radial' ? 'palette-item builder-radial' : 'palette-item',
      title: partTooltip(def),
      onclick: () => this.addPart(def),
    }, swatch('swatch', def.color), h('span', {}, def.name), h('span', { class: 'meta' }, fmtMass(def.mass)));
  }

  private buildViewport(): HTMLElement {
    this.status = h('div', { class: 'builder-status' }, 'Loading preview…');
    const check = (label: string, checked: boolean, onChange: (on: boolean) => void, ...extra: (Node | string)[]) => {
      const input = h('input', { type: 'checkbox', checked, onchange: () => onChange(input.checked) });
      return h('label', {}, input, label, ...extra);
    };
    const controls = h('div', { class: 'panel builder-view-controls' },
      check('Legs deployed', this.legsTarget, (on) => { this.legsTarget = on; }),
      check('Brakes deployed', this.brakesTarget, (on) => { this.brakesTarget = on; }),
      check('Markers', this.showMarkers, (on) => { this.showMarkers = on; this.updateMarkers(); },
        swatch('builder-dot', COM_COLOR), 'CoM', swatch('builder-dot', COP_COLOR), 'CoP'),
      h('div', { class: 'builder-hint' }, 'Drag to rotate · scroll to zoom · double-click to reset the view'));
    return h('div', { class: 'builder-viewport' }, this.status, controls);
  }

  private buildRight(): HTMLElement {
    this.noticeRight = this.noticeBox();
    this.nameInput = h('input', { type: 'text', maxlength: '80', placeholder: 'Ship name', value: this.design.name });
    this.nameInput.addEventListener('input', () => {
      this.design.name = this.nameInput.value;
      this.design.id = shipId(this.nameInput.value);
    });
    this.descInput = h('textarea', { rows: 2, maxlength: '2000', placeholder: 'What is this ship for?' });
    this.descInput.value = this.design.description;
    this.descInput.addEventListener('input', () => { this.design.description = this.descInput.value; });

    const presets = h('select', { class: 'builder-presets', title: 'Replace the current design with a built-in ship' },
      h('option', { value: '' }, 'Load preset…'),
      ...state.catalog.ships.map((s) => h('option', { value: s.id }, s.name)));
    presets.addEventListener('change', () => {
      const id = presets.value;
      presets.value = '';
      if (!id) return;
      this.setDesign(state.shipPreset(id), null);
      this.notify(`Loaded the "${this.design.name}" preset.`, 'info', 'right');
    });

    const planet = h('select', { title: 'Planet used for the Δv, TWR and landing statistics' });
    if (!state.catalog.planets.some((p) => p.id === state.planet.id)) {
      planet.append(h('option', { value: CURRENT_PLANET }, `Current: ${state.planet.name}`));
    }
    for (const p of state.catalog.planets) {
      planet.append(h('option', { value: p.id }, p.id === state.planet.id ? `${p.name} (current)` : p.name));
    }
    planet.value = this.planetChoice;
    planet.addEventListener('change', () => {
      this.planetChoice = planet.value;
      this.scheduleStats(0);
    });

    this.savesList = h('div', { class: 'builder-saves' }, h('div', { class: 'muted builder-small' }, 'Loading saved ships…'));
    this.stackCount = h('span', {});
    this.stackList = h('div', { class: 'builder-stack' });
    this.statsHead = h('span', {});
    this.statsBox = h('div', { class: 'builder-stats' });

    return h('div', { class: 'panel builder-right' },
      this.noticeRight,
      h('h2', {}, 'Ship'),
      field('Name', this.nameInput),
      field('Description', this.descInput),
      h('div', { class: 'row builder-actions' },
        h('button', { class: 'small primary', title: 'Save this design under a name', onclick: () => void this.save() }, 'Save'),
        h('button', { class: 'small', title: 'Start over with a single probe core', onclick: () => this.newShip() }, 'New'),
        presets),
      h('div', { class: 'builder-sub' }, 'Saved ships'),
      this.savesList,
      field('Planet for stats', planet),
      h('h3', { class: 'builder-h3' }, 'Stack', this.stackCount),
      h('div', { class: 'muted builder-help' }, 'Top to bottom. Click a part to select it; click its name again to deselect.'),
      this.stackList,
      h('h3', { class: 'builder-h3' }, 'Stats', this.statsHead),
      this.statsBox);
  }

  private noticeBox(): HTMLElement {
    const el = h('div', { class: 'warning info builder-notice hidden', title: 'Click to dismiss' });
    el.addEventListener('click', () => el.classList.add('hidden'));
    return el;
  }

  private notify(text: string, level: NoticeLevel = 'info', where: Where = 'left'): void {
    const el = where === 'left' ? this.noticeLeft : this.noticeRight;
    el.className = `warning ${level} builder-notice`;
    el.textContent = text;
    const old = this.noticeTimers.get(el);
    if (old !== undefined) window.clearTimeout(old);
    this.noticeTimers.set(el, window.setTimeout(() => {
      el.classList.add('hidden');
      this.noticeTimers.delete(el);
    }, level === 'info' ? 3500 : 6000));
  }

  // ------------------------------------------------------------------ design editing
  private setDesign(d: ShipDesign, select: number | null): void {
    this.design = normalizeDesign(d);
    this.selected = select;
    this.nameInput.value = this.design.name;
    this.descInput.value = this.design.description;
    this.renderStack();
    this.changed();
  }

  private changed(): void {
    this.scheduleStats();
  }

  private addPart(def: PartDef): void {
    const stack = this.design.stack;
    if (def.attach === 'radial') {
      const entry = this.selected === null ? undefined : stack[this.selected];
      if (!entry) {
        this.notify(`Select a stack part first: the ${def.name} attaches radially to the selected part.`, 'warn');
        return;
      }
      if (entry.radial.length >= MAX_RADIAL) {
        this.notify(`A stack part can carry at most ${MAX_RADIAL} radial groups.`, 'warn');
        return;
      }
      const group = defaultGroup(def);
      entry.radial.push(group);
      this.renderStack();
      this.scrollToSelected();
      this.notify(`Attached ${group.count}× ${def.name} to the ${state.parts.get(entry.part)?.name ?? entry.part}.`, 'info');
      this.changed();
      return;
    }
    if (stack.length >= MAX_STACK) {
      this.notify(`A ship can have at most ${MAX_STACK} stack parts.`, 'warn');
      return;
    }
    const at = this.selected === null ? stack.length : Math.min(this.selected + 1, stack.length);
    stack.splice(at, 0, { part: def.id, fill: 1, radial: [] });
    this.selected = at;
    this.renderStack();
    this.scrollToSelected();
    this.changed();
  }

  private move(i: number, delta: number): void {
    const stack = this.design.stack;
    const j = i + delta;
    if (j < 0 || j >= stack.length) return;
    [stack[i], stack[j]] = [stack[j], stack[i]];
    this.selected = j;
    this.renderStack();
    this.changed();
  }

  private remove(i: number): void {
    const stack = this.design.stack;
    if (stack.length <= 1 || i < 0 || i >= stack.length) return;
    stack.splice(i, 1);
    if (this.selected !== null) {
      if (this.selected === i) this.selected = Math.max(i - 1, 0);
      else if (this.selected > i) this.selected -= 1;
    }
    this.renderStack();
    this.changed();
  }

  private select(i: number | null): void {
    this.selected = i;
    this.stackItems.forEach((el, k) => el.classList.toggle('selected', k === i));
    this.updateHighlight();
  }

  private scrollToSelected(): void {
    if (this.selected !== null) this.stackItems[this.selected]?.scrollIntoView({ block: 'nearest' });
  }

  private newShip(): void {
    this.setDesign({ id: 'new-ship', name: 'New Ship', description: '', stack: [{ part: defaultStackPart(), fill: 1, radial: [] }] }, 0);
    this.notify('Started a new ship with a single probe core.', 'info', 'right');
  }

  private useShip(): boolean {
    if (!this.statsPending && this.stats && !this.stats.ok) {
      this.notify(`Fix the design first: ${this.stats.error ?? 'it is invalid'}`, 'error', 'right');
      return false;
    }
    this.design.id = shipId(this.design.name);
    state.ship = deepCopy(this.design);
    state.save();
    return true;
  }

  // ------------------------------------------------------------------ saves
  private async refreshSaves(): Promise<void> {
    try {
      const saves = await api.listSaves('ships');
      if (this.alive) this.renderSaves(saves);
    } catch (err) {
      if (this.alive) this.savesList.replaceChildren(h('div', { class: 'muted builder-small' }, `Cannot list saved ships: ${(err as Error).message}`));
    }
  }

  private renderSaves(saves: SaveInfo[]): void {
    if (!saves.length) {
      this.savesList.replaceChildren(h('div', { class: 'muted builder-small' }, 'No saved ships yet.'));
      return;
    }
    this.savesList.replaceChildren(...saves.map((s) => h('div', { class: 'builder-save-row' },
      h('span', { class: 'builder-save-name', title: `${s.name} · saved ${new Date(s.modified * 1000).toLocaleString()}` }, s.name),
      h('button', { class: 'small', onclick: () => void this.loadSaved(s) }, 'Load'),
      h('button', { class: 'small builder-del', onclick: () => void this.deleteSaved(s) }, 'Delete'))));
  }

  private async save(): Promise<void> {
    const name = await promptName('Save ship', this.design.name.trim() || 'My Ship');
    if (!name || !this.alive) return;
    this.design.name = name;
    this.design.id = shipId(name);
    this.nameInput.value = name;
    try {
      const info = await api.writeSave('ships', name, this.design);
      if (this.alive) this.notify(`Saved "${info.name}".`, 'info', 'right');
    } catch (err) {
      if (this.alive) this.notify(`Could not save: ${(err as Error).message}`, 'error', 'right');
    }
    if (this.alive) void this.refreshSaves();
  }

  private async loadSaved(s: SaveInfo): Promise<void> {
    try {
      const design = await api.loadSave<ShipDesign>('ships', s.id);
      if (!this.alive) return;
      this.setDesign(design, null);
      this.notify(`Loaded "${this.design.name}".`, 'info', 'right');
    } catch (err) {
      if (this.alive) this.notify(`Could not load "${s.name}": ${(err as Error).message}`, 'error', 'right');
    }
  }

  private async deleteSaved(s: SaveInfo): Promise<void> {
    const answer = await modal('Delete saved ship', h('div', {}, `Delete "${s.name}"? This cannot be undone.`), [
      { label: 'Cancel', value: 'cancel' },
      { label: 'Delete', value: 'delete', cls: 'danger' },
    ]);
    if (answer !== 'delete' || !this.alive) return;
    try {
      await api.deleteSave('ships', s.id);
      if (this.alive) this.notify(`Deleted "${s.name}".`, 'info', 'right');
    } catch (err) {
      if (this.alive) this.notify(`Could not delete "${s.name}": ${(err as Error).message}`, 'error', 'right');
    }
    if (this.alive) void this.refreshSaves();
  }

  // ------------------------------------------------------------------ stack list
  private renderStack(): void {
    const stack = this.design.stack;
    if (this.selected !== null && this.selected >= stack.length) this.selected = stack.length ? stack.length - 1 : null;
    this.stackItems = stack.map((entry, i) => this.stackItem(entry, i));
    this.stackList.replaceChildren(...this.stackItems);
    this.stackCount.textContent = `${stack.length} / ${MAX_STACK} parts`;
    this.updateHighlight();
  }

  private stackItem(entry: StackEntry, i: number): HTMLElement {
    const def = state.parts.get(entry.part);
    const n = this.design.stack.length;
    const iconBtn = (label: string, title: string, disabled: boolean, cls: string, fn: () => void) =>
      h('button', { class: `icon small${cls}`, title, disabled, onclick: (e: Event) => { e.stopPropagation(); fn(); } }, label);
    const name = def?.name ?? `Unknown part "${entry.part}"`;
    const item = h('div', { class: i === this.selected ? 'stack-item selected' : 'stack-item' },
      h('div', { class: 'head' },
        swatch('builder-swatch', def?.color ?? '#777777'),
        h('span', { class: 'name', title: def ? partTooltip(def) : name }, name),
        iconBtn('▲', 'Move up', i === 0, '', () => this.move(i, -1)),
        iconBtn('▼', 'Move down', i === n - 1, '', () => this.move(i, 1)),
        iconBtn('✕', n <= 1 ? 'A ship needs at least one stack part' : 'Remove this part and its radial attachments', n <= 1,
          ' builder-del', () => this.remove(i))));
    if (def && (def.fuel > 0 || def.mono > 0)) item.append(this.fillRow(entry, def));
    for (const g of entry.radial) item.append(this.radialRow(entry, g));
    item.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest('input, select, textarea, button, label')) {
        if (this.selected !== i) this.select(i);
        return;
      }
      const onHead = target.closest('.head') !== null;
      this.select(onHead && this.selected === i ? null : i);
    });
    return item;
  }

  private fillRow(entry: StackEntry, def: PartDef): HTMLElement {
    const value = h('span', { class: 'builder-fill-value mono' });
    const show = () => {
      const pct = `${Math.round(entry.fill * 100)}%`;
      value.textContent = def.fuel > 0 ? `${pct} · ${fmtMass(def.fuel * entry.fill)}` : pct;
    };
    const range = h('input', { type: 'range', min: 0, max: 100, step: 1, value: Math.round(entry.fill * 100), title: 'Initial propellant fill' });
    range.addEventListener('input', () => {
      entry.fill = clamp(toNumber(range.value, 100) / 100, 0, 1);
      show();
      this.changed();
    });
    show();
    return h('div', { class: 'builder-fill' }, h('label', {}, 'Fill'), range, value);
  }

  private radialRow(entry: StackEntry, g: RadialGroup): HTMLElement {
    const part = h('select', { class: 'builder-r-part', title: 'Radial part' },
      ...this.radialParts.map((p) => h('option', { value: p.id }, p.name)));
    if (!this.radialParts.some((p) => p.id === g.part)) part.append(h('option', { value: g.part }, `Unknown: ${g.part}`));
    part.value = g.part;
    part.addEventListener('change', () => {
      g.part = part.value;
      this.changed();
    });

    const count = h('select', { class: 'builder-r-count', title: 'Symmetry: number of copies spread evenly around the hull' },
      ...SYMMETRY.map((k) => h('option', { value: String(k) }, `×${k}`)));
    count.value = String(g.count);
    count.addEventListener('change', () => {
      g.count = nearestSymmetry(toNumber(count.value, 4));
      this.changed();
    });

    const angle = h('input', { type: 'number', min: -360, max: 360, step: 5, value: g.angle, title: 'Angle of the first copy around the hull (degrees, -360 to 360)' });
    angle.addEventListener('input', () => {
      const v = toNumber(angle.value, NaN);
      if (Number.isNaN(v)) return;
      g.angle = clamp(v, -360, 360);
      this.changed();
    });
    angle.addEventListener('change', () => { angle.value = String(g.angle); });

    const value = h('span', { class: 'builder-r-val mono' });
    const pos = h('input', { type: 'range', class: 'builder-r-pos', min: 0, max: 1, step: 0.01, value: g.position, title: 'Attach height along the parent part: 0 = top, 1 = bottom' });
    const showPos = () => { value.textContent = g.position.toFixed(2); };
    pos.addEventListener('input', () => {
      g.position = clamp(toNumber(pos.value, g.position), 0, 1);
      showPos();
      this.changed();
    });
    showPos();

    const del = h('button', { class: 'icon small builder-del', title: 'Remove this radial group' }, '✕');
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      const k = entry.radial.indexOf(g);
      if (k >= 0) entry.radial.splice(k, 1);
      this.renderStack();
      this.changed();
    });
    return h('div', { class: 'radial-row builder-radial-row' },
      part, count, h('span', { class: 'builder-r-angle' }, angle, '°'), del, pos, value);
  }

  // ------------------------------------------------------------------ stats
  private statsPlanet(): PlanetConfig {
    const choice = this.planetChoice;
    if (choice === CURRENT_PLANET || choice === state.planet.id) return state.planet;
    let p = this.presetPlanets.get(choice);
    if (!p) {
      p = state.planetPreset(choice);
      this.presetPlanets.set(choice, p);
    }
    return p;
  }

  /** Debounced stats request; the sequence number makes any older in-flight response stale. */
  private scheduleStats(delay = STATS_DELAY_MS): void {
    const seq = ++this.statsSeq;
    this.statsPending = true;
    if (this.statsTimer !== null) window.clearTimeout(this.statsTimer);
    this.statsTimer = window.setTimeout(() => {
      this.statsTimer = null;
      void this.fetchStats(seq);
    }, delay);
    this.renderStatsHead();
  }

  private async fetchStats(seq: number): Promise<void> {
    let stats: ShipStats | null = null;
    let error: string | null = null;
    try {
      stats = await api.shipStats(this.design, this.statsPlanet());
    } catch (err) {
      error = (err as Error).message || String(err);
    }
    if (!this.alive || seq !== this.statsSeq) return;
    this.statsPending = false;
    this.stats = stats;
    this.statsError = error;
    if (stats?.ok && Array.isArray(stats.layout)) this.showLayout(stats);
    this.renderStats();
    this.renderStatus();
  }

  private renderStatsHead(): void {
    this.statsHead.textContent = `on ${this.statsPlanet().name}${this.statsPending ? ' · updating…' : ''}`;
    this.statsBox.classList.toggle('builder-stale', this.statsPending && this.stats !== null);
  }

  private renderStats(): void {
    this.renderStatsHead();
    const s = this.stats;
    const out: Node[] = [];
    if (this.statsError) out.push(h('div', { class: 'warning error' }, `Cannot compute stats: ${this.statsError}`));
    if (!s) {
      if (!this.statsError) out.push(h('div', { class: 'muted builder-small' }, 'Calculating…'));
      this.statsBox.replaceChildren(...out);
      return;
    }
    if (!s.ok) {
      out.push(h('div', { class: 'warning error' }, s.error || 'This design is invalid.'));
      for (const w of s.warnings ?? []) if (w.text !== s.error) out.push(warningEl(w));
      this.statsBox.replaceChildren(...out);
      return;
    }
    const planet = this.statsPlanet();
    const kv = (k: string, v: string, title?: string, cls = 'v'): HTMLElement[] =>
      [h('span', { title }, k), h('span', { class: cls, title }, v)];
    const grid = (...rows: HTMLElement[][]) => h('div', { class: 'stats-grid' }, ...rows.flat());
    const sub = (text: string) => h('div', { class: 'builder-sub' }, text);

    out.push(grid(
      kv('Wet mass', fmtMass(s.mass_wet)),
      kv('Dry mass', fmtMass(s.mass_dry)),
      kv('Propellant', s.mono > 0 ? `${fmtMass(s.fuel)} + ${fmtMass(s.mono)} mono` : fmtMass(s.fuel)),
      kv('Height', meters(s.height)),
      kv('Max diameter', meters(s.max_diameter)),
      kv('Total Δv (vacuum)', fmtSpeed(s.dv_total_vac)),
      kv('Total Δv (surface)', fmtSpeed(s.dv_total_surface), `With thrust and Isp at ${planet.name}'s surface pressure`),
    ));

    const warnings = s.warnings ?? [];
    out.push(sub(`Warnings (${warnings.length})`));
    if (warnings.length) out.push(...warnings.map(warningEl));
    else out.push(h('div', { class: 'muted builder-small' }, 'No warnings.'));

    out.push(sub('Stages'), this.stageTable(s.stages ?? []));

    const L = s.landing;
    out.push(sub('Landing'), grid(
      kv('Landing legs', L.legs > 0 ? String(L.legs) : 'none'),
      ...(L.clearance !== undefined ? [kv('Foot clearance', meters(L.clearance), 'How far the deployed feet reach below the lowest hull part')] : []),
      ...(L.footprint_radius !== undefined ? [kv('Footprint radius', meters(L.footprint_radius))] : []),
      ...(L.tip_angle !== undefined ? [kv('Tip-over angle', `${fmtNum(L.tip_angle, 1)}°`, 'How far the landed ship can lean before it falls over')] : []),
    ));

    const stable = s.stable_retrograde;
    out.push(sub('Stability'), grid(
      kv('Centre of mass', `${meters(s.com[1])} up`),
      kv('Centre of pressure', s.cop === null ? '— (no lateral area)' : `${meters(s.cop)} up`),
      kv('Stable engine-first', stable === null ? '—' : stable ? 'yes' : 'no',
        'Aerodynamically stable when falling engine-first: the centre of pressure is above the centre of mass',
        stable === null ? 'v' : stable ? 'v builder-good' : 'v builder-bad'),
      kv('Stability margin', s.stability_margin === null ? '—' : `${fmtNum(s.stability_margin, 2)} cal`,
        '(CoP − CoM) / max diameter, in calibers'),
    ));
    this.statsBox.replaceChildren(...out);
  }

  private stageTable(stages: StageInfo[]): HTMLElement {
    const num = (text: string, title?: string) => h('td', { class: 'builder-num', title }, text);
    const body = h('tbody', {});
    for (const st of stages) {
      const twrMin = st.twr_min_empty ?? st.twr_min;
      body.append(h('tr', {},
        h('td', {}, String(st.index + 1)),
        h('td', { title: st.engine ?? 'No usable engine in this stage' }, st.engine ? shortName(st.engine) : '—'),
        num(fmtSpeed(st.dv_surface), `Vacuum Δv ${fmtSpeed(st.dv_vac)} · propellant ${fmtMass(st.fuel)}`),
        num(fmtNum(st.twr_surface, 2)),
        num(fmtNum(twrMin, 2), `Minimum throttle TWR: ${fmtNum(st.twr_min, 2)} full${st.twr_min_empty !== undefined ? `, ${fmtNum(st.twr_min_empty, 2)} empty` : ''}`),
        num(st.burn_time > 0 ? `${fmtNum(st.burn_time, 1)} s` : '—')));
      const sep = st.separation;
      if (sep) {
        const drops = [...new Set(sep.drops.map(shortName))];
        body.append(h('tr', { class: 'builder-sep' }, h('td', { colspan: '6', title: sep.drops.join(', ') },
          `↳ ${shortName(sep.decoupler)} fires and drops ${drops.length ? drops.join(', ') : 'nothing'}`)));
      }
    }
    return h('table', { class: 'stages' },
      h('thead', {}, h('tr', {},
        h('th', {}, '#'),
        h('th', {}, 'Engine'),
        h('th', { class: 'builder-num', title: 'Δv with the thrust and Isp at the surface' }, 'Δv surf'),
        h('th', { class: 'builder-num', title: 'Thrust-to-weight ratio at the surface, full throttle, start of the stage' }, 'TWR'),
        h('th', { class: 'builder-num', title: 'TWR at minimum throttle with empty tanks: above 1 the ship cannot hover' }, 'TWR min'),
        h('th', { class: 'builder-num' }, 'Burn'))),
      body);
  }

  private renderStatus(): void {
    const invalid = this.statsError !== null || (this.stats !== null && !this.stats.ok);
    let text = '';
    if (!this.model) text = invalid ? 'Cannot preview this design (see the stats)' : 'Loading preview…';
    else if (invalid) text = 'Invalid design: the preview shows the last valid version';
    this.status.textContent = text;
    this.status.classList.toggle('hidden', !text);
    this.status.classList.toggle('builder-status-bad', invalid);
  }

  // ------------------------------------------------------------------ 3D preview
  private setupScene(): void {
    this.scene.background = new THREE.Color(BACKGROUND);
    this.scene.fog = this.fog;
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.02;
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.receiveShadow = true;
    this.comMarker.renderOrder = 10;
    this.copMarker.renderOrder = 11;
    this.comMarker.visible = false;
    this.copMarker.visible = false;
    this.scene.add(this.hemi, this.sun, this.sun.target, this.fillLight, this.fillLight.target, this.ground, this.comMarker, this.copMarker);
    this.updateGrid(Math.max(this.shipH, this.shipR * 2));
    this.updateShadow();
  }

  private updateGrid(size: number): void {
    const step = [0.25, 0.5, 1, 2, 5].find((s) => s >= size / 16) ?? 10;
    if (this.grid && step === this.gridStep) return;
    this.gridStep = step;
    if (this.grid) {
      this.scene.remove(this.grid);
      this.grid.dispose();
    }
    const divisions = 400;
    const grid = new THREE.GridHelper(step * divisions, divisions, 0x3d5f8a, 0x223247);
    const mat = grid.material as THREE.LineBasicMaterial;
    mat.transparent = true;
    mat.opacity = 0.7;
    mat.depthWrite = false;
    grid.position.y = 0.004;
    this.grid = grid;
    this.scene.add(grid);
  }

  private updateShadow(): void {
    const r = Math.max(this.shipH, this.shipR * 2) * 0.75 + 2;
    this.shadowRange = r;
    const cam = this.sun.shadow.camera;
    cam.left = -r;
    cam.right = r;
    cam.top = r;
    cam.bottom = -r;
    cam.near = 0.1;
    cam.far = r * 8;
    cam.updateProjectionMatrix();
  }

  private showLayout(stats: ShipStats): void {
    this.modelStats = stats;
    const key = JSON.stringify(stats.layout);
    if (this.model && key === this.layoutKey) {
      this.updateMarkers();
      return;
    }
    this.layoutKey = key;
    this.model?.dispose();
    this.indices = indicesFromLayout(stats.layout, state.parts);
    this.model = new ShipModel(stats.layout, state.parts, this.indices);
    this.scene.add(this.model.root);
    this.updateHighlight();
    this.poseDirty = true;
  }

  private updateHighlight(): void {
    const model = this.model;
    if (!model) return;
    const uids = new Set<number>();
    if (this.selected !== null) {
      for (const v of model.parts.values()) if (v.lp.stack_index === this.selected) uids.add(v.uid);
    }
    model.setHighlight(uids, HIGHLIGHT);
  }

  private visualState(idx: Indices): VisualState {
    const legs = ease(this.legDeploy);
    const brakes = ease(this.brakeDeploy);
    const model = this.model;
    return {
      t: 0, st: 'flying', o: [0, 0, 0], q: [0, 0, 0, 1],
      thr: idx.engines.map(() => 0),
      gim: idx.engines.flatMap(() => [0, 0]),
      fin: idx.fins.map(() => 0),
      fdep: idx.fins.map((uid) => (model?.parts.get(uid)?.def.fin?.deployable ? brakes : 1)),
      ab: idx.airbrakes.map(() => brakes),
      leg: idx.legs.map(() => legs),
      ch: idx.chutes.map(() => [0, 0, 0, 1, 0]),
      rcs: idx.rcs.flatMap(() => [0, 0, 0, 0]),
      deb: [], heat: 0, rho: 0,
    };
  }

  /** Poses the model and lifts it so its lowest visible point (hull or deployed feet) rests on y = 0. */
  private updatePose(): void {
    this.poseDirty = false;
    const model = this.model;
    if (!model || !this.indices) return;
    model.apply(this.visualState(this.indices), ORIGIN, null, 1);
    const m = measure(model.root);
    if (Number.isFinite(m.minY) && Number.isFinite(m.maxY)) {
      this.lift = -m.minY;
      this.shipH = Math.max(m.maxY - m.minY, 0.1);
      this.shipR = Math.max(m.maxR, 0.1);
    } else {
      this.lift = 0;
    }
    model.root.position.y = this.lift;
    this.updateMarkers();
    this.updateShadow();
    this.updateGrid(Math.max(this.shipH, this.shipR * 2));
    this.fitDirty = true;
  }

  private updateMarkers(): void {
    const s = this.modelStats;
    const show = this.showMarkers && s !== null && this.model !== null;
    this.comMarker.visible = show;
    this.copMarker.visible = show && s !== null && s.cop !== null;
    if (!s) return;
    const size = clamp(Math.max(this.shipH, this.shipR * 2) * 0.02, 0.05, 0.8);
    this.comMarker.position.set(s.com[0], s.com[1] + this.lift, s.com[2]);
    this.comMarker.scale.setScalar(size);
    if (s.cop !== null) {
      this.copMarker.position.set(0, s.cop + this.lift, 0);
      this.copMarker.scale.setScalar(size * 0.85);
    }
  }

  private stepDeploy(dt: number): void {
    const approach = (cur: number, on: boolean, rate: number): number => {
      const goal = on ? 1 : 0;
      return cur < goal ? Math.min(goal, cur + rate * dt) : Math.max(goal, cur - rate * dt);
    };
    const legs = approach(this.legDeploy, this.legsTarget, 1.1);
    const brakes = approach(this.brakeDeploy, this.brakesTarget, 1.6);
    if (legs !== this.legDeploy || brakes !== this.brakeDeploy) {
      this.legDeploy = legs;
      this.brakeDeploy = brakes;
      this.poseDirty = true;
    }
  }

  /** Camera distance that fits the ship in the visible middle column (between the side panels). */
  private computeFit(aspect: number): void {
    this.fitDirty = false;
    const half = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const colFrac = clamp(this.viewport.clientWidth / Math.max(window.innerWidth, 1), 0.2, 1);
    const vHalf = half * 0.88;
    const hHalf = Math.atan(Math.tan(half) * aspect * colFrac) * 0.9;
    const dv = this.shipH / 2 / Math.tan(vHalf) + this.shipR;
    const dh = this.shipR / Math.tan(hHalf) + this.shipR;
    this.fitDist = Math.max(dv, dh, 1.2) * 1.04;
  }

  private updateCamera(dt: number): void {
    this.idle += dt;
    if (!this.drag && this.idle > 4) this.yaw += dt * 0.12 * Math.min(1, (this.idle - 4) / 2);
    const wantDist = this.fitDist * this.zoom;
    const wantY = this.shipH * 0.5;
    if (this.snapCamera && this.model) {
      this.dist = wantDist;
      this.targetY = wantY;
      this.snapCamera = false;
    } else {
      const k = 1 - Math.exp(-dt * 6);
      this.dist += (wantDist - this.dist) * k;
      this.targetY += (wantY - this.targetY) * k;
    }
    const t = this.target.set(0, this.targetY, 0);
    const cp = Math.cos(this.pitch);
    this.camera.position.set(Math.sin(this.yaw) * cp * this.dist, this.targetY + Math.sin(this.pitch) * this.dist, Math.cos(this.yaw) * cp * this.dist);
    if (this.camera.position.y < 0.2) this.camera.position.y = 0.2;
    this.camera.lookAt(t);

    // Key light follows the camera azimuth so the visible side of the ship is always lit.
    const az = this.yaw + 0.7;
    const el = 0.9;
    const r = this.shadowRange * 3;
    this.sun.position.set(Math.sin(az) * Math.cos(el) * r, Math.sin(el) * r, Math.cos(az) * Math.cos(el) * r).add(t);
    this.sun.target.position.copy(t);
    this.fillLight.position.set(-Math.sin(az), 0.35, -Math.cos(az)).add(t);
    this.fillLight.target.position.copy(t);

    const size = Math.max(this.shipH, this.shipR * 2);
    this.fog.near = this.dist + size * 0.5;
    this.fog.far = this.fog.near + this.dist * 2.5 + size * 2 + 20;
  }

  private listen(target: EventTarget, type: string, fn: EventListener, opts?: AddEventListenerOptions): void {
    target.addEventListener(type, fn, opts);
    this.listeners.push({ target, type, fn, opts });
  }

  private attachControls(): void {
    const vp = this.viewport;
    const endDrag = () => {
      this.drag = null;
      vp.classList.remove('builder-dragging');
    };
    this.listen(vp, 'pointerdown', (e) => {
      const pe = e as PointerEvent;
      if (pe.target !== vp) return;
      pe.preventDefault();
      this.drag = { id: pe.pointerId, x: pe.clientX, y: pe.clientY };
      this.idle = 0;
      vp.classList.add('builder-dragging');
    });
    this.listen(window, 'pointermove', (e) => {
      const pe = e as PointerEvent;
      const d = this.drag;
      if (!d || pe.pointerId !== d.id) return;
      if (pe.pointerType === 'mouse' && pe.buttons === 0) {
        endDrag();
        return;
      }
      const dx = pe.clientX - d.x;
      const dy = pe.clientY - d.y;
      d.x = pe.clientX;
      d.y = pe.clientY;
      this.yaw -= dx * 0.007;
      this.pitch = clamp(this.pitch + dy * 0.006, -0.15, 1.45);
      this.idle = 0;
    });
    const release = (e: Event) => {
      if (this.drag && (e as PointerEvent).pointerId === this.drag.id) endDrag();
    };
    this.listen(window, 'pointerup', release);
    this.listen(window, 'pointercancel', release);
    this.listen(window, 'blur', endDrag);
    this.listen(vp, 'wheel', (e) => {
      const we = e as WheelEvent;
      we.preventDefault();
      const delta = we.deltaY * (we.deltaMode === 1 ? 16 : we.deltaMode === 2 ? 400 : 1);
      this.zoom = clamp(this.zoom * Math.pow(1.0015, delta), 0.2, 5);
      this.idle = 0;
    }, { passive: false });
    this.listen(vp, 'dblclick', (e) => {
      if (e.target !== vp) return;
      this.zoom = 1;
      this.pitch = 0.28;
      this.idle = 0;
    });
    this.listen(vp, 'contextmenu', (e) => e.preventDefault());
    this.listen(window, 'resize', () => { this.fitDirty = true; });
  }

  frame(dt: number, renderer: Renderer): void {
    curveUniforms.uPlanetR.value = 0;
    this.stepDeploy(dt);
    if (this.poseDirty) this.updatePose();
    if (this.fitDirty) this.computeFit(renderer.aspect);
    this.updateCamera(dt);
    renderer.render(this.scene, this.camera);
  }

  unmount(): void {
    this.alive = false;
    if (this.statsTimer !== null) window.clearTimeout(this.statsTimer);
    this.statsTimer = null;
    for (const t of this.noticeTimers.values()) window.clearTimeout(t);
    this.noticeTimers.clear();
    for (const l of this.listeners) l.target.removeEventListener(l.type, l.fn, l.opts);
    this.listeners = [];
    this.drag = null;
    this.model?.dispose();
    this.model = null;
    this.grid?.dispose();
    this.grid = null;
    this.ground.geometry.dispose();
    this.ground.material.dispose();
    this.markerGeom.dispose();
    this.comMarker.material.dispose();
    this.copMarker.material.dispose();
    this.sun.dispose();
    this.fillLight.dispose();
    this.hemi.dispose();
    this.scene.clear();
  }
}
