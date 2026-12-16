import { analyticsApi, analyticsClientKey, isSameOrigin } from '@/lib/analytics-server';
import { classify, permitted, pseudonym, readJson, response } from '@/lib/audience-server';
import { validBatch, MAX_BODY, type Envelope } from '@audience/audience-contract';

export async function POST(request: Request) {
  try {
    if (!isSameOrigin(request)) return response(403);
    if (!(await permitted(request))) return response();
    const visitor = await pseudonym();
    if (!visitor) return response(403);
    const batch = await readJson(request, MAX_BODY);
    if (batch instanceof Response) return batch;
    if (!validBatch(batch)) return response(400);
    const envelope: Envelope = {
      batch,
      visitor,
      device: classify(request),
      client: analyticsClientKey(request),
    };
    const result = await analyticsApi('events', {
      method: 'POST',
      body: JSON.stringify(envelope),
      signal: AbortSignal.timeout(3000),
    });
    if (result.ok) return response();
    return response([400, 429].includes(result.status) ? result.status : 503);
  } catch {
    return response(503);
  }
}
