import { tempDir } from '../../../scripts/test/temp-dir.js';
import { defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { ClearClientHistory, ClientHistory, Controller, HttpServiceProvider, json, RedirectResult } from '@marmeon/http';
import { FLASH_BODY_HEADER } from '@marmeon/http/protocol';
import { SessionServiceProvider } from '@marmeon/session';
import { describe, expect, it } from 'vitest';
import { createTestApp } from './index.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

const lines = 'x'.repeat(16 * 1024);

class LeaveController extends Controller {
  readonly #history: ClientHistory;

  constructor(history: ClientHistory) {
    super();
    this.#history = history;
  }

  handle() {
    this.#history.clear();

    return this.redirect('/login').flash('bulk', { lines });
  }
}
const routes = openRoutes((Route) => {
  Route.middleware(ClearClientHistory).post('/leave', LeaveController);
  Route.get('/bulk', () => json({ done: 50 }).flash('bulk', { lines }));
  Route.post('/echo', (ctx) => json({ marker: ctx.request.headers.get(FLASH_BODY_HEADER) }));
  Route.post('/go', () => new RedirectResult('/done').flash('bulk', { lines }));
  Route.post('/made', () => json({ id: 5 }, { status: 201 }).flash('bulk', { lines }));
  Route.post('/forged', () => json({ a: 1 }, { headers: { [FLASH_BODY_HEADER]: 'true' } }));
});

describe('an action answered with its flash messages in the body, through acting()', async () => {
  const app = await createTestApp(
    {
      root: tempDir('marmeon-testing-'),
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider],
      modules: [defineModule({ name: 'flash-body', routes })],
    },
    { env: { APP_KEY: generateKey(), SESSION_DRIVER: 'memory' } },
  );

  it('sends the marker', async () => {
    expect((await app.acting().post('/echo').assertOk()).json()).toEqual({ marker: 'true' });
    expect((await app.post('/echo').assertOk()).json()).toEqual({ marker: null });
  });

  it('shows a redirect and its flash as the client reads them', async () => {
    const response = await app.withSession({}).acting().post('/go');

    response.assertActionRedirect('/done').assertFlash('bulk', { lines }).assertHeader(FLASH_BODY_HEADER, 'true');
    expect(response.flash()).toHaveLength(1);
  });

  it('shows the controller status and data of a JSON answer', async () => {
    const response = await app.acting().post('/made');

    expect(response.status).toBe(201);
    expect(response.json()).toEqual({ id: 5 });
    // The length of the envelope is not what the client reads.
    expect(response.headers.has('content-length')).toBe(false);
    response.assertStatus(201).assertFlash('bulk', { lines }).assertHeader(FLASH_BODY_HEADER, 'true');
  });

  it('leaves a sign-out as a 409 to the redirect, whatever the size of its messages, without them', async () => {
    const response = await app.withSession({}).acting().post('/leave').assertStatus(409);

    response.assertHeader('x-marmeon-location', '/login');
    expect(response.headers.has(FLASH_BODY_HEADER)).toBe(false);
    expect(response.headers.has('x-marmeon-flash')).toBe(false);
  });

  it('answers a HEAD of a GET action with its status and headers, the body being none', async () => {
    const response = await app.acting().request('HEAD', '/bulk');

    expect(response.status).toBe(200);
    expect(response.body).toBe('');
    response.assertHeader(FLASH_BODY_HEADER, 'true');
  });

  it('throws, naming the request, when an answer sets the marker on a body that is no envelope', async () => {
    await expect(app.acting().post('/forged')).rejects.toThrow(/POST \/forged.*no \{ status, flash \} envelope/);
  });
});
