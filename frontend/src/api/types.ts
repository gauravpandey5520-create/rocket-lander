/** Types mirroring the backend JSON. */

export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number]; // x, y, z, w

export interface EngineSpec {
  thrust_vac: number; isp_vac: number; exit_area: number; min_throttle: number;
  gimbal: number; gimbal_rate: number; throttle_rate: number;
}
export interface ChuteSpec {
  canopy_diameter: number; cd: number; max_q: number; max_mach: number;
  deploy_time: number; deploy_altitude: number;
}
export interface LegSpec { length: number; spread: number; stroke: number; deploy_time: number }
export interface FinSpec { area: number; max_deflection: number; deflection_rate: number; deployable: boolean; deploy_time: number }
export interface AirbrakeSpec { area: number; cd: number; deploy_time: number }
export interface RcsSpec { thrust: number; isp: number }

export type PartCategory =
  | 'command' | 'nose' | 'tank' | 'adapter' | 'engine' | 'heatshield' | 'decoupler'
  | 'parachute' | 'fin' | 'gridfin' | 'airbrake' | 'leg' | 'rcs';

export interface PartDef {
  id: string; name: string; category: PartCategory; description: string;
  attach: 'stack' | 'radial';
  mass: number; length: number; diameter_top: number; diameter_bottom: number; span: number;
  color: string; max_temp: number; max_q: number; max_g: number; max_impact: number;
  cd_top: number; cd_bottom: number; cd_side: number;
  fuel: number; mono: number; ablator: number; command: boolean; crew: number; reaction_wheel: number;
  engine: EngineSpec | null; rcs: RcsSpec | null; chute: ChuteSpec | null; leg: LegSpec | null;
  fin: FinSpec | null; airbrake: AirbrakeSpec | null; decoupler: { impulse: number } | null;
}

export interface TerrainConfig { type: string; amplitude: number; roughness: number; seed: number; pad_radius: number }
export interface WindConfig { speed: number; direction: number; gust_intensity: number }
export interface PlanetConfig {
  id: string; name: string; description: string;
  radius: number; surface_gravity: number; surface_pressure: number; surface_temperature: number;
  molar_mass: number; gamma: number;
  sky_color: string; horizon_color: string; ground_color: string; ground_color2: string;
  terrain: TerrainConfig; wind: WindConfig;
}

export interface RadialGroup { part: string; count: number; position: number; angle: number }
export interface StackEntry { part: string; fill: number; radial: RadialGroup[] }
export interface ShipDesign { id: string; name: string; description: string; stack: StackEntry[] }

export interface Scenario {
  id: string; name: string; description: string; kind: 'descent' | 'reentry' | 'hover';
  planet: string; ship: string;
  start_altitude: number; start_speed: number; flight_path_angle: number; heading: number;
  start_downrange: number; auto_downrange: boolean;
  start_attitude: 'retrograde' | 'upright' | 'prograde';
  legs_deployed: boolean; brakes_deployed: boolean; start_throttle: number; autopilot: boolean;
  time_limit: number;
}

export interface FieldMeta { ge?: number; le?: number; gt?: number; description?: string }

export interface Catalog {
  version: string;
  parts: PartDef[];
  planets: PlanetConfig[];
  scenarios: Scenario[];
  ships: ShipDesign[];
  terrain_types: string[];
  schema: Record<'planet' | 'terrain' | 'wind' | 'scenario', Record<string, FieldMeta>>;
}

export interface LayoutPart {
  uid: number; part: string; name: string; category: PartCategory; radial: boolean;
  stack_index: number; group_index: number;
  center: Vec3; y_top: number; y_bot: number; r_top: number; r_bot: number;
  angle: number; attach: Vec3; length: number; span: number; color: string;
}

export interface StageInfo {
  index: number; engine: string | null; mass_start: number; mass_end: number; fuel: number;
  dv_vac: number; dv_surface: number; twr_surface: number; twr_min: number; burn_time: number;
  thrust_surface?: number; twr_min_empty?: number;
  separation?: { decoupler: string; drops: string[] };
}

export interface Warning { level: 'error' | 'warn' | 'info'; text: string }

export interface ShipStats {
  ok: boolean; error?: string;
  mass_wet: number; mass_dry: number; fuel: number; mono: number;
  height: number; max_diameter: number; com: Vec3; cop: number | null;
  stable_retrograde: boolean | null; stability_margin: number | null;
  stages: StageInfo[]; dv_total_vac: number; dv_total_surface: number;
  landing: { legs: number; clearance?: number; footprint_radius?: number; tip_angle?: number };
  warnings: Warning[];
  layout: LayoutPart[];
}

export interface PlanetDerived {
  scale_height: number | null; surface_density: number; speed_of_sound: number | null;
  escape_velocity: number; orbital_velocity: number; pressure_atm: number;
}

export interface Indices {
  engines: number[]; fins: number[]; airbrakes: number[]; legs: number[];
  chutes: number[]; rcs: number[]; decouplers: number[];
}

export interface DebrisState { id: number; o: Vec3; q: Quat; x: boolean }

/** Visual state of the ship and debris (live snapshots and replay frames). */
export interface VisualState {
  t: number; st: string; o: Vec3; q: Quat;
  thr: number[]; gim: number[]; fin: number[]; fdep: number[]; ab: number[]; leg: number[];
  ch: number[][]; rcs: number[]; gone?: number[]; deb: DebrisState[]; heat: number; rho: number;
  temp?: number[];
}

export interface Telemetry {
  alt: number; agl: number; vs: number; hs: number; spd: number; air: number; mach: number;
  q: number; g: number; grav: number; p: number; rho: number; thr: number; thrust: number; twr: number;
  fuel: number; fuel_frac: number; mono_frac: number; dv: number; mass: number; dist: number;
  heat: number; tmax: number; hot: number; tilt: number; wind: number;
  legs: boolean; brakes: boolean; rcs: boolean; sas: boolean; contact: number;
}

export interface AutopilotStatus { mode: 'off' | 'retrograde' | 'land'; phase?: string; msg?: string }

export interface SimEvent { type: string; t: number; [key: string]: unknown }

export interface StateMessage extends VisualState {
  type: 'state'; v: Vec3; tel: Telemetry; ap: AutopilotStatus; wall: number;
  paused: boolean; warp: number; actual_warp: number; ev: SimEvent[];
}

export interface InitMessage {
  type: 'init'; session: string; planet: PlanetConfig; ship: ShipDesign; scenario: Scenario;
  layout: LayoutPart[]; indices: Indices; parts: Record<string, PartDef>;
  start_downrange: number; warps: number[]; tick: number;
}

export interface ScoreComponent { key: string; label: string; value: number; unit: string; points: number; max: number; note: string }

export interface FlightResult {
  success: boolean; status: string; reason: string; score: number; max_score: number; grade: string;
  components: ScoreComponent[];
  penalty: { label: string; count: number; points: number; parts: { uid: number; name: string; reason: string }[] };
  touchdown: Record<string, number>; landing: Record<string, number | boolean>;
  flight_time: number;
  stats: Record<string, number>;
}

export interface EndMessage { type: 'end'; result: FlightResult; session: string }

export interface ReplayData {
  version: number; duration: number; name?: string;
  design: ShipDesign; planet: PlanetConfig; scenario: Scenario;
  layout: LayoutPart[]; indices: Indices;
  frames: VisualState[];
  gone: [number, number[]][];
  telemetry_keys: string[];
  telemetry: number[][];
  temps: [number, number[]][];
  events: SimEvent[];
  result: FlightResult | null;
}

export interface SaveInfo { id: string; name: string; modified: number; size: number }

export interface ControlInput {
  throttle: number; tilt_forward: number; tilt_right: number; roll: number;
  translate_forward: number; translate_right: number; translate_up: number; camera_heading: number;
}
