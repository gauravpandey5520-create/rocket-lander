import type { FlightResult } from '../api/types';
import { fmtDist, fmtNum, fmtPressure, fmtSpeed, fmtTime, h } from '../ui/dom';

export interface ResultActions {
  replay?: () => void;
  again?: () => void;
  saveReplay?: () => void;
  builder?: () => void;
  menu?: () => void;
  close?: () => void;
}

const STATUS_TEXT: Record<string, string> = {
  landed: 'Landed!', crashed: 'Crashed', timeout: 'Out of time', flying: 'Flight in progress',
};

/** Score card shown when a flight ends (also available from the replay screen). */
export function resultsPanel(r: FlightResult, actions: ResultActions): HTMLElement {
  const td = r.touchdown ?? {};
  const s = r.stats ?? {};
  const rows = r.components.map((c) =>
    h('tr', {},
      h('td', {}, c.label, h('div', { class: 'muted', style: 'font-size:11px' }, c.note)),
      h('td', { class: 'num' }, `${fmtNum(c.value, c.unit === '%' || c.unit === 'm' ? 0 : 2)} ${c.unit}`),
      h('td', {}, h('div', { class: 'pts-bar' }, h('div', { style: `width:${(c.points / c.max) * 100}%` }))),
      h('td', { class: 'num' }, `${c.points} / ${c.max}`)));
  if (r.penalty?.count) {
    rows.push(h('tr', {},
      h('td', {}, 'Parts lost', h('div', { class: 'muted', style: 'font-size:11px' }, r.penalty.parts.map((p) => `${p.name} (${p.reason})`).join(', '))),
      h('td', { class: 'num' }, String(r.penalty.count)), h('td', {}), h('td', { class: 'num' }, String(r.penalty.points))));
  }
  const btn = (label: string, fn: (() => void) | undefined, cls = '') => (fn ? h('button', { class: cls, onclick: fn }, label) : null);
  return h('div', { class: 'col', style: 'gap:12px' },
    h('div', { class: 'row', style: 'gap:20px;align-items:center' },
      h('div', { class: `grade ${r.grade}` }, r.grade),
      h('div', { class: 'col', style: 'gap:2px' },
        h('div', { style: `font-size:26px;font-weight:700;color:${r.success ? 'var(--good)' : 'var(--bad)'}` }, STATUS_TEXT[r.status] ?? r.status),
        h('div', { class: 'muted' }, r.reason),
        h('div', { style: 'font-size:20px' }, `Score ${r.score} / ${r.max_score}`))),
    h('table', { class: 'score' }, ...rows),
    h('div', { class: 'stats-grid' },
      h('span', { class: 'muted' }, 'Flight time'), h('span', { class: 'v' }, fmtTime(r.flight_time)),
      h('span', { class: 'muted' }, 'Touchdown'), h('span', { class: 'v' },
        td.vertical_speed !== undefined ? `${fmtSpeed(td.vertical_speed)} down, ${fmtSpeed(td.horizontal_speed)} sideways, ${fmtDist(td.distance)} from pad` : '—'),
      h('span', { class: 'muted' }, 'Peak g-load'), h('span', { class: 'v' }, `${fmtNum(s.peak_g ?? 0, 2)} g`),
      h('span', { class: 'muted' }, 'Peak dynamic pressure'), h('span', { class: 'v' }, fmtPressure(s.peak_q ?? 0)),
      h('span', { class: 'muted' }, 'Peak heat flux'), h('span', { class: 'v' }, `${fmtNum((s.peak_heat ?? 0) / 1000, 0)} kW/m²`),
      h('span', { class: 'muted' }, 'Hottest part'), h('span', { class: 'v' }, `${fmtNum((s.peak_temp_ratio ?? 0) * 100, 0)} % of its limit`),
      h('span', { class: 'muted' }, 'Propellant used / left'), h('span', { class: 'v' }, `${fmtNum(s.fuel_used ?? 0, 0)} kg / ${fmtNum(s.fuel_left ?? 0, 0)} kg`)),
    h('div', { class: 'buttons', style: 'display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end' },
      btn('Close', actions.close), btn('Menu', actions.menu), btn('Ship builder', actions.builder),
      btn('Save replay', actions.saveReplay), btn('Watch replay', actions.replay), btn('Fly again', actions.again, 'primary')));
}
