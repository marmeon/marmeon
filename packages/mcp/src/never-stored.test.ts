import type { HttpContext, Next } from '@marmeon/http';
import { describe, expect, it } from 'vitest';
import { bootMcpApp, modernRequest } from './test-helpers/app.ts';

/** A global middleware that lets the CDN keep every answer of the app, whatever its `Cache-Control` says. */
class KeptAtTheCdn {
  async handle(_ctx: HttpContext, next: Next<{}>) {
    const response = await next();
    const edited = new Response(response.body, response);

    edited.headers.set('CDN-Cache-Control', 'max-age=600');
    edited.headers.set('Surrogate-Control', 'max-age=600');

    return edited;
  }
}

/** What a cache reads. */
const caching = (response: Response) => ({
  control: response.headers.get('cache-control'),
  cdn: response.headers.get('cdn-cache-control'),
  surrogate: response.headers.get('surrogate-control'),
});

const NEVER_STORED = { control: 'no-store', cdn: null, surrogate: null };
const OFFICE = '/api/office/mcp';

describe('an MCP endpoint, in an app whose middleware sets CDN-Cache-Control and Surrogate-Control', () => {
  it('removes them from a result and from the refusal without a token', async () => {
    const { kernel, office } = await bootMcpApp({ middleware: [KeptAtTheCdn] });
    const result = await kernel.request(OFFICE, modernRequest('server/discover', {}, { token: office.plainText }).init);
    const refused = await kernel.request(OFFICE, modernRequest('server/discover').init);

    expect(result.status).toBe(200);
    expect(await result.json()).toHaveProperty('result');
    expect(caching(result)).toEqual(NEVER_STORED);
    expect([refused.status, refused.headers.get('www-authenticate')]).toEqual([401, 'Bearer']);
    expect(caching(refused)).toEqual(NEVER_STORED);
  });

  it('removes them from the answer to a GET', async () => {
    const { kernel } = await bootMcpApp({ middleware: [KeptAtTheCdn] });
    const response = await kernel.request(OFFICE);

    expect([response.status, response.headers.get('allow')]).toEqual([405, 'POST']);
    expect(caching(response)).toEqual(NEVER_STORED);
  });
});
