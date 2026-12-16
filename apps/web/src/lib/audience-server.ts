import 'server-only';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { cookies } from 'next/headers';
import { ADMIN_COOKIE, analyticsConfigured } from './analytics-server';
import { DAY, type Device } from '@audience/audience-contract';

const cookie = 'portal_audience_v1';
export function response(status = 204) {
  return new Response(null, { status, headers: { 'Cache-Control': 'private, no-store' } });
}
export function collects() {
  return analyticsConfigured() && process.env.ANALYTICS_COLLECTION === 'true';
}
export async function permitted(request: Request) {
  const h = request.headers;
  const ua = h.get('user-agent') ?? '';
  return (
    collects() &&
    ua.length > 0 &&
    h.get('dnt') !== '1' &&
    h.get('sec-gpc') !== '1' &&
    ((process.env.ARCHIVE_LOCAL_PREVIEW === '1' &&
      process.env.AUDIENCE_TEST_DB === '1' &&
      /^https?:\/\/127\.0\.0\.1:\d+$/.test(process.env.ANALYTICS_SITE_ORIGIN ?? '') &&
      /audience-lab/i.test(ua)) ||
      !/bot|crawler|spider|preview|lighthouse|headless|playwright|prerender|synthetic|curl\/|wget\//i.test(
        ua,
      )) &&
    !/prefetch|prerender/i.test([h.get('purpose'), h.get('sec-purpose')].join(' ')) &&
    // Exclude even an unreadable staff session from measurements. Presence
    // never grants access. The admin routes verify the seal and expiry.
    !(await cookies()).has(ADMIN_COOKIE)
  );
}
export function classify(request: Request): Device {
  const ua = request.headers.get('user-agent') ?? '';
  return /ipad|tablet/i.test(ua) || (/android/i.test(ua) && !/mobile/i.test(ua))
    ? 'tablet'
    : /mobile|iphone|android/i.test(ua)
      ? 'mobile'
      : 'desktop';
}
function mac(text: string) {
  return createHmac('sha256', process.env.ANALYTICS_SESSION_SECRET!)
    .update('audience/v1/' + text)
    .digest('hex');
}
export async function preference(on: boolean) {
  const id = on ? randomBytes(16).toString('hex') + '.' + (Date.now() + 60 * DAY) : '';
  (await cookies()).set(cookie, on ? id + '.' + mac(id) : '', {
    path: '/api/analytics',
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge: on ? 60 * 86400 : 0,
  });
}
export async function pseudonym() {
  const value = (await cookies()).get(cookie)?.value;
  if (!value || !/^[a-f0-9]{32}\.\d{13}\.[a-f0-9]{64}$/.test(value)) return null;
  const [id, expiry, signature] = value.split('.');
  if (
    Number(expiry) <= Date.now() ||
    !timingSafeEqual(Buffer.from(mac(id + '.' + expiry)), Buffer.from(signature))
  )
    return null;
  return mac('visit/' + id);
}

// Bound both advertised and chunked input. Never log request bodies.
export async function readBoundedText(request: Request, limit: number) {
  if (Number(request.headers.get('content-length')) > limit) return response(413);
  if (!request.body) return response(400);
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0,
    raw = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        return response(413);
      }
      raw += decoder.decode(value, { stream: true });
    }
    return raw + decoder.decode();
  } catch {
    return response(400);
  } finally {
    reader.releaseLock();
  }
}

export async function readJson(request: Request, limit: number) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? ''))
    return response(415);
  const value = await readBoundedText(request, limit);
  if (value instanceof Response) return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return response(400);
  }
}
