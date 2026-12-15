import { expect } from 'vitest';

/** HEAD must carry the length of what GET sends. */
export async function expectHeadLength(
  app: { request(path: string, init?: RequestInit): Promise<Response> },
  path: string,
  headers: Record<string, string> = {},
  status?: number,
) {
  const get = await app.request(path, { headers });
  const head = await app.request(path, { method: 'HEAD', headers });
  const bytes = (await get.arrayBuffer()).byteLength;

  expect(bytes, path).toBeGreaterThan(0);
  expect(head.status, path).toBe(get.status);
  if (status !== undefined) expect(get.status, path).toBe(status);
  expect(head.headers.get('content-length'), `${path} ${JSON.stringify(headers)}`).toBe(String(bytes));
}
