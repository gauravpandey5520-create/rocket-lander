import uPlot from 'uplot';
import { h } from './dom';

export interface SeriesDef { key: string; label: string; color: string; scale?: string; transform?: (v: number) => number }

/** A small stack of uPlot charts sharing a time axis. */
export class Graphs {
  readonly root: HTMLElement;
  private plots: { plot: uPlot; defs: SeriesDef[] }[] = [];
  private data: Record<string, number[]> = { t: [] };
  private window: number;

  constructor(groups: { title: string; series: SeriesDef[] }[], opts: { width: number; height: number; window?: number }) {
    this.root = h('div', { class: 'graphs' });
    this.window = opts.window ?? Infinity;
    for (const g of groups) {
      for (const s of g.series) this.data[s.key] = [];
      const holder = h('div', {});
      const chips = g.series.map((s) => h('span', { class: 'chip' }, h('i', { style: `background:${s.color}` }), s.label));
      this.root.append(h('div', { class: 'graph-title' }, h('span', { style: 'flex:1' }, g.title), ...chips), holder);
      const scales: uPlot.Scales = { x: { time: false } };
      const axes: uPlot.Axis[] = [
        { stroke: '#8a9ab5', grid: { stroke: 'rgba(120,160,220,0.1)' }, ticks: { stroke: 'rgba(120,160,220,0.2)' }, size: 28, font: '10px Segoe UI' },
      ];
      const usedScales: string[] = [];
      for (const s of g.series) {
        const sc = s.scale ?? s.key;
        if (!usedScales.includes(sc)) {
          usedScales.push(sc);
          scales[sc] = { auto: true };
          axes.push({
            scale: sc, stroke: s.color, side: usedScales.length === 1 ? 3 : 1, size: 46, font: '10px Segoe UI',
            grid: { show: usedScales.length === 1, stroke: 'rgba(120,160,220,0.1)' }, ticks: { stroke: 'rgba(120,160,220,0.2)' },
          });
        }
      }
      const plot = new uPlot({
        width: opts.width,
        height: opts.height,
        legend: { show: false },
        cursor: { show: false },
        scales,
        axes,
        series: [{ label: 't' }, ...g.series.map((s) => ({ label: s.label, stroke: s.color, width: 1.5, scale: s.scale ?? s.key, points: { show: false } }))],
      }, [[], ...g.series.map(() => [])] as uPlot.AlignedData, holder);
      this.plots.push({ plot, defs: g.series });
    }
  }

  push(t: number, values: Record<string, number>): void {
    this.data.t.push(t);
    for (const p of this.plots) for (const s of p.defs) {
      const v = values[s.key];
      this.data[s.key].push(s.transform ? s.transform(v) : v);
    }
    const t0 = t - this.window;
    let cut = 0;
    while (cut < this.data.t.length && this.data.t[cut] < t0) cut++;
    if (cut > 0) for (const k of Object.keys(this.data)) this.data[k].splice(0, cut);
  }

  setAll(t: number[], columns: Record<string, number[]>): void {
    this.data.t = t.slice();
    for (const p of this.plots) for (const s of p.defs) {
      const col = columns[s.key] ?? [];
      this.data[s.key] = s.transform ? col.map(s.transform) : col.slice();
    }
    this.redraw();
  }

  reset(): void {
    for (const k of Object.keys(this.data)) this.data[k] = [];
    this.redraw();
  }

  redraw(): void {
    for (const p of this.plots) {
      p.plot.setData([this.data.t, ...p.defs.map((s) => this.data[s.key])] as uPlot.AlignedData);
    }
  }

  destroy(): void {
    for (const p of this.plots) p.plot.destroy();
  }
}

export const FLIGHT_GRAPHS: { title: string; series: SeriesDef[] }[] = [
  { title: 'Altitude (m) & vertical speed (m/s)', series: [
    { key: 'agl', label: 'Altitude', color: '#4fc3ff', scale: 'm' },
    { key: 'vs', label: 'V speed', color: '#ffb347', scale: 'ms' },
  ] },
  { title: 'Throttle (%) & g-load', series: [
    { key: 'thr', label: 'Throttle', color: '#5ee08a', scale: 'pct', transform: (v) => v * 100 },
    { key: 'g', label: 'G', color: '#ff7ac8', scale: 'g' },
  ] },
  { title: 'Dynamic pressure (kPa) & heat flux (kW/m²)', series: [
    { key: 'q', label: 'q', color: '#c9a2ff', scale: 'q', transform: (v) => v / 1000 },
    { key: 'heat', label: 'Heat', color: '#ff5d5d', scale: 'h', transform: (v) => v / 1000 },
  ] },
];
