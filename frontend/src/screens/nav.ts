import type { App } from '../app';
import type { ReplayData } from '../api/types';

/** Navigation between screens (screens are loaded lazily to avoid import cycles). */
export interface Nav {
  app: App;
  menu(): void;
  builder(): void;
  editor(): void;
  /** Fly the current selection in `state` (planet, ship, scenario, autopilot). */
  fly(): void;
  replay(source: { session?: string; saved?: string; data?: ReplayData }): void;
}

export function createNav(app: App): Nav {
  const nav: Nav = {
    app,
    menu: () => void import('./menu').then((m) => app.go(new m.MenuScreen(nav))),
    builder: () => void import('./builder').then((m) => app.go(new m.BuilderScreen(nav))),
    editor: () => void import('./editor').then((m) => app.go(new m.EditorScreen(nav))),
    fly: () => void import('./flight').then((m) => app.go(new m.FlightScreen(nav))),
    replay: (source) => void import('./replay').then((m) => app.go(new m.ReplayScreen(nav, source))),
  };
  return nav;
}
