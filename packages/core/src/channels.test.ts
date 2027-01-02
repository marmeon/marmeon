import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe as subscribeRaw, unsubscribe as unsubscribeRaw } from 'node:diagnostics_channel';
import { describe, expect, expectTypeOf, it, onTestFinished } from 'vitest';
import { createApplication, type Application } from './application.ts';
import {
  channels,
  messageBase,
  publishEnded,
  trace,
  type ChannelMessage,
  type DbQueryMessage,
  type HttpRequestMessage,
  type LogMessage,
} from './channels.ts';
import { EventDispatcher, EventRegistry, listen } from './events.ts';
import { EventFake } from './events-fake.ts';
import { Logger } from './logger.ts';
import { Redactor } from './redact.ts';
import { showInstead } from './shown-errors.ts';
import { runWithJob, runWithRequest } from './request-context.ts';
import { collectUnhandledRejections, settle } from './test-helpers/failing-logger.ts';

const boot = () => createApplication({ root: import.meta.dirname, discover: false }, { env: {} });

/** A query message as the database would publish it — for the app given. */
function query(app: Application, sql = 'select 1'): DbQueryMessage {
  return { ...messageBase(app), connection: 'default', driver: 'sqlite', sql, parameters: [], secret: false, durationMs: 1.5 };
}

const boom = (): never => {
  throw new Error('unreadable');
};

/** What nobody can read, as factories: the printers of the test runner would read a value handed to them. */
const UNREADABLE = [
  { what: 'an object without a prototype', make: () => Object.create(null) as unknown, said: 'an error' },
  {
    what: 'an error whose stack and message getters throw',
    make: () => Object.defineProperties(new Error(), { stack: { get: boom }, message: { get: boom } }) as unknown,
    said: 'Error',
  },
  {
    what: 'a revoked proxy',
    make: () => {
      const { proxy, revoke } = Proxy.revocable({}, {});

      revoke();

      return proxy as unknown;
    },
    said: 'an error',
  },
];

describe('channels.subscribe', () => {
  it("passes on only its own app's messages — two apps in one process never see each other's", async () => {
    const one = await boot();
    const two = await boot();
    const seen: string[] = [];
    const off = channels.subscribe(one, 'db.query', { end: (message) => void seen.push(message.sql) });

    try {
      publishEnded(channels.tracing('db.query'), query(one, 'select one'));
      publishEnded(channels.tracing('db.query'), query(two, 'select two'));
    } finally {
      off();
    }

    expect(seen).toEqual(['select one']);
  });

  it('returns off(): afterwards the channel has no subscriber again (and off twice is harmless)', async () => {
    const app = await boot();
    const tracing = channels.tracing('queue.job');

    expect(tracing.hasSubscribers).toBe(false);
    const off = channels.subscribe(app, 'queue.job', { start: () => {}, end: () => {}, error: () => {} });

    expect(tracing.hasSubscribers).toBe(true);
    off();
    off();
    expect(tracing.hasSubscribers).toBe(false);
  });

  it('start, end and error map onto the TracingChannel — end once, after it ended, with durationMs', async () => {
    const app = await boot();
    const events: string[] = [];
    const off = channels.subscribe(app, 'live.refresh', {
      start: (message) => void events.push(`start ${message.channel} ${message.durationMs === undefined}`),
      end: (message) =>
        void events.push(`end ${message.channel} ${typeof message.durationMs} ${message.error === undefined ? 'ok' : 'failed'}`),
      error: (message) => void events.push(`error ${message.channel} ${(message.error as Error).message}`),
    });

    try {
      const tracing = channels.tracing('live.refresh');

      expect(await trace(tracing, { ...messageBase(app), channel: 'users.1', only: null }, async () => 'sent')).toBe('sent');
      await expect(
        trace(tracing, { ...messageBase(app), channel: 'users.2', only: null }, async () =>
          Promise.reject(new Error('redis is down')),
        ),
      ).rejects.toThrow('redis is down');
    } finally {
      off();
    }

    expect(events).toEqual([
      'start users.1 true',
      'end users.1 number ok',
      'start users.2 true',
      'error users.2 redis is down',
      'end users.2 number failed',
    ]);
  });

  it('a subscriber that throws is a process warning — the operation goes on', async () => {
    const app = await boot();
    const warnings: string[] = [];
    const onWarning = (warning: Error) => void warnings.push(warning.message);

    process.on('warning', onWarning);
    const off = channels.subscribe(app, 'render.ssr', {
      start: () => {
        throw new Error('the recorder is full');
      },
    });

    try {
      const result = await trace(
        channels.tracing('render.ssr'),
        { ...messageBase(app), component: 'Home', complete: false },
        async () => 'html',
      );

      expect(result).toBe('html');
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      off();
      process.off('warning', onWarning);
    }

    expect(
      warnings.some((warning) => warning.startsWith('A subscriber of marmeon:render.ssr failed: Error: the recorder is full')),
    ).toBe(true);
  });

  it.each(UNREADABLE)(
    'a subscriber that throws what cannot be read is a process warning — the operation goes on: $what',
    async ({ make, said }) => {
      const app = await boot();
      const warnings: string[] = [];
      const onWarning = (warning: Error) => void warnings.push(warning.message);

      process.on('warning', onWarning);
      const off = channels.subscribe(app, 'render.ssr', {
        start: () => {
          throw make();
        },
      });

      try {
        const result = await trace(
          channels.tracing('render.ssr'),
          { ...messageBase(app), component: 'Home', complete: false },
          async () => 'html',
        );

        expect(result).toBe('html');
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        off();
        process.off('warning', onWarning);
      }

      expect(warnings).toContain(`A subscriber of marmeon:render.ssr failed: ${said}`);
    },
  );

  it('plain channels take one handler; unknown names and the wrong handler shape are errors', async () => {
    const app = await boot();
    const entries: LogMessage[] = [];
    const off = channels.subscribe(app, 'log', (entry) => void entries.push(entry));

    app.container.make(Logger).child({ channel: 'http' }).warn('slow', { ms: 900 });
    off();
    app.container.make(Logger).warn('after off');
    expect(entries.map(({ level, message, context }) => ({ level, message, context }))).toEqual([
      { level: 'warn', message: 'slow', context: { channel: 'http', ms: 900 } },
    ]);
    expect(() => channels.subscribe(app, 'db.querry' as never, {} as never)).toThrow(
      'There is no channel "db.querry". Channels: http.request, db.query,',
    );
    expect(() => channels.subscribe(app, 'log', {} as never)).toThrow(
      "channels.subscribe(app, 'log', handler): give a function — log is a plain channel.",
    );
    expect(() => channels.subscribe(app, 'db.query', (() => {}) as never)).toThrow(
      "channels.subscribe(app, 'db.query', handlers): give { start?, end?, error? }.",
    );
  });

  it('the messages are typed per channel', () => {
    expectTypeOf<ChannelMessage<'db.query'>>().toEqualTypeOf<DbQueryMessage>();
    expectTypeOf<ChannelMessage<'http.request'>>().toEqualTypeOf<HttpRequestMessage>();
    expectTypeOf<ChannelMessage<'log'>>().toEqualTypeOf<LogMessage>();
    // Checked by the compiler only — never run.
    const typeOnly = () => {
      // @ts-expect-error — a query message has no route.
      channels.subscribe({} as Application, 'db.query', { end: (message) => message.route });
      // @ts-expect-error — no such channel.
      channels.subscribe({} as Application, 'db.querry', {});
      // @ts-expect-error — a plain channel takes one handler.
      channels.subscribe({} as Application, 'log', { end: () => {} });
    };

    expect(typeOnly).toBeTypeOf('function');
  });
});

describe('messages', () => {
  it('say where they happen: the request, the job (by the context)', async () => {
    const app = await boot();
    const inRequest = runWithRequest({ requestId: 'req-7' }, () => messageBase(app));
    const inJob = runWithJob({ job: 'stats', jobId: 'job-9', attempt: 1 }, () => messageBase(app));

    expect(inRequest).toMatchObject({ app, requestId: 'req-7' });
    expect(inRequest).not.toHaveProperty('jobId');
    expect(inJob).toMatchObject({ app, jobId: 'job-9' });
    expect(inJob).not.toHaveProperty('requestId');
    expect(Math.abs(inJob.startedAt - Date.now())).toBeLessThan(1000);
  });

  it('are counted per app — the proof that nothing is built while nobody listens', async () => {
    const app = await boot();
    const logger = app.container.make(Logger);

    logger.info('nobody listens');
    expect(channels.built(app)).toBe(0);
    const off = channels.subscribe(app, 'log', () => {});

    logger.info('somebody listens');
    off();
    expect(channels.built(app)).toBe(1);
  });

  it("the raw TracingChannel: every app's messages", async () => {
    const one = await boot();
    const two = await boot();
    const seen: Application[] = [];
    const raw = (message: unknown) => void seen.push((message as { app: Application }).app);

    subscribeRaw('tracing:marmeon:db.query:asyncEnd', raw);
    try {
      publishEnded(channels.tracing('db.query'), query(one));
      publishEnded(channels.tracing('db.query'), query(two));
    } finally {
      unsubscribeRaw('tracing:marmeon:db.query:asyncEnd', raw);
    }

    expect(seen).toEqual([one, two]);
  });
});

describe("channels.around: an operation's work in a context of the subscriber's", () => {
  it("runs the work inside the wrapper — what happens there sees the wrapper's context; other apps' operations do not", async () => {
    const one = await boot();
    const two = await boot();
    const store = new AsyncLocalStorage<string>();
    const seen: (string | undefined)[] = [];
    const work = async () => {
      // oxlint-disable-next-line unicorn/no-unnecessary-await -- yields once, so the store must survive a microtask
      await null;
      seen.push(store.getStore());

      return 'sent';
    };
    // A wrapper only runs while the channel has a subscriber (the operation is traced only then).
    const offs = [
      channels.subscribe(one, 'live.refresh', {}),
      channels.around(one, 'live.refresh', (message, run) => store.run(`span of ${message.channel}`, run)),
    ];

    try {
      const tracing = channels.tracing('live.refresh');

      expect(await trace(tracing, { ...messageBase(one), channel: 'users.1', only: null }, work)).toBe('sent');
      expect(await trace(tracing, { ...messageBase(two), channel: 'users.2', only: null }, work)).toBe('sent');
    } finally {
      offs.forEach((off) => off());
    }

    expect(await trace(channels.tracing('live.refresh'), { ...messageBase(one), channel: 'users.3', only: null }, work)).toBe(
      'sent',
    );
    expect(seen).toEqual(['span of users.1', undefined, undefined]);
  });

  it('the work runs exactly once — also when a wrapper throws before it, or never calls run (a process warning each)', async () => {
    const app = await boot();
    const warnings: string[] = [];
    const onWarning = (warning: Error) => void warnings.push(warning.message);

    process.on('warning', onWarning);
    let runs = 0;
    const work = async () => {
      runs++;

      return runs;
    };
    const offs = [channels.subscribe(app, 'mail.send', {})];

    try {
      const tracing = channels.tracing('mail.send');
      const message = () => ({ ...messageBase(app), mailable: 'WelcomeMail', mode: 'send' as const });

      offs.push(
        channels.around(app, 'mail.send', () => {
          throw new Error('the tracer is broken');
        }),
      );
      expect(await trace(tracing, message(), work)).toBe(1);
      offs.pop()!();
      offs.push(channels.around(app, 'mail.send', () => {}));
      expect(await trace(tracing, message(), work)).toBe(2);
      offs.pop()!();
      // Called twice: the work still runs once.
      offs.push(
        channels.around(app, 'mail.send', (_message, run) => {
          run();
          run();
        }),
      );
      expect(await trace(tracing, message(), work)).toBe(3);
      // The operation's own failure stays its own.
      offs.push(channels.around(app, 'mail.send', (_message, run) => void run()));
      await expect(trace(tracing, message(), async () => Promise.reject(new Error('smtp is down')))).rejects.toThrow(
        'smtp is down',
      );
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      offs.forEach((off) => off());
      process.off('warning', onWarning);
    }

    expect(runs).toBe(3);
    expect(
      warnings.filter((warning) => warning.startsWith('A wrapper of marmeon:mail.send failed: Error: the tracer is broken')),
    ).toHaveLength(1);
    expect(
      warnings.filter((warning) => warning === 'A wrapper of marmeon:mail.send did not run the operation; it ran without it.'),
    ).toHaveLength(2);
  });

  describe.each(UNREADABLE)('a wrapper that throws $what', ({ make, said }) => {
    it.each(['before', 'after'] as const)('does not touch the operation when it throws %s run()', async (when) => {
      const app = await boot();
      const warnings: string[] = [];
      const onWarning = (warning: Error) => void warnings.push(warning.message);
      let runs = 0;

      process.on('warning', onWarning);
      // A wrapper only runs while the channel has a subscriber.
      const offs = [
        channels.subscribe(app, 'mail.send', {}),
        channels.around(app, 'mail.send', (_message, run) => {
          if (when === 'after') void run();

          throw make();
        }),
      ];

      try {
        const result = await trace(
          channels.tracing('mail.send'),
          { ...messageBase(app), mailable: 'WelcomeMail', mode: 'send' as const },
          async () => {
            runs++;

            return 'sent';
          },
        );

        expect(result).toBe('sent');
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        offs.forEach((off) => off());
        process.off('warning', onWarning);
      }

      expect(runs).toBe(1);
      expect(warnings.filter((warning) => warning.startsWith('A wrapper of marmeon:mail.send failed'))).toEqual([
        `A wrapper of marmeon:mail.send failed: ${said}`,
      ]);
    });
  });

  it('is typed per channel; db.query has none (it is published after the statement ran)', () => {
    const typeOnly = () => {
      channels.around({} as Application, 'http.request', (request, run) => (request.method === 'GET' ? run() : run()));
      // @ts-expect-error — a request message has no sql.
      channels.around({} as Application, 'http.request', (request) => request.sql);
      // @ts-expect-error — a plain channel is never wrapped.
      channels.around({} as Application, 'log', () => {});
    };

    expect(typeOnly).toBeTypeOf('function');
  });
});

describe('marmeon:event — app events for observers', () => {
  class Registered {
    static readonly event = 'auth.registered';
    readonly #event = true;
    readonly userId: number;
    constructor(userId: number) {
      this.userId = userId;
    }
  }
  class Plain {
    readonly #event = true;
  }

  it('publishes every dispatch with its name and listeners — also one a test fake holds back; nothing is built without a subscriber', async () => {
    const ran: number[] = [];
    const app = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        listeners: [listen(Registered, (event) => void ran.push(event.userId))],
      },
      { env: {} },
    );
    const dispatcher = app.container.make(EventDispatcher);

    await dispatcher.dispatch(new Registered(1));
    expect(channels.built(app)).toBe(0);

    const seen: { name: string; listeners: readonly string[]; userId: unknown }[] = [];
    const off = channels.subscribe(
      app,
      'event',
      (message) =>
        void seen.push({ name: message.name, listeners: message.listeners, userId: (message.event as Registered).userId }),
    );

    try {
      await dispatcher.dispatch(new Registered(2));
      await dispatcher.dispatch(new Plain());
      // EventFake keeps its one observer slot (it decides whether listeners run) — the channel is beside it.
      const fake = new EventFake(app.container.make(EventRegistry), 'all');

      await new EventDispatcher(app.container.make(EventRegistry), app.container, { app, observer: fake }).dispatch(
        new Registered(3),
      );
      fake.assertDispatched(Registered, (event) => event.userId === 3);
    } finally {
      off();
    }

    expect(seen.map(({ name, userId }) => `${name} ${String(userId)}`)).toEqual([
      'auth.registered 2',
      'Plain undefined',
      'auth.registered 3',
    ]);
    expect(seen[0]!.listeners).toEqual(['(anonymous)']);
    expect(ran).toEqual([1, 2]);
  });
});

describe('trace(): what the message says of a failure', () => {
  /** Traces `operation` on `live.refresh` and gives what the caller got, what the subscribers saw and in which order. */
  async function failing(operation: (app: Application) => Promise<unknown>) {
    const app = await boot();
    const events: string[] = [];
    const seen: unknown[] = [];
    const off = channels.subscribe(app, 'live.refresh', {
      error: (message) => {
        events.push('error');
        seen.push(message.error);
      },
      end: (message) => {
        events.push('end');
        seen.push(message.error);
      },
    });

    try {
      const caught = await operation(app).then(
        () => undefined,
        (error: unknown) => error,
      );

      return { caught, events, seen };
    } finally {
      off();
    }
  }

  const message = (app: Application) => ({ ...messageBase(app), channel: 'users.1', only: null });
  const original = new Error('the value is secret');
  const shown = new Error('left out');
  const reduce = () => shown;

  it('carries the shown error in the message while the promise rejects with the original', async () => {
    const result = await failing((app) =>
      trace(channels.tracing('live.refresh'), message(app), () => Promise.reject(original), undefined, reduce),
    );

    expect(result.caught).toBe(original);
    expect(result.seen).toEqual([shown, shown]);
    expect(result.seen[0]).toBe(shown);
    expect(result.events).toEqual(['error', 'end']);
  });

  it('takes the shown error of the job it runs in', async () => {
    const result = await failing((app) =>
      runWithJob({ job: 'a', jobId: '1', attempt: 1, shown: reduce }, () =>
        trace(channels.tracing('live.refresh'), message(app), () => Promise.reject(original)),
      ),
    );

    expect(result.caught).toBe(original);
    expect(result.seen[0]).toBe(shown);
  });

  it('keeps the error of a job that names none, and of code outside one', async () => {
    const inside = await failing((app) =>
      runWithJob({ job: 'a', jobId: '1', attempt: 1 }, () =>
        trace(channels.tracing('live.refresh'), message(app), () => Promise.reject(original)),
      ),
    );
    const outside = await failing((app) => trace(channels.tracing('live.refresh'), message(app), () => Promise.reject(original)));

    expect(inside.seen[0]).toBe(original);
    expect(outside.seen[0]).toBe(original);
    expect(outside.caught).toBe(original);
  });

  it('shows the error that finish sets the same way', async () => {
    const app = await boot();
    const ended: unknown[] = [];
    const off = channels.subscribe(app, 'live.refresh', { end: (entry) => void ended.push(entry.error) });

    try {
      const value = await trace(
        channels.tracing('live.refresh'),
        message(app),
        async () => 'sent',
        (entry) => {
          entry.error = original;
        },
        reduce,
      );

      expect(value).toBe('sent');
      expect(ended[0]).toBe(shown);
    } finally {
      off();
    }
  });
});

describe('an async handler or wrapper never touches the operation', () => {
  /** Collects the process warnings until the test ends. */
  function collectWarnings(): string[] {
    const warnings: string[] = [];
    const onWarning = (warning: Error) => void warnings.push(warning.message);

    process.on('warning', onWarning);
    onTestFinished(() => void process.off('warning', onWarning));

    return warnings;
  }

  /** A warning is emitted and a rejection nobody handled is reported only a turn later. */
  async function reported(): Promise<void> {
    await settle();
    await settle();
  }

  const rendering = (app: Application) => ({ ...messageBase(app), component: 'Home', complete: false });
  const mail = (app: Application) => ({ ...messageBase(app), mailable: 'WelcomeMail', mode: 'send' as const });
  const ofWrappers = (warnings: string[]) => warnings.filter((warning) => warning.startsWith('A wrapper of'));

  /** An app with a subscriber on `mail.send` (a wrapper only runs then) and the wrappers given, in that order. */
  async function wrapped(...wrappers: Parameters<typeof channels.around<'mail.send'>>[2][]): Promise<Application> {
    const app = await boot();

    onTestFinished(channels.subscribe(app, 'mail.send', {}));
    for (const around of wrappers) onTestFinished(channels.around(app, 'mail.send', around));

    return app;
  }

  const send = <T>(app: Application, operation: () => Promise<T>) => trace(channels.tracing('mail.send'), mail(app), operation);

  it('an async subscriber of a traced operation that rejects is one process warning', async () => {
    const app = await boot();
    const warnings = collectWarnings();
    const unhandled = collectUnhandledRejections();

    onTestFinished(
      channels.subscribe(app, 'render.ssr', {
        start: async () => {
          throw new Error('the recorder is full');
        },
      }),
    );

    expect(await trace(channels.tracing('render.ssr'), rendering(app), async () => 'html')).toBe('html');
    await reported();

    expect(unhandled).toEqual([]);
    expect(
      warnings.filter((warning) => warning.startsWith('A subscriber of marmeon:render.ssr failed: Error: the recorder is full')),
    ).toHaveLength(1);
  });

  it('an async handler of a plain channel that rejects is one process warning', async () => {
    const app = await boot();
    const warnings = collectWarnings();
    const unhandled = collectUnhandledRejections();

    onTestFinished(
      channels.subscribe(app, 'log', async () => {
        throw new Error('the shipper is down');
      }),
    );
    app.container.make(Logger).warn('slow');
    await reported();

    expect(unhandled).toEqual([]);
    expect(
      warnings.filter((warning) => warning.startsWith('A subscriber of marmeon:log failed: Error: the shipper is down')),
    ).toHaveLength(1);
  });

  it.each(UNREADABLE)('an async subscriber that rejects with what cannot be read is a warning: $what', async ({ make, said }) => {
    const app = await boot();
    const warnings = collectWarnings();
    const unhandled = collectUnhandledRejections();

    onTestFinished(
      channels.subscribe(app, 'render.ssr', {
        start: async () => {
          throw make();
        },
      }),
    );

    expect(await trace(channels.tracing('render.ssr'), rendering(app), async () => 'html')).toBe('html');
    await reported();

    expect(unhandled.length).toBe(0);
    expect(warnings).toContain(`A subscriber of marmeon:render.ssr failed: ${said}`);
  });

  it.each(['before', 'after'] as const)('an async wrapper that rejects %s run() is a warning, nothing else', async (when) => {
    const warnings = collectWarnings();
    const unhandled = collectUnhandledRejections();
    const app = await wrapped(async (_message, run) => {
      if (when === 'after') void run();

      throw new Error('the tracer is broken');
    });
    let runs = 0;

    expect(await send(app, async () => ++runs)).toBe(1);
    await reported();

    expect(runs).toBe(1);
    expect(unhandled).toEqual([]);
    expect(
      warnings.filter((warning) => warning.startsWith('A wrapper of marmeon:mail.send failed: Error: the tracer is broken')),
    ).toHaveLength(1);
  });

  it('an async wrapper that rejects while the operation is pending: each keeps its own error', async () => {
    const warnings = collectWarnings();
    const unhandled = collectUnhandledRejections();
    const app = await wrapped(async (_message, run) => {
      void run();

      throw new Error('the tracer is broken');
    });
    const operation = Promise.withResolvers<string>();
    const failure = new Error('smtp is down');
    const caught = send(app, () => operation.promise).catch((error: unknown) => error);

    await reported();
    operation.reject(failure);

    expect(await caught).toBe(failure);
    await reported();
    expect(unhandled).toEqual([]);
    expect(ofWrappers(warnings)).toEqual([expect.stringContaining('failed: Error: the tracer is broken')]);
  });

  it.each([
    { what: 'an Error', wrappers: 1, error: new Error('smtp is down') as unknown },
    { what: 'an Error', wrappers: 2, error: new Error('smtp is down') as unknown },
    { what: 'a string', wrappers: 1, error: 'smtp is down' as unknown },
    { what: 'a string', wrappers: 2, error: 'smtp is down' as unknown },
    { what: 'NaN', wrappers: 1, error: Number.NaN as unknown },
  ])(
    'an async wrapper that awaits run() passes $what of the operation on without failing ($wrappers wrappers)',
    async ({ wrappers, error }) => {
      const warnings = collectWarnings();
      const unhandled = collectUnhandledRejections();
      const around = async (_message: unknown, run: () => unknown) => {
        await run();
      };
      const app = await wrapped(...Array.from({ length: wrappers }, () => around.bind(null)));

      await expect(send(app, () => Promise.reject(error))).rejects.toBe(error);
      await reported();

      expect(unhandled).toEqual([]);
      expect(ofWrappers(warnings)).toEqual([]);
    },
  );

  it('an async wrapper that throws its own error for the one of the operation is a warning', async () => {
    const warnings = collectWarnings();
    const unhandled = collectUnhandledRejections();
    const app = await wrapped(async (_message, run) => {
      try {
        await run();
      } catch {
        throw new Error('the tracer is broken');
      }
    });
    const failure = new Error('smtp is down');

    await expect(send(app, () => Promise.reject(failure))).rejects.toBe(failure);
    await reported();

    expect(unhandled).toEqual([]);
    expect(ofWrappers(warnings)).toEqual([expect.stringContaining('failed: Error: the tracer is broken')]);
  });

  describe.each(['after an await', 'from a timer'] as const)('run() called late, %s', (when) => {
    /** A wrapper that calls `run` only after it returned; `late` resolves with what that call gave. */
    function latecomer() {
      const late = Promise.withResolvers<{ readonly result: unknown } | { readonly thrown: unknown }>();
      const call = (run: () => unknown) => {
        try {
          late.resolve({ result: run() });
        } catch (thrown) {
          late.resolve({ thrown });
        }
      };
      const around = (_message: unknown, run: () => unknown): void => {
        if (when === 'from a timer') setImmediate(call, run);
        else void Promise.resolve().then(() => call(run));
      };

      return { around, late: late.promise };
    }

    it('does not run the operation again and gives its result', async () => {
      collectWarnings();
      const { around, late } = latecomer();
      const app = await wrapped(around);
      let runs = 0;

      expect(await send(app, async () => ++runs)).toBe(1);
      const outcome = await late;

      expect(runs).toBe(1);
      expect(await (outcome as { result: unknown }).result).toBe(1);
    });

    it('leaves nothing unhandled when the operation rejects', async () => {
      collectWarnings();
      const unhandled = collectUnhandledRejections();
      const { around, late } = latecomer();
      const app = await wrapped(around);
      let runs = 0;

      await expect(
        send(app, async () => {
          runs++;

          throw new Error('smtp is down');
        }),
      ).rejects.toThrow('smtp is down');
      await late;
      await reported();

      expect(runs).toBe(1);
      expect(unhandled).toEqual([]);
    });

    it('does not throw or run again when the operation threw synchronously', async () => {
      collectWarnings();
      const unhandled = collectUnhandledRejections();
      const { around, late } = latecomer();
      const app = await wrapped(around);
      const failure = new Error('smtp is down');
      let runs = 0;

      await expect(
        send(app, () => {
          runs++;

          throw failure;
        }),
      ).rejects.toBe(failure);
      const outcome = await late;

      await reported();

      expect(runs).toBe(1);
      await expect((outcome as { result: unknown }).result).rejects.toBe(failure);
      expect(unhandled).toEqual([]);
    });
  });

  it.each([
    { what: 'a wrapper that passes it through', around: (_message: unknown, run: () => unknown) => void run(), warned: [] },
    {
      what: 'an async wrapper',
      around: async (_message: unknown, run: () => unknown) => {
        await run();
      },
      warned: [],
    },
    {
      what: 'a wrapper that catches it',
      around: (_message: unknown, run: () => unknown) => {
        try {
          run();
        } catch {
          // Swallowed: the operation still fails.
        }
      },
      warned: [],
    },
    {
      what: 'a wrapper that catches it and throws its own error',
      around: (_message: unknown, run: () => unknown) => {
        try {
          run();
        } catch {
          throw new Error('the tracer is broken');
        }
      },
      warned: [expect.stringContaining('failed: Error: the tracer is broken')],
    },
  ])('an operation that throws synchronously fails with its own error in $what', async ({ around, warned }) => {
    const warnings = collectWarnings();
    const unhandled = collectUnhandledRejections();
    const app = await wrapped(around);
    const failure = new Error('smtp is down');

    await expect(
      send(app, () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    await reported();

    expect(unhandled).toEqual([]);
    expect(ofWrappers(warnings)).toEqual(warned);
  });

  it('does not wait for a handler or wrapper whose promise never settles', async () => {
    const never = () => new Promise<void>(() => {});
    const app = await wrapped((_message, run) => {
      void run();

      return never();
    });

    onTestFinished(channels.subscribe(app, 'mail.send', { start: never, end: never }));

    expect(await send(app, async () => 'sent')).toBe('sent');
  });

  it('does not start the work of a promise subclass again that a handler returns', async () => {
    const warnings = collectWarnings();
    const unhandled = collectUnhandledRejections();
    let started = 0;

    class Job extends Promise<void> {
      constructor(executor: ConstructorParameters<typeof Promise<void>>[0]) {
        super(executor);
        started++;
      }
    }
    const app = await wrapped();

    onTestFinished(
      channels.subscribe(app, 'mail.send', {
        start: () => new Job((_resolve, reject) => reject(new Error('the queue is full'))),
      }),
    );

    expect(await send(app, async () => 'sent')).toBe('sent');
    await reported();

    expect(started).toBe(1);
    expect(unhandled).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('failed: Error: the queue is full')]);
  });

  it.each(['a handler', 'a wrapper'] as const)(
    'hears of the rejection of a subclass with a constructor of its own shape, returned by %s',
    async (observer) => {
      const warnings = collectWarnings();
      const unhandled = collectUnhandledRejections();

      class Request extends Promise<void> {
        // Takes no executor, so `then` cannot derive from it.
        constructor() {
          super((_resolve, reject) => reject(new Error('the endpoint is down')));
        }
      }
      let returned: Request | undefined;
      const request = () => (returned = new Request());
      const app = await wrapped(
        ...(observer === 'a wrapper'
          ? [
              (_message: unknown, run: () => unknown) => {
                void run();

                return request() as unknown as void;
              },
            ]
          : []),
      );

      if (observer === 'a handler') onTestFinished(channels.subscribe(app, 'mail.send', { start: request }));

      expect(await send(app, async () => 'sent')).toBe('sent');
      await reported();

      expect(unhandled).toEqual([]);
      expect(warnings).toEqual([expect.stringContaining('failed: Error: the endpoint is down')]);
      expect(Object.hasOwn(returned!, 'constructor')).toBe(false);
    },
  );

  it('hears of the rejection of a frozen promise a handler returns', async () => {
    const warnings = collectWarnings();
    const unhandled = collectUnhandledRejections();
    const app = await wrapped();

    onTestFinished(
      channels.subscribe(app, 'mail.send', { start: () => Object.freeze(Promise.reject(new Error('the recorder is full'))) }),
    );

    expect(await send(app, async () => 'sent')).toBe('sent');
    await reported();

    expect(unhandled).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('failed: Error: the recorder is full')]);
  });

  it('leaves a returned promise its own `constructor`', async () => {
    const warnings = collectWarnings();
    const own = { value: class Own {}, configurable: true, enumerable: false, writable: false };
    const returned = Promise.reject(new Error('the recorder is full'));

    Object.defineProperty(returned, 'constructor', own);
    const app = await wrapped();

    onTestFinished(channels.subscribe(app, 'mail.send', { start: () => returned }));

    expect(await send(app, async () => 'sent')).toBe('sent');
    await reported();

    expect(warnings).toEqual([expect.stringContaining('failed: Error: the recorder is full')]);
    expect(Object.getOwnPropertyDescriptor(returned, 'constructor')).toEqual(own);
  });

  it('keeps the operation when a returned promise cannot be derived from at all', async () => {
    const app = await wrapped((_message, run) => {
      void run();
      // Never settles: nothing can take its rejection.
      const sealed = new Promise<void>(() => {});

      Object.defineProperty(sealed, 'constructor', { get: boom });

      return sealed as unknown as void;
    });

    expect(await send(app, async () => 'sent')).toBe('sent');
  });

  it('never calls a returned thenable, and says nothing about a returned revoked proxy', async () => {
    const warnings = collectWarnings();
    let calls = 0;
    // oxlint-disable-next-line unicorn/no-thenable -- a lazy thenable, such as a query builder, is the case
    const thenable = () => ({ then: () => void calls++ });
    const revoked = () => {
      const { proxy, revoke } = Proxy.revocable({}, {});

      revoke();

      return proxy;
    };

    for (const returned of [thenable, revoked]) {
      // Not async: an async function would resolve the value itself.
      const app = await wrapped((_message, run) => {
        void run();

        return returned() as unknown as void;
      });

      onTestFinished(channels.subscribe(app, 'mail.send', { start: () => returned() as unknown as void }));

      expect(await send(app, async () => 'sent')).toBe('sent');
    }

    await reported();

    expect(calls).toBe(0);
    expect(warnings.filter((warning) => warning.includes('marmeon:mail.send'))).toEqual([]);
  });
});

describe('a warning about a failing observer masks secrets', () => {
  const PASSWORD = ['hunter2', 'secret'].join('');
  const PARTNER = ['PARTNER', '482913'].join('-');
  const failure = () => new Error(`no connection: postgres://app:${PASSWORD}@db/app for ${PARTNER}`);
  const definition = { root: import.meta.dirname, discover: false, redact: { patterns: [/PARTNER-\d{6}/] } };
  const ruled = () => createApplication(definition, { env: {} });
  const rendering = (app: Application) => ({ ...messageBase(app), component: 'Home', complete: false });

  /** Collects the warnings about observers until the test ends. */
  function collectWarnings(): string[] {
    const warnings: string[] = [];
    const onWarning = (warning: Error) => {
      if (warning.name === 'MarmeonDiagnosticsWarning') warnings.push(warning.message);
    };

    process.on('warning', onWarning);
    onTestFinished(() => void process.off('warning', onWarning));

    return warnings;
  }

  /** A warning is emitted and a rejection nobody handled is reported only a turn later. */
  async function reported(): Promise<void> {
    await settle();
    await settle();
  }

  const render = (app: Application) => trace(channels.tracing('render.ssr'), rendering(app), async () => 'html');

  const subscriber = (app: Application, handler: () => void) =>
    onTestFinished(channels.subscribe(app, 'render.ssr', { start: handler }));
  const wrapper = (app: Application, around: Parameters<typeof channels.around<'render.ssr'>>[2]) => {
    onTestFinished(channels.around(app, 'render.ssr', around));
  };

  const OBSERVERS = [
    {
      what: 'a subscriber that throws',
      said: 'A subscriber of marmeon:render.ssr failed: ',
      attach: (app: Application) =>
        subscriber(app, () => {
          throw failure();
        }),
      run: render,
    },
    {
      what: 'an async subscriber that rejects',
      said: 'A subscriber of marmeon:render.ssr failed: ',
      attach: (app: Application) =>
        subscriber(app, async () => {
          throw failure();
        }),
      run: render,
    },
    {
      what: "a plain channel's handler",
      said: 'A subscriber of marmeon:log failed: ',
      attach: (app: Application) =>
        onTestFinished(
          channels.subscribe(app, 'log', () => {
            throw failure();
          }),
        ),
      run: async (app: Application) => {
        channels.event('log').publish({ ...messageBase(app), level: 'warn', message: 'slow', context: {} });

        return 'html';
      },
    },
    {
      what: 'a wrapper that throws',
      said: 'A wrapper of marmeon:render.ssr failed: ',
      attach: (app: Application) =>
        wrapper(app, (_message, run) => {
          void run();

          throw failure();
        }),
      run: render,
    },
    {
      what: 'an async wrapper that rejects',
      said: 'A wrapper of marmeon:render.ssr failed: ',
      attach: (app: Application) =>
        wrapper(app, async (_message, run) => {
          void run();

          throw failure();
        }),
      run: render,
    },
  ];

  it.each(OBSERVERS)('$what', async ({ said, attach, run }) => {
    const app = await ruled();
    const warnings = collectWarnings();

    attach(app);
    expect(await run(app)).toBe('html');
    await reported();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.startsWith(`${said}Error: no connection: `)).toBe(true);
    expect(warnings[0]).toContain('postgres://app:');
    expect(warnings[0]).toContain('@db/app');
    expect(warnings[0]).not.toContain(PASSWORD);
    expect(warnings[0]).not.toContain(PARTNER);
  });

  it("by the names and patterns the app's redactor has", async () => {
    const app = await ruled();
    const warnings = collectWarnings();
    const value = ['DE44', '500105175407324931'].join('');

    app.container.make(Redactor).addKeys('iban');
    subscriber(app, () => {
      throw new Error(`refused: iban=${value} of ${PARTNER}`);
    });
    await render(app);
    await reported();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('refused: iban=');
    expect(warnings[0]).not.toContain(value);
    expect(warnings[0]).not.toContain(PARTNER);
  });

  it("by each app's own rules", async () => {
    const one = await createApplication({ ...definition, redact: { patterns: [/ONE-\d+/] } }, { env: {} });
    const two = await createApplication({ ...definition, redact: { patterns: [/TWO-\d+/] } }, { env: {} });
    const warnings = collectWarnings();

    for (const [app, name] of [
      [one, 'first'],
      [two, 'second'],
    ] as const)
      subscriber(app, () => {
        throw new Error(`${name} saw ONE-1 and TWO-2`);
      });
    await render(one);
    await render(two);
    await reported();

    expect(warnings.map((warning) => warning.split('\n')[0])).toEqual([
      'A subscriber of marmeon:render.ssr failed: Error: first saw [redacted] and TWO-2',
      'A subscriber of marmeon:render.ssr failed: Error: second saw ONE-1 and [redacted]',
    ]);
  });

  const BROKEN = [
    {
      what: 'throws in text()',
      broken: (app: Application) => {
        app.container.make(Redactor).text = () => {
          throw new Error('redactor broke');
        };
      },
    },
    {
      what: 'cannot be built',
      broken: (app: Application) => {
        app.container.bind(Redactor, () => {
          throw new Error('redactor broke');
        });
      },
    },
    {
      what: 'is built by an async factory',
      broken: (app: Application) => {
        app.container.bind(Redactor, (async () => new Redactor()) as unknown as () => Redactor);
      },
    },
    {
      what: 'has a text() that rejects',
      broken: (app: Application) => {
        app.container.make(Redactor).text = (async () => {
          throw new Error('redactor broke');
        }) as unknown as Redactor['text'];
      },
    },
    {
      what: 'answers with no string',
      broken: (app: Application) => {
        app.container.make(Redactor).text = () => undefined as unknown as string;
      },
    },
    { what: 'is unbound', broken: (app: Application) => void app.container.unbind(Redactor) },
  ];

  it.each(BROKEN)("with the definition's rules when the app's redactor $what", async ({ broken }) => {
    const app = await ruled();
    const warnings = collectWarnings();
    const unhandled = collectUnhandledRejections();

    subscriber(app, () => {
      throw failure();
    });
    await broken(app);

    expect(await render(app)).toBe('html');
    await reported();

    expect(unhandled).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('postgres://app:');
    expect(warnings[0]).not.toContain(PASSWORD);
    expect(warnings[0]).not.toContain(PARTNER);
  });

  it("by the app's redactor after the app was shut down", async () => {
    const app = await ruled();
    const warnings = collectWarnings();
    const value = ['DE44', '500105175407324931'].join('');

    app.container.make(Redactor).addKeys('iban');
    subscriber(app, () => {
      throw new Error(`refused: iban=${value}`);
    });
    await app.shutdown();

    expect(await render(app)).toBe('html');
    await reported();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('refused: iban=');
    expect(warnings[0]).not.toContain(value);
  });

  it.each([
    {
      what: 'a subscriber',
      attach: (app: Application, error: Error) =>
        subscriber(app, () => {
          throw error;
        }),
      said: 'A subscriber of marmeon:render.ssr failed: Error: left out',
    },
    {
      what: 'a wrapper',
      attach: (app: Application, error: Error) =>
        wrapper(app, (_message, run) => {
          void run();

          throw error;
        }),
      said: 'A wrapper of marmeon:render.ssr failed: Error: left out',
    },
  ])('shows what stands for the error $what threw', async ({ attach, said }) => {
    const app = await ruled();
    const warnings = collectWarnings();
    const error = new Error('got payload-marker-77');

    showInstead(error, new Error('left out'));
    attach(app, error);
    expect(await render(app)).toBe('html');
    await reported();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.startsWith(said)).toBe(true);
    expect(warnings[0]).not.toContain('payload-marker-77');
  });

  it("does not ask the app's redactor again while it is being asked", async () => {
    const app = await ruled();
    const warnings = collectWarnings();
    let built = 0;

    app.container.bind(Redactor, () => {
      // Bounded, so that a redactor asked over and over fails the count below rather than the stack.
      if (++built <= 20) channels.event('log').publish({ ...messageBase(app), level: 'warn', message: 'built', context: {} });

      return new Redactor({ patterns: [/PARTNER-\d{6}/] });
    });
    onTestFinished(
      channels.subscribe(app, 'log', () => {
        throw failure();
      }),
    );
    subscriber(app, () => {
      throw failure();
    });

    expect(await render(app)).toBe('html');
    await reported();

    expect(built).toBe(1);
    expect(warnings.map((warning) => warning.split(' failed:')[0])).toEqual([
      'A subscriber of marmeon:log',
      'A subscriber of marmeon:render.ssr',
    ]);
    for (const warning of warnings) {
      expect(warning).not.toContain(PASSWORD);
      expect(warning).not.toContain(PARTNER);
    }
  });

  const THROWERS = [
    {
      what: 'a subscriber',
      attach: (app: Application, error: Error) =>
        subscriber(app, () => {
          throw error;
        }),
      said: 'A subscriber of marmeon:render.ssr failed: ',
    },
    {
      what: 'a wrapper',
      attach: (app: Application, error: Error) =>
        wrapper(app, (_message, run) => {
          void run();

          throw error;
        }),
      said: 'A wrapper of marmeon:render.ssr failed: ',
    },
  ];
  const inJob = <T>(shown: (error: unknown) => unknown, fn: () => T): T =>
    runWithJob({ job: 'stats', jobId: 'job-9', attempt: 1, shown }, fn);

  it.each(THROWERS)('shows what the job it runs in shows of the error $what threw', async ({ attach, said }) => {
    const app = await ruled();
    const warnings = collectWarnings();
    const error = new Error('got payload-marker-77');

    attach(app, error);
    const result = await inJob(
      (thrown) => (thrown === error ? new Error('left out') : thrown),
      () => render(app),
    );

    expect(result).toBe('html');
    await reported();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.startsWith(`${said}Error: left out`)).toBe(true);
    expect(warnings[0]).not.toContain('payload-marker-77');
  });

  it.each(THROWERS)("leaves the error out when the job's `shown` throws as $what fails", async ({ attach, said }) => {
    const app = await ruled();
    const warnings = collectWarnings();

    attach(app, new Error('got payload-marker-78'));
    const result = await inJob(
      () => {
        throw new Error('shown broke');
      },
      () => render(app),
    );

    expect(result).toBe('html');
    await reported();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toBe(`${said}[redacted]`);
  });

  it("asks one app's redactor while another app's is being asked", async () => {
    const one = await ruled();
    const two = await ruled();
    const warnings = collectWarnings();
    const value = ['PID', '482913'].join('-');

    two.container.make(Redactor).addKeys('partnerid');
    subscriber(two, () => {
      throw new Error(`refused: partnerid=${value}`);
    });
    one.container.bind(Redactor, () => {
      channels.tracing('render.ssr').start.publish(rendering(two));

      return new Redactor();
    });
    subscriber(one, () => {
      throw new Error('the recorder is full');
    });

    expect(await render(one)).toBe('html');
    await reported();

    const ofTwo = warnings.filter((warning) => warning.includes('refused: partnerid='));

    expect(ofTwo).toHaveLength(1);
    expect(ofTwo[0]).not.toContain(value);
  });

  it('looks the redactor up only when an observer failed', async () => {
    const app = await ruled();
    const warnings = collectWarnings();
    let built = 0;
    let heard = 0;

    app.container.bind(Redactor, () => {
      built++;

      return new Redactor();
    });
    subscriber(app, () => void heard++);
    onTestFinished(channels.around(app, 'render.ssr', (_message, run) => void run()));
    for (let index = 0; index < 20; index++) await render(app);

    expect(heard).toBe(20);
    expect(built).toBe(0);
    subscriber(app, () => {
      throw failure();
    });
    await render(app);
    await reported();

    expect(built).toBe(1);
    expect(warnings).toHaveLength(1);
  });
});
