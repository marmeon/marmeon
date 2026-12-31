import { readdirSync, readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import {
  Clock,
  createApplication,
  EventDispatcher,
  inTransaction,
  listen,
  Logger,
  type Application,
  type EventPayload,
  type ModuleDefinition,
  type StandardSchemaV1,
} from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { migrate, silent } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import { JobQueued } from './events.ts';
import { QueueFake } from './fake.ts';
import { Queue, QueueServiceProvider } from './index.ts';
import { RECORD_OPTIONS } from './queue.ts';
import { QueueSetupError } from './registry.ts';
import { JobPayloadError } from './runner.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// Queued listeners: `static queue` on a listener class — the dispatcher queues a `marmeon.listener` job with the
// event's payload (its `static schema`), a worker runs the listener with it.

const FORMATS = new URL('./__fixtures__/formats/', import.meta.url);
const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

class Seen {
  readonly entries: { listener: string; payload: unknown; inTransaction: boolean; unit: string }[] = [];
}
/** Scoped: one per job attempt. */
class UnitOfWork {
  readonly id = crypto.randomUUID();
}

/** An event with a field the schema pins to a few values: its message quotes what it rejects. */
class OrderPaid {
  static readonly event = 'shop.order-paid';
  static readonly schema = v.object({ status: v.picklist(['paid', 'refunded']) });
  readonly #event = true;
  readonly status: 'paid' | 'refunded' = 'paid';
}
export class NoteOrderPaid {
  static readonly listener = 'shop.note-order-paid';
  static readonly queue = {};
  handle(): void {}
}

class OrderShipped {
  static readonly event = 'shop.order-shipped';
  static readonly schema = v.object({ orderId: v.string() });
  readonly #event = true;
  readonly orderId: string;
  readonly customer: { readonly name: string };
  constructor(orderId: string) {
    this.orderId = orderId;
    this.customer = { name: 'Ada' };
  }
}

export class SendShippingMail {
  static readonly listener = 'shop.send-shipping-mail';
  static readonly queue = { queue: 'mail', tries: 3, backoff: [10, { minutes: 1 }] };
  readonly #seen: Seen;
  readonly #unit: UnitOfWork;
  constructor(seen: Seen, unit: UnitOfWork) {
    this.#seen = seen;
    this.#unit = unit;
  }

  async handle(payload: EventPayload<typeof OrderShipped>): Promise<void> {
    this.#seen.entries.push({ listener: 'SendShippingMail', payload, inTransaction: inTransaction(), unit: this.#unit.id });
  }
}

/** On the default queue. */
export class UpdateWarehouse {
  static readonly listener = 'shop.update-warehouse';
  static readonly queue = {};
  readonly #seen: Seen;
  constructor(seen: Seen) {
    this.#seen = seen;
  }

  handle(payload: EventPayload<typeof OrderShipped>): void {
    this.#seen.entries.push({ listener: 'UpdateWarehouse', payload, inTransaction: inTransaction(), unit: '' });
  }
}

async function app(
  options: { listeners?: ModuleDefinition['listeners']; fake?: boolean; logger?: Logger } = {},
): Promise<Application & { seen: Seen; clock: TestClock }> {
  const seen = new Seen();
  const clock = new TestClock();
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-listeners-'),
      discover: false,
      providers: [DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider],
      modules: [
        {
          name: 'shop',
          listeners: options.listeners ?? [listen(OrderShipped, SendShippingMail), listen(OrderShipped, UpdateWarehouse)],
        },
      ],
    },
    {
      env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', APP_KEY: KEY, NODE_ENV: 'test' },
      override: (container) => {
        container.instance(Clock, clock);
        container.instance(Seen, seen);
        container.scoped(UnitOfWork);
        container.instance(Logger, options.logger ?? silent);
        if (options.fake) container.instance(Queue, new QueueFake(container));
      },
    },
  );

  await migrate(application.container.make(Connections));

  return Object.assign(application, { seen, clock });
}

const jobRows = async (application: Application) =>
  (
    await sql<{ queue: string; payload: string }>`select queue, payload from jobs order by id`.execute(
      application.container.make(Connections).get(),
    )
  ).rows;

describe('queued listeners', () => {
  it('are queued as an encrypted marmeon.listener job with the event payload — and a worker runs them in a scope of their own', async () => {
    await using application = await app();
    await application.container.createScope().make(EventDispatcher).dispatch(new OrderShipped('order-77'));

    const rows = await jobRows(application);

    expect(rows.map((row) => row.queue)).toEqual(['mail', 'default']);
    const record = JSON.parse(rows[0]!.payload) as {
      job: string;
      encrypted: boolean;
      data: unknown;
      tries: number;
      backoff: number[];
    };

    expect(record).toMatchObject({ job: 'marmeon.listener', encrypted: true, tries: 3, backoff: [10, 60] }); // the listener's settings
    expect(rows.map((row) => row.payload).join()).not.toContain('order-77'); // no plaintext payload
    expect(application.seen.entries).toEqual([]);

    // A worker on every queue: the job queued first runs first — the mail, then the default queue's.
    const result = await application.container.make(QueueConnections).worker('database', 10).run({ stopWhenEmpty: true });

    expect(result).toMatchObject({ processed: 2, failed: 0 });
    expect(
      application.seen.entries.map(({ listener, payload, inTransaction }) => ({ listener, payload, inTransaction })),
    ).toEqual([
      { listener: 'SendShippingMail', payload: { orderId: 'order-77' }, inTransaction: false }, // only what the schema reads — not the customer
      { listener: 'UpdateWarehouse', payload: { orderId: 'order-77' }, inTransaction: false },
    ]);
  });

  it('are part of the transaction around the dispatch: the job rows are written inside it — atomic with the data — and a rollback drops them', async () => {
    await using application = await app();
    const connections = application.container.make(Connections);
    const inside: string[][] = [];

    await connections.transaction(async () => {
      await application.container.createScope().make(EventDispatcher).dispatch(new OrderShipped('order-1'));
      inside.push((await jobRows(application)).map((row) => row.queue));
    });
    // Both jobs exist inside the transaction (never written after the commit: a crash in between would lose them).
    expect(inside.map((queues) => [...queues].sort())).toEqual([['default', 'mail']]);
    expect((await jobRows(application)).map((row) => row.queue).sort()).toEqual(['default', 'mail']);

    await sql`delete from jobs`.execute(connections.get());
    await expect(
      connections.transaction(async () => {
        await application.container.createScope().make(EventDispatcher).dispatch(new OrderShipped('order-2'));
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    expect(await jobRows(application)).toEqual([]);
  });

  it('show up in the QueueFake (assertListenerQueued) — and app.queue.work() runs them for real', async () => {
    await using application = await app({ fake: true });
    await application.container.createScope().make(EventDispatcher).dispatch(new OrderShipped('order-5'));
    const queue = application.container.make(Queue) as QueueFake;

    queue
      .assertListenerQueued(SendShippingMail, { orderId: 'order-5' })
      .assertListenerQueued(UpdateWarehouse)
      .assertListenerNotQueued(SendShippingMail, { orderId: 'other' });
    expect(queue.listenerQueued(SendShippingMail).map((entry) => entry.dispatched.queue)).toEqual(['mail']);
    expect(() => queue.assertListenerQueued(SendShippingMail, { orderId: 'other' })).toThrow(
      'Expected the queued listener shop.send-shipping-mail to be queued with a matching payload. Queued listeners: shop.send-shipping-mail, shop.update-warehouse.',
    );
    expect(
      queue
        .pending()
        .map((entry) => entry.payload)
        .join(),
    ).not.toContain('order-5'); // encrypted in the fake's queue too

    expect(await queue.work()).toMatchObject({ processed: 2, failed: 0 });
    expect(application.seen.entries.map((entry) => entry.payload)).toEqual([{ orderId: 'order-5' }, { orderId: 'order-5' }]);
    expect(application.seen.entries.find((entry) => entry.listener === 'SendShippingMail')!.unit).toMatch(/^[0-9a-f-]{36}$/); // built in the job's scope
  });

  it('match a queued listener in the QueueFake by the class, not by its name: a subclass inheriting the name is another listener', async () => {
    class Sub extends SendShippingMail {}
    await using application = await app({ fake: true });
    await application.container.createScope().make(EventDispatcher).dispatch(new OrderShipped('order-6'));
    const queue = application.container.make(Queue) as QueueFake;

    queue.assertListenerQueued(SendShippingMail);
    expect(queue.listenerQueued(Sub as never)).toEqual([]);
    queue.assertListenerNotQueued(Sub as never);
  });

  it("hold a queued run whose payload this worker's event schema rejects (a rolling deploy) — it never runs the listener and shows the fields only", async () => {
    await using application = await app({ fake: true });
    const queue = application.container.make(Queue) as QueueFake;
    const { CallQueuedListener } = await import('./listeners.ts');

    await queue.dispatch(
      CallQueuedListener as never,
      { event: 'shop.order-shipped', listener: 'shop.send-shipping-mail', payload: { orderId: 7 } } as never,
      { [RECORD_OPTIONS]: { tries: 3 } } as never,
    );
    expect(await queue.work()).toMatchObject({ failed: 0, released: 1 });
    expect(await queue.failed()).toEqual([]);
    expect(application.seen.entries).toEqual([]);
  });

  it('hold a payload the schema rejects until it fails, and show no value of it in the log, the failed job or the reports', async () => {
    const secret = 'secret-value-91';
    const lines: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (m, c) => void lines.push(`${m} ${JSON.stringify(c ?? {})}`),
      error: (m, c) => void lines.push(`${m} ${JSON.stringify(c ?? {})}`),
      child: () => logger,
    };

    await using application = await app({ listeners: [listen(OrderPaid, NoteOrderPaid)], logger });
    const { CallQueuedListener } = await import('./listeners.ts');

    await application.container
      .make(Queue)
      .dispatch(
        CallQueuedListener as never,
        { event: 'shop.order-paid', listener: 'shop.note-order-paid', payload: { status: secret } } as never,
      );
    const worker = () => application.container.make(QueueConnections).worker('database', 10).run({ stopWhenEmpty: true });

    expect(await worker()).toMatchObject({ failed: 0, released: 1 });
    application.clock.travel({ hours: 7 });
    expect(await worker()).toMatchObject({ failed: 1 });
    const [failed] = await application.container.make(QueueConnections).failed().all();

    expect(failed!.exception).toContain('fields: status');
    expect(failed!.exception).not.toContain(secret);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain(secret);
  });

  it('hold a job naming a listener this app does not have — the class name, as the former release wrote it, included — and run no other listener', async () => {
    await using application = await app({ fake: true });
    const queue = application.container.make(Queue) as QueueFake;
    const { CallQueuedListener } = await import('./listeners.ts');

    for (const listener of ['SendShippingMail', 'shop.renamed-listener']) {
      await queue.dispatch(
        CallQueuedListener as never,
        { event: 'shop.order-shipped', listener, payload: { orderId: 'x' } } as never,
      );
    }

    expect(await queue.work()).toMatchObject({ failed: 0, released: 2 });
    expect(application.seen.entries).toEqual([]);
  });

  it('are found by their static listener: renaming the class changes nothing', async () => {
    class Renamed {
      static readonly listener = 'shop.send-shipping-mail';
      static readonly queue = {};
      readonly #seen: Seen;
      constructor(seen: Seen) {
        this.#seen = seen;
      }

      handle(payload: EventPayload<typeof OrderShipped>): void {
        this.#seen.entries.push({ listener: 'Renamed', payload, inTransaction: false, unit: '' });
      }
    }
    await using application = await app({ listeners: [listen(OrderShipped, Renamed)] });
    await application.container.createScope().make(EventDispatcher).dispatch(new OrderShipped('order-9'));
    expect(JSON.parse((await jobRows(application))[0]!.payload)).toMatchObject({ job: 'marmeon.listener', encrypted: true });
    expect(await application.container.make(QueueConnections).worker('database', 10).run({ stopWhenEmpty: true })).toMatchObject({
      processed: 1,
      failed: 0,
    });
    expect(application.seen.entries.map((entry) => entry.listener)).toEqual(['Renamed']);
  });

  it('read every fixture of the stored job a queued listener leaves', async () => {
    const files = readdirSync(new URL('queued-listener/', FORMATS));

    expect(files).toContain('v1.json');
    for (const name of files) {
      await using application = await app();
      const text = readFileSync(new URL(`queued-listener/${name}`, FORMATS), 'utf8');

      await sql`insert into jobs (queue, payload, attempts, available_at, created_at) values ('default', ${text}, 0, 0, 0)`.execute(
        application.container.make(Connections).get(),
      );
      expect(
        await application.container.make(QueueConnections).worker('database', 10).run({ stopWhenEmpty: true }),
        name,
      ).toMatchObject({ processed: 1, failed: 0 });
      expect(
        application.seen.entries.map((entry) => entry.payload),
        name,
      ).toEqual([{ orderId: 'order-77' }]);
    }
  });

  it('refuse an event their schema rejects — at the dispatch, in the dispatching code', async () => {
    await using application = await app({ fake: true });
    const broken = new OrderShipped('x');

    Object.defineProperty(broken, 'orderId', { value: 42 });
    await expect(application.container.createScope().make(EventDispatcher).dispatch(broken)).rejects.toThrow(
      'OrderShipped cannot be queued for SendShippingMail: The data of the event does not match its schema (fields: orderId).',
    );
  });

  it('fail the start when the event cannot be queued, names collide or static queue is wrong', async () => {
    class NoSchema {
      static readonly event = 'shop.no-schema';
      readonly #event = true;
    }
    class Twin {
      static readonly event = 'shop.order-shipped';
      static readonly schema = v.object({});
      readonly #event = true;
    }
    class Listens {
      static readonly listener = 'shop.listens';
      static readonly queue = { queue: 'mail' };
      handle(): void {}
    }
    class BadTries {
      static readonly listener = 'shop.badtries';
      static readonly queue = { tries: 0 };
      handle(): void {}
    }
    class FarBackoff {
      static readonly listener = 'shop.far-backoff';
      static readonly queue = { backoff: [10, { days: 30_000 }] };
      handle(): void {}
    }
    class FarDelay {
      static readonly listener = 'shop.far-delay';
      static readonly queue = { delay: { days: 30_000 } };
      handle(): void {}
    }
    class NegativeDelay {
      static readonly listener = 'shop.negative-delay';
      static readonly queue = { delay: -1 };
      handle(): void {}
    }
    class WordDelay {
      static readonly listener = 'shop.word-delay';
      static readonly queue = { delay: '5m' };
      handle(): void {}
    }
    class Typo {
      static readonly listener = 'shop.typo';
      static readonly queue = { aftercommit: false };
      handle(): void {}
    }
    class StillAfterCommit {
      static readonly listener = 'shop.stillaftercommit';
      static readonly queue = { afterCommit: true };
      handle(): void {}
    }
    class Unnamed {
      static readonly queue = {};
      handle(): void {}
    }
    class Shouting {
      static readonly listener = 'Shop.Shouting';
      static readonly queue = {};
      handle(): void {}
    }
    class Twin2 {
      static readonly listener = 'shop.listens';
      static readonly queue = {};
      handle(): void {}
    }
    const fails = (listeners: ModuleDefinition['listeners']) => app({ listeners });

    await expect(fails([listen(JobQueued, Listens as never)])).rejects.toThrow(
      /\[marmeon:Q4\] Listens is a queued listener \(static queue\) of JobQueued, which cannot be queued: give JobQueued static event = 'module.what-happened'.*Job events \(JobQueued …\) never can/,
    );
    await expect(fails([listen(NoSchema, Listens as never)])).rejects.toThrow(
      '[marmeon:Q4] NoSchema (shop.no-schema) has a queued listener (Listens) and needs static schema',
    );
    await expect(fails([listen(OrderShipped, Listens as never), listen(Twin, Listens as never)])).rejects.toThrow(
      '[marmeon:Q4] Two events are named "shop.order-shipped": OrderShipped and Twin.',
    );
    await expect(fails([listen(OrderShipped, Unnamed as never)])).rejects.toThrow(
      "[marmeon:Q3] Unnamed (static queue) needs static listener — the stable name its queued jobs carry, never the class name (a rename or a minifier changes that): static listener = '<module>.unnamed'.",
    );
    await expect(fails([listen(OrderShipped, Shouting as never)])).rejects.toThrow(
      '[marmeon:Q4] Shouting (static queue): "Shop.Shouting" is not a name like',
    );
    await expect(fails([listen(OrderShipped, Listens as never), listen(OrderShipped, Twin2 as never)])).rejects.toThrow(
      '[marmeon:Q4] Listens and Twin2, both queued listeners of OrderShipped, have the same static listener "shop.listens".',
    );
    await expect(fails([listen(OrderShipped, BadTries as never)])).rejects.toThrow(QueueSetupError);
    await expect(fails([listen(OrderShipped, FarBackoff as never)])).rejects.toThrow(
      '[marmeon:Q4] FarBackoff (static queue): backoff must be seconds ≥ 0 and at most 2147483647 — a number',
    );
    const delay =
      '[marmeon:Q4] %s (static queue): delay must be seconds ≥ 0 and at most 2147483647 — a number or a duration like { minutes: 5 }.';

    await expect(fails([listen(OrderShipped, FarDelay as never)])).rejects.toThrow(delay.replace('%s', 'FarDelay'));
    await expect(fails([listen(OrderShipped, NegativeDelay as never)])).rejects.toThrow(delay.replace('%s', 'NegativeDelay'));
    await expect(fails([listen(OrderShipped, WordDelay as never)])).rejects.toThrow(delay.replace('%s', 'WordDelay'));
    await expect(fails([listen(OrderShipped, Typo as never)])).rejects.toThrow(
      '[marmeon:Q4] Typo (static queue): unknown setting "aftercommit"',
    );
    await expect(fails([listen(OrderShipped, StillAfterCommit as never)])).rejects.toThrow(
      '[marmeon:Q4] StillAfterCommit (static queue): afterCommit is always on: queued listeners join the transaction — remove it.',
    );
  });
});

describe('an event schema that throws', () => {
  const secret = 'payload-secret-77';

  /** How the schema of the event below behaves: from `reads` on it counts, so that a test can fail a later read only. */
  let behaviour: 'pass' | 'parse' | 'every second read' = 'pass';
  let reads = 0;

  class CodeEntered {
    static readonly event = 'shop.code-entered';
    static readonly schema = v.pipe(
      v.object({ code: v.string() }),
      v.transform((data): { code: string } => {
        if (behaviour === 'parse') JSON.parse(data.code);
        if (behaviour === 'every second read' && ++reads % 2 === 0) throw new TypeError(`cannot read ${data.code}`);

        return data;
      }),
    );

    readonly #event = true;
    readonly code: string;
    constructor(code: string) {
      this.code = code;
    }
  }

  const ran: unknown[] = [];

  class UseCode {
    static readonly listener = 'shop.use-code';
    static readonly queue = { tries: 2, backoff: [0] };
    handle(payload: unknown): void {
      ran.push(payload);
    }
  }

  async function setup() {
    behaviour = 'pass';
    reads = 0;
    ran.length = 0;
    const lines: string[] = [];
    const push = (message: string, context?: unknown) => void lines.push(`${message} ${JSON.stringify(context ?? {})}`);
    const logger: Logger = { debug() {}, info() {}, warn: push, error: push, child: () => logger };
    const application = await app({ listeners: [listen(CodeEntered, UseCode)], logger });
    const work = () =>
      application.container
        .make(QueueConnections)
        .worker('database', 10)
        .run({ queues: ['default'], stopWhenEmpty: true });

    return {
      application,
      lines,
      work,
      dispatch: () => application.container.createScope().make(EventDispatcher).dispatch(new CodeEntered(secret)),
      failed: () => application.container.make(QueueConnections).failed().all(),
      [Symbol.asyncDispose]: () => application[Symbol.asyncDispose](),
    };
  }

  it("holds a payload until it fails, and shows the event and the error's class only", async () => {
    expect(() => JSON.parse(secret)).toThrow(secret);
    await using ctx = await setup();

    await ctx.dispatch();
    behaviour = 'parse';
    expect(await ctx.work()).toMatchObject({ failed: 0, released: 1 });
    const message = 'The static schema of the event shop.code-entered (shop.use-code) threw (SyntaxError).';

    expect(ctx.lines.join('\n')).toContain(`Holding marmeon.listener: ${message}`);
    ctx.application.clock.travel({ hours: 7 });
    expect(await ctx.work()).toMatchObject({ failed: 1 });
    const [failed] = await ctx.failed();

    expect(failed!.exception).toContain(message);
    expect(failed!.exception).not.toContain(secret);
    expect(ctx.lines.join('\n')).not.toContain(secret);
    expect(ran).toEqual([]);
  });

  it('shows no value when the schema throws only at the delivery', async () => {
    await using ctx = await setup();

    await ctx.dispatch();
    behaviour = 'every second read';
    await ctx.work();
    const [failed] = await ctx.failed();
    const message = 'The static schema of the event shop.code-entered (shop.use-code) threw (TypeError).';

    expect(failed!.exception).toContain(message);
    expect(failed!.exception).not.toContain(secret);
    // The first attempt's warning, before the retry.
    expect(ctx.lines.filter((line) => line.includes(message)).length).toBeGreaterThan(1);
    expect(ctx.lines.join('\n')).not.toContain(secret);
    expect(ran).toEqual([]);
  });

  it('logs nothing of an answer of the schema that is a bare string', async () => {
    let bare = false;

    class BareAnswer {
      static readonly event = 'shop.bare-answer';
      static readonly schema = {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: (value: { code: string }) => (bare ? value.code : { value: { code: value.code } }),
        },
      } as never as StandardSchemaV1<{ code: string }>;

      readonly #event = true;
      readonly code: string = secret;
    }
    const got: unknown[] = [];

    class UseAnswer {
      static readonly listener = 'shop.use-answer';
      static readonly queue = {};
      handle(payload: unknown): void {
        got.push(payload);
      }
    }
    const lines: string[] = [];
    const push = (message: string, context?: unknown) => void lines.push(`${message} ${JSON.stringify(context ?? {})}`);
    const logger: Logger = { debug: push, info: push, warn: push, error: push, child: () => logger };

    await using application = await app({ listeners: [listen(BareAnswer, UseAnswer)], logger });

    await application.container.createScope().make(EventDispatcher).dispatch(new BareAnswer());
    bare = true;
    const result = await application.container.make(QueueConnections).worker('database', 10).run({ stopWhenEmpty: true });

    // The answer has neither issues nor a value, so the listener runs with none.
    expect(result).toMatchObject({ processed: 1, released: 0 });
    expect(got).toEqual([undefined]);
    expect(lines.join('\n')).not.toContain(secret);
  });

  it('refuses the event in the dispatching code, without the text of the error', async () => {
    expect(() => JSON.parse(secret)).toThrow(secret);
    await using ctx = await setup();

    behaviour = 'parse';
    const error = await ctx.dispatch().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(JobPayloadError);
    expect((error as Error).message).toContain(
      'The static schema of the event shop.code-entered (shop.use-code) threw (SyntaxError).',
    );
    expect((error as Error).cause).toBeUndefined();
    expect(inspect(error, { showHidden: true })).not.toContain(secret);
    expect(await jobRows(ctx.application)).toEqual([]);
  });
});

// Never called: only the types matter.
export function typeLevelTests(): void {
  listen(OrderShipped, SendShippingMail);
  class OnJobQueued {
    static readonly listener = 'shop.on-job-queued';
    static readonly queue = {};
    handle(_event: JobQueued): void {}
  }
  // @ts-expect-error — job events cannot be queued (no static event/schema): a queued listener of one would loop.
  listen(JobQueued, OnJobQueued);
  class WithAfterCommit {
    static readonly listener = 'shop.with-after-commit';
    static readonly queue = { queue: 'mail', afterCommit: false };
    handle(_payload: EventPayload<typeof OrderShipped>): void {}
  }
  // @ts-expect-error — no afterCommit option: queued listeners always join the transaction.
  listen(OrderShipped, WithAfterCommit);
}
