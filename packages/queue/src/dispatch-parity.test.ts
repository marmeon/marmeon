import { Clock, createApplication, Logger, type ServiceProviderClass } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { CacheServiceProvider } from '@marmeon/cache';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseKinds, freshTarget, silent, type QueueTarget } from './__fixtures__/targets.ts';
import { MemoryQueueDriver } from './drivers/memory.ts';
import { QueueFake } from './fake.ts';
import { Queue, QueueError, QueueServiceProvider } from './index.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// The same dispatch scenarios through the real queue and through `QueueFake` of the same app, side by side, for a job, a bulk, a batch and a flow: where the
// dispatch exists afterwards, on which connection, and what each side refuses and with which message. A row holds for both sides, except the rows of the blocks
// titled "where the two sides differ", which pin the deviations `docs/fakes.md#queue` names with the outcome of each side written out: a dispatch through a
// transaction the app began itself, and the `sync` connection (run at the dispatch or the commit and counted by `size()` as nothing by the real queue;
// recorded, counted and run in `work()` by the fake).

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

const calls: string[] = [];

class MemberJob {
  static readonly job = 'parity.member';
  static readonly schema = v.object({ n: v.number() });
  handle(payload: { n: number }): void {
    calls.push(`member:${payload.n}`);
  }
}

class ParentJob {
  static readonly job = 'parity.parent';
  static readonly schema = v.object({});
  handle(): void {
    calls.push('parent');
  }
}

/** Names a connection of its own, which is not the default. */
class PinnedMemberJob {
  static readonly job = 'parity.pinned-member';
  static readonly schema = v.object({ n: v.number() });
  static readonly connection = 'mem-x';
  handle(payload: { n: number }): void {
    calls.push(`pinned-member:${payload.n}`);
  }
}

class PinnedParentJob {
  static readonly job = 'parity.pinned-parent';
  static readonly schema = v.object({});
  static readonly connection = 'mem-x';
  handle(): void {
    calls.push('pinned-parent');
  }
}

/** Keeps a result, to read through a transaction. */
class ResultJob {
  static readonly job = 'parity.result';
  static readonly schema = v.object({});
  static readonly result = v.object({});
  handle(): Record<string, never> {
    return {};
  }
}

class Rollback extends Error {}

type Side = 'real' | 'fake';

/** What a scenario observes of one dispatch: whether it exists, and the connection it lives on (`undefined` when it exists nowhere). */
interface Observed {
  readonly exists: boolean;
  readonly connection: string | undefined;
}

type Dispatching = Pick<Queue, 'batch' | 'flow' | 'dispatch' | 'bulk'>;
type DispatchOptions = { connection?: string };

/** The connections a real queue is asked on, to tell where a dispatch lives: it is found on one connection and on no other. The default one is `database`. */
const CONNECTIONS = ['database', 'mem-x'] as const;

/** A kind of dispatch: how it is made, and how each side shows where it went. */
interface Shape {
  readonly name: 'dispatch' | 'bulk' | 'batch' | 'flow';
  /** A batch or flow, which `sync` runs at the dispatch and the real queue keeps on no connection. */
  readonly composite: boolean;
  /** The ids the dispatch made. */
  dispatch(queue: Dispatching, options: DispatchOptions, pinned: boolean): Promise<string[]>;
  /** What the real queue holds before a dispatch (a job has no id to look up: it is counted). */
  snapshot(ctx: Ctx, side: Side): Promise<number[]>;
  observe(ctx: Ctx, side: Side, ids: readonly string[], before: readonly number[]): Promise<Observed>;
  /** The jobs the sync connection runs at the dispatch. */
  readonly syncCalls: readonly string[];
}

/** What a `describe` below sets up. */
interface Ctx {
  readonly queue: Queue;
  readonly fake: QueueFake;
  readonly connections: Connections;
}

/** Where the real queue keeps the batch or flow `id`: the one connection that finds it, `undefined` when none does. */
async function realConnection(ctx: Ctx, id: string): Promise<string | undefined> {
  const found: string[] = [];

  for (const connection of CONNECTIONS) if ((await ctx.queue.findBatch(id, { connection })) !== undefined) found.push(connection);
  expect(found.length).toBeLessThanOrEqual(1);

  return found[0];
}

function composite(
  name: 'batch' | 'flow',
  dispatch: Shape['dispatch'],
  recorded: (fake: QueueFake) => readonly { id: string; connection: string }[],
  syncCalls: readonly string[],
): Shape {
  return {
    name,
    composite: true,
    dispatch,
    syncCalls,
    snapshot: async () => [],
    async observe(ctx, side, ids) {
      const id = ids[0]!;
      // The fake keeps every connection in one memory, so `findBatch()` does not tell connections apart: the connection is that of the record.
      const record = recorded(ctx.fake).find((entry) => entry.id === id);

      if (side === 'fake') expect(record === undefined).toBe((await ctx.fake.findBatch(id)) === undefined);
      const connection = side === 'real' ? await realConnection(ctx, id) : record?.connection;

      return { exists: connection !== undefined, connection };
    },
  };
}

/** A job or a bulk: the real queue counts the jobs of each connection, the fake lists the dispatches with the connection each named or its class's. */
function jobs(name: 'dispatch' | 'bulk', dispatch: Shape['dispatch'], syncCalls: readonly string[]): Shape {
  return {
    name,
    composite: false,
    dispatch,
    syncCalls,
    snapshot: async (ctx, side) =>
      side === 'real' ? Promise.all(CONNECTIONS.map((connection) => ctx.queue.size(undefined, { connection }))) : [],
    async observe(ctx, side, ids, before) {
      if (side === 'fake') {
        const found = [...ctx.fake.dispatched(MemberJob), ...ctx.fake.dispatched(PinnedMemberJob)].filter((entry) =>
          ids.includes(entry.id),
        );
        const connections = new Set(found.map((entry) => entry.connection ?? 'database'));

        expect(connections.size).toBeLessThanOrEqual(1);

        return { exists: found.length > 0, connection: [...connections][0] };
      }

      const after = await Promise.all(CONNECTIONS.map((connection) => ctx.queue.size(undefined, { connection })));
      const grown = CONNECTIONS.filter((_, index) => after[index]! > before[index]!);

      expect(grown.length).toBeLessThanOrEqual(1);

      return { exists: grown.length > 0, connection: grown[0] };
    },
  };
}

const shapes: readonly Shape[] = [
  jobs(
    'dispatch',
    async (queue, options, pinned) => [
      (pinned ? await queue.dispatch(PinnedMemberJob, { n: 0 }, options) : await queue.dispatch(MemberJob, { n: 0 }, options))!,
    ],
    ['member:0'],
  ),
  jobs(
    'bulk',
    (queue, options, pinned) =>
      pinned
        ? queue.bulk(
            [
              [PinnedMemberJob, { n: 0 }],
              [PinnedMemberJob, { n: 1 }],
            ],
            options,
          )
        : queue.bulk(
            [
              [MemberJob, { n: 0 }],
              [MemberJob, { n: 1 }],
            ],
            options,
          ),
    ['member:0', 'member:1'],
  ),
  composite(
    'batch',
    async (queue, options, pinned) => [
      (
        await (pinned
          ? queue.batch(
              [
                [PinnedMemberJob, { n: 0 }],
                [PinnedMemberJob, { n: 1 }],
              ],
              options,
            )
          : queue.batch(
              [
                [MemberJob, { n: 0 }],
                [MemberJob, { n: 1 }],
              ],
              options,
            ))
      ).id,
    ],
    (fake) => fake.batches(),
    ['member:0', 'member:1'],
  ),
  composite(
    'flow',
    async (queue, options, pinned) => [
      (
        await (pinned
          ? queue.flow(PinnedParentJob, {}, [[PinnedMemberJob, { n: 0 }]], options)
          : queue.flow(ParentJob, {}, [[MemberJob, { n: 0 }]], options))
      ).id,
    ],
    (fake) => fake.flows(),
    ['member:0', 'parent'],
  ),
];

describe.each(databaseKinds)('dispatching through the real queue and the fake on %s', (kind) => {
  // The first test of a cold run pays for the transforms of the whole app.
  vi.setConfig({ testTimeout: 30_000 });

  let target: Exclude<QueueTarget, { kind: 'memory' }>;
  let drop: () => Promise<void>;

  beforeAll(async () => {
    const fresh = await freshTarget(kind);

    target = fresh.target as Exclude<QueueTarget, { kind: 'memory' }>;
    drop = fresh.drop;
  });
  afterAll(() => drop());

  async function setup() {
    calls.length = 0;
    const clock = new TestClock();
    const memory = new MemoryQueueDriver({ clock, retryAfterSeconds: 90 });
    const Package = class {
      static queueDrivers = { 'mem-x': () => ({ driver: memory, queue: 'default', retryAfterSeconds: 90 }) };
    };

    Object.defineProperty(Package, 'name', { value: 'ParityPackage' });
    const database =
      target.kind === 'sqlite'
        ? { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: target.file }
        : { DB_MANAGED: 'false', DB_DRIVER: 'pgsql', DB_URL: target.url };
    const application = await createApplication(
      {
        root: tempDir('marmeon-queue-parity-'),
        discover: false,
        providers: [
          DatabaseServiceProvider,
          EncryptionServiceProvider,
          CacheServiceProvider,
          QueueServiceProvider,
          Package as unknown as ServiceProviderClass,
        ],
        modules: [{ name: 'test', jobs: [MemberJob, ParentJob, PinnedMemberJob, PinnedParentJob, ResultJob] }],
      },
      {
        env: { APP_KEY: KEY, NODE_ENV: 'test', CACHE_DRIVER: 'memory', QUEUE_DRIVER: 'database', ...database },
        override: (container) => {
          container.instance(Clock, clock);
          container.instance(Logger, silent);
        },
      },
    );

    return {
      queue: application.container.make(Queue),
      fake: new QueueFake(application.container),
      connections: application.container.make(Connections),
      [Symbol.asyncDispose]: () => application[Symbol.asyncDispose](),
    };
  }

  const queueOf = (ctx: Ctx, side: Side): Queue => (side === 'real' ? ctx.queue : ctx.fake);

  /** Runs `step`, which dispatches, and observes what it made. A dispatch that throws is rethrown. */
  async function measure(ctx: Ctx, side: Side, shape: Shape, step: () => Promise<readonly string[]>): Promise<Observed> {
    const before = await shape.snapshot(ctx, side);
    const ids = await step();

    return shape.observe(ctx, side, ids, before);
  }

  /** Dispatches in `connections.transaction()` (through `using(trx)` or `using(trx.withoutPlugins())` when `how` says so) and ends it by `end`. */
  const inTransaction =
    (
      ctx: Ctx,
      side: Side,
      shape: Shape,
      options: DispatchOptions,
      how: 'ambient' | 'using' | 'derived',
      end: 'commit' | 'rollback',
    ) =>
    async () => {
      let ids: readonly string[] = [];
      const run = ctx.connections.transaction(async (trx) => {
        const queue =
          how === 'ambient' ? queueOf(ctx, side) : queueOf(ctx, side).using(how === 'using' ? trx : trx.withoutPlugins());

        ids = await shape.dispatch(queue, options, false);
        if (end === 'rollback') throw new Rollback();
      });

      if (end === 'rollback') await expect(run).rejects.toBeInstanceOf(Rollback);
      else await run;

      return ids;
    };

  /** What the fake holds after a refusal: nothing of any kind. */
  function expectNothingRecorded(ctx: Ctx): void {
    expect(ctx.fake.dispatched(MemberJob)).toEqual([]);
    expect(ctx.fake.dispatched(PinnedMemberJob)).toEqual([]);
    expect(ctx.fake.dispatched(ParentJob)).toEqual([]);
    expect(ctx.fake.batches()).toEqual([]);
    expect(ctx.fake.flows()).toEqual([]);
    expect(ctx.fake.pending()).toEqual([]);
  }

  /** The refusal a step ends with, as its message: it must be a `QueueError`. */
  async function refusal(step: () => Promise<unknown>): Promise<string> {
    const error = await step().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(QueueError);

    return (error as Error).message;
  }

  describe.each(shapes)('a $name', (shape) => {
    describe.each(['real', 'fake'] as const)('on the %s queue', (side) => {
      it.each([
        ['the connection the option names', { connection: 'mem-x' }, false, 'mem-x'],
        ['the connection the class names', {}, true, 'mem-x'],
        ['the default connection, when neither names one', {}, false, 'database'],
        ['the connection the option names, which wins over the class', { connection: 'database' }, true, 'database'],
      ] as const)('goes to %s', async (_row, options, pinned, expected) => {
        await using ctx = await setup();
        expect(await measure(ctx, side, shape, () => shape.dispatch(queueOf(ctx, side), { ...options }, pinned))).toEqual({
          exists: true,
          connection: expected,
        });
      });

      it.each(CONNECTIONS)('exists at once outside a transaction on the %s connection', async (connection) => {
        await using ctx = await setup();
        expect(await measure(ctx, side, shape, () => shape.dispatch(queueOf(ctx, side), { connection }, false))).toEqual({
          exists: true,
          connection,
        });
      });

      describe.each(CONNECTIONS)('on the %s connection', (connection) => {
        it('exists after connections.transaction() commits and not after a rollback, read next to the commit of the same dispatch', async () => {
          await using ctx = await setup();
          const committed = await measure(ctx, side, shape, inTransaction(ctx, side, shape, { connection }, 'ambient', 'commit'));
          const rolledBack = await measure(
            ctx,
            side,
            shape,
            inTransaction(ctx, side, shape, { connection }, 'ambient', 'rollback'),
          );

          expect(committed).toEqual({ exists: true, connection });
          expect(rolledBack).toEqual({ exists: false, connection: undefined });
        });

        it('keeps what the outer transaction dispatched and drops what a rolled back inner transaction dispatched', async () => {
          await using ctx = await setup();
          let outer: readonly string[] = [];
          let inner: readonly string[] = [];
          const before = await shape.snapshot(ctx, side);

          await ctx.connections.transaction(async () => {
            outer = await shape.dispatch(queueOf(ctx, side), { connection }, false);
            await expect(
              ctx.connections.transaction(async () => {
                inner = await shape.dispatch(queueOf(ctx, side), { connection }, false);
                throw new Rollback();
              }),
            ).rejects.toBeInstanceOf(Rollback);
          });
          expect(await shape.observe(ctx, side, outer, before)).toEqual({ exists: true, connection });
          if (side === 'fake' || shape.composite)
            expect(await shape.observe(ctx, side, inner, before)).toEqual({ exists: false, connection: undefined });
          // The real queue counts jobs, so the inner ones are told apart by how many the connection holds: only the outer dispatch's.
          if (side === 'real' && !shape.composite) {
            const grown = (await shape.snapshot(ctx, side)).map((count, index) => count - before[index]!);

            expect(grown).toEqual(CONNECTIONS.map((name) => (name === connection ? (shape.name === 'bulk' ? 2 : 1) : 0)));
          }
        });
      });

      it('exists after queue.using(trx) of connections.transaction() commits and not after a rollback, on the database connection', async () => {
        await using ctx = await setup();
        const committed = await measure(
          ctx,
          side,
          shape,
          inTransaction(ctx, side, shape, { connection: 'database' }, 'using', 'commit'),
        );
        const rolledBack = await measure(
          ctx,
          side,
          shape,
          inTransaction(ctx, side, shape, { connection: 'database' }, 'using', 'rollback'),
        );

        expect(committed).toEqual({ exists: true, connection: 'database' });
        expect(rolledBack).toEqual({ exists: false, connection: undefined });
      });

      // A derived handle is not bound to `connections.transaction()`: it counts as a transaction you began yourself (docs/queues.md#inside-a-transaction).
      // The real queue's row still follows the rollback; the fake, which cannot see the end of such a transaction, records at once and keeps it.
      it('exists after queue.using(trx.withoutPlugins()) commits; a rollback takes the real row and leaves the fake record, on the database connection', async () => {
        await using ctx = await setup();
        const committed = await measure(
          ctx,
          side,
          shape,
          inTransaction(ctx, side, shape, { connection: 'database' }, 'derived', 'commit'),
        );
        const rolledBack = await measure(
          ctx,
          side,
          shape,
          inTransaction(ctx, side, shape, { connection: 'database' }, 'derived', 'rollback'),
        );

        expect(committed).toEqual({ exists: true, connection: 'database' });
        expect(rolledBack).toEqual(
          side === 'real' ? { exists: false, connection: undefined } : { exists: true, connection: 'database' },
        );
      });
    });

    describe('refusals, with the same message on both sides', () => {
      it('queue.using(trx) on a connection whose driver cannot write into a transaction', async () => {
        await using ctx = await setup();
        const messages = await Promise.all(
          (['real', 'fake'] as const).map((side) =>
            refusal(() =>
              ctx.connections.transaction((trx) => shape.dispatch(queueOf(ctx, side).using(trx), { connection: 'mem-x' }, false)),
            ),
          ),
        );

        expect(messages[0]).toBe('The custom queue connection "mem-x" cannot write into a database transaction.');
        expect(messages[1]).toBe(messages[0]);
        expectNothingRecorded(ctx);
      });

      it('sync for a transaction you began yourself', async () => {
        await using ctx = await setup();
        const messages = await Promise.all(
          (['real', 'fake'] as const).map((side) =>
            refusal(() =>
              ctx.connections
                .get()
                .transaction()
                .execute((trx) => shape.dispatch(queueOf(ctx, side).using(trx), { connection: 'sync' }, false)),
            ),
          ),
        );

        expect(messages[0]).toMatch(
          shape.composite
            ? /cannot run a batch or flow for a transaction you began yourself/
            : /cannot run a job for a transaction you began yourself/,
        );
        expect(messages[1]).toBe(messages[0]);
        expect(calls).toEqual([]);
        expectNothingRecorded(ctx);
      });
    });
  });

  describe('using() with something that is no transaction', () => {
    it.each([undefined, null, {}, 'trx'])('is refused with the same message on both sides (%j)', async (value) => {
      await using ctx = await setup();
      const messages = (['real', 'fake'] as const).map((side) => {
        try {
          queueOf(ctx, side).using(value as never);
        } catch (error) {
          expect(error).toBeInstanceOf(QueueError);

          return (error as Error).message;
        }

        throw new Error(`${side} queue accepted ${JSON.stringify(value)}`);
      });

      expect(messages[0]).toMatch(/^queue\.using\(\) takes a database transaction/);
      expect(messages[1]).toBe(messages[0]);
      expectNothingRecorded(ctx);
    });

    it('is refused for the connection itself and for an object that only looks like a query builder, with the same message on both sides', async () => {
      await using ctx = await setup();

      for (const value of [ctx.connections.get(), { selectFrom: () => {} }, { selectFrom: () => {}, isTransaction: 'yes' }]) {
        const messages = (['real', 'fake'] as const).map((side) => {
          try {
            queueOf(ctx, side).using(value as never);
          } catch (error) {
            expect(error).toBeInstanceOf(QueueError);

            return (error as Error).message;
          }

          throw new Error(`${side} queue accepted a value that is no transaction`);
        });

        expect(messages[0]).toMatch(/^queue\.using\(\) takes a database transaction/);
        expect(messages[1]).toBe(messages[0]);
      }

      expectNothingRecorded(ctx);
    });

    it('still takes the handles a transaction derives, on both sides', async () => {
      await using ctx = await setup();

      for (const side of ['real', 'fake'] as const) {
        await ctx.connections.transaction(async (trx) => {
          expect(() => queueOf(ctx, side).using(trx.withSchema('public'))).not.toThrow();
        });
      }
    });
  });

  describe('a unique job for a transaction you began yourself', () => {
    it.each(['database', 'sync'])(
      'is refused on the %s connection with the same message on both sides, the unique refusal first',
      async (connection) => {
        await using ctx = await setup();
        const messages = await Promise.all(
          (['real', 'fake'] as const).map((side) =>
            refusal(() =>
              ctx.connections
                .get()
                .transaction()
                .execute((trx) =>
                  queueOf(ctx, side).using(trx).dispatch(MemberJob, { n: 0 }, { connection, unique: 'parity-key' }),
                ),
            ),
          ),
        );

        expect(messages[0]).toMatch(/^A unique job cannot follow a transaction you began yourself/);
        expect(messages[1]).toBe(messages[0]);
        expect(calls).toEqual([]);
        expectNothingRecorded(ctx);
      },
    );

    it('is refused through using(trx) on a driver that cannot write into a transaction', async () => {
      await using ctx = await setup();
      const messages = await Promise.all(
        (['real', 'fake'] as const).map((side) =>
          refusal(() =>
            ctx.connections.transaction((trx) =>
              queueOf(ctx, side).using(trx).dispatch(MemberJob, { n: 0 }, { connection: 'mem-x', unique: 'parity-key' }),
            ),
          ),
        ),
      );

      expect(messages[0]).toBe('The custom queue connection "mem-x" cannot write into a database transaction.');
      expect(messages[1]).toBe(messages[0]);
      expectNothingRecorded(ctx);
    });

    // Both sides share the cache, so each side gets an app of its own: a key the real queue took would refuse the fake's dispatch.
    describe.each(['real', 'fake'] as const)('on the %s queue', (side) => {
      it.each([
        ['a transaction you began yourself, on database', 'database'],
        ['a transaction you began yourself, on sync', 'sync'],
      ])('a refused dispatch for %s holds no lock: the key can be dispatched again', async (_name, connection) => {
        await using ctx = await setup();
        await refusal(() =>
          ctx.connections
            .get()
            .transaction()
            .execute((trx) => queueOf(ctx, side).using(trx).dispatch(MemberJob, { n: 0 }, { connection, unique: 'parity-key' })),
        );
        expect(await queueOf(ctx, side).dispatch(MemberJob, { n: 0 }, { connection: 'database', unique: 'parity-key' })).toEqual(
          expect.any(String),
        );
      });

      it('a refused dispatch through using(trx) on a driver that cannot write into a transaction holds no lock: the key can be dispatched again', async () => {
        await using ctx = await setup();
        await refusal(() =>
          ctx.connections.transaction((trx) =>
            queueOf(ctx, side).using(trx).dispatch(MemberJob, { n: 0 }, { connection: 'mem-x', unique: 'parity-key' }),
          ),
        );
        expect(await queueOf(ctx, side).dispatch(MemberJob, { n: 0 }, { connection: 'mem-x', unique: 'parity-key' })).toEqual(
          expect.any(String),
        );
      });
    });
  });

  describe('a read through using(trx) on a connection whose driver cannot write into a transaction', () => {
    const reads: readonly (readonly [string, (queue: Queue) => Promise<unknown>])[] = [
      ['size()', (queue) => queue.size(undefined, { connection: 'mem-x' })],
      ['findBatch()', (queue) => queue.findBatch(crypto.randomUUID(), { connection: 'mem-x' })],
      ['result()', (queue) => queue.result(ResultJob, crypto.randomUUID(), { connection: 'mem-x' })],
    ];

    it.each(reads)('%s is refused with the same message on both sides', async (_name, read) => {
      await using ctx = await setup();
      const messages = await Promise.all(
        (['real', 'fake'] as const).map((side) =>
          refusal(() => ctx.connections.transaction((trx) => read(queueOf(ctx, side).using(trx)))),
        ),
      );

      expect(messages[0]).toBe('The custom queue connection "mem-x" cannot write into a database transaction.');
      expect(messages[1]).toBe(messages[0]);
      expectNothingRecorded(ctx);
    });

    it.each([
      ['size()', (queue: Queue) => queue.size(undefined, { connection: 'mem-x' }), 0],
      ['findBatch()', (queue: Queue) => queue.findBatch(crypto.randomUUID(), { connection: 'mem-x' }), undefined],
      ['result()', (queue: Queue) => queue.result(ResultJob, crypto.randomUUID(), { connection: 'mem-x' }), undefined],
    ])('%s works on the same connection outside using(trx), on both sides', async (_name, read, expected) => {
      await using ctx = await setup();
      for (const side of ['real', 'fake'] as const) expect(await read(queueOf(ctx, side))).toBe(expected);
    });

    it.each([
      ['findBatch() with an id that is no UUID', (queue: Queue) => queue.findBatch('nope', { connection: 'mem-x' })],
      ['result() with an id that is no UUID', (queue: Queue) => queue.result(ResultJob, 'nope', { connection: 'mem-x' })],
      [
        'result() with an aborted wait',
        (queue: Queue) =>
          queue.result(ResultJob, crypto.randomUUID(), { connection: 'mem-x', wait: 1, signal: AbortSignal.abort() }),
      ],
    ])('%s resolves undefined through using(trx) on both sides, before the driver is asked', async (_name, read) => {
      await using ctx = await setup();
      for (const side of ['real', 'fake'] as const)
        expect(await ctx.connections.transaction((trx) => read(queueOf(ctx, side).using(trx)))).toBeUndefined();
    });

    it('size() on a connection that is not configured is refused with the same message on both sides', async () => {
      await using ctx = await setup();
      const messages = await Promise.all(
        (['real', 'fake'] as const).map((side) => refusal(() => queueOf(ctx, side).size(undefined, { connection: 'nowhere' }))),
      );

      expect(messages[0]).toMatch(/^The queue connection "nowhere" is not configured\. Known: /);
      expect(messages[1]).toBe(messages[0]);
    });
  });

  describe.each(shapes)('where the two sides differ, as docs/fakes.md#queue says: a $name', (shape) => {
    it('using(trx) of a transaction the app began itself: after a rollback the real dispatch is gone, the fake recorded it at once and keeps it', async () => {
      await using ctx = await setup();
      const run = async (side: Side) =>
        measure(ctx, side, shape, async () => {
          let ids: readonly string[] = [];

          await expect(
            ctx.connections
              .get()
              .transaction()
              .execute(async (trx) => {
                ids = await shape.dispatch(queueOf(ctx, side).using(trx), { connection: 'database' }, false);
                throw new Rollback();
              }),
          ).rejects.toBeInstanceOf(Rollback);

          return ids;
        });

      expect(await run('real')).toEqual({ exists: false, connection: undefined });
      expect(await run('fake')).toEqual({ exists: true, connection: 'database' });
    });
  });

  describe('where the two sides differ, as docs/fakes.md#queue says: size() of a sync job', () => {
    it('the real queue counts nothing, the fake counts the recorded job and agrees with pending(), also through using(trx) of connections.transaction()', async () => {
      await using ctx = await setup();
      await ctx.connections.transaction((trx) => ctx.queue.using(trx).dispatch(MemberJob, { n: 0 }, { connection: 'sync' }));
      expect(calls).toEqual(['member:0']);
      expect(await ctx.queue.size(undefined, { connection: 'sync' })).toBe(0);
      await ctx.connections.transaction((trx) => ctx.fake.using(trx).dispatch(MemberJob, { n: 0 }, { connection: 'sync' }));
      expect(ctx.fake.pending()).toHaveLength(1);
      expect(await ctx.fake.size(undefined, { connection: 'sync' })).toBe(1);
      expect(await ctx.connections.transaction((trx) => ctx.fake.using(trx).size(undefined, { connection: 'sync' }))).toBe(1);
      expect(await ctx.connections.transaction((trx) => ctx.queue.using(trx).size(undefined, { connection: 'sync' }))).toBe(0);
    });

    it('a sync dispatch on the fake without using(): size() equals pending()', async () => {
      await using ctx = await setup();
      expect(await ctx.fake.size(undefined, { connection: 'sync' })).toBe(0);
      await ctx.fake.dispatch(MemberJob, { n: 0 }, { connection: 'sync' });
      expect(ctx.fake.pending()).toHaveLength(1);
      expect(await ctx.fake.size(undefined, { connection: 'sync' })).toBe(ctx.fake.pending().length);
    });
  });

  describe.each(shapes)('where the two sides differ, as docs/fakes.md#queue says: a $name on sync', (shape) => {
    it('sync for a transaction of connections.transaction(): the commit runs it on the real queue, the fake records it and runs it in work(), and neither refuses', async () => {
      await using ctx = await setup();
      await ctx.connections.transaction((trx) => shape.dispatch(ctx.queue.using(trx), { connection: 'sync' }, false));
      expect(calls).toEqual(shape.syncCalls);
      calls.length = 0;
      const ids = await ctx.connections.transaction((trx) => shape.dispatch(ctx.fake.using(trx), { connection: 'sync' }, false));

      expect(calls).toEqual([]);
      if (shape.composite) expect(await shape.observe(ctx, 'fake', ids, [])).toEqual({ exists: true, connection: 'sync' });
      else expect(ctx.fake.dispatched(MemberJob).map((entry) => entry.id)).toEqual(ids);
      await ctx.fake.work();
      expect(calls).toEqual(shape.syncCalls);
    });

    it.runIf(shape.composite)(
      'the real queue runs it at the dispatch and keeps nothing, the fake records it and runs it in work()',
      async () => {
        await using ctx = await setup();
        const real = await shape.dispatch(ctx.queue, { connection: 'sync' }, false);

        expect(calls).toEqual(shape.syncCalls);
        expect(await ctx.queue.findBatch(real[0]!, { connection: 'sync' })).toBeUndefined();
        calls.length = 0;
        const fake = await shape.dispatch(ctx.fake, { connection: 'sync' }, false);

        expect(calls).toEqual([]);
        expect(await shape.observe(ctx, 'fake', fake, [])).toEqual({ exists: true, connection: 'sync' });
        await ctx.fake.work();
        expect(calls).toEqual(shape.syncCalls);
        // Like the real queue, the fake keeps no sync batch for findBatch().
        expect(await ctx.fake.findBatch(fake[0]!, { connection: 'sync' })).toBeUndefined();
      },
    );
  });
});
