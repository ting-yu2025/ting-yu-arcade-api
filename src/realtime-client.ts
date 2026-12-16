export async function realtimeJson(path: string, options: RequestInit = {}) {
  const base = process.env.REALTIME_BASE_URL || 'http://localhost:3001';
  const secret = process.env.SERVICE_SECRET;
  if (!secret || secret.length < 32) throw new Error('SERVICE_SECRET is required');
  const headers = new Headers(options.headers);
  headers.set('x-service-secret', secret);
  if (options.body) headers.set('content-type', 'application/json');
  const response = await fetch(`${base.replace(/\/$/, '')}${path}`, {
    ...options, headers, signal: AbortSignal.timeout(30_000)
  });
  const body: unknown = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

export function relayResponse(result: { status: number; body: unknown }): Response {
  return new Response(JSON.stringify(result.body), {
    status: result.status, headers: { 'content-type': 'application/json' }
  });
}
