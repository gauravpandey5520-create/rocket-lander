/** Tiny DOM helpers and number formatting. */

type Child = Node | string | number | null | undefined | false;
type Attrs = Record<string, unknown> & { class?: string; style?: string };

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = String(v);
    else if (k === 'style') el.setAttribute('style', String(v));
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    else if (k in el && typeof v !== 'string') (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, String(v));
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function clear(el: HTMLElement): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

export function fmtNum(v: number, digits = 1): string {
  if (!Number.isFinite(v)) return '-';
  return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function fmtDist(m: number): string {
  if (!Number.isFinite(m)) return '-';
  const a = Math.abs(m);
  if (a >= 100_000) return `${fmtNum(m / 1000, 0)} km`;
  if (a >= 10_000) return `${fmtNum(m / 1000, 1)} km`;
  if (a >= 1000) return `${fmtNum(m / 1000, 2)} km`;
  return `${fmtNum(m, a < 100 ? 1 : 0)} m`;
}

export function fmtSpeed(v: number): string {
  if (!Number.isFinite(v)) return '-';
  return `${fmtNum(v, Math.abs(v) < 100 ? 1 : 0)} m/s`;
}

export function fmtMass(kg: number): string {
  if (!Number.isFinite(kg)) return '-';
  return kg >= 10_000 ? `${fmtNum(kg / 1000, 1)} t` : `${fmtNum(kg, 0)} kg`;
}

export function fmtForce(n: number): string {
  if (!Number.isFinite(n)) return '-';
  return n >= 1e6 ? `${fmtNum(n / 1e6, 2)} MN` : `${fmtNum(n / 1000, 1)} kN`;
}

export function fmtPressure(pa: number): string {
  if (!Number.isFinite(pa)) return '-';
  if (pa >= 1e6) return `${fmtNum(pa / 1e5, 1)} bar`;
  if (pa >= 1000) return `${fmtNum(pa / 1000, 1)} kPa`;
  return `${fmtNum(pa, pa < 10 ? 2 : 0)} Pa`;
}

export function fmtTime(s: number): string {
  if (!Number.isFinite(s)) return '-';
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  return `${m}:${sec.toFixed(1).padStart(4, '0')}`;
}

export function deepCopy<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/** Modal dialog helper: resolves with the clicked button value (or null if dismissed). */
export function modal(title: string, body: Node, buttons: { label: string; value: string; cls?: string }[]): Promise<string | null> {
  const root = document.getElementById('ui')!;
  return new Promise((resolve) => {
    const overlay = h('div', { class: 'overlay' });
    const close = (v: string | null) => {
      overlay.remove();
      resolve(v);
    };
    const box = h('div', { class: 'modal' }, h('h2', {}, title), body,
      h('div', { class: 'buttons' }, ...buttons.map((b) => h('button', { class: b.cls ?? '', onclick: () => close(b.value) }, b.label))));
    overlay.append(box);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(null); });
    root.append(overlay);
  });
}

export async function promptName(title: string, initial: string): Promise<string | null> {
  const input = h('input', { type: 'text', value: initial, style: 'width:100%' });
  setTimeout(() => input.focus(), 0);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') (input.closest('.modal')?.querySelector('button.primary') as HTMLButtonElement | null)?.click(); });
  const res = await modal(title, input, [{ label: 'Cancel', value: 'cancel' }, { label: 'Save', value: 'ok', cls: 'primary' }]);
  const name = input.value.trim();
  return res === 'ok' && name ? name : null;
}
