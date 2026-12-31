import type { Geometry } from 'geojson';

export type AreaCandidate = {
  relationId: number;
  name: string;
  displayName: string;
  addressType: string | null;
};

/**
 * Runs in the browser, like the Overpass client. Nominatim's usage policy asks apps to
 * identify themselves; from a browser that is the Referer header, so the page must not
 * send `Referrer-Policy: no-referrer`.
 */
type NominatimConfig = { baseUrl: string };

type NominatimPlace = {
  osm_type: string;
  osm_id: number;
  class?: string;
  category?: string;
  type: string;
  name?: string;
  display_name: string;
  addresstype?: string;
  geojson?: Geometry;
};

export class NominatimError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'NominatimError';
  }
}

async function nominatim(path: string, params: Record<string, string>, config: NominatimConfig) {
  const url = new URL(path, config.baseUrl);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  let res: Response;
  try {
    res = await fetch(url, { headers: { 'Accept-Language': 'ja,en' } });
  } catch (error) {
    throw new NominatimError('Nominatim is unreachable', { cause: error });
  }
  if (!res.ok) throw new NominatimError(`Nominatim returned ${res.status}`);
  return (await res.json()) as NominatimPlace[];
}

/** Searches administrative boundaries by name, e.g. "横浜市". */
export async function searchAreas(q: string, config: NominatimConfig): Promise<AreaCandidate[]> {
  const places = await nominatim(
    '/search',
    { q, format: 'jsonv2', limit: '20', featureType: 'settlement' },
    config,
  );
  return places
    .filter((p) => p.osm_type === 'relation' && (p.category ?? p.class) === 'boundary')
    .map((p) => ({
      relationId: p.osm_id,
      name: p.name ?? p.display_name,
      displayName: p.display_name,
      addressType: p.addresstype ?? null,
    }));
}

/** A simplified outline of the area, for showing on the map. */
export async function lookupBoundary(relationId: number, config: NominatimConfig): Promise<Geometry | null> {
  const places = await nominatim(
    '/lookup',
    { osm_ids: `R${Math.trunc(relationId)}`, format: 'jsonv2', polygon_geojson: '1', polygon_threshold: '0.001' },
    config,
  );
  return places[0]?.geojson ?? null;
}
