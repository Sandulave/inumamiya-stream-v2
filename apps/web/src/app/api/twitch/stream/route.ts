import { getStreamStatus } from '@/lib/stream-status';

export async function GET() {
  const status = await getStreamStatus();
  return Response.json(status, {
    status: status ? 200 : 503,
    headers: { 'Cache-Control': 'no-store' },
  });
}
