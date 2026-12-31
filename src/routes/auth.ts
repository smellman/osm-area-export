import { Hono } from 'hono';
import { openstreetmapAuth } from '@hono/oauth-providers/openstreetmap';
import { endSession, startSession } from '../lib/session';
import { upsertUser } from '../lib/repository';
import type { AppEnv } from '../types';

export const auth = new Hono<AppEnv>();

// openstreetmap.org accepts a plain-http redirect URI only for 127.0.0.1 or [::1], not
// "localhost". The OAuth state cookie is per host, so the flow has to start on the same
// host as the registered redirect URI: send local "localhost" visits to 127.0.0.1 first.
auth.use('/osm', async (c, next) => {
  const url = new URL(c.req.url);
  if (url.hostname === 'localhost') {
    url.hostname = '127.0.0.1';
    return c.redirect(url.toString());
  }
  await next();
});

// The OAuth middleware redirects to openstreetmap.org, and on the way back
// (?code=...) exchanges the code and fetches the user's details.
// Credentials come from OPENSTREETMAP_ID / OPENSTREETMAP_SECRET.
auth.get('/osm', openstreetmapAuth({ scope: ['read_prefs'] }), async (c) => {
  const osmUser = c.get('user-openstreetmap');
  if (osmUser?.id === undefined || osmUser.display_name === undefined) {
    return c.text('Could not read your OpenStreetMap account', 502);
  }
  const user = { id: osmUser.id, displayName: osmUser.display_name };
  await upsertUser(c.env.DB, user);
  await startSession(c, user);
  // We only need the identity, not ongoing API access, so the OSM token is not stored.
  return c.redirect('/');
});

auth.post('/logout', (c) => {
  endSession(c);
  return c.redirect('/', 303);
});
