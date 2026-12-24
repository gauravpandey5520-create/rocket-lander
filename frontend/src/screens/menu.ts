import * as THREE from 'three';
import { api } from '../api/rest';
import type { SaveInfo, Scenario, ShipDesign } from '../api/types';
import { indicesFromLayout, restingState } from '../render/layoutState';
import type { Renderer } from '../render/renderer';
import { WorldView } from '../render/worldView';
import { state } from '../state';
import { deepCopy, fmtDist, fmtNum, h, modal } from '../ui/dom';
import type { Nav } from './nav';
import type { Screen } from './screen';

const KIND_LABEL: Record<string, string> = { descent: 'Descent', reentry: 'Re-entry', hover: 'Training' };

/** Title screen: pick a mission, open the editors or watch replays. */
export class MenuScreen implements Screen {
  private nav: Nav;
  private view = new WorldView();
  private ready = false;
  private alive = true;

  constructor(nav: Nav) {
    this.nav = nav;
  }

  async mount(ui: HTMLElement): Promise<void> {
    const cards = h('div', { class: 'cards' });
    const current = h('div', { class: 'panel', style: 'width:min(1200px,100%);margin-bottom:16px' });
    const root = h('div', { class: 'menu' },
      h('div', { class: 'title' }, 'ROCKET LANDER'),
      h('div', { class: 'subtitle' }, 'Physics-based landings on Earth, the Moon, Mars, Venus, Titan and planets of your own design'),
      current,
      h('div', { class: 'actions' },
        h('button', { onclick: () => this.nav.builder() }, '🛠  Ship builder'),
        h('button', { onclick: () => this.nav.editor() }, '🪐  Planet & scenario editor'),
        h('button', { onclick: () => void this.openReplays() }, '🎬  Replays'),
      ),
      h('h3', { style: 'width:min(1200px,100%)' }, 'Missions'),
      cards,
    );
    ui.append(root);
    this.renderCurrent(current);
    for (const sc of state.catalog.scenarios) cards.append(this.card(sc, null));
    void api.listSaves('scenarios').then(async (saves) => {
      for (const s of saves) {
        try {
          const sc = await api.loadSave<Scenario>('scenarios', s.id);
          cards.append(this.card(sc, s));
        } catch {
          /* skip broken saves */
        }
      }
    }).catch(() => undefined);
    void this.setupBackground();
  }

  private renderCurrent(el: HTMLElement): void {
    const sc = state.scenario;
    const ap = h('input', { type: 'checkbox', checked: state.autopilot, onchange: () => { state.autopilot = ap.checked; state.save(); } });
    el.replaceChildren(
      h('div', { class: 'row', style: 'flex-wrap:wrap;gap:14px' },
        h('div', { class: 'col', style: 'gap:2px;min-width:260px' },
          h('div', { class: 'muted', style: 'font-size:12px' }, 'NEXT FLIGHT'),
          h('div', { style: 'font-size:20px;font-weight:600' }, sc.name),
          h('div', { class: 'muted', style: 'font-size:13px' },
            `${state.planet.name} · ${state.ship.name} · start ${fmtDist(sc.start_altitude)} up at ${fmtNum(sc.start_speed, 0)} m/s`)),
        h('div', { class: 'spacer' }),
        h('label', { class: 'row', style: 'gap:6px;color:var(--text)' }, ap, 'Autopilot from the start'),
        h('button', { class: 'primary', style: 'font-size:17px;padding:10px 26px', onclick: () => this.nav.fly() }, '🚀  Launch'),
      ),
    );
  }

  private card(sc: Scenario, save: SaveInfo | null): HTMLElement {
    const planet = state.catalog.planets.find((p) => p.id === sc.planet);
    const ship = state.catalog.ships.find((s) => s.id === sc.ship);
    const fly = (autopilot: boolean) => {
      if (save) {
        state.scenario = deepCopy(sc);
        if (planet) state.planet = deepCopy(planet);
        if (ship) state.ship = deepCopy(ship);
      } else {
        state.useScenarioPreset(sc.id);
      }
      state.autopilot = autopilot;
      state.save();
      this.nav.fly();
    };
    const customize = (e: Event) => {
      e.stopPropagation();
      if (save) {
        state.scenario = deepCopy(sc);
        if (planet) state.planet = deepCopy(planet);
      } else {
        state.useScenarioPreset(sc.id);
      }
      state.save();
      this.nav.editor();
    };
    return h('div', { class: 'card', onclick: () => fly(false) },
      h('div', { class: 'name' }, sc.name),
      h('div', { class: 'tags' },
        h('span', { class: 'tag' }, planet?.name ?? sc.planet),
        h('span', { class: 'tag orange' }, ship?.name ?? sc.ship),
        h('span', { class: 'tag' }, KIND_LABEL[sc.kind] ?? sc.kind),
        save ? h('span', { class: 'tag orange' }, 'saved') : null),
      h('div', { class: 'desc' }, sc.description || '—'),
      h('div', { class: 'muted', style: 'font-size:12px' }, `Start ${fmtDist(sc.start_altitude)} · ${fmtNum(sc.start_speed, 0)} m/s · ${fmtNum(sc.flight_path_angle, 0)}°`),
      h('div', { class: 'buttons' },
        h('button', { class: 'primary small', onclick: (e: Event) => { e.stopPropagation(); fly(false); } }, 'Fly'),
        h('button', { class: 'small', onclick: (e: Event) => { e.stopPropagation(); fly(true); } }, 'Autopilot'),
        h('button', { class: 'small', onclick: customize }, 'Customize'),
      ));
  }

  private async openReplays(): Promise<void> {
    const list = h('div', { class: 'col', style: 'min-width:420px' }, h('div', { class: 'muted' }, 'Loading...'));
    const refresh = async () => {
      try {
        const saves = await api.listSaves('replays');
        list.replaceChildren(...(saves.length ? saves.map((s) => h('div', { class: 'row' },
          h('span', { style: 'flex:1' }, s.name), h('span', { class: 'muted', style: 'font-size:12px' }, new Date(s.modified * 1000).toLocaleString()),
          h('button', { class: 'small primary', onclick: () => { closeBtn.click(); this.nav.replay({ saved: s.id }); } }, 'Watch'),
          h('button', { class: 'small danger', onclick: async () => { await api.deleteSave('replays', s.id); void refresh(); } }, '✕'),
        )) : [h('div', { class: 'muted' }, 'No saved replays yet. Save one from the results screen after a flight.')]));
      } catch (err) {
        list.replaceChildren(h('div', { class: 'error-box' }, String(err)));
      }
    };
    const closeBtn = h('button', {}, 'x');
    void refresh();
    const p = modal('Saved replays', list, [{ label: 'Close', value: 'close' }]);
    const overlay = list.closest('.overlay');
    closeBtn.onclick = () => overlay?.dispatchEvent(new MouseEvent('mousedown'));
    await p;
  }

  private async setupBackground(): Promise<void> {
    try {
      const ship: ShipDesign = state.ship;
      const stats = await api.shipStats(ship, state.planet);
      if (!this.alive || !stats.ok) return;
      this.view.setPlanet(state.planet);
      this.view.setShip(stats.layout, state.parts, indicesFromLayout(stats.layout, state.parts));
      this.view.cam.pitch = 0.18;
      this.view.cam.dist *= 1.6;
      this.ready = true;
    } catch {
      /* the menu works without the background */
    }
  }

  frame(dt: number, renderer: Renderer): void {
    if (!this.ready || !this.view.ship) {
      renderer.gl.setClearColor(new THREE.Color('#05070d'));
      renderer.gl.clear();
      return;
    }
    this.view.cam.yaw += dt * 0.06;
    const vs = restingState(this.view.ship ? [...this.view.ship.parts.values()].map((p) => p.lp) : [], state.parts, { legs: true, brakes: false });
    this.view.update(dt, { vs, temps: null }, renderer);
    this.view.render(renderer);
  }

  unmount(): void {
    this.alive = false;
    this.view.dispose();
  }
}
