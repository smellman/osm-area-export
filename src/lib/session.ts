import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { sign, verify } from 'hono/jwt';
import type { AppEnv, SessionUser } from '../types';

const COOKIE_NAME = 'session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
const ALG = 'HS256';

function secret(c: Context<AppEnv>): string {
  const value = c.env.SESSION_SECRET;
  if (!value || value.length < 32) {
    throw new Error('SESSION_SECRET must be set to a random string of at least 32 characters');
  }
  return value;
}

function isSecure(c: Context<AppEnv>): boolean {
  return new URL(c.req.url).protocol === 'https:';
}

export async function startSession(c: Context<AppEnv>, user: SessionUser): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const token = await sign(
    { sub: String(user.id), name: user.displayName, iat: now, exp: now + SESSION_TTL_SECONDS },
    secret(c),
    ALG,
  );
  setCookie(c, COOKIE_NAME, token, {
    httpOnly: true,
    secure: isSecure(c),
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });
}

export function endSession(c: Context<AppEnv>): void {
  deleteCookie(c, COOKIE_NAME, { path: '/', secure: isSecure(c) });
}

export async function readSession(c: Context<AppEnv>): Promise<SessionUser | null> {
  const token = getCookie(c, COOKIE_NAME);
  if (!token) return null;
  try {
    const payload = await verify(token, secret(c), ALG);
    const id = Number(payload.sub);
    if (!Number.isSafeInteger(id) || typeof payload.name !== 'string') return null;
    return { id, displayName: payload.name };
  } catch {
    // Expired or tampered cookie: treat as signed out.
    return null;
  }
}

export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = await readSession(c);
  if (!user) return c.json({ error: 'sign in required' }, 401);
  c.set('user', user);
  await next();
};
