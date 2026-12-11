import { createApplication, Logger, type Container, type LogContext } from '@marmeon/core';
import { CLUSTER_WORKER } from '@marmeon/core/internal';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { CookieDefaults, HttpServiceProvider } from '@marmeon/http';
import cluster from 'node:cluster';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { insecureCookieWarning, SessionConfig } from './config.ts';
import { SessionServiceProvider } from './provider.ts';

/**
 * A log method that fails the way a bad sink does: it throws, or returns a promise that rejects. A plain function, not a `vi.fn`:
 * a spy attaches a handler to the promise it returns, which would hide the unhandled rejection.
 */
function brokenSink(mode: 'throws' | 'rejects') {
  const sink = Object.assign(
    () => {
      sink.calls++;
      if (mode === 'throws') throw new Error('logger down');

      return Promise.reject(new Error('logger down'));
    },
    { calls: 0 },
  );

  return sink;
}

/** The rejections nobody handled until the test ends; read it after `settle()`. */
function collectUnhandledRejections(): unknown[] {
  const seen: unknown[] = [];
  const collect = (reason: unknown) => void seen.push(reason);

  process.on('unhandledRejection', collect);
  onTestFinished(() => void process.off('unhandledRejection', collect));

  return seen;
}

/** Lets a rejection that nobody handled surface (Node reports it after the microtasks of the turn). */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Boots the session with `env` — its config, the cookie defaults it binds, and what it warned about. */
async function boot(env: Record<string, string>, sink?: () => unknown) {
  const warnings: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: sink ?? ((message: string, _context?: LogContext) => void warnings.push(message)),
    error() {},
    child: () => logger,
  };
  const app = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider],
    },
    {
      env: { APP_KEY: generateKey(), SESSION_DRIVER: 'memory', ...env },
      override: (container: Container) => container.instance(Logger, logger),
    },
  );

  return { app, config: app.container.make(SessionConfig), defaults: app.container.make(CookieDefaults), warnings };
}

describe('SESSION_SECURE_COOKIE follows APP_URL', () => {
  it('https:// → Secure, http:// → not; true/false decide themselves — and every cookie of the request follows', async () => {
    expect((await boot({ NODE_ENV: 'test', APP_URL: 'https://example.com' })).defaults).toEqual({ secure: true });
    expect((await boot({ NODE_ENV: 'test', APP_URL: 'http://localhost:3000' })).defaults).toEqual({ secure: false });
    expect((await boot({ NODE_ENV: 'test' })).config.secure).toBe(false);
    expect((await boot({ NODE_ENV: 'test', APP_URL: 'http://localhost', SESSION_SECURE_COOKIE: 'true' })).config).toMatchObject({
      secure: true,
      secureFrom: 'SESSION_SECURE_COOKIE',
    });
    expect(
      (await boot({ NODE_ENV: 'test', APP_URL: 'https://example.com', SESSION_SECURE_COOKIE: 'false' })).config,
    ).toMatchObject({ secure: false, secureFrom: 'SESSION_SECURE_COOKIE' });
    expect((await boot({ NODE_ENV: 'test', APP_URL: 'https://example.com', SESSION_SECURE_COOKIE: '' })).config).toMatchObject({
      secure: true,
      secureFrom: 'APP_URL',
    });
  });

  it('warns once at boot when a protected environment sends cookies without Secure — never in development or test', async () => {
    expect((await boot({ NODE_ENV: 'production', APP_URL: 'http://example.com' })).warnings).toEqual([
      insecureCookieWarning('APP_URL'),
    ]);
    expect(
      (await boot({ NODE_ENV: 'production', APP_ENV: 'local', APP_URL: 'https://example.com', SESSION_SECURE_COOKIE: 'false' }))
        .warnings,
    ).toEqual([insecureCookieWarning('SESSION_SECURE_COOKIE')]);
    expect((await boot({ APP_URL: 'http://example.com' })).warnings).toEqual([insecureCookieWarning('APP_URL')]); // no NODE_ENV = protected
    expect((await boot({ NODE_ENV: 'production', APP_URL: 'https://example.com' })).warnings).toEqual([]);
    expect((await boot({ NODE_ENV: 'development', APP_URL: 'http://localhost:3000' })).warnings).toEqual([]);
    expect(insecureCookieWarning('APP_URL')).toContain('APP_URL is not https://');
  });
});

describe('a log sink that fails at boot', () => {
  it.each(['throws', 'rejects'] as const)(
    'does not stop the start or leave a rejection behind when it %s on the cookie warning',
    async (mode) => {
      const sink = brokenSink(mode);
      const rejections = collectUnhandledRejections();
      const { app } = await boot({ NODE_ENV: 'production', APP_URL: 'http://example.com' }, sink);

      onTestFinished(() => app.shutdown());
      await settle();

      expect(sink.calls).toBe(1);
      expect(rejections).toEqual([]);
    },
  );

  /** Boots in production on http:// with `sink` and returns what the console logger wrote to `console.error`. */
  async function bootWritingToConsole(sink: ReturnType<typeof brokenSink>) {
    const lines: string[] = [];
    const spy = vi
      .spyOn(console, 'error')
      .mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' ')));

    try {
      const { app } = await boot({ NODE_ENV: 'production', APP_URL: 'http://example.com' }, sink);

      onTestFinished(() => app.shutdown());
      await settle();
    } finally {
      spy.mockRestore();
    }

    return lines.filter((line) => line.includes(insecureCookieWarning('APP_URL')));
  }

  it('says the cookie warning once on stderr when the sink throws', async () => {
    const sink = brokenSink('throws');

    expect(await bootWritingToConsole(sink)).toHaveLength(1);
    expect(sink.calls).toBe(1);
  });

  it('says the cookie warning once on stderr when the sink rejects', async () => {
    const sink = brokenSink('rejects');

    expect(await bootWritingToConsole(sink)).toHaveLength(1);
    expect(sink.calls).toBe(1);
  });

  it('leaves the cookie warning to the primary in a cluster worker: no line, the sink is not called', async () => {
    const before = process.env[CLUSTER_WORKER];
    const wasWorker = cluster.isWorker;
    const sink = brokenSink('throws');

    process.env[CLUSTER_WORKER] = '1';
    Object.defineProperty(cluster, 'isWorker', { value: true, configurable: true });
    try {
      expect(await bootWritingToConsole(sink)).toEqual([]);
      expect(sink.calls).toBe(0);
    } finally {
      Object.defineProperty(cluster, 'isWorker', { value: wasWorker, configurable: true });
      if (before === undefined) delete process.env[CLUSTER_WORKER];
      else process.env[CLUSTER_WORKER] = before;
    }
  });
});
