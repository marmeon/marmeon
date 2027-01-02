import { createApplication, LogContextSources, Redactor, type Application } from '@marmeon/core';
import { channels, type TracingMessages, type TracingName } from '@marmeon/core/diagnostics';
import { messageBase, publishEnded, trace as traced } from '@marmeon/core/internal';
import { context, SpanKind, SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { loadOtelApi } from './api.ts';
import { instrument, type InstrumentOptions } from './tracer.ts';

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
});
beforeEach(() => exporter.reset());
afterAll(() => {
  trace.disable();
  context.disable();
});

/** An app with the instrumentation on, and the instrumentation's `off`. */
async function boot(
  environment?: string,
  options: Partial<InstrumentOptions> = {},
): Promise<{ app: Application; off: () => void }> {
  const app = await createApplication({ root: import.meta.dirname, discover: false, providers: [] }, { env: {} });
  const off = instrument(app, await loadOtelApi(), {
    redactor: new Redactor(),
    ...options,
    ...(environment === undefined ? {} : { environment }),
  });

  onTestFinished(async () => {
    off();
    await app.shutdown();
  });

  return { app, off };
}

/** Publishes an operation the way the framework's packages do. */
function run<N extends TracingName>(
  app: Application,
  name: N,
  fields: Omit<TracingMessages[N], 'app' | 'startedAt'>,
  work: () => Promise<unknown> = async () => {},
  finish?: (message: TracingMessages[N]) => void,
): Promise<unknown> {
  const message = { ...messageBase(app), ...fields } as TracingMessages[N];

  return traced(channels.tracing(name), message, work, finish);
}

/** The spans finished so far — and forgets them. */
function spans(): ReadableSpan[] {
  const finished = [...exporter.getFinishedSpans()];

  exporter.reset();

  return finished;
}

/** The messages of the diagnostics warnings emitted from here to the end of the test. */
function warnings(): string[] {
  const seen: string[] = [];
  const collect = (warning: Error) => {
    if (warning.name === 'MarmeonDiagnosticsWarning') seen.push(warning.message);
  };

  process.on('warning', collect);
  onTestFinished(() => void process.off('warning', collect));

  return seen;
}

const recipients = ['ada@example.com', 'grace@example.com'];
const mail = { mailable: 'WelcomeMail', mode: 'send' } as const;
const traced8 = [
  'http.request',
  'queue.dispatch',
  'queue.job',
  'schedule.task',
  'mail.send',
  'notification.send',
  'live.refresh',
  'render.ssr',
] as const;

describe('instrument', () => {
  it.each([
    {
      channel: 'schedule.task',
      publish: (app: Application) =>
        run(app, 'schedule.task', { task: 'nightly', dueAt: 0, reason: 'due' }, undefined, (task) => {
          task.outcome = 'skipped';
          task.skipped = 'filter';
        }),
      name: 'schedule nightly',
      kind: SpanKind.INTERNAL,
      attributes: {
        'marmeon.schedule.task': 'nightly',
        'marmeon.schedule.reason': 'due',
        'marmeon.schedule.outcome': 'skipped',
        'marmeon.schedule.skipped': 'filter',
      },
    },
    {
      channel: 'mail.send',
      publish: (app: Application) => run(app, 'mail.send', { mailable: 'WelcomeMail', mode: 'send', to: recipients }),
      name: 'mail WelcomeMail',
      kind: SpanKind.CLIENT,
      attributes: { 'marmeon.mail.mailable': 'WelcomeMail', 'marmeon.mail.mode': 'send', 'marmeon.mail.recipients': 2 },
    },
    {
      channel: 'notification.send',
      publish: (app: Application) =>
        run(
          app,
          'notification.send',
          { notification: 'invoice.paid', id: 'n1', recipient: { type: 'user', id: 7 }, queued: false },
          undefined,
          (notification) => {
            notification.channels = ['mail', 'database'];
            notification.outcome = 'delivered';
          },
        ),
      name: 'notify invoice.paid',
      kind: SpanKind.INTERNAL,
      attributes: {
        'marmeon.notification': 'invoice.paid',
        'marmeon.notification.queued': false,
        'marmeon.notification.recipient_type': 'user',
        'marmeon.notification.channels': ['mail', 'database'],
        'marmeon.notification.outcome': 'delivered',
      },
    },
    {
      channel: 'live.refresh',
      publish: (app: Application) => run(app, 'live.refresh', { channel: 'orders', only: ['total'] }),
      name: 'live refresh',
      kind: SpanKind.PRODUCER,
      attributes: { 'marmeon.live.channel': 'orders', 'marmeon.live.only': ['total'] },
    },
    {
      channel: 'render.ssr',
      publish: (app: Application) =>
        run(app, 'render.ssr', { component: 'notes/Show', complete: false }, undefined, (render) => {
          render.streamed = true;
        }),
      name: 'render notes/Show',
      kind: SpanKind.INTERNAL,
      attributes: { 'marmeon.view': 'notes/Show', 'marmeon.ssr.complete': false, 'marmeon.ssr.streamed': true },
    },
  ])('$channel: name, kind, attributes of the start and of the end', async ({ publish, name, kind, attributes }) => {
    const { app } = await boot();

    await publish(app);

    const finished = spans();

    expect(finished.map((span) => [span.name, span.kind])).toEqual([[name, kind]]);
    expect(finished[0]!.attributes).toEqual(attributes);
    const shown = JSON.stringify([finished[0]!.name, finished[0]!.attributes, finished[0]!.events, finished[0]!.status]);

    for (const address of recipients) expect(shown).not.toContain(address);
  });

  it('live.refresh of every prop: no marmeon.live.only', async () => {
    const { app } = await boot();

    await run(app, 'live.refresh', { channel: 'orders', only: null });

    expect(spans().map((span) => span.attributes)).toEqual([{ 'marmeon.live.channel': 'orders' }]);
  });

  it('nested and parallel operations: each span under the operation it ran in', async () => {
    const { app } = await boot();
    const gate = Promise.withResolvers<void>();

    await run(app, 'schedule.task', { task: 'nightly', dueAt: 0, reason: 'due' }, () =>
      Promise.all([
        run(app, 'mail.send', { mailable: 'WelcomeMail', mode: 'send' }, () => gate.promise),
        run(
          app,
          'notification.send',
          { notification: 'invoice.paid', id: 'n1', recipient: { type: 'user', id: 7 }, queued: false },
          () => run(app, 'live.refresh', { channel: 'orders', only: null }),
        ).then(() => gate.resolve()),
      ]),
    );

    const finished = spans();
    const byName = (name: string) => finished.find((span) => span.name === name)!;
    const parentOf = (name: string) => byName(name).parentSpanContext?.spanId;
    const idOf = (name: string) => byName(name).spanContext().spanId;

    expect(finished).toHaveLength(4);
    expect(parentOf('mail WelcomeMail')).toBe(idOf('schedule nightly'));
    expect(parentOf('notify invoice.paid')).toBe(idOf('schedule nightly'));
    expect(parentOf('live refresh')).toBe(idOf('notify invoice.paid'));
    expect(parentOf('schedule nightly')).toBeUndefined();
    expect(new Set(finished.map((span) => span.spanContext().traceId)).size).toBe(1);
  });

  it('an operation that throws: error status, error.type with the class, the message redacted, and the error reaches the caller', async () => {
    const { app } = await boot();

    class MailRefused extends Error {}
    const error = new MailRefused(['Refused, token', 'tok-123'].join('='));
    const redacted = ['Refused, token', '[redacted]'].join('=');

    await expect(
      run(app, 'mail.send', { mailable: 'WelcomeMail', mode: 'send' }, async () => {
        throw error;
      }),
    ).rejects.toBe(error);

    const [span, ...others] = spans();

    expect(others).toEqual([]);
    expect(span!.status.code).toBe(SpanStatusCode.ERROR);
    expect(span!.attributes['error.type']).toBe('MailRefused');
    expect(span!.events.map((event) => event.name)).toEqual(['exception']);
    expect(span!.status.message).toBe(redacted);
    expect(span!.events[0]!.attributes!['exception.message']).toBe(redacted);
    expect(JSON.stringify([span!.attributes, span!.events, span!.status])).not.toContain('tok-123');
  });

  it('a scheduled task that failed without throwing: the error status and _OTHER, no exception event', async () => {
    const { app } = await boot();

    await run(app, 'schedule.task', { task: 'nightly', dueAt: 0, reason: 'due' }, undefined, (task) => {
      task.outcome = 'failed';
    });

    const [span] = spans();

    expect(span!.status.code).toBe(SpanStatusCode.ERROR);
    expect(span!.attributes['error.type']).toBe('_OTHER');
    expect(span!.events).toEqual([]);
  });

  it('names a scheduled task by its display name, whole, in the span name and the attribute', async () => {
    const { app } = await boot();
    const message = { task: 'import --token abc', displayName: 'import --token [redacted]', dueAt: 0, reason: 'due' } as const;

    await run(app, 'schedule.task', message);
    await run(app, 'schedule.task', message);
    await run(app, 'schedule.task', { task: 'auth:prune-tokens', displayName: 'auth:prune-tokens', dueAt: 0, reason: 'due' });

    const finished = spans();

    expect(finished.map((span) => [span.name, span.attributes['marmeon.schedule.task']])).toEqual([
      ['schedule import --token [redacted]', 'import --token [redacted]'],
      ['schedule import --token [redacted]', 'import --token [redacted]'],
      ['schedule auth:prune-tokens', 'auth:prune-tokens'],
    ]);
    expect(JSON.stringify(finished.map((span) => [span.name, span.attributes]))).not.toContain('abc');
  });

  it('masks the name of a scheduled task whose message has no display name', async () => {
    const { app } = await boot();

    // Only `--name=value` can be masked as text.
    await run(app, 'schedule.task', { task: 'import --token=abc', dueAt: 0, reason: 'due' });

    const [span] = spans();

    expect([span!.name, span!.attributes['marmeon.schedule.task']]).toEqual([
      'schedule import --token=[redacted]',
      'import --token=[redacted]',
    ]);
  });

  it('two apps in one process: each operation is one span, recorded for its own app', async () => {
    const one = await boot('one');
    const two = await boot('two');

    await Promise.all([
      run(one.app, 'mail.send', { mailable: 'OneMail', mode: 'send' }),
      run(two.app, 'mail.send', { mailable: 'TwoMail', mode: 'send' }),
    ]);

    const recorded = spans().map((span) => [span.name, span.attributes['deployment.environment.name']]);

    expect(recorded.toSorted()).toEqual([
      ['mail OneMail', 'one'],
      ['mail TwoMail', 'two'],
    ]);
  });

  it('off() stops this app only and leaves no subscriber behind', async () => {
    const one = await boot('one');
    const two = await boot('two');
    const subscribed = () => [
      ...[...traced8, 'db.query' as const].map((name) => [name, channels.tracing(name).hasSubscribers]),
      ['exception', channels.event('exception').hasSubscribers],
    ];

    one.off();
    await run(one.app, 'mail.send', { mailable: 'OneMail', mode: 'send' });
    await run(two.app, 'mail.send', { mailable: 'TwoMail', mode: 'send' });

    expect(spans().map((span) => span.name)).toEqual(['mail TwoMail']);
    expect(subscribed().filter(([, listening]) => !listening)).toEqual([]);

    two.off();

    expect(subscribed().filter(([, listening]) => listening)).toEqual([]);
    expect(() => {
      one.off();
      two.off();
    }).not.toThrow();
  });

  it('off() takes back every registration instrument made', async () => {
    type Kind = 'around' | 'subscribe' | 'log';
    const made: { kind: Kind; name: string; takenBack: boolean }[] = [];
    const track = (kind: Kind, name: string, off: () => void) => {
      const registration = { kind, name, takenBack: false };

      made.push(registration);

      return () => {
        registration.takenBack = true;
        off();
      };
    };
    const around = channels.around.bind(channels);
    const subscribe = channels.subscribe.bind(channels);
    const aroundSpy = vi
      .spyOn(channels, 'around')
      .mockImplementation((app, name, wrapper) => track('around', name, around(app, name, wrapper)));
    const subscribeSpy = vi
      .spyOn(channels, 'subscribe')
      .mockImplementation((app, name, handlers) => track('subscribe', name, subscribe(app, name, handlers)));

    onTestFinished(() => {
      aroundSpy.mockRestore();
      subscribeSpy.mockRestore();
    });
    const logContext = new LogContextSources();
    const add = logContext.add.bind(logContext);

    vi.spyOn(logContext, 'add').mockImplementation((source) => track('log', 'logContext', add(source)));
    const { off } = await boot(undefined, { logContext });

    off();

    const names = (kind: Kind) => made.filter((entry) => entry.kind === kind).map((entry) => entry.name);

    expect(made.length).toBeGreaterThan(0);
    expect(made.filter((entry) => entry.takenBack)).toHaveLength(made.length);
    expect(names('around').toSorted()).toEqual([...traced8].toSorted());
    expect(names('subscribe').toSorted()).toEqual([...traced8, 'db.query', 'exception'].toSorted());
    expect(names('log')).toEqual(['logContext']);
  });

  it('off() ends the spans in flight of its own app only', async () => {
    const one = await boot('one');
    const two = await boot('two');
    const gate = Promise.withResolvers<void>();
    const other = Promise.withResolvers<void>();
    const first = run(one.app, 'mail.send', mail, () =>
      run(one.app, 'live.refresh', { channel: 'orders', only: null }, () => gate.promise),
    );
    const second = run(two.app, 'mail.send', mail, () => other.promise);

    one.off();

    const unfinished = spans();
    const named = (name: string) => unfinished.find((span) => span.name === name)!;

    expect(unfinished.map((span) => [span.name, span.attributes['marmeon.unfinished']]).toSorted()).toEqual([
      ['live refresh', true],
      ['mail WelcomeMail', true],
    ]);
    expect(named('live refresh').parentSpanContext?.spanId).toBe(named('mail WelcomeMail').spanContext().spanId);

    gate.resolve();
    other.resolve();
    await Promise.all([first, second]);

    const ended = spans();

    expect(ended.map((span) => span.attributes['deployment.environment.name'])).toEqual(['two']);
    expect(ended[0]!.attributes).not.toHaveProperty(['marmeon.unfinished']);
  });

  it('a span that ended carries no marmeon.unfinished, and off() does not export it again', async () => {
    const { app, off } = await boot();

    let active: Span | undefined;

    await run(app, 'mail.send', mail, async () => {
      active = trace.getActiveSpan();
    });

    expect(spans().map((span) => span.attributes['marmeon.unfinished'])).toEqual([undefined]);
    // The SDK ignores a second `end()`, so the calls are counted on the span itself.
    const end = vi.spyOn(active!, 'end');
    const setAttribute = vi.spyOn(active!, 'setAttribute');

    off();
    expect(end).not.toHaveBeenCalled();
    expect(setAttribute).not.toHaveBeenCalled();
  });

  it('off() goes on when a span cannot be ended', async () => {
    const { app, off } = await boot();
    const seen = warnings();
    const gate = Promise.withResolvers<void>();
    const first = run(app, 'mail.send', mail, () => {
      trace.getActiveSpan()!.end = () => {
        throw new Error('no');
      };

      return gate.promise;
    });
    const second = run(app, 'live.refresh', { channel: 'orders', only: null }, () => gate.promise);

    expect(off).not.toThrow();
    expect(spans().map((span) => span.name)).toEqual(['live refresh']);
    gate.resolve();
    await Promise.all([first, second]);
    await new Promise(setImmediate);
    expect(seen).toEqual(['A span that was open when the app shut down could not be ended: it is lost.']);
  });

  it.each([
    { what: 'an object without a string form', thrown: Object.create(null) as unknown, type: 'object' },
    { what: 'an Error whose message is an object', thrown: Object.assign(new Error('x'), { message: {} }), type: 'Error' },
    { what: 'an Error whose stack is an object', thrown: Object.assign(new Error('x'), { stack: {} }), type: 'Error' },
  ])('an error with no text ($what) is still a failed span', async ({ thrown, type }) => {
    const { app } = await boot();
    const seen = warnings();

    await expect(
      run(app, 'mail.send', mail, async () => {
        throw thrown;
      }),
    ).rejects.toBe(thrown);
    await new Promise(setImmediate);

    const finished = spans();

    expect(finished.map((span) => [span.status.code, span.attributes['error.type']])).toEqual([[SpanStatusCode.ERROR, type]]);
    expect(finished[0]!.events.map((event) => event.name)).toEqual(['exception']);
    expect(seen).toEqual([]);
  });

  it('a throw while the end is recorded: the span is exported all the same', async () => {
    const redactor = new Redactor();

    redactor.text = () => {
      throw new Error('no text');
    };

    const { app } = await boot(undefined, { redactor });
    const seen = warnings();

    await expect(
      run(app, 'mail.send', mail, async () => {
        throw new Error('refused');
      }),
    ).rejects.toThrow('refused');
    await new Promise(setImmediate);

    const finished = spans();

    expect(finished.map((span) => [span.name, span.status.code, span.attributes['error.type']])).toEqual([
      ['mail WelcomeMail', SpanStatusCode.ERROR, '_OTHER'],
    ]);
    expect(seen).toHaveLength(1);
  });

  it('a throw while the attributes of the end are recorded: still a failed span', async () => {
    const { app } = await boot();
    const to = {
      get length(): number {
        throw new Error('no length');
      },
    } as string[];

    await expect(
      run(app, 'mail.send', { ...mail, to }, async () => {
        throw new Error('refused');
      }),
    ).rejects.toThrow('refused');

    expect(spans().map((span) => [span.status.code, span.attributes['error.type']])).toEqual([[SpanStatusCode.ERROR, 'Error']]);
  });

  it('a query whose error cannot be read: the span is exported with the error status', async () => {
    const { app } = await boot();
    const error = Object.defineProperty(new Error('x'), 'stack', {
      get() {
        throw new Error('no stack');
      },
    });

    await run(app, 'mail.send', mail, async () =>
      publishEnded(channels.tracing('db.query'), {
        ...messageBase(app),
        connection: 'default',
        driver: 'sqlite',
        sql: 'select 1',
        parameters: [],
        secret: false,
        durationMs: 1,
        error,
      }),
    );

    const query = spans().filter((span) => span.kind === SpanKind.CLIENT && span.name === 'SELECT');

    expect(query.map((span) => [span.status.code, span.attributes['error.type']])).toEqual([[SpanStatusCode.ERROR, '_OTHER']]);
  });

  it('a 5xx whose path cannot be redacted: still a failed span', async () => {
    const redactor = new Redactor();

    redactor.path = () => {
      throw new Error('no path');
    };

    const { app } = await boot(undefined, { redactor });

    await run(app, 'http.request', {
      requestId: 'r-1',
      method: 'GET',
      path: '/fail',
      url: 'http://localhost/fail',
      headers: new Headers(),
      inProcess: false,
      status: 500,
    });

    expect(spans().map((span) => [span.status.code, span.attributes['error.type']])).toEqual([[SpanStatusCode.ERROR, '500']]);
  });
});
