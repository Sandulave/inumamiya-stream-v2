// Older tabs have no consent signal. Acknowledge and discard their requests.
export function POST() {
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}
