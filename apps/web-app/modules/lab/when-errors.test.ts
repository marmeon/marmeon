// A .when() condition that throws over valid fields fails a request, a job and a start.
import { ConfigError, createApplication, defineConfig, defineModule, Logger, resolveConfig } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, defineRequest, defineRoutes, everyone, HttpServiceProvider, type ContextOf } from '@marmeon/http';
import { Queue, QueueConnections } from '@marmeon/queue';
import { createHttpKernel } from '@marmeon/server';
import { createTestApp } from '@marmeon/testing';
import { rules as r } from '@marmeon/validation';
import { beforeAll, describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { WARM_UP_TIMEOUT, warmUp } from '../auth/warm-up.ts';

beforeAll(warmUp, WARM_UP_TIMEOUT);

const SECRET = 'condition-secret-518';

/** Set: the condition of the job's schema throws, with the value in its text. */
let failing = false;

class LinkJob {
  static readonly job = 'test.when-throws';
  static readonly encrypted = true;
  static readonly schema = r.object({ link: r.string() }).when(
    (data) => {
      if (failing) throw new TypeError(`cannot read ${data.link}`);

      return false;
    },
    { reason: r.string() },
  );

  handle(): void {}
}

const linked = r.object({ link: r.string() }).when((data) => new URL(data.link).hostname !== 'localhost', {
  reason: r.string().required(),
});

const SaveLinkRequest = defineRequest({ schema: linked });

class SaveLinkController extends Controller {
  static readonly request = SaveLinkRequest;
  handle(ctx: ContextOf<typeof SaveLinkRequest>) {
    return { link: ctx.body.link };
  }
}

describe('a .when() condition that throws over valid fields', () => {
  it('answers 500 over HTTP in production, and the response does not carry the error’s text', async () => {
    const logged: string[] = [];
    const capture: Logger = {
      debug() {},
      info() {},
      warn() {},
      error: (message, context) => void logged.push(`${message} ${String(context?.['error'])}`),
      child: () => capture,
    };
    const routes = defineRoutes((Route) => Route.authorize(everyone).post('/links', SaveLinkController));
    const app = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [EncryptionServiceProvider, HttpServiceProvider],
        modules: [defineModule({ name: 'links', apiRoutes: routes })],
      },
      { env: { APP_KEY: generateKey(), NODE_ENV: 'production' }, override: (c) => c.instance(Logger, capture) },
    );

    try {
      const kernel = createHttpKernel(app);
      const post = (link: string) =>
        kernel.request('/api/links', {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({ link }),
        });

      expect((await post('http://localhost/a')).status).toBe(200);
      const response = await post('no-url');

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ message: 'Server Error' });
      expect(logged.join('\n')).toContain('Invalid URL');
    } finally {
      await app.shutdown();
    }
  });

  it('fails an encrypted job and names the class of the error only, never its text', async () => {
    const logged: string[] = [];
    const record = (message: string, context?: unknown) => void logged.push(`${message} ${JSON.stringify(context ?? {})}`);
    const capture: Logger = { debug() {}, info() {}, warn: record, error: record, child: () => capture };
    const app = await createTestApp(
      { ...application, modules: [...application.modules!, defineModule({ name: 'when-fixtures', jobs: [LinkJob] })] },
      { database: 'refresh', queue: 'real', override: (c) => c.instance(Logger, capture) },
    );
    const work = () =>
      app
        .make(QueueConnections)
        .worker('database', 10)
        .run({ queues: ['*'], stopWhenEmpty: true });

    failing = false;
    await app.make(Queue).dispatch(LinkJob, { link: SECRET });
    failing = true;
    await work();
    app.travel({ hours: 7 });
    await work();
    const failed = await app.make(QueueConnections).failed().all();

    expect(failed.map((entry) => entry.job)).toEqual(['test.when-throws']);
    expect(failed[0]!.exception).toContain('The static schema of test.when-throws threw (TypeError).');
    expect(failed[0]!.exception).not.toContain(SECRET);
    expect(logged.join('\n')).toContain('test.when-throws');
    expect(logged.join('\n')).not.toContain(SECRET);
  }, 15_000);

  it('stops the start from a config with a ConfigError that names the definition and the class, never the error’s text', async () => {
    const LinkConfig = defineConfig('link', {
      env: r.object({ LINK: r.string() }).when(
        (values) => {
          throw new RangeError(`cannot read ${values.LINK}`);
        },
        { REASON: r.string() },
      ),
      resolve: (values) => values,
    });
    const error = await resolveConfig([LinkConfig], { LINK: SECRET }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(ConfigError);
    const { message, stack, cause } = error as ConfigError;

    expect(message).toContain('• link: its env schema or resolve() threw (RangeError).');
    expect(`${message}\n${stack}`).not.toMatch(new RegExp(`cannot read|${SECRET}`));
    expect(cause).toBeUndefined();
  });
});
