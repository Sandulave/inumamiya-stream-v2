const API = process.env.ARCHIVE_API_URL ?? process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';
export async function GET(_: Request, { params }: { params: Promise<{ vodId: string }> }) {
  const { vodId } = await params;
  if (!/^\d{1,20}$/.test(vodId)) return new Response(null, { status: 400 });
  try {
    const result = await fetch(API + '/highlights/vods/' + vodId + '/status', {
      cache: 'no-store',
      signal: AbortSignal.timeout(3500),
    });
    if (result.ok) {
      const { state, advanced, availability, revision } = (await result.json()) as {
        state?: string;
        advanced?: string;
        availability?: string;
        revision?: string;
      };
      return Response.json(
        { state, advanced, availability, revision },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }
  } catch {
    // A temporary status failure must not interrupt playback.
  }
  return new Response(null, { status: 503 });
}
