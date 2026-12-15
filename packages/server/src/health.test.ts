import { Router } from '@marmeon/router';
import { fileURLToPath } from 'node:url';
import { Clock, createApplication, defineModule, Logger, type HealthCheck } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { channels } from '@marmeon/core/diagnostics';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { ServerClosing } from '@marmeon/http/internal';
import { expectHeadLength } from './test-helpers/head-length.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createHttpKernel } from './kernel.ts';
import { ServerServiceProvider } from './provider.ts';

/** What the test's checks do — set per test. */
const state = { database: 'ok' as 'ok' | 'down' | 'hang', runs: 0 };

class FakeDatabaseCheck implements HealthCheck {
  static check = 'database';
  static timeout = { milliseconds: 100 };
  async handle(): Promise<string> {
    state.runs++;
    if (state.database === 'down') throw new Error('connect ECONNREFUSED 127.0.0.1:5432, password=hunter2');
    if (state.database === 'hang') await new Promise(() => {});
    await new Promise((resolve) => setTimeout(resolve, 5));

    return 'default';
  }
}
class StorageCheck implements HealthCheck {
  static check = 'storage';
  handle(): void {}
}

/** Records every log line — the health endpoints write none. */
class Recording implements Logger {
  readonly lines: string[] = [];
  debug(message: string) {
    this.lines.push(message);
  }

  info(message: string) {
    this.lines.push(message);
  }

  warn(message: string) {
    this.lines.push(message);
  }

  error(message: string) {
    this.lines.push(message);
  }

  child(): Logger {
    return this;
  }
}

async function boot({ env = {}, routes }: { env?: Record<string, string>; routes?: ReturnType<typeof openRoutes> } = {}) {
  const logger = new Recording();
  // `/up/ready` keeps a result for a second: the tests move this clock past it.
  const clock = new TestClock();

  clock.freeze();
  const application = await createApplication(
    {
      root: fileURLToPath(new URL('../../../', import.meta.url)),
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider],
      health: [FakeDatabaseCheck],
      modules: [
        defineModule({
          name: 'app',
          health: [StorageCheck],
          routes: routes ?? openRoutes((Route) => void Route.get('/hello', () => ({ hello: true }))),
        }),
      ],
    },
    {
      env: { APP_KEY: generateKey(), ...env },
      override: (container) => {
        container.instance(Logger, logger);
        container.instance(Clock, clock);
      },
    },
  );
  /** Past the second `/up/ready` keeps its last result. */
  const later = () => clock.travel({ seconds: 1 });

  return { application, logger, later };
}

describe('health endpoints', () => {
  it('/up: 200 "OK" before anything else runs — no request id, no log line, no request message, not cached', async () => {
    state.database = 'ok';
    const { application, logger } = await boot();
    const kernel = createHttpKernel(application);
    const requests: unknown[] = [];
    const off = channels.subscribe(application, 'http.request', { start: (message) => void requests.push(message) });

    try {
      const response = await kernel.request('/up');

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('OK');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.has('x-request-id')).toBe(false);
      expect(response.headers.has('set-cookie')).toBe(false);
      const head = await kernel.request('/up', { method: 'HEAD' });

      expect(head.status).toBe(200);
      expect(head.headers.get('content-length')).toBe('2');
      expect(requests).toEqual([]);
      expect(logger.lines).toEqual([]);
      // An app request beside it is logged and traced as always.
      expect((await kernel.request('/hello')).status).toBe(200);
      expect(requests).toHaveLength(1);
      expect(logger.lines).toEqual([expect.stringMatching(/^GET \/hello 200$/)]);
    } finally {
      off();
      await application.shutdown();
    }
  });

  it('/up/ready: every check — 200 {"status":"ok"}; a failing one → 503 {"status":"failing"}, while /up stays 200', async () => {
    const { application, later } = await boot();
    const kernel = createHttpKernel(application);

    try {
      state.database = 'ok';
      let response = await kernel.request('/up/ready');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'ok' });
      expect(response.headers.get('cache-control')).toBe('no-store');

      state.database = 'down';
      later();
      response = await kernel.request('/up/ready');
      expect(response.status).toBe(503);
      // Outside development: no names, no times, no errors.
      expect(await response.json()).toEqual({ status: 'failing' });
      expect((await kernel.request('/up')).status).toBe(200);

      state.database = 'hang';
      later();
      response = await kernel.request('/up/ready');
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ status: 'failing' });
    } finally {
      await application.shutdown();
    }
  });

  it('HEAD of the health endpoints carries the length of their GET: ok, failing, draining, closed, with details', async () => {
    const { application, later } = await boot();
    const kernel = createHttpKernel(application);
    const developing = await boot({ env: { NODE_ENV: 'development' } });

    try {
      state.database = 'ok';
      await expectHeadLength(kernel, '/up/ready', {}, 200);
      state.database = 'down';
      later();
      await expectHeadLength(kernel, '/up/ready', {}, 503);
      await expectHeadLength(createHttpKernel(developing.application), '/up/ready', { host: 'localhost' }, 503);
      application.container.make(ServerClosing).drain();
      await expectHeadLength(kernel, '/up/ready', {}, 503);
      application.container.make(ServerClosing).close();
      await expectHeadLength(kernel, '/up', {}, 503);
    } finally {
      await developing.application.shutdown();
      await application.shutdown();
    }
  });

  it('in development a foreign Host gets the plain answer; localhost and APP_URL keep the details', async () => {
    const { application } = await boot({ env: { NODE_ENV: 'development', APP_URL: 'https://app.example' } });
    const kernel = createHttpKernel(application);

    try {
      state.database = 'down';
      const foreign = await kernel.request('/up/ready', { headers: { host: 'evil.example' } });

      expect(foreign.status).toBe(503);
      expect(await foreign.json()).toEqual({ status: 'failing' });
      for (const host of ['localhost:3000', 'app.example']) {
        const body = (await (await kernel.request('/up/ready', { headers: { host } })).json()) as { checks?: unknown[] };

        expect(body.checks).toHaveLength(2);
      }
    } finally {
      await application.shutdown();
    }
  });

  it('in development the answer names each check with its time, note and (redacted) error', async () => {
    const { application, later } = await boot({ env: { NODE_ENV: 'development' } });
    const kernel = createHttpKernel(application);

    try {
      state.database = 'down';
      const response = await kernel.request('/up/ready');

      expect(response.status).toBe(503);
      const body = (await response.json()) as {
        status: string;
        checks: { name: string; status: string; ms: number; note?: string; error?: string }[];
      };

      expect(body.status).toBe('failing');
      expect(body.checks.map(({ name, status }) => ({ name, status }))).toEqual([
        { name: 'database', status: 'failing' },
        { name: 'storage', status: 'ok' },
      ]);
      expect(body.checks[0]!.error).toBe('connect ECONNREFUSED 127.0.0.1:5432, password=[redacted]');
      expect(body.checks[1]!.ms).toBeTypeOf('number');

      state.database = 'ok';
      later();
      const ok = (await (await kernel.request('/up/ready')).json()) as typeof body;

      expect(ok.checks[0]).toMatchObject({ name: 'database', status: 'ok', note: 'default' });
    } finally {
      await application.shutdown();
    }
  });

  it('from the stop signal on /up/ready answers 503 "draining" while /up stays 200 (SERVER_SHUTDOWN_DELAY_SECONDS); both 503 once it closes', async () => {
    state.database = 'ok';
    const { application } = await boot();
    const kernel = createHttpKernel(application);

    try {
      expect((await kernel.request('/up')).status).toBe(200);
      expect((await kernel.request('/up/ready')).status).toBe(200);
      // SIGTERM: not ready any more — the cached "ok" of a moment ago does not count — but alive and answering.
      application.container.make(ServerClosing).drain();
      const ready = await kernel.request('/up/ready');

      expect(ready.status).toBe(503);
      expect(await ready.json()).toEqual({ status: 'draining' });
      expect((await kernel.request('/up')).status).toBe(200);
      expect((await kernel.request('/hello')).status).toBe(200);
      application.container.make(ServerClosing).close();
      expect((await kernel.request('/up')).status).toBe(503);
      const closed = await kernel.request('/up/ready');

      expect(closed.status).toBe(503);
      expect(await closed.json()).toEqual({ status: 'draining' });
    } finally {
      await application.shutdown();
    }
  });

  it('probes at the same time share one run of the checks — and the result serves every probe for a second', async () => {
    state.database = 'ok';
    state.runs = 0;
    const { application, later } = await boot();
    const kernel = createHttpKernel(application);

    try {
      const answers = await Promise.all([kernel.request('/up/ready'), kernel.request('/up/ready'), kernel.request('/up/ready')]);

      expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
      expect(state.runs).toBe(1);
      // A flood of probes one after the other: one run a second, not one each.
      for (let n = 0; n < 5; n++) expect((await kernel.request('/up/ready')).status).toBe(200);
      expect(state.runs).toBe(1);
      // A failing result is kept just as long — then the next probe runs the checks again.
      later();
      state.database = 'down';
      expect((await kernel.request('/up/ready')).status).toBe(503);
      expect(state.runs).toBe(2);
      state.database = 'ok';
      expect((await kernel.request('/up/ready')).status).toBe(503);
      expect(state.runs).toBe(2);
      later();
      expect((await kernel.request('/up/ready')).status).toBe(200);
      expect(state.runs).toBe(3);
    } finally {
      await application.shutdown();
    }
  });

  it('tells the router where the health check answers, so claimedBy() never calls those paths free', async () => {
    const claimed = async (env: Record<string, string>, ...paths: string[]) => {
      const { application } = await boot({ env });

      createHttpKernel(application);
      const router = application.container.make(Router);
      const answers = paths.map((path) => router.claimedBy(path));

      await application.shutdown();

      return answers;
    };
    const health = { by: 'framework', reason: 'health' };

    expect(await claimed({}, '/up', '/up/ready', '/healthz')).toEqual([health, health, undefined]);
    expect(await claimed({ SERVER_HEALTH_PATH: '/healthz' }, '/healthz', '/healthz/ready', '/up')).toEqual([
      health,
      health,
      undefined,
    ]);
    expect(await claimed({ SERVER_HEALTH_PATH: 'off' }, '/up', '/up/ready')).toEqual([undefined, undefined]);
  });

  it('tells the router where the health check answers while the app boots, with no kernel started', async () => {
    const claimed = async (env: Record<string, string>, ...paths: string[]) => {
      const { application } = await boot({ env });

      try {
        const router = application.container.make(Router);

        return paths.map((path) => router.claimedBy(path));
      } finally {
        await application.shutdown();
      }
    };
    const health = { by: 'framework', reason: 'health' };

    expect(await claimed({}, '/up', '/up/ready', '/healthz')).toEqual([health, health, undefined]);
    expect(await claimed({ SERVER_HEALTH_PATH: '/healthz' }, '/healthz', '/healthz/ready', '/up')).toEqual([
      health,
      health,
      undefined,
    ]);
    expect(await claimed({ SERVER_HEALTH_PATH: 'off' }, '/up', '/up/ready')).toEqual([undefined, undefined]);
  });

  it('answers with the health option of the kernel instead of the configured paths, for claimedBy() as for requests', async () => {
    const health = { by: 'framework', reason: 'health' };
    const { application } = await boot();

    onTestFinished(() => application.shutdown());
    const router = application.container.make(Router);

    // Before the kernel exists the router has the configured paths.
    expect([router.claimedBy('/up'), router.claimedBy('/status')]).toEqual([health, undefined]);
    const kernel = createHttpKernel(application, { health: '/status' });

    expect(['/status', '/status/ready', '/up', '/up/ready'].map((path) => router.claimedBy(path))).toEqual([
      health,
      health,
      undefined,
      undefined,
    ]);
    expect((await kernel.request('/status')).status).toBe(200);
    expect((await kernel.request('/up')).status).toBe(404);
    const off = await boot();

    onTestFinished(() => off.application.shutdown());
    createHttpKernel(off.application, { health: false });
    expect(['/up', '/up/ready'].map((path) => off.application.container.make(Router).claimedBy(path))).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('binds no health paths when the app has no router', async () => {
    const spy = vi.spyOn(Router.prototype, 'bindHealthPaths');
    const application = await createApplication(
      { root: fileURLToPath(new URL('../../../', import.meta.url)), discover: false, providers: [ServerServiceProvider] },
      { env: { APP_KEY: generateKey() } },
    );

    onTestFinished(async () => {
      await application.shutdown();
      spy.mockRestore();
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('SERVER_HEALTH_PATH moves them (or turns them off); an app route on a health path fails the start', async () => {
    state.database = 'ok';
    const moved = await boot({ env: { SERVER_HEALTH_PATH: '/healthz' } });
    const kernel = createHttpKernel(moved.application);

    expect((await kernel.request('/healthz')).status).toBe(200);
    expect((await kernel.request('/healthz/ready')).status).toBe(200);
    expect((await kernel.request('/up')).status).toBe(404);
    await moved.application.shutdown();

    const ownUp = openRoutes((Route) => void Route.get('/up', () => ({ mine: true })).name('status'));
    const off = await boot({ env: { SERVER_HEALTH_PATH: 'off' }, routes: ownUp });

    expect(await (await createHttpKernel(off.application).request('/up')).json()).toEqual({ mine: true });
    await off.application.shutdown();

    const clash = await boot({ routes: ownUp });

    expect(() => createHttpKernel(clash.application)).toThrow(
      'The route "status" (GET /up) is where the health check answers — it would never be reached. Give the route another path, or move the health check: SERVER_HEALTH_PATH=/healthz (or SERVER_HEALTH_PATH=off).',
    );
    await clash.application.shutdown();

    await expect(boot({ env: { SERVER_HEALTH_PATH: 'up/' } })).rejects.toThrow(
      'Expected a path like /up or /healthz (no trailing slash), or off',
    );
  });
});
