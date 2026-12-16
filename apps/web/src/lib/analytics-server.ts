import 'server-only';
import { isIP } from 'node:net';
import { createHmac } from 'node:crypto';
import { getIronSession } from 'iron-session';
import { cookies } from 'next/headers';

export const ADMIN_SESSION_SECONDS = 8 * 60 * 60;
export const ADMIN_COOKIE = 'portal_analytics_admin';

export function analyticsConfigured() {
  return (
    (process.env.ANALYTICS_API_TOKEN?.length ?? 0) >= 32 &&
    (process.env.ANALYTICS_SESSION_SECRET?.length ?? 0) >= 32
  );
}

export async function getAnalyticsSession() {
  if (!analyticsConfigured()) return null;
  return getIronSession<{ authenticatedUntil: number }>(await cookies(), {
    password: process.env.ANALYTICS_SESSION_SECRET!,
    cookieName: ADMIN_COOKIE,
    ttl: ADMIN_SESSION_SECONDS,
    cookieOptions: {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      path: '/',
    },
  });
}

export async function isAnalyticsAdmin() {
  const session = await getAnalyticsSession();
  return typeof session?.authenticatedUntil === 'number' && session.authenticatedUntil > Date.now();
}

export function analyticsClientKey(request: Request) {
  // nginx must overwrite this header with one verified client address.
  // Don't turn a forwarded chain or arbitrary text into separate buckets.
  const forwarded = request.headers.get('x-forwarded-for')?.trim() ?? '';
  const address = isIP(forwarded) ? forwarded : 'unknown';
  return createHmac('sha256', process.env.ANALYTICS_API_TOKEN!)
    .update(`${new Date().toISOString().slice(0, 10)}:${address}`)
    .digest('hex');
}

export function analyticsOrigin(request: Request) {
  // A reverse proxy can expose HTTPS while Next.js sees an internal HTTP URL.
  // Use an explicit public origin rather than trusting forwarded host headers.
  const url = new URL(process.env.ANALYTICS_SITE_ORIGIN || request.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('ANALYTICS_SITE_ORIGIN must be an HTTP or HTTPS origin');
  }
  return url.origin;
}

export function isSameOrigin(request: Request) {
  return request.headers.get('origin') === analyticsOrigin(request);
}

export function analyticsApi(path: string, init: RequestInit = {}) {
  // A public asset endpoint may be configured independently or compiled
  // into a client bundle. Only the internal endpoint receives credentials.
  const baseUrl = process.env.ANALYTICS_API_URL || 'http://127.0.0.1:3001';
  return fetch(`${baseUrl.replace(/\/$/, '')}/analytics/${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.ANALYTICS_API_TOKEN ?? ''}`,
    },
    cache: 'no-store',
    redirect: 'error',
    signal: init.signal ?? AbortSignal.timeout(10_000),
  });
}
