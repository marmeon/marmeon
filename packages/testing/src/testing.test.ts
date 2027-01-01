import { CacheServiceProvider } from '@marmeon/cache';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { Clock, defineModule, Logger, type ApplicationDefinition } from '@marmeon/core';
import { Controller, HttpServiceProvider } from '@marmeon/http';
import { PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { DevtoolsServiceProvider } from '@marmeon/devtools';
import { defineSchedule, SchedulerServiceProvider } from '@marmeon/scheduler';
import { ServerServiceProvider } from '@marmeon/server';
import { describe, expect, it } from 'vitest';
import { createTestApp, TestResponse } from './index.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

export class Greeting {
  text(name: string) {
    return `Hello ${name}`;
  }
}

export class ShowGreetingController extends Controller {
  readonly #greeting: Greeting;
  constructor(greeting: Greeting) {
    super();
    this.#greeting = greeting;
  }

  handle() {
    return this.view('greetings/Show', { message: this.#greeting.text('Ada'), meta: { lang: 'en', count: 1 } });
  }
}

const env = { APP_KEY: generateKey() };

const definition: ApplicationDefinition = {
  root: tempDir('marmeon-testing-'),
  discover: false,
  providers: [EncryptionServiceProvider, HttpServiceProvider],
  modules: [
    defineModule({
      name: 'greetings',
      routes: openRoutes((Route) => {
        Route.get('/greeting', ShowGreetingController);
        Route.post('/version', (ctx) => Response.json({ version: ctx.request.headers.get('x-marmeon') }));
        Route.post('/echo', async (ctx) => Response.json(await ctx.request.json(), { status: 201 }));
        Route.post('/upload', async (ctx) => {
          const { avatar, tags } = await ctx.input();
          const file = avatar as File;

          return { name: file.name, size: file.size, text: await file.text(), tags };
        });
        Route.post('/prefs', async (ctx) => {
          const { theme } = await ctx.input();

          if (theme) ctx.cookies.set('theme', String(theme));
          else ctx.cookies.delete('theme');

          return null;
        });
      }),
    }),
  ],
};

async function failure(check: PromiseLike<unknown>): Promise<string> {
  try {
    await check;
  } catch (error) {
    return (error as Error).message;
  }

  throw new Error('expected the assertion to fail');
}

describe('@marmeon/testing', () => {
  it("moves the app's time: every service reading the Clock sees app.travel() and app.freeze()", async () => {
    const app = await createTestApp(definition, { env });
    const clock = app.container.make(Clock);

    expect(clock).toBe(app.clock);
    const frozen = app.freeze(new Date('2026-12-24T18:00:00Z'));

    expect(clock.now()).toBe(frozen);
    expect(app.travel({ minutes: 5 })).toBe(frozen + 300_000);
    app.travelTo(Date.UTC(2027, 0, 1));
    expect(new Date(clock.now()).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    // Every test app has its own clock.
    const other = await createTestApp(definition, { env });

    expect(Math.abs(other.container.make(Clock).now() - Date.now())).toBeLessThan(1_000);
  });

  it('chains assertions on the pending request (page loads and navigations)', async () => {
    const app = await createTestApp(definition, { env });

    await app
      .get('/greeting')
      .assertOk()
      .assertSee('Hello Ada')
      .assertPage('greetings/Show', { meta: { lang: 'en' } });
    await app
      .navigating()
      .get('/greeting')
      .assertHeader('x-marmeon', PROTOCOL_VERSION)
      .assertPage<ShowGreetingController>('greetings/Show', {
        message: 'Hello Ada',
      });
  });

  it('sends the protocol version with every request of a client helper, and the server refuses any other', async () => {
    const app = await createTestApp(definition, { env });

    for (const helper of [app.navigating(), app.acting(), app.prefetching()]) {
      await helper.post('/version').assertOk().assertExactJson({ version: PROTOCOL_VERSION });
    }

    for (const stale of ['true', '2', '']) {
      await app
        .withHeaders({ 'x-marmeon': stale })
        .post('/version')
        .assertStatus(409)
        .assertHeader('x-marmeon-reload', 'version');
    }

    await app.withHeaders({ 'x-marmeon-action': 'true' }).post('/version').assertStatus(409);
  });

  it('sends JSON and returns the awaited response', async () => {
    const app = await createTestApp(definition, { env });
    const response = await app
      .post('/echo', { json: { a: 1 } })
      .assertCreated()
      .assertExactJson({ a: 1 });

    expect(response.json()).toEqual({ a: 1 });
  });

  it('sends multipart bodies with files and repeated fields', async () => {
    const app = await createTestApp(definition, { env });

    await app
      .post('/upload', { multipart: { avatar: new File(['hello'], 'ada.txt'), 'tags[]': ['a', 'b'] } })
      .assertOk()
      .assertExactJson({ name: 'ada.txt', size: 5, text: 'hello', tags: ['a', 'b'] });
  });

  it('asserts cookies that responses set, leave alone or expire', async () => {
    const app = await createTestApp(definition, { env });

    await app
      .post('/prefs', { form: { theme: 'dark' } })
      .assertCookie('theme')
      .assertCookie('theme', 'dark')
      .assertCookieMissing('other');
    await app.withCookie('theme', 'dark').post('/prefs').assertCookieExpired('theme');

    expect(await failure(app.post('/prefs').assertCookie('theme'))).toContain(
      'Expected cookie "theme" to be set, but it is expired',
    );
    expect(await failure(app.post('/prefs', { form: { theme: 'x' } }).assertCookie('theme', 'dark'))).toContain(
      'Expected cookie "theme" = "dark", got "x"',
    );
    expect(await failure(app.post('/prefs', { form: { theme: 'x' } }).assertCookieExpired('theme'))).toContain(
      'Expected cookie "theme" to be expired',
    );
  });

  it('replaces services before boot', async () => {
    class LoudGreeting extends Greeting {
      override text(name: string) {
        return `HELLO ${name.toUpperCase()}`;
      }
    }
    const app = await createTestApp(definition, { env, override: (c) => c.instance(Greeting, new LoudGreeting()) });

    await app.navigating().get('/greeting').assertPage('greetings/Show', { message: 'HELLO ADA' });
  });

  it('explains failures with the request, status and body', async () => {
    const app = await createTestApp(definition, { env });

    expect(await failure(app.get('/nope').assertOk())).toMatch(/^Expected status 200, got 404\n {2}GET \/nope → 404\n/);
    expect(await failure(app.navigating().get('/greeting').assertPage('greetings/Index'))).toContain(
      'Expected page "greetings/Index", got "greetings/Show"',
    );
    expect(
      await failure(
        app
          .navigating()
          .get('/greeting')
          .assertPage('greetings/Show', { meta: { count: 2 } }),
      ),
    ).toContain('Props of "greetings/Show" do not match');
  });
});

// Never called: only the types matter.
export async function typeLevelTests(): Promise<void> {
  const app = await createTestApp(definition, { env });

  // @ts-expect-error — `mesage` is not a prop of the page ShowGreetingController renders.
  await app.get('/greeting').assertPage<ShowGreetingController>('greetings/Show', { mesage: 'typo' });
  // @ts-expect-error — `count` is a number.
  await app.get('/greeting').assertPage<ShowGreetingController>('greetings/Show', { meta: { count: 'one' } });
  // Without a controller, any props are accepted:
  await app.get('/greeting').assertPage('greetings/Show', { anything: true });
}

describe('closing a test app', () => {
  it('waits for terminate hooks, then shuts the app down — also via `await using`', async () => {
    const calls: string[] = [];
    const Recorder = class {
      shutdown() {
        calls.push('shutdown');
      }
    };
    const closing = { ...definition, providers: [...(definition.providers ?? []), Recorder] };

    {
      await using app = await createTestApp(closing, { env });
      await app.get('/greeting').assertOk();
    }

    expect(calls).toEqual(['shutdown']);
    const app = await createTestApp(closing, { env });

    await app.close();
    await app.close(); // shutting down twice is harmless
    expect(calls).toEqual(['shutdown', 'shutdown']);
  });
});

describe('server rendering assertions', () => {
  it('say how to turn server rendering on in tests', async () => {
    const app = await createTestApp(definition, { env });

    expect(await failure(app.get('/greeting', { headers: { accept: 'text/html' } }).assertHydrates())).toContain(
      'assertHydrates() needs server rendering in the test: createTestApp(app, { ssr: true })',
    );
  });
});

describe('the devtools in tests', () => {
  it('records a slow run that a later tick skips, with its failure', async () => {
    const running = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    class SlowTask {
      readonly #logger: Logger;
      constructor(logger: Logger) {
        this.#logger = logger;
      }

      async handle() {
        this.#logger.info('The slow task is at work');
        running.resolve();
        await release.promise;
        throw new Error('The slow task failed');
      }
    }

    const app = await createTestApp(
      {
        ...definition,
        providers: [
          ...(definition.providers ?? []),
          ServerServiceProvider,
          CacheServiceProvider,
          SchedulerServiceProvider,
          DevtoolsServiceProvider,
        ],
        modules: [
          defineModule({
            name: 'slow',
            schedule: defineSchedule((s) => void s.call(SlowTask).everyMinute().withoutOverlapping().name('slow')),
          }),
        ],
      },
      { env: { ...env, CACHE_DRIVER: 'memory' }, devtools: true },
    );
    const time = Date.parse('2026-10-05T10:00:00Z');
    const slow = app.schedule!.run(time);

    await running.promise;
    await app.schedule!.run(time + 60_000);
    release.resolve();
    await slow;
    await app.devtools.settled();

    const runs = app.devtools.entries('schedule');

    expect(runs.map((run) => [run.content.outcome, run.content.skipped])).toEqual([
      ['skipped', 'overlapping'],
      ['failed', undefined],
    ]);
    const [skipped, failed] = runs;

    expect(failed!.batch).not.toBe(skipped!.batch);
    expect(
      app.devtools
        .batch(failed!.batch)
        .flatMap((entry) =>
          entry.type === 'log' || entry.type === 'exception' ? [`${entry.type} ${entry.content.message}`] : [entry.type],
        ),
    ).toEqual(expect.arrayContaining(['log The slow task is at work', 'schedule', 'exception The slow task failed']));
  });

  it('records into memory with devtools: true — app.devtools — and never without it', async () => {
    const withDevtools = {
      ...definition,
      providers: [...(definition.providers ?? []), ServerServiceProvider, DevtoolsServiceProvider],
    };
    const app = await createTestApp(withDevtools, { env, devtools: true });

    await app.get('/greeting').assertOk();
    const request = app.devtools.assertRecorded('request', (content) => content.path === '/greeting');

    expect(request.content.page).toMatchObject({
      component: 'greetings/Show',
      props: { message: JSON.stringify('Hello Ada').length },
    });
    expect(() => app.devtools.assertRecorded('mail')).toThrow(
      /Expected the devtools to have recorded a mail\. Recorded 0 mail entries\./,
    );

    const without = await createTestApp(withDevtools, { env });

    expect(() => without.devtools).toThrow('app.devtools needs createTestApp(…, { devtools: true })');
  });

  it('says when the app does not register the devtools', async () => {
    await expect(createTestApp(definition, { env, devtools: true })).rejects.toThrow(
      /does not register @marmeon\/devtools — add it to the app so discovery finds its provider: marmeon add devtools/,
    );
  });
});

describe('assertInvalid', () => {
  const invalid = (errors: object) =>
    new TestResponse(new Response(null, { status: 422 }), JSON.stringify({ errors }), new Uint8Array(), 'POST /x');

  it('does not take a field named like an Object member for an error it was not given', () => {
    const response = invalid({ name: ['Too short.'] });

    expect(() => response.assertInvalid(['toString'])).toThrow(/Expected a validation error for "toString"/);
    expect(() => response.assertInvalid(['constructor'])).toThrow(/Expected a validation error for "constructor"/);
    expect(() => invalid({ toString: ['Bad.'] }).assertInvalid({ toString: 'Bad.' })).not.toThrow();
  });
});
