import { createApplication, defineModule, Logger } from '@marmeon/core';
import { channels } from '@marmeon/core/diagnostics';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { afterAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { OtelServiceProvider } from './index.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { RecordingLogger } from './test-helpers/recording-logger.ts';

// This file registers no SDK first (its own worker: Vitest isolates test files), then one without a context manager.
afterAll(() => trace.disable());

async function boot(env: Record<string, string> = {}, sink?: Logger) {
  const logger = new RecordingLogger();
  const app = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider, OtelServiceProvider],
      modules: [defineModule({ name: 'app', routes: openRoutes((Route) => void Route.get('/hello', () => ({ hello: true }))) })],
    },
    { env: { APP_KEY: generateKey(), ...env }, override: (container) => container.instance(Logger, sink ?? logger) },
  );

  return { app, logger };
}

describe('@marmeon/otel without an SDK', () => {
  it('no SDK registered: no subscription, no message built, no span, no error — one debug line', async () => {
    const { app, logger } = await boot();

    try {
      expect(channels.tracing('http.request').hasSubscribers).toBe(false);
      const response = await createHttpKernel(app).request('/hello');

      expect(response.status).toBe(200);
      expect(channels.built(app)).toBe(0);
      expect(logger.lines.filter((line) => line.level !== 'info')).toEqual([
        {
          level: 'debug',
          message:
            'No OpenTelemetry SDK is registered — no spans. Start one before the app boots (docs/observability.md#starting-the-sdk).',
        },
      ]);
    } finally {
      await app.shutdown();
    }
  });

  it.each(['1', 'yes'])('warns when OTEL_SDK_DISABLED is "%s", neither true nor false, and leaves spans on', async (value) => {
    const { app, logger } = await boot({ OTEL_SDK_DISABLED: value });

    try {
      expect(logger.lines.filter((line) => line.level === 'warn')).toEqual([
        { level: 'warn', message: 'OTEL_SDK_DISABLED is neither "true" nor "false": spans stay on. Only "true" disables them.' },
      ]);
    } finally {
      await app.shutdown();
    }
  });

  it.each(['true', 'FALSE', ''])('does not warn when OTEL_SDK_DISABLED is "%s"', async (value) => {
    const { app, logger } = await boot({ OTEL_SDK_DISABLED: value });

    try {
      expect(logger.lines.filter((line) => line.level === 'warn')).toEqual([]);
    } finally {
      await app.shutdown();
    }
  });

  it('an SDK without a context manager: spans, but a warning that they cannot nest', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

    trace.setGlobalTracerProvider(provider);
    const { app, logger } = await boot();

    try {
      await createHttpKernel(app).request('/hello');
      await provider.forceFlush();
      expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual(['GET /hello']);
      expect(logger.lines.find((line) => line.level === 'warn')?.message).toMatch(
        /^OpenTelemetry has no context manager: spans are recorded, but never nested/,
      );
    } finally {
      await app.shutdown();
    }
  });
});

/** A log sink that is down for one line: its `warn` and `debug` throw, or return a promise that rejects. Collects the lines it failed on. */
function downSink(failure: 'throws' | 'rejects', line: string) {
  const sink = {
    lines: [] as string[],
    debug(message: string): Promise<void> {
      return sink.write(message);
    },
    info() {},
    warn(message: string): Promise<void> {
      return sink.write(message);
    },
    error() {},
    child: () => sink,
    write(message: string): Promise<void> {
      if (message !== line) return Promise.resolve();
      sink.lines.push(message);
      if (failure === 'throws') throw new Error('log sink down');

      return Promise.reject(new Error('log sink down'));
    },
  };

  return sink;
}

/** Collects the rejections nobody handled until the test ends. */
function unhandledRejections(): unknown[] {
  const seen: unknown[] = [];
  const collect = (reason: unknown) => void seen.push(reason);

  process.on('unhandledRejection', collect);
  onTestFinished(() => void process.off('unhandledRejection', collect));

  return seen;
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const WARN_DISABLED = 'OTEL_SDK_DISABLED is neither "true" nor "false": spans stay on. Only "true" disables them.';
const DEBUG_NO_SDK =
  'No OpenTelemetry SDK is registered — no spans. Start one before the app boots (docs/observability.md#starting-the-sdk).';
const WARN_NO_CONTEXT =
  'OpenTelemetry has no context manager: spans are recorded, but never nested (a query is not the child of its request). NodeSDK registers one; with a bare TracerProvider, register AsyncLocalStorageContextManager.';

describe('the OpenTelemetry start-up lines with a log sink that is down', () => {
  // The test before this group left its provider registered.
  beforeEach(() => trace.disable());

  it.each(['throws', 'rejects'] as const)(
    'OTEL_SDK_DISABLED unrecognised: the start goes on when the sink %s',
    async (failure) => {
      const sink = downSink(failure, WARN_DISABLED);
      const seen = unhandledRejections();
      const { app } = await boot({ OTEL_SDK_DISABLED: 'yes' }, sink as unknown as Logger);

      try {
        await settle();
        expect(sink.lines).toEqual([WARN_DISABLED]);
        expect(seen).toEqual([]);
      } finally {
        await app.shutdown();
      }
    },
  );

  it.each(['throws', 'rejects'] as const)('no SDK registered: the start goes on when the sink %s', async (failure) => {
    const sink = downSink(failure, DEBUG_NO_SDK);
    const seen = unhandledRejections();
    const { app } = await boot({}, sink as unknown as Logger);

    try {
      await settle();
      expect(sink.lines).toEqual([DEBUG_NO_SDK]);
      expect(seen).toEqual([]);
    } finally {
      await app.shutdown();
    }
  });

  it.each(['throws', 'rejects'] as const)('no context manager: the start goes on when the sink %s', async (failure) => {
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: new InMemorySpanExporter() })] });

    trace.setGlobalTracerProvider(provider);
    onTestFinished(async () => {
      trace.disable();
      await provider.shutdown();
    });
    const sink = downSink(failure, WARN_NO_CONTEXT);
    const seen = unhandledRejections();
    const { app } = await boot({}, sink as unknown as Logger);

    try {
      await settle();
      expect(sink.lines).toEqual([WARN_NO_CONTEXT]);
      expect(seen).toEqual([]);
    } finally {
      await app.shutdown();
    }
  });
});
