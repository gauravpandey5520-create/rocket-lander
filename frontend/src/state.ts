import type { Catalog, PartDef, PlanetConfig, Scenario, ShipDesign } from './api/types';
import { deepCopy } from './ui/dom';

const STORAGE_KEY = 'rocket-lander-state-v1';

/** The planet, ship and scenario currently selected for the next flight. */
class AppState {
  catalog!: Catalog;
  parts = new Map<string, PartDef>();
  planet!: PlanetConfig;
  ship!: ShipDesign;
  scenario!: Scenario;
  autopilot = false;
  lastSession: string | null = null;

  init(catalog: Catalog): void {
    this.catalog = catalog;
    this.parts = new Map(catalog.parts.map((p) => [p.id, p]));
    this.useScenarioPreset('hover_test');
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        if (saved.planet && saved.ship && saved.scenario) {
          this.planet = saved.planet;
          this.ship = saved.ship;
          this.scenario = saved.scenario;
          this.autopilot = !!saved.autopilot;
        }
      }
    } catch {
      /* ignore broken storage */
    }
  }

  save(): void {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      planet: this.planet, ship: this.ship, scenario: this.scenario, autopilot: this.autopilot,
    }));
  }

  planetPreset(id: string): PlanetConfig {
    const p = this.catalog.planets.find((x) => x.id === id) ?? this.catalog.planets[0];
    return deepCopy(p);
  }

  shipPreset(id: string): ShipDesign {
    const s = this.catalog.ships.find((x) => x.id === id) ?? this.catalog.ships[0];
    return deepCopy(s);
  }

  scenarioPreset(id: string): Scenario {
    const s = this.catalog.scenarios.find((x) => x.id === id) ?? this.catalog.scenarios[0];
    return deepCopy(s);
  }

  useScenarioPreset(id: string): void {
    this.scenario = this.scenarioPreset(id);
    this.planet = this.planetPreset(this.scenario.planet);
    this.ship = this.shipPreset(this.scenario.ship);
    this.autopilot = this.scenario.autopilot;
  }
}

export const state = new AppState();
