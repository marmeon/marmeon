import { createApplication, Redactor, type Application } from '@marmeon/core';
import { channels, type TracingMessages, type TracingName } from '@marmeon/core/diagnostics';
import { messageBase, trace as traced } from '@marmeon/core/internal';
import { context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { loadOtelApi } from './api.ts';
import { instrument } from './tracer.ts';

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
});
afterAll(() => {
  trace.disable();
  context.disable();
});

/** An app with the instrumentation on, and the instrumentation's `off`. */
async function boot(environment?: string): Promise<{ app: Application; off: () => void }> {
  const app = await createApplication({ root: import.meta.dirname, discover: false, providers: [] }, { env: {} });
  const off = instrument(app, await loadOtelApi(), {
    redactor: new Redactor(),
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

const recipients = ['ada@example.com', 'grace@example.com'];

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
      ...(
        [
          'http.request',
          'db.query',
          'queue.dispatch',
          'queue.job',
          'schedule.task',
          'mail.send',
          'notification.send',
          'live.refresh',
          'render.ssr',
        ] as const
      ).map((name) => [name, channels.tracing(name).hasSubscribers]),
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
});
