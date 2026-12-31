import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { createExportSchema } from '../lib/export-params';
import { createExport, deleteExport, listExports, markDownloaded } from '../lib/repository';
import { requireUser } from '../lib/session';
import type { AppEnv } from '../types';

// Overpass and Nominatim are queried from the browser, not from here: overpass-api.de
// refuses connections from Cloudflare Workers' shared egress IPs. This API only
// stores each user's export parameters.

const idParam = z.object({ id: z.uuid() });

export const api = new Hono<AppEnv>();

api.onError((err, c) => {
  console.error(err);
  return c.json({ error: 'internal error' }, 500);
});

api.use('*', requireUser);

api.get('/me', (c) => c.json(c.get('user')));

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

/** Records that the browser built and saved this export's GeoJSON. */
api.post('/exports/:id/downloaded', zValidator('param', idParam), async (c) => {
  const updated = await markDownloaded(c.env.DB, c.get('user').id, c.req.valid('param').id);
  return updated ? c.body(null, 204) : c.json({ error: 'not found' }, 404);
});
