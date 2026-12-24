import * as THREE from 'three';
import { api } from '../api/rest';
import type {
  FieldMeta, PlanetConfig, PlanetDerived, SaveInfo, Scenario, ShipDesign, TerrainConfig, WindConfig,
} from '../api/types';
import { CameraRig } from '../render/cameras';
import { curveUniforms } from '../render/curvature';
import { Pad } from '../render/pad';
import type { Renderer } from '../render/renderer';
import { Sky } from '../render/sky';
import { TerrainView } from '../render/terrain';
import { state } from '../state';
import { deepCopy, fmtDist, fmtNum, fmtPressure, fmtSpeed, h, modal, promptName } from '../ui/dom';
import type { Nav } from './nav';
import type { Screen } from './screen';
import './editor.css';

const R_GAS = 8.314462618;
const G0 = 9.80665;
const EARTH_PRESSURE = 101_325;
const SLIDER_STEPS = 1000;
const PREVIEW_DEBOUNCE_MS = 400;
const DERIVED_DEBOUNCE_MS = 350;
const IDLE_BEFORE_ROTATE_MS = 2500;
const ROTATE_SPEED = 0.05; // rad/s
const PREVIEW_SIZE = 80; // m, framing size for the camera around the pad
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const KIND_OPTIONS: [Scenario['kind'], string][] = [['descent', 'Descent'], ['reentry', 'Re-entry'], ['hover', 'Training (hover)']];
const ATTITUDE_OPTIONS: [Scenario['start_attitude'], string][] = [
  ['retrograde', 'Retrograde (tail first)'], ['upright', 'Upright'], ['prograde', 'Prograde (nose first)'],
];

type SchemaGroup = 'planet' | 'terrain' | 'wind' | 'scenario';
type SaveKind = 'planets' | 'scenarios';
type ColorKey = 'sky_color' | 'horizon_color' | 'ground_color' | 'ground_color2';
type ToastKind = '' | 'good' | 'bad';
/** Keys of T whose values are numbers. */
type NumKeys<T> = { [K in keyof T]-?: T[K] extends number ? K : never }[keyof T];

// ---------------------------------------------------------------- helpers

const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), hi);
/** Strip floating-point noise such as 0.30000000000000004. */
const clean = (v: number): number => Number(v.toPrecision(12));
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** Everything that shapes a planet except its identity: tells an untouched preset from an edited one. */
const planetKey = (p: PlanetConfig): string => JSON.stringify({ ...p, id: '', name: '', description: '' });
const scenarioKey = (s: Scenario): string =>
  JSON.stringify({ ...s, id: '', name: '', description: '', planet: '', ship: '', autopilot: false });

function roundSig(v: number, digits: number): number {
  if (v === 0 || !Number.isFinite(v)) return v;
  const p = Math.pow(10, digits - Math.ceil(Math.log10(Math.abs(v))));
  return Math.round(v * p) / p;
}

function compass(deg: number): string {
  return COMPASS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
}

function fmtVelocity(v: number): string {
  return v >= 1000 ? `${fmtNum(v / 1000, 2)} km/s` : fmtSpeed(v);
}

function fmtDuration(s: number): string {
  if (s < 120) return `${fmtNum(s, 0)} s`;
  if (s < 7200) return `${fmtNum(s / 60, s < 600 ? 1 : 0)} min`;
  return `${fmtNum(s / 3600, 1)} h`;
}

/** `<input type="color">` only accepts #rrggbb. */
function hexColor(c: string): string {
  const s = String(c ?? '').trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  return '#808080';
}

function pressureHint(pa: number): string {
  if (pa <= 0) return 'Vacuum: no drag, parachutes, heating or wind';
  const atm = pa / EARTH_PRESSURE;
  return `${fmtPressure(pa)} · ${fmtNum(atm, atm < 0.01 ? 5 : 3)} atm · ${fmtNum(pa / 1e5, pa < 1e4 ? 4 : 2)} bar`;
}

function fpaHint(deg: number): string {
  if (deg <= -89.5) return 'Falling straight down';
  if (deg < 0) return `Descending ${fmtNum(-deg, 1)}° below the horizon`;
  if (deg === 0) return 'Flying level';
  return `Climbing ${fmtNum(deg, 1)}° above the horizon`;
}

/** Relative air density at an altitude (isothermal atmosphere); 0 without air. */
function densityRatio(p: PlanetConfig, alt: number): number {
  if (p.surface_pressure <= 0) return 0;
  const H = (R_GAS * p.surface_temperature) / (p.molar_mass * p.surface_gravity);
  return Math.exp(-Math.max(alt, -3 * H) / H);
}

/** Slider/input range of a field from the server schema (ge/gt/le), with a fallback. */
function schemaBounds(group: SchemaGroup, key: string, fallback: [number, number]): { min: number; max: number; meta: FieldMeta } {
  const meta: FieldMeta = state.catalog.schema?.[group]?.[key] ?? {};
  let min = meta.ge ?? fallback[0];
  if (meta.ge === undefined && meta.gt !== undefined) min = meta.gt + Math.max(Math.abs(meta.gt) * 1e-6, 1e-6);
  const max = meta.le ?? fallback[1];
  return { min, max: Math.max(max, min), meta };
}

/** Fill fields missing from a saved planet with defaults. */
function normalizePlanet(data: Partial<PlanetConfig>, fallbackId: string): PlanetConfig {
  const base = deepCopy(state.catalog.planets[0]);
  const p = deepCopy(data);
  return {
    ...base,
    ...p,
    id: p.id || fallbackId,
    terrain: { ...base.terrain, ...(p.terrain ?? {}) },
    wind: { ...base.wind, ...(p.wind ?? {}) },
  };
}

function presetShipId(ship: ShipDesign): string | null {
  const preset = state.catalog.ships.find((s) => s.id === ship.id);
  return preset && same(preset, ship) ? preset.id : null;
}

/** Free the GPU resources of meshes, points and lights below `root`. */
function disposeTree(root: THREE.Object3D): void {
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Points) {
      obj.geometry.dispose();
      const materials: THREE.Material[] = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of materials) {
        (m as THREE.Material & { map?: THREE.Texture | null }).map?.dispose();
        m.dispose();
      }
    } else if (obj instanceof THREE.Light) {
      obj.dispose();
    }
  });
}

function row(label: string, control: HTMLElement, title = ''): HTMLDivElement {
  return h('div', { class: 'editor-row' }, h('label', { title }, label), control);
}

function selectInput<T extends string>(options: [T, string][], value: T, onChange: (v: T) => void): HTMLSelectElement {
  const sel = h('select', {}, ...options.map(([v, label]) => h('option', { value: v }, label)));
  sel.value = value;
  sel.addEventListener('change', () => onChange(sel.value as T));
  return sel;
}

function checkbox(label: string, checked: boolean, onChange: (on: boolean) => void, title = ''): HTMLLabelElement {
  const box = h('input', { type: 'checkbox', checked });
  box.addEventListener('change', () => onChange(box.checked));
  return h('label', { class: 'editor-check', title }, box, label);
}

// ---------------------------------------------------------------- numeric field (label | slider | number input)

/** Maps a stored value to a slider position in 0..1 and back. */
interface Scale {
  toPos(v: number): number;
  fromPos(t: number): number;
  /** Round slider values to 3 significant digits (non-linear scales). */
  sig: boolean;
}

interface FieldSpec {
  label: string;
  group: SchemaGroup;
  key: string;
  /** Range used when the schema has no bounds for this field (stored units). */
  fallback: [number, number];
  get: () => number;
  set: (v: number) => void;
  /** lin (default), log, pow (fine control near the minimum) or logzero (log scale whose far-left end is exactly 0). */
  scale?: 'lin' | 'log' | 'pow' | 'logzero';
  pow?: number;
  /** Smallest non-zero value of a logzero slider. */
  zeroLo?: number;
  /** Stored value of one display unit (1000 to show metres as km). */
  unit?: number;
  /** Input step in display units. */
  step?: number;
  /** Decimals shown in the number input. */
  digits?: number;
  integer?: boolean;
  hint?: (v: number) => string;
  /** Element shown instead of the slider. */
  side?: HTMLElement;
}

type FieldOpts = Omit<FieldSpec, 'group' | 'key' | 'get' | 'set'>;

function makeScale(kind: FieldSpec['scale'], min: number, max: number, pow: number, zeroLo: number): Scale {
  switch (kind) {
    case 'log': {
      const lo = Math.max(min, 1e-9);
      const a = Math.log(lo);
      const b = Math.log(max);
      return { toPos: (v) => (Math.log(Math.max(v, lo)) - a) / (b - a), fromPos: (t) => Math.exp(a + t * (b - a)), sig: true };
    }
    case 'pow':
      return {
        toPos: (v) => Math.pow(Math.max(v - min, 0) / (max - min), 1 / pow),
        fromPos: (t) => min + Math.pow(t, pow) * (max - min),
        sig: true,
      };
    case 'logzero': {
      // The first 2 % of the slider is exactly zero; the rest is logarithmic from zeroLo to max.
      const a = Math.log(zeroLo);
      const b = Math.log(max);
      const t0 = 0.02;
      return {
        toPos: (v) => (v <= 0 ? 0 : t0 + (1 - t0) * clamp((Math.log(v) - a) / (b - a), 0, 1)),
        fromPos: (t) => (t < t0 / 2 ? 0 : Math.exp(a + clamp((t - t0) / (1 - t0), 0, 1) * (b - a))),
        sig: true,
      };
    }
    default:
      return { toPos: (v) => (v - min) / (max - min), fromPos: (t) => min + t * (max - min), sig: false };
  }
}

/** A `.field` row: range slider linked to a number input, clamped to the schema bounds. */
class NumField {
  readonly el: HTMLDivElement;
  private readonly spec: FieldSpec;
  private readonly onChange: () => void;
  private readonly min: number;
  private readonly max: number;
  private readonly unit: number;
  private readonly scale: Scale;
  private readonly slider: HTMLInputElement | null;
  private readonly input: HTMLInputElement;
  private readonly hintEl: HTMLDivElement | null;

  constructor(spec: FieldSpec, onChange: () => void) {
    this.spec = spec;
    this.onChange = onChange;
    const { min, max, meta } = schemaBounds(spec.group, spec.key, spec.fallback);
    this.min = min;
    this.max = max;
    this.unit = spec.unit ?? 1;
    this.scale = makeScale(spec.scale, min, max, spec.pow ?? 2, spec.zeroLo ?? 1);
    // The range is shown in display units, so drop the schema's base unit (e.g. "(m)") when converting.
    const unitName = /\(([^)]*)\)\s*$/.exec(spec.label)?.[1] ?? '';
    const desc = this.unit === 1 ? meta.description ?? '' : (meta.description ?? '').replace(/\s*\([^)]*\)\s*$/, '');
    const title = `${desc ? `${desc}. ` : ''}Range ${this.display(min)} – ${this.display(max)}${unitName ? ` ${unitName}` : ''}`;
    this.slider = spec.side ? null : h('input', { type: 'range', min: '0', max: String(SLIDER_STEPS), step: '1', title });
    this.slider?.addEventListener('input', () => this.fromSlider());
    this.input = h('input', {
      type: 'number', min: this.display(min), max: this.display(max), step: spec.step ? String(spec.step) : 'any', title,
    });
    this.input.addEventListener('input', () => this.fromInput(false));
    this.input.addEventListener('change', () => this.fromInput(true));
    this.hintEl = spec.hint ? h('div', { class: 'hint' }) : null;
    this.el = h('div', { class: 'field' }, h('label', { title }, spec.label), this.slider ?? spec.side ?? null, this.input, this.hintEl);
    this.refresh();
  }

  /** Re-read the value (after an outside change); leaves the number input alone while it is being typed in. */
  refresh(): void {
    const v = this.spec.get();
    this.updateSlider(v);
    if (document.activeElement !== this.input) this.input.value = this.display(v);
    this.refreshHint();
  }

  refreshHint(): void {
    if (this.hintEl && this.spec.hint) this.hintEl.textContent = this.spec.hint(this.spec.get());
  }

  setEnabled(on: boolean): void {
    if (this.slider) this.slider.disabled = !on;
    this.input.disabled = !on;
    this.el.classList.toggle('editor-disabled', !on);
  }

  private display(v: number): string {
    return String(clean(Number((v / this.unit).toFixed(this.spec.digits ?? 2))));
  }

  private quantize(v: number): number {
    if (this.scale.sig) v = roundSig(v, 3);
    const step = (this.spec.step ?? 0) * this.unit;
    if (step > 0) v = Math.round(v / step) * step;
    if (this.spec.integer) v = Math.round(v);
    return clean(clamp(v, this.min, this.max));
  }

  private updateSlider(v: number): void {
    if (this.slider) this.slider.value = String(Math.round(clamp(this.scale.toPos(v), 0, 1) * SLIDER_STEPS));
  }

  private fromSlider(): void {
    if (!this.slider) return;
    const v = this.quantize(this.scale.fromPos(Number(this.slider.value) / SLIDER_STEPS));
    this.spec.set(v);
    this.input.value = this.display(v);
    this.refreshHint();
    this.onChange();
  }

  private fromInput(commit: boolean): void {
    const d = parseFloat(this.input.value);
    if (Number.isFinite(d)) {
      let v = clamp(clean(d * this.unit), this.min, this.max);
      if (this.spec.integer) v = Math.round(v);
      if (v !== this.spec.get()) {
        this.spec.set(v);
        this.updateSlider(v);
        this.refreshHint();
        this.onChange();
      }
    }
    if (commit) this.input.value = this.display(this.spec.get());
  }
}

// ---------------------------------------------------------------- screen

/**
 * Planet & scenario editor: tune the planet (gravity, air, terrain, wind, colours) and the start
 * conditions of the flight, preview the terrain in 3D, then apply the selection and fly.
 * Everything is edited on copies; `state` only changes on Apply / Fly / Ship builder.
 */
export class EditorScreen implements Screen {
  private readonly nav: Nav;
  private planet: PlanetConfig;
  private scenario: Scenario;
  private ship: ShipDesign;
  /** The ship selected when the editor opened (may be an unsaved design from the builder). */
  private readonly startShip: ShipDesign;
  /** Value of the ship <select>: 'current', 'preset:<id>' or 'save:<id>'. */
  private shipChoice: string;
  private shipSaves: SaveInfo[] = [];
  private shipSavesState: 'loading' | 'ready' | 'error' = 'loading';
  private shipLoad: Promise<void> | null = null;
  /** Pressure restored when "No atmosphere" is unticked. */
  private lastPressure: number;
  private alive = true;

  private leftPanel!: HTMLDivElement;
  private rightPanel!: HTMLDivElement;
  private summary!: HTMLDivElement;
  private toasts!: HTMLDivElement;
  private statusEl!: HTMLSpanElement;
  private derivedEl!: HTMLDivElement;
  private planetSavesEl!: HTMLDivElement;
  private scenarioSavesEl!: HTMLDivElement;
  private savesSeq: Record<SaveKind, number> = { planets: 0, scenarios: 0 };
  private planetChooser!: HTMLDivElement;
  private planetChooserKey = '';
  private scenarioChooser!: HTMLDivElement;
  private scenarioChooserKey = '';
  private planetNameInput!: HTMLInputElement;
  private scenarioNameInput!: HTMLInputElement;
  private noAirBox!: HTMLInputElement;
  /** Sections that only matter when the planet has air (dimmed in vacuum). */
  private airOnly: HTMLElement[] = [];
  private planetFields: NumField[] = [];
  private scenarioFields: NumField[] = [];
  private downrangeField: NumField | null = null;
  private shipSelect!: HTMLSelectElement;
  private shipInfo!: HTMLDivElement;

  // 3D preview
  private readonly scene = new THREE.Scene();
  private readonly sky = new Sky();
  private readonly terrain = new TerrainView();
  private readonly cam = new CameraRig();
  private readonly origin = new THREE.Vector3();
  private readonly focus = new THREE.Vector3();
  private readonly focusRender = new THREE.Vector3();
  private readonly shipQ = new THREE.Quaternion();
  private pad: Pad | null = null;
  private padRadius = -1;
  private terrainKey = '';
  /** Snapshot of the planet currently shown in 3D (updated with a debounce). */
  private viewPlanet: PlanetConfig;
  private canvas: HTMLElement | null = null;
  private canvasListeners: [string, EventListener][] = [];
  private pointerHeld = false;
  private lastInteraction = -Infinity;

  private previewTimer = 0;
  private derivedTimer = 0;
  private derivedSeq = 0;
  private readonly timers = new Set<number>();

  constructor(nav: Nav) {
    this.nav = nav;
    this.planet = deepCopy(state.planet);
    this.scenario = deepCopy(state.scenario);
    this.scenario.autopilot = state.autopilot;
    this.ship = deepCopy(state.ship);
    this.startShip = deepCopy(state.ship);
    this.shipChoice = presetShipId(this.ship) ? `preset:${this.ship.id}` : 'current';
    this.lastPressure = this.planet.surface_pressure > 0 ? this.planet.surface_pressure : EARTH_PRESSURE;
    this.viewPlanet = deepCopy(this.planet);
    this.scene.add(this.sky.group, this.terrain.group);
  }

  mount(ui: HTMLElement): void {
    this.leftPanel = h('div', { class: 'panel scroll' });
    this.rightPanel = h('div', { class: 'panel scroll' });
    this.summary = h('div', { class: 'editor-summary' });
    this.toasts = h('div', { class: 'toasts editor-toasts' });
    this.statusEl = h('span', { class: 'editor-status' });
    this.derivedEl = h('div', { class: 'stats-grid editor-derived' });
    this.planetSavesEl = h('div', { class: 'editor-saves' });
    this.scenarioSavesEl = h('div', { class: 'editor-saves' });
    this.shipSelect = h('select', {});
    this.shipSelect.addEventListener('change', () => void this.chooseShip(this.shipSelect.value));
    this.shipInfo = h('div', { class: 'editor-ship-info' });

    const topbar = h('div', { class: 'topbar' },
      h('button', { title: 'Back to the main menu', onclick: () => void this.back() }, '← Back'),
      h('button', { title: 'Use this planet, scenario and ship for the next flight', onclick: () => void this.applyClicked() }, 'Apply'),
      h('button', { title: 'Apply, then edit the selected ship', onclick: () => void this.leave(() => this.nav.builder()) }, '🛠 Ship builder'),
      h('button', { class: 'primary', title: 'Apply and start the flight', onclick: () => void this.leave(() => this.nav.fly()) }, '🚀 Fly'),
      this.statusEl);
    ui.append(h('div', { class: 'editor editor-screen' },
      this.leftPanel,
      h('div', { class: 'editor-center' }, this.summary),
      this.rightPanel,
      topbar,
      this.toasts));

    this.renderPlanetPanel();
    this.renderScenarioPanel();
    this.updateSummary();
    this.updateDirty();
    this.fetchDerived();
    void this.refreshSaves('planets');
    void this.refreshSaves('scenarios');
    void this.loadShipSaves();

    this.applyPreview();
    this.cam.fitTo(PREVIEW_SIZE);
    this.cam.dist = 400;
    this.cam.pitch = 0.35;
    this.cam.yaw = Math.PI * 0.8;
  }

  frame(dt: number, renderer: Renderer): void {
    if (!this.alive) return;
    if (!this.canvas) this.attachCanvas(renderer.gl.domElement);
    const p = this.viewPlanet;
    const cam = this.cam;
    if (!this.pointerHeld && performance.now() - this.lastInteraction > IDLE_BEFORE_ROTATE_MS) cam.yaw += dt * ROTATE_SPEED;
    const groundAt = (x: number, z: number): number => this.terrain.heightAt(x, z);
    cam.update(dt, this.focus, this.shipQ, PREVIEW_SIZE, this.origin, groundAt, p.terrain.pad_radius);
    const camW = cam.world;
    curveUniforms.uPlanetR.value = p.radius;
    curveUniforms.uCurveCenter.value.set(camW.x - this.origin.x, -this.origin.y, camW.z - this.origin.z);
    const aboveGround = Math.max(camW.y - groundAt(camW.x, camW.z), 1);
    this.terrain.update(this.focus.x, this.focus.z, aboveGround, this.origin);
    this.focusRender.copy(this.focus).sub(this.origin);
    this.sky.update(cam.camera, camW.y, densityRatio(p, camW.y), this.focusRender, Math.max(p.terrain.pad_radius * 4, 150));
    this.scene.fog = this.sky.fog;
    this.pad?.update(dt, this.origin);
    renderer.render(this.scene, cam.camera);
  }

  unmount(): void {
    this.alive = false;
    window.clearTimeout(this.previewTimer);
    window.clearTimeout(this.derivedTimer);
    for (const t of this.timers) window.clearTimeout(t);
    this.timers.clear();
    this.cam.detach();
    if (this.canvas) for (const [type, fn] of this.canvasListeners) this.canvas.removeEventListener(type, fn);
    this.canvasListeners = [];
    this.canvas = null;
    this.terrain.dispose();
    if (this.pad) disposeTree(this.pad.group);
    this.pad = null;
    disposeTree(this.sky.group);
    this.scene.fog = null;
    this.scene.clear();
  }

  // ---------------------------------------------------------------- 3D preview

  /** Mouse orbit/zoom on the canvas; auto-rotation pauses while the user drags. */
  private attachCanvas(canvas: HTMLElement): void {
    this.canvas = canvas;
    this.cam.attach(canvas);
    const on = (type: string, fn: EventListener): void => {
      canvas.addEventListener(type, fn);
      this.canvasListeners.push([type, fn]);
    };
    const release = (): void => {
      this.pointerHeld = false;
      this.lastInteraction = performance.now();
    };
    on('pointerdown', () => { this.pointerHeld = true; });
    on('pointerup', release);
    on('pointercancel', release);
    on('wheel', () => { this.lastInteraction = performance.now(); });
  }

  private schedulePreview(): void {
    window.clearTimeout(this.previewTimer);
    this.previewTimer = window.setTimeout(() => this.applyPreview(), PREVIEW_DEBOUNCE_MS);
  }

  /** Push the edited planet to the sky, terrain and pad (terrain and pad only when they changed). */
  private applyPreview(): void {
    window.clearTimeout(this.previewTimer);
    if (!this.alive) return;
    const p = deepCopy(this.planet);
    this.viewPlanet = p;
    this.sky.setPlanet(p);
    const terrainKey = JSON.stringify([p.terrain, p.ground_color, p.ground_color2]);
    if (terrainKey !== this.terrainKey) {
      this.terrainKey = terrainKey;
      this.terrain.setPlanet(p);
    }
    if (!this.pad || p.terrain.pad_radius !== this.padRadius) {
      if (this.pad) {
        this.scene.remove(this.pad.group);
        disposeTree(this.pad.group);
      }
      this.pad = new Pad(p.terrain.pad_radius);
      this.padRadius = p.terrain.pad_radius;
      this.scene.add(this.pad.group);
    }
  }

  private updateSummary(): void {
    const p = this.planet;
    const air = p.surface_pressure > 0;
    const wind = air && p.wind.speed > 0 ? `wind ${fmtNum(p.wind.speed, 1)} m/s from ${compass(p.wind.direction)}` : 'no wind';
    this.summary.replaceChildren(
      h('div', { class: 'editor-summary-title' }, p.name.trim() || 'Unnamed planet'),
      h('div', {}, `Gravity ${fmtNum(p.surface_gravity, 2)} m/s² · ${air ? fmtPressure(p.surface_pressure) : 'no atmosphere'} · ${cap(p.terrain.type)} terrain`),
      h('div', { class: 'muted' }, `Radius ${fmtNum(p.radius / 1000, 0)} km · ${wind} · pad ⌀ ${fmtNum(p.terrain.pad_radius * 2, 0)} m`),
      h('div', { class: 'muted editor-small' }, 'Drag to orbit · scroll to zoom'));
  }

  // ---------------------------------------------------------------- planet panel

  private renderPlanetPanel(): void {
    this.planetFields = [];
    this.airOnly = [];
    this.planetChooser = h('div', { class: 'chooser' });
    this.planetChooserKey = '';
    this.updatePlanetChooser();

    this.planetNameInput = h('input', { type: 'text', value: this.planet.name, maxlength: 80, placeholder: 'Planet name' });
    this.planetNameInput.addEventListener('input', () => {
      this.planet.name = this.planetNameInput.value;
      this.updateSummary();
      this.updateDirty();
    });
    const desc = h('textarea', { rows: 2, placeholder: 'Description' });
    desc.value = this.planet.description;
    desc.addEventListener('input', () => {
      this.planet.description = desc.value;
      this.updateDirty();
    });

    const radius = this.planetNum('radius', { label: 'Radius (km)', fallback: [1e4, 1e8], scale: 'log', unit: 1000, step: 0.1, digits: 1 });
    const gravity = this.planetNum('surface_gravity', {
      label: 'Gravity (m/s²)', fallback: [0.01, 100], scale: 'log', step: 0.001, digits: 3,
      hint: (v) => `${fmtNum(v / G0, 3)} g (Earth = 1 g)`,
    });

    const pressure = this.planetNum('surface_pressure', {
      label: 'Pressure (kPa)', fallback: [0, 2e7], scale: 'logzero', zeroLo: 1, unit: 1000, step: 0.001, digits: 3, hint: pressureHint,
    });
    this.noAirBox = h('input', { type: 'checkbox', checked: this.planet.surface_pressure <= 0 });
    this.noAirBox.addEventListener('change', () => {
      if (this.noAirBox.checked) {
        if (this.planet.surface_pressure > 0) this.lastPressure = this.planet.surface_pressure;
        this.planet.surface_pressure = 0;
      } else {
        this.planet.surface_pressure = this.lastPressure > 0 ? this.lastPressure : EARTH_PRESSURE;
      }
      pressure.refresh();
      this.planetEdited();
    });
    const composition = h('div', {},
      this.planetNum('surface_temperature', {
        label: 'Temperature (K)', fallback: [20, 1000], step: 1, digits: 1, hint: (v) => `${fmtNum(v - 273.15, 0)} °C`,
      }).el,
      this.planetNum('molar_mass', {
        label: 'Molar mass (g/mol)', fallback: [0.002, 0.2], unit: 0.001, step: 0.01, digits: 2,
        hint: () => 'Earth air ≈ 29 · CO₂ ≈ 44 · N₂ ≈ 28 · H₂ ≈ 2',
      }).el,
      this.planetNum('gamma', { label: 'Gamma', fallback: [1, 1.7], step: 0.01, digits: 3 }).el);
    this.airOnly.push(composition);

    const terrainType = selectInput(state.catalog.terrain_types.map((t): [string, string] => [t, cap(t)]), this.planet.terrain.type, (v) => {
      this.planet.terrain.type = v;
      this.planetEdited();
    });
    const dice = h('button', { class: 'small editor-dice', title: 'Random seed' }, '🎲');
    const seed = this.terrainNum('seed', { label: 'Seed', fallback: [0, 1_000_000], integer: true, step: 1, digits: 0, side: dice });
    dice.addEventListener('click', () => {
      const { min, max } = schemaBounds('terrain', 'seed', [0, 1_000_000]);
      this.planet.terrain.seed = Math.floor(min + Math.random() * (max - min + 1));
      seed.refresh();
      this.planetEdited();
    });

    const wind = h('div', {},
      this.windNum('speed', {
        label: 'Speed (m/s)', fallback: [0, 100], scale: 'pow', step: 0.1, digits: 1,
        hint: (v) => `${fmtNum(v * 3.6, 0)} km/h, 10 m above the ground`,
      }).el,
      this.windNum('direction', {
        label: 'From (°)', fallback: [0, 360], step: 1, digits: 0, hint: (v) => `Blows from ${compass(v)} toward ${compass(v + 180)}`,
      }).el,
      this.windNum('gust_intensity', {
        label: 'Gusts', fallback: [0, 1], step: 0.01, digits: 2,
        hint: (v) => `Gusts of about ±${fmtNum(v * this.planet.wind.speed, 1)} m/s`,
      }).el);
    this.airOnly.push(wind);

    this.leftPanel.replaceChildren(
      h('h2', {}, '🪐 Planet'),
      this.planetChooser,
      row('Name', this.planetNameInput),
      row('Description', desc),
      h('h3', {}, 'Body'),
      radius.el,
      gravity.el,
      h('h3', {}, 'Atmosphere'),
      h('label', { class: 'editor-check', title: 'Sets the surface pressure to 0' }, this.noAirBox, 'No atmosphere (vacuum)'),
      pressure.el,
      composition,
      h('h3', {}, 'Colours'),
      h('div', { class: 'editor-colors' },
        this.colorInput('Sky', 'sky_color'), this.colorInput('Horizon', 'horizon_color'),
        this.colorInput('Ground', 'ground_color'), this.colorInput('Ground 2', 'ground_color2')),
      h('h3', {}, 'Terrain'),
      row('Type', terrainType),
      this.terrainNum('amplitude', { label: 'Relief (m)', fallback: [0, 3000], scale: 'pow', step: 1, digits: 0 }).el,
      this.terrainNum('roughness', { label: 'Roughness', fallback: [0, 1], step: 0.01, digits: 2 }).el,
      seed.el,
      this.terrainNum('pad_radius', { label: 'Pad radius (m)', fallback: [5, 200], step: 1, digits: 1 }).el,
      h('h3', {}, 'Wind'),
      wind,
      h('h3', {}, 'Derived'),
      this.derivedEl,
      h('h3', {}, 'Saved planets'),
      this.planetSavesEl,
      h('div', { class: 'row' },
        h('button', { class: 'small', onclick: () => void this.savePlanet() }, '💾 Save planet…'),
        h('div', { class: 'spacer' }),
        h('button', { class: 'small', title: 'Refresh the list', onclick: () => void this.refreshSaves('planets') }, '↻')),
    );
    this.updateAirState();
  }

  private addPlanetField(spec: FieldSpec): NumField {
    const field = new NumField(spec, () => this.planetEdited());
    this.planetFields.push(field);
    return field;
  }

  private planetNum(key: NumKeys<PlanetConfig>, opts: FieldOpts): NumField {
    return this.addPlanetField({ ...opts, group: 'planet', key, get: () => this.planet[key], set: (v) => { this.planet[key] = v; } });
  }

  private terrainNum(key: NumKeys<TerrainConfig>, opts: FieldOpts): NumField {
    return this.addPlanetField({
      ...opts, group: 'terrain', key, get: () => this.planet.terrain[key], set: (v) => { this.planet.terrain[key] = v; },
    });
  }

  private windNum(key: NumKeys<WindConfig>, opts: FieldOpts): NumField {
    return this.addPlanetField({
      ...opts, group: 'wind', key, get: () => this.planet.wind[key], set: (v) => { this.planet.wind[key] = v; },
    });
  }

  private colorInput(label: string, key: ColorKey): HTMLElement {
    const input = h('input', { type: 'color', value: hexColor(this.planet[key]) });
    input.addEventListener('input', () => {
      this.planet[key] = input.value;
      this.planetEdited();
    });
    return h('label', { class: 'editor-color' }, h('span', {}, label), input);
  }

  /** Id of the preset the planet still equals, or null for a custom / edited planet. */
  private activePlanetPreset(): string | null {
    const preset = state.catalog.planets.find((p) => p.id === this.planet.id);
    return preset && planetKey(preset) === planetKey(this.planet) ? preset.id : null;
  }

  private updatePlanetChooser(): void {
    const active = this.activePlanetPreset();
    const key = active ?? '#custom';
    if (key === this.planetChooserKey) return;
    this.planetChooserKey = key;
    this.planetChooser.replaceChildren(
      ...state.catalog.planets.map((p) => h('button', {
        class: `small${p.id === active ? ' active' : ''}`, title: p.description,
        onclick: () => this.setPlanet(state.planetPreset(p.id)),
      }, p.name)),
      h('button', {
        class: `small${active === null ? ' active' : ''}`,
        title: 'A planet of your own: start from the current values and change anything below',
        onclick: () => this.makePlanetCustom(),
      }, 'Custom'));
  }

  private setPlanet(planet: PlanetConfig): void {
    this.planet = planet;
    if (planet.surface_pressure > 0) this.lastPressure = planet.surface_pressure;
    this.renderPlanetPanel();
    this.planetChanged(true);
  }

  /** Detach the planet from its preset (id 'custom'), keeping all values. */
  private makePlanetCustom(): void {
    const preset = state.catalog.planets.find((p) => p.id === this.planet.id);
    if (!preset) return;
    this.planet.id = 'custom';
    if (this.planet.name === preset.name) {
      this.planet.name = `${preset.name} (custom)`;
      this.planetNameInput.value = this.planet.name;
    }
    this.updatePlanetChooser();
    this.updateSummary();
    this.updateDirty();
  }

  /** A planet value was edited: an edited preset becomes a custom planet. */
  private planetEdited(): void {
    const p = this.planet;
    if (p.surface_pressure > 0) this.lastPressure = p.surface_pressure;
    const preset = state.catalog.planets.find((x) => x.id === p.id);
    if (preset && planetKey(preset) !== planetKey(p)) {
      p.id = 'custom';
      if (p.name === preset.name) {
        p.name = `${preset.name} (custom)`;
        this.planetNameInput.value = p.name;
      }
    }
    this.planetChanged(false);
  }

  private planetChanged(immediate: boolean): void {
    this.updatePlanetChooser();
    this.updateAirState();
    this.updateSummary();
    for (const f of this.planetFields) f.refreshHint();
    for (const f of this.scenarioFields) f.refreshHint();
    this.updateDirty();
    if (immediate) {
      this.applyPreview();
      this.fetchDerived();
    } else {
      this.schedulePreview();
      this.scheduleDerived();
    }
  }

  private updateAirState(): void {
    const vacuum = this.planet.surface_pressure <= 0;
    this.noAirBox.checked = vacuum;
    for (const el of this.airOnly) el.classList.toggle('editor-dim', vacuum);
  }

  private scheduleDerived(): void {
    window.clearTimeout(this.derivedTimer);
    this.derivedEl.classList.add('editor-stale');
    this.derivedTimer = window.setTimeout(() => this.fetchDerived(), DERIVED_DEBOUNCE_MS);
  }

  private fetchDerived(): void {
    window.clearTimeout(this.derivedTimer);
    const seq = ++this.derivedSeq;
    const planet = deepCopy(this.planet);
    this.derivedEl.classList.add('editor-stale');
    api.planetDerived(planet).then((d) => {
      if (!this.alive || seq !== this.derivedSeq) return;
      this.derivedEl.classList.remove('editor-stale');
      this.renderDerived(d, planet);
    }).catch((err: unknown) => {
      if (!this.alive || seq !== this.derivedSeq) return;
      this.derivedEl.classList.remove('editor-stale');
      this.derivedEl.replaceChildren(h('span', { class: 'error-box editor-small editor-span' }, `Could not compute: ${errMsg(err)}`));
    });
  }

  private renderDerived(d: PlanetDerived, p: PlanetConfig): void {
    const rows: [string, string][] = [
      ['Surface gravity', `${fmtNum(p.surface_gravity / G0, 3)} g`],
      ['Pressure', d.pressure_atm > 0 ? `${fmtNum(d.pressure_atm, d.pressure_atm < 0.01 ? 5 : 3)} atm` : 'vacuum'],
      ['Scale height', d.scale_height == null ? '—' : fmtDist(d.scale_height)],
      ['Surface density', d.surface_density > 0 ? `${fmtNum(d.surface_density, d.surface_density < 0.1 ? 4 : 3)} kg/m³` : '—'],
      ['Speed of sound', d.speed_of_sound == null ? '—' : fmtSpeed(d.speed_of_sound)],
      ['Orbital velocity', fmtVelocity(d.orbital_velocity)],
      ['Escape velocity', fmtVelocity(d.escape_velocity)],
    ];
    this.derivedEl.replaceChildren(...rows.flatMap(([k, v]) => [h('span', { class: 'muted' }, k), h('span', { class: 'v' }, v)]));
  }

  // ---------------------------------------------------------------- scenario panel

  private renderScenarioPanel(): void {
    this.scenarioFields = [];
    this.scenarioChooser = h('div', { class: 'chooser' });
    this.scenarioChooserKey = '';
    this.updateScenarioChooser();

    this.scenarioNameInput = h('input', { type: 'text', value: this.scenario.name, maxlength: 80, placeholder: 'Scenario name' });
    this.scenarioNameInput.addEventListener('input', () => {
      this.scenario.name = this.scenarioNameInput.value;
      this.updateDirty();
    });
    const desc = h('textarea', { rows: 3, placeholder: 'What is this mission about?' });
    desc.value = this.scenario.description;
    desc.addEventListener('input', () => {
      this.scenario.description = desc.value;
      this.updateDirty();
    });
    const kind = selectInput(KIND_OPTIONS, this.scenario.kind, (v) => {
      this.scenario.kind = v;
      this.scenarioEdited(true);
    });

    const downrange = this.scenarioNum('start_downrange', {
      label: 'Downrange (m)', fallback: [0, 5_000_000], scale: 'logzero', zeroLo: 1, step: 1, digits: 0,
      hint: (v) => (this.scenario.auto_downrange
        ? 'Auto-aim: computed at launch so that an unpowered fall ends near the pad'
        : `Starts ${fmtDist(v)} short of the pad`),
    });
    this.downrangeField = downrange;
    const autoAim = checkbox('Auto-aim (compute the downrange at launch)', this.scenario.auto_downrange, (on) => {
      this.scenario.auto_downrange = on;
      this.updateAutoAim();
      this.scenarioEdited(true);
    }, 'Choose the start distance so that a ballistic fall from the start conditions ends near the pad');
    const attitude = selectInput(ATTITUDE_OPTIONS, this.scenario.start_attitude, (v) => {
      this.scenario.start_attitude = v;
      this.scenarioEdited(true);
    });
    const flags = h('div', { class: 'editor-checks' },
      checkbox('Legs deployed', this.scenario.legs_deployed, (on) => {
        this.scenario.legs_deployed = on;
        this.scenarioEdited(true);
      }),
      checkbox('Brakes deployed', this.scenario.brakes_deployed, (on) => {
        this.scenario.brakes_deployed = on;
        this.scenarioEdited(true);
      }, 'Airbrakes and grid fins start deployed'),
      checkbox('Autopilot at start', this.scenario.autopilot, (on) => {
        this.scenario.autopilot = on;
        this.scenarioEdited(false);
      }, 'The autopilot flies the landing from the first second (you can take over any time)'));

    this.buildShipSelect();
    this.updateShipInfo();

    this.rightPanel.replaceChildren(
      h('h2', {}, '🎯 Scenario'),
      this.scenarioChooser,
      row('Name', this.scenarioNameInput),
      row('Description', desc),
      row('Kind', kind),
      h('h3', {}, 'Start conditions'),
      this.scenarioNum('start_altitude', {
        label: 'Altitude (m)', fallback: [1, 400_000], scale: 'log', step: 1, digits: 0, hint: (v) => `${fmtDist(v)} above the pad`,
      }).el,
      this.scenarioNum('start_speed', {
        label: 'Speed (m/s)', fallback: [0, 12_000], scale: 'pow', step: 0.1, digits: 1, hint: (v) => this.speedHint(v),
      }).el,
      this.scenarioNum('flight_path_angle', { label: 'Flight path (°)', fallback: [-90, 30], step: 0.5, digits: 1, hint: fpaHint }).el,
      this.scenarioNum('heading', {
        label: 'Heading (°)', fallback: [0, 360], step: 1, digits: 0, hint: (v) => `Flying toward ${compass(v)} (0 = north, 90 = east)`,
      }).el,
      downrange.el,
      autoAim,
      row('Attitude', attitude),
      flags,
      this.scenarioNum('start_throttle', {
        label: 'Throttle', fallback: [0, 1], step: 0.01, digits: 2, hint: (v) => `${fmtNum(v * 100, 0)} % at the start`,
      }).el,
      this.scenarioNum('time_limit', {
        label: 'Time limit (s)', fallback: [10, 36_000], scale: 'log', step: 1, digits: 0, hint: fmtDuration,
      }).el,
      h('h3', {}, 'Ship'),
      row('Ship', this.shipSelect),
      this.shipInfo,
      h('h3', {}, 'Saved scenarios'),
      this.scenarioSavesEl,
      h('div', { class: 'row' },
        h('button', { class: 'small', onclick: () => void this.saveScenario() }, '💾 Save scenario…'),
        h('div', { class: 'spacer' }),
        h('button', { class: 'small', title: 'Refresh the list', onclick: () => void this.refreshSaves('scenarios') }, '↻')),
    );
    this.updateAutoAim();
  }

  private scenarioNum(key: NumKeys<Scenario>, opts: FieldOpts): NumField {
    const field = new NumField(
      { ...opts, group: 'scenario', key, get: () => this.scenario[key], set: (v) => { this.scenario[key] = v; } },
      () => this.scenarioEdited(true));
    this.scenarioFields.push(field);
    return field;
  }

  private updateAutoAim(): void {
    this.downrangeField?.setEnabled(!this.scenario.auto_downrange);
    this.downrangeField?.refreshHint();
  }

  private speedHint(v: number): string {
    const p = this.planet;
    const parts = [`${fmtNum(v * 3.6, 0)} km/h`];
    if (p.surface_pressure > 0) {
      const a = Math.sqrt((p.gamma * R_GAS * p.surface_temperature) / p.molar_mass);
      parts.push(`Mach ${fmtNum(v / a, 1)}`);
    }
    const orbital = Math.sqrt(p.surface_gravity * p.radius);
    if (v >= 0.1 * orbital) parts.push(`${fmtNum((v / orbital) * 100, 0)} % of orbital speed`);
    return parts.join(' · ');
  }

  private activeScenarioPreset(): string | null {
    const preset = state.catalog.scenarios.find((s) => s.id === this.scenario.id);
    return preset && scenarioKey(preset) === scenarioKey(this.scenario) ? preset.id : null;
  }

  private updateScenarioChooser(): void {
    const active = this.activeScenarioPreset();
    const key = active ?? '#custom';
    if (key === this.scenarioChooserKey) return;
    this.scenarioChooserKey = key;
    this.scenarioChooser.replaceChildren(
      ...state.catalog.scenarios.map((s) => h('button', {
        class: `small${s.id === active ? ' active' : ''}`, title: s.description,
        onclick: () => this.useScenarioPreset(s.id),
      }, s.name)),
      h('button', {
        class: `small${active === null ? ' active' : ''}`,
        title: 'Your own start conditions: change anything below',
        onclick: () => this.makeScenarioCustom(),
      }, 'Custom'));
  }

  /** Local equivalent of state.useScenarioPreset(): scenario + its planet + its ship, on the editor copies only. */
  private useScenarioPreset(id: string): void {
    this.scenario = state.scenarioPreset(id);
    this.ship = state.shipPreset(this.scenario.ship);
    this.shipChoice = `preset:${this.ship.id}`;
    this.planet = state.planetPreset(this.scenario.planet);
    if (this.planet.surface_pressure > 0) this.lastPressure = this.planet.surface_pressure;
    this.renderPlanetPanel();
    this.renderScenarioPanel();
    this.planetChanged(true);
  }

  private makeScenarioCustom(): void {
    const preset = state.catalog.scenarios.find((s) => s.id === this.scenario.id);
    if (!preset) return;
    this.scenario.id = 'custom';
    if (this.scenario.name === preset.name) {
      this.scenario.name = `${preset.name} (custom)`;
      this.scenarioNameInput.value = this.scenario.name;
    }
    this.updateScenarioChooser();
    this.updateDirty();
  }

  /** A scenario value was edited; `defining` edits turn an edited preset into a custom scenario. */
  private scenarioEdited(defining: boolean): void {
    if (defining) {
      const preset = state.catalog.scenarios.find((s) => s.id === this.scenario.id);
      if (preset && scenarioKey(preset) !== scenarioKey(this.scenario)) {
        this.scenario.id = 'custom';
        if (this.scenario.name === preset.name) {
          this.scenario.name = `${preset.name} (custom)`;
          this.scenarioNameInput.value = this.scenario.name;
        }
      }
    }
    this.updateScenarioChooser();
    this.updateDirty();
  }

  // ---------------------------------------------------------------- ship selection

  private buildShipSelect(): void {
    const sel = this.shipSelect;
    const options: HTMLElement[] = [];
    if (!presetShipId(this.startShip)) options.push(h('option', { value: 'current' }, `Current design: ${this.startShip.name}`));
    options.push(h('optgroup', { label: 'Preset ships' },
      ...state.catalog.ships.map((s) => h('option', { value: `preset:${s.id}` }, s.name))));
    if (this.shipSaves.length) {
      options.push(h('optgroup', { label: 'Saved ships' },
        ...this.shipSaves.map((s) => h('option', { value: `save:${s.id}` }, s.name))));
    } else {
      const note = this.shipSavesState === 'loading' ? 'Loading…' : this.shipSavesState === 'error' ? 'Unavailable' : 'None yet';
      options.push(h('optgroup', { label: 'Saved ships' }, h('option', { value: '', disabled: true }, note)));
    }
    sel.replaceChildren(...options);
    if (![...sel.options].some((o) => o.value === this.shipChoice)) sel.prepend(h('option', { value: this.shipChoice }, this.ship.name));
    sel.value = this.shipChoice;
  }

  private async loadShipSaves(): Promise<void> {
    try {
      const list = await api.listSaves('ships');
      if (!this.alive) return;
      this.shipSaves = list;
      this.shipSavesState = 'ready';
    } catch {
      if (!this.alive) return;
      this.shipSavesState = 'error';
    }
    this.buildShipSelect();
  }

  private async chooseShip(value: string): Promise<void> {
    const previous = this.shipChoice;
    this.shipChoice = value;
    if (value === 'current') {
      this.ship = deepCopy(this.startShip);
    } else if (value.startsWith('preset:')) {
      this.ship = state.shipPreset(value.slice('preset:'.length));
    } else if (value.startsWith('save:')) {
      this.shipInfo.textContent = 'Loading ship…';
      const load = api.loadSave<ShipDesign>('ships', value.slice('save:'.length)).then((design) => {
        if (!design || !Array.isArray(design.stack)) throw new Error('not a ship design');
        if (this.alive && this.shipChoice === value) this.ship = design;
      });
      this.shipLoad = load;
      try {
        await load;
      } catch (err) {
        if (this.alive && this.shipChoice === value) {
          this.shipChoice = previous;
          this.shipSelect.value = previous;
        }
        this.toast(`Could not load the ship: ${errMsg(err)}`, 'bad');
      } finally {
        if (this.shipLoad === load) this.shipLoad = null;
      }
      if (!this.alive) return;
    }
    this.updateShipInfo();
    this.updateDirty();
  }

  private updateShipInfo(): void {
    const s = this.ship;
    const parts = s.stack.reduce((n, e) => n + 1 + (e.radial ?? []).reduce((m, r) => m + r.count, 0), 0);
    this.shipInfo.textContent = `${s.description || 'No description.'} · ${parts} parts`;
  }

  // ---------------------------------------------------------------- saved planets & scenarios

  private async refreshSaves(kind: SaveKind): Promise<void> {
    const el = kind === 'planets' ? this.planetSavesEl : this.scenarioSavesEl;
    const seq = ++this.savesSeq[kind];
    el.replaceChildren(h('div', { class: 'muted editor-small' }, 'Loading…'));
    try {
      const list = await api.listSaves(kind);
      if (!this.alive || seq !== this.savesSeq[kind]) return;
      el.replaceChildren(...(list.length
        ? list.map((s) => this.saveRow(kind, s))
        : [h('div', { class: 'muted editor-small' }, kind === 'planets' ? 'No saved planets yet.' : 'No saved scenarios yet.')]));
    } catch (err) {
      if (this.alive && seq === this.savesSeq[kind]) {
        el.replaceChildren(h('div', { class: 'error-box editor-small' }, `Could not list saves: ${errMsg(err)}`));
      }
    }
  }

  private saveRow(kind: SaveKind, s: SaveInfo): HTMLElement {
    const when = new Date(s.modified * 1000);
    return h('div', { class: 'editor-save-row', title: `${s.name} (saved ${when.toLocaleString()})` },
      h('span', { class: 'editor-save-name' }, s.name),
      h('span', { class: 'editor-save-date' }, when.toLocaleDateString()),
      h('button', { class: 'small', onclick: () => void (kind === 'planets' ? this.loadPlanet(s) : this.loadScenario(s)) }, 'Load'),
      h('button', { class: 'small danger', title: 'Delete', onclick: () => void this.deleteSave(kind, s) }, '✕'));
  }

  private async deleteSave(kind: SaveKind, s: SaveInfo): Promise<void> {
    const what = kind === 'planets' ? 'planet' : 'scenario';
    const choice = await modal(`Delete saved ${what}?`, h('div', {}, `"${s.name}" will be deleted permanently.`), [
      { label: 'Cancel', value: 'cancel' }, { label: 'Delete', value: 'delete', cls: 'danger' }]);
    if (choice !== 'delete' || !this.alive) return;
    try {
      await api.deleteSave(kind, s.id);
      this.toast(`Deleted ${what} "${s.name}"`);
    } catch (err) {
      this.toast(`Could not delete: ${errMsg(err)}`, 'bad');
    }
    if (this.alive) void this.refreshSaves(kind);
  }

  private async loadPlanet(s: SaveInfo): Promise<void> {
    try {
      const data = await api.loadSave<Partial<PlanetConfig>>('planets', s.id);
      if (!this.alive) return;
      this.setPlanet(normalizePlanet(data, s.id));
      this.toast(`Loaded planet "${this.planet.name}"`, 'good');
    } catch (err) {
      this.toast(`Could not load the planet: ${errMsg(err)}`, 'bad');
    }
  }

  private async savePlanet(): Promise<void> {
    const name = await promptName('Save planet', this.planet.name);
    if (!name || !this.alive) return;
    try {
      const info = await api.writeSave('planets', name, { ...deepCopy(this.planet), name });
      if (!this.alive) return;
      this.planet.name = name;
      this.planet.id = info.id;
      this.planetNameInput.value = name;
      this.updatePlanetChooser();
      this.updateSummary();
      this.updateDirty();
      this.toast(`Planet saved as "${info.name}"`, 'good');
      void this.refreshSaves('planets');
    } catch (err) {
      this.toast(`Could not save the planet: ${errMsg(err)}`, 'bad');
    }
  }

  /** Load a saved scenario together with the planet and ship it refers to (presets or saves). */
  private async loadScenario(s: SaveInfo): Promise<void> {
    try {
      const data = await api.loadSave<Partial<Scenario>>('scenarios', s.id);
      if (!this.alive) return;
      const scenario: Scenario = { ...deepCopy(this.scenario), ...data, id: data.id || s.id };
      const notes: string[] = [];

      let planet: PlanetConfig | null = null;
      const planetPreset = state.catalog.planets.find((p) => p.id === scenario.planet);
      if (planetPreset) {
        planet = deepCopy(planetPreset);
      } else if (scenario.planet && scenario.planet !== this.planet.id) {
        try {
          planet = normalizePlanet(await api.loadSave<Partial<PlanetConfig>>('planets', scenario.planet), scenario.planet);
        } catch {
          notes.push(`planet "${scenario.planet}" not found, kept ${this.planet.name}`);
        }
      }

      let ship: ShipDesign | null = null;
      let shipChoice = this.shipChoice;
      const shipPreset = state.catalog.ships.find((x) => x.id === scenario.ship);
      if (shipPreset) {
        ship = deepCopy(shipPreset);
        shipChoice = `preset:${shipPreset.id}`;
      } else if (scenario.ship && scenario.ship !== this.ship.id) {
        try {
          const design = await api.loadSave<ShipDesign>('ships', scenario.ship);
          if (!design || !Array.isArray(design.stack)) throw new Error('not a ship design');
          ship = design;
          shipChoice = `save:${scenario.ship}`;
        } catch {
          notes.push(`ship "${scenario.ship}" not found, kept ${this.ship.name}`);
        }
      }

      if (!this.alive) return;
      this.scenario = scenario;
      if (planet) {
        this.planet = planet;
        if (planet.surface_pressure > 0) this.lastPressure = planet.surface_pressure;
      }
      if (ship) {
        this.ship = ship;
        this.shipChoice = shipChoice;
      }
      this.renderPlanetPanel();
      this.renderScenarioPanel();
      this.planetChanged(true);
      this.toast(`Loaded scenario "${scenario.name}"${notes.length ? ` (${notes.join('; ')})` : ''}`, notes.length ? '' : 'good');
    } catch (err) {
      this.toast(`Could not load the scenario: ${errMsg(err)}`, 'bad');
    }
  }

  private async saveScenario(): Promise<void> {
    const name = await promptName('Save scenario', this.scenario.name);
    if (!name || !this.alive) return;
    this.scenario.planet = this.planet.id;
    this.scenario.ship = this.ship.id;
    try {
      const info = await api.writeSave('scenarios', name, { ...deepCopy(this.scenario), name });
      if (!this.alive) return;
      this.scenario.name = name;
      this.scenario.id = info.id;
      this.scenarioNameInput.value = name;
      this.updateScenarioChooser();
      this.updateDirty();
      const unsaved = [this.planet.id === 'custom' ? 'planet' : '', this.ship.id === 'custom' ? 'ship' : ''].filter(Boolean);
      const tip = unsaved.length ? ` (save the ${unsaved.join(' and ')} too so the scenario can find it)` : '';
      this.toast(`Scenario saved as "${info.name}"${tip}`, 'good');
      void this.refreshSaves('scenarios');
    } catch (err) {
      this.toast(`Could not save the scenario: ${errMsg(err)}`, 'bad');
    }
  }

  // ---------------------------------------------------------------- apply / navigation

  /** Copy the edited planet, scenario and ship into `state` for the next flight. */
  private apply(): void {
    this.scenario.planet = this.planet.id;
    this.scenario.ship = this.ship.id;
    state.planet = deepCopy(this.planet);
    state.scenario = deepCopy(this.scenario);
    state.ship = deepCopy(this.ship);
    state.autopilot = this.scenario.autopilot;
    state.save();
    this.updateDirty();
  }

  /** Apply once a saved ship that is still loading has arrived; false if the screen is gone. */
  private async commit(): Promise<boolean> {
    if (this.shipLoad) await this.shipLoad.catch(() => undefined);
    if (!this.alive) return false;
    this.apply();
    return true;
  }

  private async applyClicked(): Promise<void> {
    if (await this.commit()) this.toast('Applied: the next flight uses this planet, scenario and ship', 'good');
  }

  private async leave(go: () => void): Promise<void> {
    if (await this.commit()) go();
  }

  private async back(): Promise<void> {
    if (this.isDirty()) {
      const choice = await modal('Leave the editor?',
        h('div', { style: 'max-width:420px' }, 'Some changes are not applied yet. Apply them to the next flight, or discard them?'),
        [{ label: 'Cancel', value: 'cancel' }, { label: 'Discard', value: 'discard', cls: 'danger' }, { label: 'Apply', value: 'apply', cls: 'primary' }]);
      if (!this.alive || choice === null || choice === 'cancel') return;
      if (choice === 'apply' && !(await this.commit())) return;
    }
    this.nav.menu();
  }

  private isDirty(): boolean {
    const strip = (s: Scenario) => ({ ...s, planet: '', ship: '', autopilot: false });
    return !same(this.planet, state.planet) || !same(this.ship, state.ship)
      || this.scenario.autopilot !== state.autopilot || !same(strip(this.scenario), strip(state.scenario));
  }

  private updateDirty(): void {
    const dirty = this.isDirty();
    this.statusEl.textContent = dirty ? '● Not applied' : '';
    this.statusEl.title = dirty ? 'Press Apply or Fly to use these settings' : '';
  }

  private toast(text: string, kind: ToastKind = ''): void {
    if (!this.alive) return;
    const el = h('div', { class: `toast ${kind}` }, text);
    this.toasts.append(el);
    while (this.toasts.childElementCount > 4) this.toasts.firstElementChild?.remove();
    const timer = window.setTimeout(() => {
      el.remove();
      this.timers.delete(timer);
    }, kind === 'bad' ? 6000 : 3500);
    this.timers.add(timer);
  }
}
