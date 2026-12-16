import { analyticsApi, isAnalyticsAdmin, isSameOrigin } from '@/lib/analytics-server';

const headers = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Type': 'application/json; charset=utf-8',
};

function failed(status: number) {
  return new Response(null, { status, headers });
}
async function relay(path: string, body?: string, filename?: string) {
  try {
    const result = await analyticsApi('highlights/' + path, body ? { method: 'POST', body } : {});
    if (!result.ok) return failed([400, 404, 409, 429].includes(result.status) ? result.status : 503);
    if (!result.headers.get('content-type')?.includes('application/json')) return failed(503);
    return new Response(result.body, {
      headers: filename
        ? { ...headers, 'Content-Disposition': 'attachment; filename="' + filename + '"' }
        : headers,
    });
  } catch {
    return failed(503);
  }
}

export async function GET(request: Request) {
  if (!(await isAnalyticsAdmin())) return failed(401);
  const params = new URL(request.url).searchParams;
  const view = params.get('view');
  const id = params.get('vodId');
  if (view === 'overview') return relay('overview');
  if (!id || !/^\d{1,20}$/.test(id)) return failed(400);
  if (view === 'detail') return relay('detail?vodId=' + id);
  if (view === 'labels') return relay('labels?vodId=' + id, undefined, id + '-reviews.json');
  return failed(400);
}
export async function POST(request: Request) {
  if (!isSameOrigin(request)) return failed(403);
  if (!(await isAnalyticsAdmin())) return failed(401);
  if (request.headers.get('content-type')?.split(';')[0].toLowerCase() !== 'application/json')
    return failed(415);
  if (Number(request.headers.get('content-length')) > 8192 || !request.body) return failed(413);
  const reader = request.body.getReader();
  try {
    const chunks = [];
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 8192) {
        await reader.cancel();
        return failed(413);
      }
      chunks.push(value);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return failed(400);
    return relay('command', JSON.stringify(body));
  } catch {
    return failed(400);
  } finally {
    reader.releaseLock();
  }
}
