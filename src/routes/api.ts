import { Hono, type Context } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { createExportSchema } from '../lib/export-params';
import { NominatimError, lookupBoundary, searchAreas } from '../lib/nominatim';
import {
  OverpassError,
  type ExportFeatureCollection,
  buildChildrenQuery,
  buildExportQuery,
  buildPlacesQuery,
  polygonToGeoJSON,
  runOverpass,
  toGeoJSON,
} from '../lib/overpass';
import { createExport, deleteExport, getExport, listExports, markDownloaded } from '../lib/repository';
import { requireUser } from '../lib/session';
import { contentDisposition } from '../lib/http';
import type { AppEnv } from '../types';

/** Japan, as the default root of the area picker. */
export const JAPAN_RELATION_ID = 382313;

const idParam = z.object({ id: z.uuid() });
const relationParam = z.object({ relationId: z.coerce.number().int().positive() });

function upstream(c: Context<AppEnv>) {
  return {
    overpass: { url: c.env.OVERPASS_URL, userAgent: c.env.CONTACT_USER_AGENT },
    nominatim: { baseUrl: c.env.NOMINATIM_URL, userAgent: c.env.CONTACT_USER_AGENT },
  };
}

export const api = new Hono<AppEnv>();

api.onError((err, c) => {
  if (err instanceof OverpassError) return c.json({ error: err.message }, err.status);
  if (err instanceof NominatimError) return c.json({ error: err.message }, 502);
  console.error(err);
  return c.json({ error: 'internal error' }, 500);
});

// Every API route needs a signed-in user: it keeps the shared OSM services from
// being used anonymously through us, and lets us rate limit per user.
api.use('*', requireUser);

api.get('/me', (c) => c.json(c.get('user')));

/** Free-text search of administrative areas, e.g. ?q=横浜市 */
api.get('/areas/search', zValidator('query', z.object({ q: z.string().trim().min(1).max(100) })), async (c) => {
  const { q } = c.req.valid('query');
  return c.json(await searchAreas(q, upstream(c).nominatim));
});

/**
 * Child areas of a relation: ?parent=<relationId>&level=4 (都道府県) / 7 (市区町村) /
 * 8 (政令市の区) / 9 (町・大字) / 10 (丁目). Levels 9 and 10 exist only where mappers added them.
 */
api.get(
  '/areas/children',
  zValidator(
    'query',
    z.object({
      parent: z.coerce.number().int().positive().default(JAPAN_RELATION_ID),
      level: z.coerce.number().int().min(2).max(11),
    }),
  ),
  async (c) => {
    const { parent, level } = c.req.valid('query');
    const data = await runOverpass(buildChildrenQuery(parent, level), upstream(c).overpass);
    const areas = data.elements
      .filter((e) => e.type === 'relation')
      .map((e) => ({
        relationId: e.id,
        // In Japan "name" holds the official name (東京都), while name:ja may be shortened (東京).
        name: e.tags?.name ?? e.tags?.['name:ja'] ?? String(e.id),
        nameEn: e.tags?.['name:en'] ?? null,
        // Japanese order: prefectures by ISO 3166-2 (JP-01…JP-47), municipalities by
        // their local government code (ref), then by reading.
        sortKey: e.tags?.['ISO3166-2'] ?? e.tags?.ref ?? e.tags?.['name:ja-Hira'] ?? e.tags?.name ?? '',
      }))
      .sort((a, b) => a.sortKey.localeCompare(b.sortKey, 'ja', { numeric: true }))
      .map(({ sortKey: _sortKey, ...area }) => area);
    // Boundaries change rarely; let the browser cache the list for a day.
    c.header('Cache-Control', 'private, max-age=86400');
    return c.json(areas);
  },
);

/** Most place points we send to the browser; a whole city without wards can have thousands. */
const MAX_PLACES = 2000;

/** Named place points (町名など) inside an area, for areas without town boundaries: ?parent=<relationId> */
api.get(
  '/areas/places',
  zValidator('query', z.object({ parent: z.coerce.number().int().positive() })),
  async (c) => {
    const { parent } = c.req.valid('query');
    const data = await runOverpass(buildPlacesQuery(parent), upstream(c).overpass);
    const places = data.elements
      .filter((e) => e.type === 'node' && e.lat !== undefined && e.lon !== undefined && e.tags?.name)
      .map((e) => ({
        id: e.id,
        name: e.tags?.name ?? '',
        place: e.tags?.place ?? '',
        lng: e.lon ?? 0,
        lat: e.lat ?? 0,
        sortKey: e.tags?.['name:ja-Hira'] ?? e.tags?.name ?? '',
      }))
      .sort((a, b) => a.sortKey.localeCompare(b.sortKey, 'ja', { numeric: true }) || a.name.localeCompare(b.name, 'ja'))
      .map(({ sortKey: _sortKey, ...place }) => place);
    c.header('Cache-Control', 'private, max-age=86400');
    return c.json({ places: places.slice(0, MAX_PLACES), truncated: places.length > MAX_PLACES });
  },
);

api.get('/areas/:relationId/boundary', zValidator('param', relationParam), async (c) => {
  const { relationId } = c.req.valid('param');
  const geometry = await lookupBoundary(relationId, upstream(c).nominatim);
  if (!geometry) return c.json({ error: 'area not found' }, 404);
  c.header('Cache-Control', 'private, max-age=86400');
  return c.json({ type: 'Feature', properties: { relationId }, geometry });
});

api.get('/exports', async (c) => c.json(await listExports(c.env.DB, c.get('user').id)));

api.post('/exports', zValidator('json', createExportSchema), async (c) => {
  const { name, params } = c.req.valid('json');
  const saved = await createExport(c.env.DB, c.get('user').id, name, params);
  return c.json(saved, 201);
});

api.delete('/exports/:id', zValidator('param', idParam), async (c) => {
  const deleted = await deleteExport(c.env.DB, c.get('user').id, c.req.valid('param').id);
  return deleted ? c.body(null, 204) : c.json({ error: 'not found' }, 404);
});

/** Runs the saved query against current OSM data and returns GeoJSON. */
api.get('/exports/:id/download', zValidator('param', idParam), async (c) => {
  const user = c.get('user');
  const { success } = await c.env.DOWNLOAD_LIMITER.limit({ key: `user:${user.id}` });
  if (!success) return c.json({ error: 'too many downloads; wait a minute' }, 429);

  const saved = await getExport(c.env.DB, user.id, c.req.valid('param').id);
  if (!saved) return c.json({ error: 'not found' }, 404);

  const { area, mode } = saved.params;
  let geojson: ExportFeatureCollection;
  if (mode === 'boundary' && area.kind === 'polygon') {
    geojson = polygonToGeoJSON(area);
  } else {
    const data = await runOverpass(buildExportQuery(saved.params), upstream(c).overpass);
    geojson = toGeoJSON(data);
    if (mode === 'boundary' && area.kind === 'relation') {
      // Keep only the area polygon, not member nodes such as admin_centre or label.
      const ownId = `relation/${area.relationId}`;
      geojson.features = geojson.features.filter((f) => f.properties?.id === ownId);
    }
  }
  await markDownloaded(c.env.DB, user.id, saved.id);

  const filename = `${saved.name}.geojson`;
  c.header('Content-Type', 'application/geo+json; charset=utf-8');
  c.header('Content-Disposition', contentDisposition(filename));
  c.header('Cache-Control', 'no-store');
  return c.body(JSON.stringify(geojson));
});
