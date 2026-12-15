import { Limit, RateLimiter } from '@marmeon/cache';
import { describe, expect, it } from 'vitest';
import { AppServer, bootMcpApp, modernRequest, OfficeServer } from './test-helpers/app.ts';

const OFFICE = '/api/office/mcp';
const APP = '/api/app/mcp';

async function started() {
  const booted = await bootMcpApp();
  const send = (path: string, token?: string) =>
    booted.kernel.request(path, modernRequest('server/discover', {}, token === undefined ? {} : { token }).init);

  return { ...booted, send };
}

describe('the default limit of an MCP endpoint', () => {
  it('lets 120 requests of a token through in a minute and answers the 121st with 429, Retry-After and no-store', async () => {
    const { send, office } = await started();
    const statuses: number[] = [];

    for (let i = 0; i < 120; i++) statuses.push((await send(OFFICE, office.plainText)).status);
    const refused = await send(OFFICE, office.plainText);

    expect(new Set(statuses)).toEqual(new Set([200]));
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(refused.headers.get('cache-control')).toBe('no-store');
  });

  it('counts a token apart from another token of the guard', async () => {
    const { send, office, officeTokens, clock } = await started();
    const other = await officeTokens.create(1, 'other', { abilities: ['*'], expiresIn: null });

    for (let i = 0; i < 120; i++) await send(OFFICE, office.plainText);
    expect((await send(OFFICE, office.plainText)).status, 'the first token is spent').toBe(429);
    expect((await send(OFFICE, other.plainText)).status, 'another token of the guard').toBe(200);
    clock.travel({ minutes: 2 });
    expect((await send(OFFICE, office.plainText)).status, 'the window passes').toBe(200);
  });

  it('is replaced by the limiter the app defines under the name of the server, even after the routes were built', async () => {
    const { send, office, app, application } = await started();
    const limiter = application.container.make(RateLimiter);

    expect(OfficeServer.limiter).toBe('mcp.office');
    limiter.for(OfficeServer.limiter, (ctx) => Limit.perMinute(2).by(OfficeServer.tokenKey(ctx)));
    const statuses: number[] = [];

    for (let i = 0; i < 3; i++) statuses.push((await send(OFFICE, office.plainText)).status);

    expect(statuses).toEqual([200, 200, 429]);
    expect((await send(APP, app.plainText)).status, 'the other server keeps its default').toBe(200);
    expect(AppServer.limiter).toBe('mcp.app');
  });

  it('counts a request the token check refused against no token', async () => {
    const { send, office } = await started();

    for (let i = 0; i < 130; i++) expect((await send(OFFICE, i % 2 ? undefined : 'not-a-token')).status).toBe(401);
    const statuses: number[] = [];

    for (let i = 0; i < 121; i++) statuses.push((await send(OFFICE, office.plainText)).status);

    expect(statuses.filter((status) => status === 200)).toHaveLength(120);
    expect(statuses.at(-1)).toBe(429);
  });
});
