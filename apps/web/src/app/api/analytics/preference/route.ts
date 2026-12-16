import { isSameOrigin } from '@/lib/analytics-server';
import { readJson, preference, permitted, response } from '@/lib/audience-server';
export async function POST(request: Request) {
  try {
    if (!isSameOrigin(request)) return response(403);
    const value = await readJson(request, 32);
    if (value instanceof Response) return value;
    if (value !== true && value !== false) return response(400);
    if (value && !(await permitted(request))) return response(403);
    await preference(value);
    return response();
  } catch {
    return response(503);
  }
}
