import type {
  Catalog, PlanetConfig, PlanetDerived, ReplayData, SaveInfo, ShipDesign, ShipStats, TerrainConfig,
} from './types';

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const data = await res.json();
      if (data && data.error) message = data.error;
    } catch {
      /* not JSON */
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export type SaveKind = 'ships' | 'planets' | 'scenarios' | 'replays';

export const api = {
  catalog: () => request<Catalog>('GET', '/api/catalog'),
  shipStats: (ship: ShipDesign, planet: PlanetConfig) => request<ShipStats>('POST', '/api/ship/stats', { ship, planet }),
  planetDerived: (planet: PlanetConfig) => request<PlanetDerived>('POST', '/api/planet/derived', { planet }),
  listSaves: (kind: SaveKind) => request<SaveInfo[]>('GET', `/api/saves/${kind}`),
  loadSave: <T>(kind: SaveKind, id: string) => request<T>('GET', `/api/saves/${kind}/${encodeURIComponent(id)}`),
  writeSave: (kind: Exclude<SaveKind, 'replays'>, name: string, data: unknown) =>
    request<SaveInfo>('PUT', `/api/saves/${kind}/${encodeURIComponent(name)}`, data),
  deleteSave: (kind: SaveKind, id: string) =>
    request<{ deleted: boolean }>('DELETE', `/api/saves/${kind}/${encodeURIComponent(id)}`),
  replay: (session: string) => request<ReplayData>('GET', `/api/replay/${session}`),
  saveReplay: (session: string, name: string) => request<SaveInfo>('POST', `/api/replay/${session}/save`, { name }),
};

const terrainCache = new Map<string, Promise<Float32Array>>();

/** Height grid of (n+1)^2 samples, rows along +Z, columns along +X. */
export function terrainGrid(t: TerrainConfig, x0: number, z0: number, step: number, n: number): Promise<Float32Array> {
  const params = new URLSearchParams({
    type: t.type, amplitude: String(t.amplitude), roughness: String(t.roughness), seed: String(t.seed),
    pad_radius: String(t.pad_radius), x0: String(x0), z0: String(z0), step: String(step), n: String(n),
  });
  const key = params.toString();
  const cached = terrainCache.get(key);
  if (cached) return cached;
  const p = fetch(`/api/terrain?${key}`)
    .then((r) => {
      if (!r.ok) throw new Error(`terrain ${r.status}`);
      return r.arrayBuffer();
    })
    .then((b) => new Float32Array(b));
  terrainCache.set(key, p);
  p.catch(() => terrainCache.delete(key));
  if (terrainCache.size > 400) {
    const first = terrainCache.keys().next().value;
    if (first !== undefined) terrainCache.delete(first);
  }
  return p;
}
