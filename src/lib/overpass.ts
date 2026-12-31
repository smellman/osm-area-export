import osmtogeojson from 'osmtogeojson';
import type { FeatureCollection } from 'geojson';
import type { ExportParams, PolygonArea } from './export-params';

/** Overpass server-side timeout in seconds. */
const QUERY_TIMEOUT_SECONDS = 180;
/**
 * Largest Overpass response we accept. A Worker has 128 MB of memory, and the JSON,
 * the parsed objects and the GeoJSON all live in it at once.
 */
export const MAX_RESPONSE_BYTES = 25 * 1024 * 1024;

export const ATTRIBUTION = '© OpenStreetMap contributors';
export const LICENSE = 'ODbL-1.0 (https://www.openstreetmap.org/copyright)';

export class OverpassError extends Error {
  constructor(
    message: string,
    readonly status: 502 | 504 | 413 | 429,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'OverpassError';
  }
}

/** Escapes a value for a double-quoted Overpass QL string, so user input cannot change the query. */
export function quoteQL(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

export function buildExportQuery(params: ExportParams): string {
  const header = `[out:json][timeout:${QUERY_TIMEOUT_SECONDS}];`;
  const { area } = params;

  if (params.mode === 'boundary') {
    if (area.kind !== 'relation') {
      throw new Error('a drawn polygon is its own boundary; no Overpass query is needed');
    }
    return [header, `rel(${Math.trunc(area.relationId)});`, 'out body;', '>;', 'out skel qt;'].join('\n');
  }

  const prelude = area.kind === 'relation' ? [`rel(${Math.trunc(area.relationId)});map_to_area->.searchArea;`] : [];
  const areaFilter = area.kind === 'relation' ? '(area.searchArea)' : `(poly:${quoteQL(toOverpassPoly(area))})`;

  const statements = params.elementTypes.flatMap((type) =>
    params.filters.map((f) => {
      const tag = f.value === undefined ? `[${quoteQL(f.key)}]` : `[${quoteQL(f.key)}=${quoteQL(f.value)}]`;
      return `  ${type}${tag}${areaFilter};`;
    }),
  );

  return [header, ...prelude, '(', ...statements, ');', 'out body;', '>;', 'out skel qt;'].join('\n');
}

/** Overpass "poly" filter: "lat lon lat lon ..." (note: latitude first). */
export function toOverpassPoly(area: PolygonArea): string {
  return area.coordinates.map(([lng, lat]) => `${lat.toFixed(7)} ${lng.toFixed(7)}`).join(' ');
}

/** The drawn polygon as GeoJSON, for "boundary" exports of a drawn area. */
export function polygonToGeoJSON(area: PolygonArea, now: Date = new Date()): ExportFeatureCollection {
  const first = area.coordinates[0];
  const ring = first ? [...area.coordinates, first] : [];
  return {
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: { name: area.name }, geometry: { type: 'Polygon', coordinates: [ring] } }],
    attribution: ATTRIBUTION,
    license: LICENSE,
    osm_base: null,
    generated_at: now.toISOString(),
  };
}

/** Child administrative areas, e.g. municipalities (level 7) inside a prefecture. */
export function buildChildrenQuery(parentRelationId: number, adminLevel: number): string {
  return [
    '[out:json][timeout:60];',
    `rel(${Math.trunc(parentRelationId)});map_to_area->.p;`,
    `rel(area.p)["boundary"="administrative"]["admin_level"=${quoteQL(String(adminLevel))}];`,
    'out tags;',
  ].join('\n');
}

/**
 * Named place points (町名・丁目・集落) inside an area. Used where OSM has no town
 * boundaries: the point tells the user where to draw, it is not an area by itself.
 */
export const PLACE_TYPES = ['suburb', 'quarter', 'neighbourhood', 'village', 'hamlet', 'locality', 'isolated_dwelling'];

export function buildPlacesQuery(parentRelationId: number): string {
  return [
    '[out:json][timeout:60];',
    `rel(${Math.trunc(parentRelationId)});map_to_area->.p;`,
    `node(area.p)["place"~${quoteQL(`^(${PLACE_TYPES.join('|')})$`)}]["name"];`,
    'out body;',
  ].join('\n');
}

export type OverpassResponse = {
  osm3s?: { timestamp_osm_base?: string };
  remark?: string;
  elements: OverpassElement[];
};

export type OverpassElement = {
  type: 'node' | 'way' | 'relation' | 'area' | 'count';
  id: number;
  tags?: Record<string, string>;
  lat?: number;
  lon?: number;
  nodes?: number[];
  members?: { type: 'node' | 'way' | 'relation'; ref: number; role: string }[];
};

type OverpassConfig = { url: string; userAgent: string };

export async function runOverpass(query: string, config: OverpassConfig): Promise<OverpassResponse> {
  let res: Response;
  try {
    res = await fetch(config.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': config.userAgent,
        Accept: 'application/json',
      },
      body: new URLSearchParams({ data: query }),
    });
  } catch (error) {
    throw new OverpassError('Overpass API is unreachable', 502, { cause: error });
  }

  if (res.status === 429) throw new OverpassError('Overpass API rate limit reached; try again later', 429);
  if (res.status === 504) throw new OverpassError('Overpass API timed out; narrow the area or filters', 504);
  if (!res.ok) throw new OverpassError(`Overpass API returned ${res.status}`, 502);

  const text = await readLimited(res, MAX_RESPONSE_BYTES);
  let data: OverpassResponse;
  try {
    data = JSON.parse(text) as OverpassResponse;
  } catch (error) {
    throw new OverpassError('Overpass API returned invalid JSON', 502, { cause: error });
  }
  // Overpass reports runtime errors (timeouts, out of memory) in "remark" with HTTP 200.
  if (data.remark && /error/i.test(data.remark)) {
    throw new OverpassError(`Overpass API: ${data.remark}`, 504);
  }
  return data;
}

async function readLimited(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw tooLarge();
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const decoder = new TextDecoder();
  return chunks.map((c, i) => decoder.decode(c, { stream: i < chunks.length - 1 })).join('');
}

function tooLarge(): OverpassError {
  return new OverpassError(
    `Result is larger than ${MAX_RESPONSE_BYTES / 1024 / 1024} MB; narrow the area or filters`,
    413,
  );
}

export type ExportFeatureCollection = FeatureCollection & {
  attribution: string;
  license: string;
  osm_base: string | null;
  generated_at: string;
};

export function toGeoJSON(data: OverpassResponse, now: Date = new Date()): ExportFeatureCollection {
  const fc = osmtogeojson(data, { flatProperties: true });
  return {
    ...fc,
    attribution: ATTRIBUTION,
    license: LICENSE,
    osm_base: data.osm3s?.timestamp_osm_base ?? null,
    generated_at: now.toISOString(),
  };
}
