import { createApplication, Logger } from '@marmeon/core';
import { context, ProxyTracerProvider, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { OtelServiceProvider } from './index.ts';
import { RecordingLogger } from './test-helpers/recording-logger.ts';

// Its own file, so its own worker: the global provider and context manager are this file's.
beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
});
afterAll(() => context.disable());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  trace.disable();
});

const FAILED = 'The OpenTelemetry SDK failed to flush on shutdown: the last spans may be lost.';
const TIMED_OUT = 'The OpenTelemetry SDK did not finish flushing within 2000 ms of the shutdown: the last spans may be lost.';

/** An SDK adapter whose `forceFlush` the test decides; `shutdown` is the app's, so it must never be called. */
function adapter(forceFlush: () => unknown) {
  const sdk = new TracerProvider();

  return {
    getTracer: (...args: Parameters<TracerProvider['getTracer']>) => sdk.getTracer(...args),
    forceFlush: vi.fn(forceFlush),
    shutdown: vi.fn(),
  };
}

async function boot(logger: RecordingLogger, sdk: ReturnType<typeof adapter>) {
  trace.setGlobalTracerProvider(sdk as never);
  const app = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [OtelServiceProvider],
    },
    { env: {}, override: (container) => container.instance(Logger, logger) },
  );

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  return app;
}

const warnings = (logger: RecordingLogger) => logger.lines.filter((line) => line.level === 'warn').map((line) => line.message);

describe('OtelServiceProvider shutdown flush', () => {
  it('a forceFlush that throws synchronously costs a warning, not the shutdown', async () => {
    const logger = new RecordingLogger();
    const sdk = adapter(() => {
      throw new Error('exporter gone');
    });
    const app = await boot(logger, sdk);

    await expect(app.shutdown()).resolves.toBeUndefined();
    expect(warnings(logger)).toEqual([FAILED]);
    expect(sdk.shutdown).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a getDelegate that throws costs a warning, not the shutdown', async () => {
    const logger = new RecordingLogger();
    const sdk = adapter(() => undefined);
    const app = await boot(logger, sdk);

    vi.spyOn(ProxyTracerProvider.prototype, 'getDelegate').mockImplementation(() => {
      throw new Error('foreign copy');
    });
    await expect(app.shutdown()).resolves.toBeUndefined();
    expect(warnings(logger)).toEqual([FAILED]);
    expect(sdk.forceFlush).not.toHaveBeenCalled();
    expect(sdk.shutdown).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a forceFlush that returns no promise does not break the shutdown', async () => {
    const logger = new RecordingLogger();
    const sdk = adapter(() => undefined);
    const app = await boot(logger, sdk);

    await expect(app.shutdown()).resolves.toBeUndefined();
    expect(sdk.forceFlush).toHaveBeenCalledTimes(1);
    expect(warnings(logger)).toEqual([]);
    expect(sdk.shutdown).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a rejected forceFlush is warned about without leaking its message', async () => {
    const logger = new RecordingLogger();
    const sdk = adapter(() => Promise.reject(new Error('export failed, token=tok-1')));
    const app = await boot(logger, sdk);

    await expect(app.shutdown()).resolves.toBeUndefined();
    expect(logger.lines.filter((line) => line.level === 'warn')).toEqual([{ level: 'warn', message: FAILED }]);
    expect(JSON.stringify(logger.lines)).not.toMatch(/tok-1|export failed/);
    expect(sdk.shutdown).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a forceFlush that never settles ends the shutdown after 2000 ms with a warning', async () => {
    const logger = new RecordingLogger();
    const sdk = adapter(() => new Promise<void>(() => undefined));
    const app = await boot(logger, sdk);
    let done = false;
    const shutdown = app.shutdown().then(() => void (done = true));

    await vi.advanceTimersByTimeAsync(1_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(shutdown).resolves.toBeUndefined();
    expect(warnings(logger)).toEqual([TIMED_OUT]);
    expect(sdk.shutdown).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a healthy flush is awaited on the SDK itself, never shut down, and warns about nothing', async () => {
    const logger = new RecordingLogger();
    const done = Promise.withResolvers<void>();
    const sdk = adapter(() => done.promise);
    const app = await boot(logger, sdk);
    let finished = false;
    const shutdown = app.shutdown().then(() => void (finished = true));

    await vi.advanceTimersByTimeAsync(1_000);
    expect(finished).toBe(false);
    expect(sdk.forceFlush).toHaveBeenCalledTimes(1);
    expect(sdk.forceFlush.mock.contexts[0]).toBe(sdk);
    done.resolve();
    await expect(shutdown).resolves.toBeUndefined();
    expect(warnings(logger)).toEqual([]);
    expect(sdk.shutdown).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a log sink that throws does not abort the shutdown', async () => {
    class Throwing extends RecordingLogger {
      override warn(): void {
        throw new Error('sink gone');
      }
    }
    const logger = new Throwing();
    const sdk = adapter(() => {
      throw new Error('exporter gone');
    });
    const app = await boot(logger, sdk);

    await expect(app.shutdown()).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an SDK without forceFlush ends the shutdown quietly', async () => {
    const logger = new RecordingLogger();
    const sdk = adapter(() => undefined);
    const bare = { getTracer: sdk.getTracer };
    const app = await boot(logger, bare as never);

    await expect(app.shutdown()).resolves.toBeUndefined();
    expect(warnings(logger)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a log sink that throws does not abort the shutdown when the flush times out', async () => {
    class Throwing extends RecordingLogger {
      override warn(): void {
        throw new Error('sink gone');
      }
    }
    const sdk = adapter(() => new Promise<void>(() => undefined));
    const app = await boot(new Throwing(), sdk);
    const shutdown = app.shutdown();

    await vi.advanceTimersByTimeAsync(2_000);
    await expect(shutdown).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a provider of a second API copy is flushed through its getDelegate', async () => {
    const logger = new RecordingLogger();
    const sdk = adapter(() => undefined);
    const app = await boot(logger, sdk);

    vi.spyOn(trace, 'getTracerProvider').mockReturnValue({ getDelegate: () => sdk } as never);
    await expect(app.shutdown()).resolves.toBeUndefined();
    expect(sdk.forceFlush).toHaveBeenCalledTimes(1);
    expect(sdk.forceFlush.mock.contexts[0]).toBe(sdk);
    expect(warnings(logger)).toEqual([]);
  });

  it('an SDK that is a function is flushed too', async () => {
    const logger = new RecordingLogger();
    const inner = adapter(() => undefined);
    const fn = Object.assign(() => undefined, { getTracer: inner.getTracer, forceFlush: vi.fn(), shutdown: vi.fn() });
    const app = await boot(logger, fn as never);

    await expect(app.shutdown()).resolves.toBeUndefined();
    expect(fn.forceFlush).toHaveBeenCalledTimes(1);
    expect(warnings(logger)).toEqual([]);
  });
});
