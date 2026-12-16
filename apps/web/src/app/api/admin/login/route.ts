import { readBoundedText } from '@/lib/audience-server';
import { NextResponse } from 'next/server';
import {
  ADMIN_SESSION_SECONDS,
  analyticsApi,
  analyticsClientKey,
  analyticsConfigured,
  analyticsOrigin,
  getAnalyticsSession,
  isSameOrigin,
} from '@/lib/analytics-server';

export async function POST(request: Request) {
  if (!isSameOrigin(request)) return new Response(null, { status: 403 });
  const destination = new URL('/admin/analytics', analyticsOrigin(request));
  const failure = (code: string) => {
    destination.searchParams.set('error', code);
    return NextResponse.redirect(destination, 303);
  };
  if (!analyticsConfigured()) return failure('unavailable');
  if (
    request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !==
    'application/x-www-form-urlencoded'
  ) {
    return new Response(null, { status: 415 });
  }
  const raw = await readBoundedText(request, 4096);
  if (raw instanceof Response) return raw;
  const form = new URLSearchParams(raw);
  const password = form.get('password');
  if (form.get('target') === 'highlights') destination.searchParams.set('target', 'highlights');
  if (!password || password.length > 512) return failure('invalid');
  try {
    const response = await analyticsApi('login', {
      method: 'POST',
      body: JSON.stringify({ password, client: analyticsClientKey(request) }),
    });
    if (!response.ok) {
      return failure(
        response.status === 429 ? 'limited' : response.status === 401 ? 'invalid' : 'unavailable',
      );
    }
    const session = await getAnalyticsSession();
    if (!session) return failure('unavailable');
    session.authenticatedUntil = Date.now() + ADMIN_SESSION_SECONDS * 1000;
    await session.save();
    if (form.get('target') === 'highlights')
      return NextResponse.redirect(new URL('/admin/highlights', destination), 303);
    return NextResponse.redirect(destination, 303);
  } catch {
    return failure('unavailable');
  }
}
