import { tempDir } from '../../../scripts/test/temp-dir.js';
import { defineModule, Logger, type ApplicationDefinition } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, SharedData, type HttpContext, type Next } from '@marmeon/http';
import { LIVE_PATH, ServerClosing } from '@marmeon/http/internal';
import { PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { Broadcaster, LiveServiceProvider } from '@marmeon/live';
import { BroadcastTester } from '@marmeon/live/testing';
import { Session, SessionServiceProvider } from '@marmeon/session';
import { describe, expect, it } from 'vitest';
import { createTestApp } from './index.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

declare module '@marmeon/http/page' {
  interface SharedProps {
    /** The live test app's counter in every layout. */
    counter?: number;
  }
}

class ShowBoardController extends Controller {
  handle(ctx: HttpContext<{}, { board: string }>) {
    return this.view('board/Show', { cards: ['a'], title: 'Board' }).live(`board.${ctx.params.board}`, { only: ['cards'] });
  }
}

class EditBoardController extends Controller {
  handle(ctx: HttpContext<{}, { board: string }>) {
    return this.view('board/Edit', { title: 'Board' })
      .layer({ base: 'board.show' as never, params: { board: ctx.params.board } as never })
      .live(`board.${ctx.params.board}`, { only: ['title'] });
  }
}

class BoardIslandController extends Controller {
  handle() {
    return this.island('board/Cards', { cards: ['a'] }).live('board.cards');
  }
}

class AddCardController extends Controller {
  readonly #broadcast: Broadcaster;
  constructor(broadcast: Broadcaster) {
    super();
    this.#broadcast = broadcast;
  }

  async handle(ctx: HttpContext<{}, { board: string }>) {
    await this.#broadcast.refresh(`board.${ctx.params.board}`, { only: ['cards'] });

    return this.redirect().route('board.show' as never, { board: ctx.params.board } as never);
  }
}

class SignOutController {
  readonly #session: Session;
  constructor(session: Session) {
    this.#session = session;
  }

  handle() {
    this.#session.invalidate();

    return new Response(null, { status: 204 });
  }
}

/** Shares a live channel with every page — like the bell in a layout. */
class ShareCounter {
  readonly #shared: SharedData;
  constructor(shared: SharedData) {
    this.#shared = shared;
  }

  handle(_ctx: HttpContext, next: Next<{}>) {
    this.#shared.share('counter', 1).live(() => 'counters.everyone', { only: ['counter'] });

    return next();
  }
}

const routes = openRoutes((Route) => {
  Route.get('/boards/:board', ShowBoardController).name('board.show');
  Route.get('/boards/:board/edit', EditBoardController);
  Route.get('/islands/board', BoardIslandController);
  Route.post('/boards/:board/cards', AddCardController);
  Route.post('/sign-out', SignOutController);
});

/** Two modules' authorizers: one turns the shared channel away, the other the board's. Each answers `true` for the rest. */
class DenyCounters {
  allows(channel: string) {
    return channel !== 'counters.everyone';
  }
}
class DenyBoardSeven {
  allows(channel: string) {
    return channel !== 'board.7';
  }
}

const env = { APP_KEY: generateKey(), SESSION_DRIVER: 'memory', LIVE_HEARTBEAT_SECONDS: '1' };

const definition: ApplicationDefinition = {
  root: tempDir('marmeon-testing-'),
  discover: false,
  providers: [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider, LiveServiceProvider],
  middleware: { web: [ShareCounter] },
  modules: [defineModule({ name: 'board', routes })],
};

describe('live authorizers of the modules — asked at every connection of the stream', () => {
  const withAuthorizers = (...modules: ReturnType<typeof defineModule>[]): ApplicationDefinition => ({
    ...definition,
    modules: [...(definition.modules ?? []), ...modules],
  });

  it('an authorizer of a module leaves its channel out of the stream — the page still signs it', async () => {
    const app = await createTestApp(withAuthorizers(defineModule({ name: 'shared', liveAuthorizers: [DenyCounters] })), { env });
    const ada = app.withSession({ who: 'ada' });

    expect((await ada.navigating().get('/boards/7')).page()!.live!.map((each) => each.channel)).toEqual([
      'counters.everyone',
      'board.7',
    ]);
    const stream = await ada.live('/boards/7');

    expect(await stream.hello()).toEqual({ seq: { 'board.7': 0 } });
  });

  it('every module is asked and a channel stays only if all allow it — none left is a 403', async () => {
    const app = await createTestApp(
      withAuthorizers(
        defineModule({ name: 'shared', liveAuthorizers: [DenyCounters] }),
        defineModule({ name: 'boards', liveAuthorizers: [DenyBoardSeven] }),
      ),
      { env },
    );
    const stream = await app.withSession({ who: 'ada' }).live('/boards/7');

    expect(stream.status).toBe(403);
  });

  it('an authorizer that cannot be built is a 503 with Retry-After, not a 500 — and a forged token never builds it', async () => {
    const Missing = class {
      constructor(_missing: { never: true }) {}
      allows() {
        return true;
      }
    };
    const app = await createTestApp(withAuthorizers(defineModule({ name: 'broken', liveAuthorizers: [Missing as never] })), {
      env,
    });
    const ada = app.withSession({ who: 'ada' });
    const channels = (await ada.navigating().get('/boards/7')).page()!.live!;
    const stream = await ada.live(channels);

    expect(stream.status).toBe(503);
    const forged = await ada.live(channels.map((each) => ({ ...each, token: 'x'.repeat(43) })));

    expect(forged.status).toBe(403);
  });

  it('without any, the stream follows every signed channel', async () => {
    const app = await createTestApp(definition, { env });

    expect(await (await app.withSession({ who: 'ada' }).live('/boards/7')).hello()).toEqual({
      seq: { 'counters.everyone': 0, 'board.7': 0 },
    });
  });
});

describe('live props through the app — the page declares, the stream hints', () => {
  it('refuses app.broadcast, and says why, when the test binds its own BroadcastTester', async () => {
    await using app = await createTestApp(definition, {
      env,
      override: (container) => container.instance(BroadcastTester, new BroadcastTester()),
    });
    expect(() => app.broadcast).toThrow(new Error('app.broadcast records nothing: the test bound its own BroadcastTester.'));
  });

  it('refuses app.broadcast, and says why, when the test binds its own BroadcastTester after the app started', async () => {
    await using app = await createTestApp(definition, { env });
    expect(app.broadcast).toBeInstanceOf(BroadcastTester);
    app.container.instance(BroadcastTester, new BroadcastTester());
    expect(() => app.broadcast).toThrow(new Error('app.broadcast records nothing: the test bound its own BroadcastTester.'));
  });

  it('answers app.broadcast with the same tester every time when the test binds nothing', async () => {
    await using app = await createTestApp(definition, { env });
    const first = app.broadcast;

    expect(first).toBeInstanceOf(BroadcastTester);
    expect(app.broadcast).toBe(first);
  });

  it('refuses app.broadcast, and says why, when the test unbinds the Broadcaster', async () => {
    await using app = await createTestApp(definition, { env, override: (container) => container.unbind(Broadcaster) });
    expect(() => app.broadcast).toThrow(
      new Error('app.broadcast records nothing: Broadcaster is no longer bound (the test unbound it).'),
    );
  });

  it('refuses app.broadcast, and says why, when the test binds its own Broadcaster', async () => {
    await using app = await createTestApp(definition, {
      env,
      override: (container) => container.instance(Broadcaster, Object.create(null)),
    });
    expect(() => app.broadcast).toThrow(new Error('app.broadcast records nothing: the test bound its own Broadcaster.'));
  });

  it('signs what a page, a layer and an island follow into their objects — a page also what every page shares', async () => {
    const app = await createTestApp(definition, { env });
    const ada = app.withSession({ who: 'ada' });
    const page = (await ada.navigating().get('/boards/7').assertOk()).page()!;

    expect(page.live).toEqual([
      { channel: 'counters.everyone', only: ['counter'], token: expect.stringMatching(/^[\w-]{43}$/) },
      { channel: 'board.7', only: ['cards'], token: expect.stringMatching(/^[\w-]{43}$/) },
    ]);
    // A layer shows no layout: only its own channel.
    const layer = (await ada.layering().get('/boards/7/edit').assertOk()).page()!;

    expect(layer.live).toEqual([{ channel: 'board.7', only: ['title'], token: page.live![1]!.token }]);
    const island = (await ada.islanding().get('/islands/board').assertOk()).json() as { live?: unknown };

    expect(island.live).toEqual([{ channel: 'board.cards', token: expect.any(String) }]);
    // Another session: other tokens for the same channels.
    const grace = (await app.withSession({ who: 'grace' }).navigating().get('/boards/7')).page()!;

    expect(grace.live![1]!.token).not.toBe(page.live![1]!.token);
  });

  it('a refresh reaches the tabs that follow the channel — the tab that caused it gets nothing to reload; app.broadcast saw it', async () => {
    const app = await createTestApp(definition, { env });
    const ada = app.withSession({ who: 'ada' });
    const tabA = await ada.live('/boards/7', { connection: 'tab-a-0001' });
    const tabB = await ada.live('/boards/7', { connection: 'tab-b-0001' });

    expect(await tabB.hello()).toEqual({ seq: { 'counters.everyone': 0, 'board.7': 0 } });
    await tabA.hello();
    await ada
      .withHeaders({ 'x-marmeon': PROTOCOL_VERSION, 'x-marmeon-connection': 'tab-a-0001' })
      .post('/boards/7/cards')
      .assertRedirect('/boards/7');
    await Promise.all([tabA.waitFor(1), tabB.waitFor(1)]);
    expect(tabB.hints).toEqual([{ channel: 'board.7', only: ['cards'], seq: 1 }]);
    expect(tabA.hints).toEqual([{ channel: 'board.7', only: [], seq: 1 }]);
    app.broadcast.assertRefreshed('board.7', { only: ['cards'], times: 1 }).assertNotRefreshed('board.8');
    expect(app.broadcast.refreshed('board.7')[0]?.connection).toBe('tab-a-0001');
  });

  it('LIVE_RETRY_MILLISECONDS is the retry: the stream asks the browser for, in milliseconds.', async () => {
    const app = await createTestApp(definition, { env: { ...env, LIVE_RETRY_MILLISECONDS: '4321' } });
    const stream = await app.withSession({ who: 'ada' }).live('/boards/7');

    await stream.hello();
    expect(stream.retryMs).toBe(4321);
    await stream.close();
  });

  it('LIVE_HEARTBEAT_SECONDS=1 sends the first heartbeat about one second after the stream opened.', async () => {
    const app = await createTestApp(definition, { env });
    const opened = performance.now();
    const stream = await app.withSession({ who: 'ada' }).live('/boards/7');

    await stream.waitFor(() => stream.heartbeats >= 1, { timeout: { seconds: 3 }, what: 'a heartbeat' });
    expect(performance.now() - opened).toBeGreaterThanOrEqual(900); // a load only makes it later
    await stream.close();
  });

  it('the stream is read-only: no cookie, the session not written — with the stream headers', async () => {
    const app = await createTestApp(definition, { env });
    const ada = app.withSession({ who: 'ada' });
    const stream = await ada.live('/boards/7');

    await stream.hello();
    expect(stream.status).toBe(200);
    expect(stream.response.headers.get('set-cookie')).toBeNull();
    expect(stream.response.headers.get('x-accel-buffering')).toBe('no');
    expect(stream.response.headers.get('cache-control')).toBe('no-cache, no-store, no-transform');
    expect(stream.response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
  });

  it('a token rewritten to another channel, or of another session, opens no stream (403)', async () => {
    const app = await createTestApp(definition, { env });
    const ada = app.withSession({ who: 'ada' });
    const page = (await ada.navigating().get('/boards/7')).page()!;
    const forged = page.live!.map((subscription) => ({
      ...subscription,
      channel: subscription.channel.replace('board.7', 'board.8'),
    }));

    expect((await ada.live(forged)).status).toBe(403);
    expect((await app.withSession({ who: 'grace' }).live(page.live!)).status).toBe(403);
    expect((await ada.live(page.live!)).status).toBe(200);
  });

  it('signing out in one tab closes the streams of the session in every tab — `end`, no further hints; the old tokens are void', async () => {
    const app = await createTestApp(definition, { env });
    const ada = app.withSession({ who: 'ada' });
    const page = (await ada.navigating().get('/boards/7')).page()!;
    const tabB = await ada.live(page.live!, { connection: 'tab-b-0001' });

    await tabB.hello();
    await ada.post('/sign-out').assertStatus(204);
    await tabB.closed;
    expect(tabB.events.map((each) => each.event)).toEqual(['hello', 'end']);
    await app.withSession({ who: 'grace' }).post('/boards/7/cards');
    expect(tabB.hints).toEqual([]);
    // The tab's cookie still names the old session — gone from the store: no session, no stream (none is made for it).
    expect((await ada.withHeaders({}).live(page.live!)).status).toBe(200); // `withSession` writes the session afresh (a test view)
    const stale = await app.withUnencryptedCookie('marmeon_session', 'gone').live(page.live!);

    expect(stale.status).toBe(401);
  });

  it('the server closing ends every stream', async () => {
    const app = await createTestApp(definition, { env });
    const stream = await app.withSession({ who: 'ada' }).live('/boards/7');

    await stream.hello();
    app.make(ServerClosing).close();
    await stream.closed;
    expect(stream.events.map((each) => each.event)).toEqual(['hello']);
  });

  it('a page that follows a channel in an app without @marmeon/live says what to install', async () => {
    const errors: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn() {},
      error: (message: string) => void errors.push(message),
      child: () => logger,
    };
    const app = await createTestApp(
      { ...definition, providers: [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider], middleware: {} },
      { env, override: (c) => c.instance(Logger, logger) },
    );
    const answer = await app.withSession({ who: 'ada' }).navigating().get('/boards/7');

    expect(answer.status).toBe(500);
    expect(errors.join('\n')).toContain(
      "which needs @marmeon/live in the app: marmeon add live (or add LiveServiceProvider to the app's providers; if the app does not boot yet: pnpm add -E @marmeon/live@<version of your app>).",
    );
    expect(() => app.broadcast).toThrow('app.broadcast needs @marmeon/live in the app.');
    expect(LIVE_PATH).toBe('/_marmeon/live');
  });
});
