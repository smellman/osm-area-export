import { Hono } from 'hono';
import { csrf } from 'hono/csrf';
import { html } from 'hono/html';
import { secureHeaders } from 'hono/secure-headers';
import { api } from './routes/api';
import { auth } from './routes/auth';
import { readSession } from './lib/session';
import { Page } from './views/page';
import type { AppEnv } from './types';

const app = new Hono<AppEnv>();

app.use('*', secureHeaders());
// Rejects cross-site form posts (e.g. a forged logout or JSON-as-text/plain submit).
app.use('*', csrf());

app.route('/auth', auth);
app.route('/api', api);

app.get('/', async (c) => {
  const user = await readSession(c);
  return c.html(html`<!DOCTYPE html>${(<Page user={user} mapStyleUrl={c.env.MAP_STYLE_URL} />)}`);
});

export default app;
