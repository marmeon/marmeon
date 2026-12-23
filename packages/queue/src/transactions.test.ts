import { setTimeout as sleep } from 'node:timers/promises';
import { Clock, createApplication, inTransaction, listen, Logger, TransactionError, type Application } from '@marmeon/core';
import { Cache, CacheServiceProvider } from '@marmeon/cache';
import { channels } from '@marmeon/core/diagnostics';
import { TestClock } from '@marmeon/core/testing';
import {
  Connections,
  DatabaseServiceProvider,
  InfrastructureTransactionError,
  Repository,
  sql,
  TransactionFinishedError,
  type Transaction,
} from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectionOptions,
  databaseConnections,
  databaseKinds,
  freshTarget,
  silent,
  type QueueTarget,
} from './__fixtures__/targets.ts';
import { gatedAtUnitStart, turns, type Plugin } from './__fixtures__/gates.ts';
import { DatabaseQueueDriver } from './drivers/database.ts';
import { MemoryQueueDriver } from './drivers/memory.ts';
import { QueueFake } from './fake.ts';
import { JobQueued, Queue, QueueServiceProvider, type JobPayload } from './index.ts';
import { QueueManager } from './queue.ts';
import { QueueConnections } from './connections.ts';
import { JobRegistry } from './registry.ts';
import { JobRunner } from './runner.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// Dispatching inside `connections.transaction()`: the database queue joins the transaction; every other
// connection holds the job until the outermost commit and drops it on a rollback.

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

class Seen {
  readonly entries: { n: number; found: boolean; inTransaction: boolean }[] = [];
}

/** Looks for the `handled` row its payload names — committed or not, as its own connection sees it. */
class LookJob {
  static readonly job = 'test.look';
  static readonly schema = v.object({ n: v.number(), fail: v.optional(v.boolean()) });

  readonly #connections: Connections;
  readonly #seen: Seen;

  constructor(connections: Connections, seen: Seen) {
    this.#connections = connections;
    this.#seen = seen;
  }

  async handle(payload: JobPayload<typeof LookJob>): Promise<void> {
    const { rows } = await sql<{ n: number }>`select n from handled where n = ${payload.n}`.execute(this.#connections.get());

    this.#seen.entries.push({ n: payload.n, found: rows.length > 0, inTransaction: inTransaction() });
    if (payload.fail) throw new Error(`job ${payload.n} failed`);
  }
}

/** Records only whether it runs inside a transaction — no database work of its own. */
class ContextJob {
  static readonly job = 'test.context';
  static readonly schema = v.object({ n: v.number() });

  readonly #seen: Seen;

  constructor(seen: Seen) {
    this.#seen = seen;
  }

  handle(payload: JobPayload<typeof ContextJob>): void {
    this.#seen.entries.push({ n: payload.n, found: false, inTransaction: inTransaction() });
  }
}

/** Accepts a payload at the dispatch and refuses it at the run while `refuse.now` is set — a job whose record the runner will not hand out. */
const refuse = { now: false };

class RefusedJob {
  static readonly job = 'test.refused';
  static readonly schema = {
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      validate: (value: unknown) =>
        refuse.now ? { issues: [{ message: 'refused at the run' }] } : { value: value as { n: number } },
      types: undefined as unknown as { input: { n: number }; output: { n: number } },
    },
  };

  handle(): void {}
}

/** Checks its payload over many microtasks: a dispatch of it registers its run only after a unit around it would have ended. */
class SlowCheckJob {
  static readonly job = 'test.slow-check';
  static readonly schema = {
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      validate: async (value: unknown) => {
        for (let tick = 0; tick < 1000; tick += 1) await Promise.resolve();

        return { value: value as { n: number } };
      },
      types: undefined as unknown as { input: { n: number }; output: { n: number } },
    },
  };

  readonly #seen: Seen;

  constructor(seen: Seen) {
    this.#seen = seen;
  }

  handle(payload: { n: number }): void {
    this.#seen.entries.push({ n: payload.n, found: false, inTransaction: inTransaction() });
  }
}

/** The queue a {@link NestingJob} dispatches through while its payload is checked. */
const nesting: { queue?: Queue } = {};

/** Dispatches another job while its payload is checked, then takes many microtasks more: the check outlives the inner dispatch. */
class NestingJob {
  static readonly job = 'test.nesting';
  static readonly schema = {
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      validate: async (value: unknown) => {
        await nesting.queue!.dispatch(LookJob, { n: 60 }, { queue: 'plugin-inner' });
        for (let tick = 0; tick < 1000; tick += 1) await Promise.resolve();

        return { value: value as { n: number } };
      },
      types: undefined as unknown as { input: { n: number }; output: { n: number } },
    },
  };

  handle(): void {}
}

/** A sync job that waits for {@link gated} before it ends. */
const gated = { open: Promise.resolve() };

class GatedJob {
  static readonly job = 'test.gated';
  static readonly schema = v.object({ n: v.number() });

  async handle(): Promise<void> {
    await gated.open;
  }
}

/** Records every `JobQueued` of the app under test. */
class QueuedRecorder {
  static readonly seen: JobQueued[] = [];

  handle(event: JobQueued): void {
    QueuedRecorder.seen.push(event);
  }
}

/** A trigger that refuses a job on the queue `name`; the function it returns drops it. The names are the test's own. */
async function refuseQueue(db: Connections, kind: 'sqlite' | 'pgsql', name: string): Promise<() => Promise<void>> {
  const trigger = `refuse_${name.replaceAll('-', '_')}`;

  if (kind === 'sqlite') {
    await sql
      .raw(`create trigger ${trigger} before insert on jobs when new.queue = '${name}' begin select raise(abort, 'refused'); end`)
      .execute(db.get());

    return async () => void (await sql.raw(`drop trigger ${trigger}`).execute(db.get()));
  }

  await sql
    .raw(
      `create function ${trigger}() returns trigger language plpgsql as $$ begin if new.queue = '${name}' then raise exception 'refused'; end if; return new; end $$`,
    )
    .execute(db.get());
  await sql.raw(`create trigger ${trigger} before insert on jobs for each row execute function ${trigger}()`).execute(db.get());

  return async () => {
    await sql.raw(`drop trigger ${trigger} on jobs`).execute(db.get());
    await sql.raw(`drop function ${trigger}()`).execute(db.get());
  };
}

/** The ids of the jobs in the table, as another process's connection sees them. */
async function jobIdsOf(connections: Connections): Promise<string[]> {
  const { rows } = await sql<{ payload: string }>`select payload from jobs`.execute(connections.get());

  return rows.map((row) => (JSON.parse(row.payload) as { uuid: string }).uuid);
}

class Rollback extends Error {}

/** A repository on the fixture table, bound to a transaction with `using(trx)`: its `transaction()` is a savepoint of the driver. */
class Handled extends Repository<'handled', { handled: { uuid: string; n: number } }> {
  static table = 'handled' as const;
}

describe.each(databaseKinds)('dispatching inside connections.transaction() on %s', (kind) => {
  let target: Exclude<QueueTarget, { kind: 'memory' }>;
  let drop: () => Promise<void>;

  beforeAll(async () => {
    const fresh = await freshTarget(kind);

    target = fresh.target as Exclude<QueueTarget, { kind: 'memory' }>;
    drop = fresh.drop;
  });
  afterAll(() => drop());

  async function app(env: Record<string, string> = {}): Promise<Application & { seen: Seen }> {
    const seen = new Seen();

    QueuedRecorder.seen.length = 0;
    const database =
      target.kind === 'sqlite'
        ? { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: target.file }
        : { DB_MANAGED: 'false', DB_DRIVER: 'pgsql', DB_URL: target.url };
    const application = await createApplication(
      {
        root: tempDir('marmeon-queue-transactions-'),
        discover: false,
        providers: [DatabaseServiceProvider, EncryptionServiceProvider, CacheServiceProvider, QueueServiceProvider],
        modules: [
          {
            name: 'test',
            jobs: [LookJob, ContextJob, RefusedJob, SlowCheckJob, NestingJob, GatedJob],
            listeners: [listen(JobQueued, QueuedRecorder)],
          },
        ],
      },
      {
        env: { APP_KEY: KEY, NODE_ENV: 'test', CACHE_DRIVER: 'memory', ...database, ...env },
        override: (container) => {
          container.instance(Clock, new TestClock());
          container.instance(Seen, seen);
          container.instance(Logger, silent);
        },
      },
    );
    const connections = application.container.make(Connections);

    await sql`delete from jobs`.execute(connections.get());
    await sql`delete from handled`.execute(connections.get());

    return Object.assign(application, { seen });
  }

  it('database queue: a job dispatched in the transaction is part of it — gone with a rollback, there with the commit', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);
    const connections = application.container.make(Connections);
    // Another process's view: its own connection.
    const other = databaseConnections(connectionOptions(target));
    const outside = () =>
      sql<{ count: number | string }>`select count(*) as count from jobs`
        .execute(other.get())
        .then(({ rows }) => Number(rows[0]!.count));

    try {
      await expect(
        connections.transaction(async () => {
          await queue.dispatch(LookJob, { n: 1 });
          // Joined: the transaction sees its job (through the queue and through its own db), nobody else does yet.
          expect(await queue.size()).toBe(1);
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      expect(await outside()).toBe(0);

      let before = -1;

      await connections.transaction(async () => {
        await queue.dispatch(LookJob, { n: 2 });
        before = await outside();
      });
      expect(before).toBe(0);
      expect(await outside()).toBe(1);
    } finally {
      await other.destroy();
    }
  });

  it('sync queue: the job runs after the commit, outside the transaction, and sees the committed row — never after a rollback', async () => {
    await using application = await app({ QUEUE_DRIVER: 'sync' });
    const queue = application.container.make(Queue);
    const connections = application.container.make(Connections);
    const db = connections.get();

    await expect(
      connections.transaction(async () => {
        await sql`insert into handled (uuid, n, attempt, pid, event) values ('a', 1, 1, 0, 'x')`.execute(db);
        await queue.dispatch(LookJob, { n: 1 });
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
    expect(application.seen.entries).toEqual([]);

    await connections.transaction(async () => {
      await sql`insert into handled (uuid, n, attempt, pid, event) values ('b', 2, 1, 0, 'x')`.execute(db);
      await queue.dispatch(LookJob, { n: 2 });
      expect(application.seen.entries).toEqual([]); // held until the commit
    });
    expect(application.seen.entries).toEqual([{ n: 2, found: true, inTransaction: false }]);

    // Its error comes from transaction() — after the commit, which kept the row.
    await expect(
      connections.transaction(async () => {
        await sql`insert into handled (uuid, n, attempt, pid, event) values ('c', 3, 1, 0, 'x')`.execute(db);
        await queue.dispatch(LookJob, { n: 3, fail: true });
      }),
    ).rejects.toThrow('job 3 failed');
    expect((await sql<{ n: number }>`select n from handled where n = 3`.execute(db)).rows).toHaveLength(1);

    // Outside a transaction: at once.
    await queue.dispatch(LookJob, { n: 2 });
    expect(application.seen.entries).toHaveLength(3);
  });

  it('database queue: a dispatch next to a batch through queue.using() that the database refuses stays, and JobQueued fires only for jobs that exist', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);
    const connections = application.container.make(Connections);
    const other = databaseConnections(connectionOptions(target));
    const drop = await refuseQueue(connections, kind, 'refused-using');

    try {
      let settledWhileOpen: boolean | undefined;
      let outcomes: PromiseSettledResult<unknown>[] = [];
      let id: string | undefined;

      await connections.transaction(async (trx: Transaction<any>) => {
        let release!: () => void;
        const open = new Promise<void>((resolve) => (release = resolve));
        const gate = gatedAtUnitStart(trx, () => open);
        const batch = queue
          .using(gate.handle as Parameters<Queue['using']>[0])
          .batch([[LookJob, { n: 6 }]], { queue: 'refused-using' });

        await Promise.race([
          gate.reached,
          batch.then(() => {
            throw new Error('the batch ended before its first statement');
          }),
        ]);
        let settled = false;
        const dispatch = queue.dispatch(LookJob, { n: 7 });

        void dispatch.then(
          (dispatched) => ((settled = true), (id = dispatched)),
          () => (settled = true),
        );
        await turns(trx, 50);
        settledWhileOpen = settled;
        release();
        outcomes = await Promise.allSettled([batch, dispatch]);
      });
      expect(settledWhileOpen).toBe(false);
      expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'fulfilled']);
      const rows = await jobIdsOf(other);

      expect(rows).toEqual([id]);
      expect(QueuedRecorder.seen.map((event) => event.jobId).filter((jobId) => !rows.includes(jobId))).toEqual([]);
      expect(QueuedRecorder.seen.map((event) => event.jobId)).toContain(id);
    } finally {
      await drop();
      await other.destroy();
    }
  });

  // The statements of node:sqlite run synchronously, so only there the dispatch meets the open savepoint of the batch after a fixed number of
  // microtasks, not after a time: the dispatch starts after 0, 5, 10 … microtasks, so one of them lands inside the savepoint.
  // The proof for every database is the test of the driver, which gates the batch.
  it.runIf(kind === 'sqlite')(
    'database queue: a dispatch and a refused batch without using() in one transaction: the job stays, whenever the dispatch starts',
    async () => {
      await using application = await app();
      const queue = application.container.make(Queue);
      const connections = application.container.make(Connections);
      const other = databaseConnections(connectionOptions(target));
      const drop = await refuseQueue(connections, kind, 'refused-race');

      try {
        const lost: number[] = [];

        for (let microtasks = 0; microtasks <= 160; microtasks += 5) {
          let outcomes: PromiseSettledResult<unknown>[] = [];

          QueuedRecorder.seen.length = 0;
          await connections.transaction(async () => {
            const batch = queue.batch([[LookJob, { n: 9 }]], { queue: 'refused-race' });

            for (let tick = 0; tick < microtasks; tick += 1) await Promise.resolve();
            outcomes = await Promise.allSettled([batch, queue.dispatch(LookJob, { n: 8 })]);
          });
          expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'fulfilled']);
          const rows = await jobIdsOf(other);
          const dispatched = (outcomes[1] as PromiseFulfilledResult<string>).value;

          if (!rows.includes(dispatched)) lost.push(microtasks);
          expect(QueuedRecorder.seen.map((event) => event.jobId)).toContain(dispatched);
          expect(QueuedRecorder.seen.map((event) => event.jobId).filter((jobId) => !rows.includes(jobId))).toEqual([]);
          await sql`delete from jobs`.execute(connections.get());
        }

        expect(lost).toEqual([]);
      } finally {
        await drop();
        await other.destroy();
      }
    },
  );

  it('database queue: fires no JobQueued for a dispatch that a plugin starts without await inside a batch through queue.using(trx) that the database refuses', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);
    const connections = application.container.make(Connections);
    const other = databaseConnections(connectionOptions(target));
    const drop = await refuseQueue(connections, kind, 'refused-plugin');
    const driver = application.container.make(QueueConnections).driver('database') as DatabaseQueueDriver;
    const using = driver.using.bind(driver);
    const written = Promise.withResolvers<void>();
    const unitOver = Promise.withResolvers<void>();

    // The dispatch goes on only once the unit is over: the unit waits for its write, but not for the rest of the dispatch. Without
    // the wait the rollback of the savepoint takes longer than the rest of the dispatch, and the danger does not arise.
    driver.using = (db) => {
      const bound = using(db);
      const push = bound.push.bind(bound);

      bound.push = async (...args) => {
        const id = await push(...args);

        written.resolve();
        await unitOver.promise;

        return id;
      };

      return bound;
    };

    try {
      let child: Promise<string> = Promise.resolve('never started');
      let outcome: PromiseSettledResult<unknown> | undefined;

      await connections.transaction(async (trx) => {
        let started = false;
        const plugin: Plugin = {
          transformQuery: ({ node }) => node,
          async transformResult({ result }) {
            if (!started) {
              started = true;
              // Not awaited: the unit of the batch waits for the write, and its savepoint takes the job back.
              child = queue
                .using(trx as Transaction<any>)
                .dispatch(LookJob, { n: 30 }, { queue: 'plugin-child' })
                .then(
                  () => 'ran',
                  () => 'refused',
                );
              // The write lands before the statement the database refuses: on Postgres a statement after it would be refused too.
              await written.promise;
            }

            return result;
          },
        };
        const batch = queue
          .using((trx as Transaction<any>).withPlugin(plugin) as Transaction<any>)
          .batch([[LookJob, { n: 31 }]], { queue: 'refused-plugin' });

        [outcome] = await Promise.allSettled([batch]);
        unitOver.resolve();
        expect(await child).toBe('ran');
      });
      expect(outcome).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('refused') } });
      expect(await jobIdsOf(other)).toEqual([]);
      expect(QueuedRecorder.seen).toEqual([]);
    } finally {
      await drop();
      await other.destroy();
    }
  });

  describe('a write that a plugin starts without await inside a batch through queue.using(trx) that is refused', () => {
    type Start = (queue: Queue, trx: Transaction<any>) => Promise<unknown>;
    const starts: [string, Start][] = [
      ['queue.dispatch()', (queue) => queue.dispatch(LookJob, { n: 40 }, { queue: 'plugin-child' })],
      [
        'a unique queue.dispatch()',
        (queue) => queue.dispatch(ContextJob, { n: 41 }, { queue: 'plugin-child', unique: 'plugin-k' }),
      ],
      ['a sync queue.dispatch()', (queue) => queue.dispatch(SlowCheckJob, { n: 42 }, { connection: 'sync' })],
      ['queue.bulk()', (queue) => queue.bulk([[LookJob, { n: 43 }]], { queue: 'plugin-child' })],
      ['queue.chain()', (queue) => queue.chain([[LookJob, { n: 44 }]], { queue: 'plugin-child' })],
      ['queue.batch()', (queue) => queue.batch([[LookJob, { n: 45 }]], { queue: 'plugin-child' })],
      ['queue.using(trx).batch()', (queue, trx) => queue.using(trx).batch([[LookJob, { n: 46 }]], { queue: 'plugin-child' })],
      ['queue.flow()', (queue) => queue.flow(LookJob, { n: 47 }, [[LookJob, { n: 48 }]], { queue: 'plugin-child' })],
      [
        'a queue.dispatch() whose payload check dispatches another job',
        (queue) => {
          nesting.queue = queue;

          return queue.dispatch(NestingJob, { n: 61 }, { queue: 'plugin-child' });
        },
      ],
      [
        'queue.using(trx).flow()',
        (queue, trx) => queue.using(trx).flow(LookJob, { n: 49 }, [[LookJob, { n: 50 }]], { queue: 'plugin-child' }),
      ],
    ];

    // The plugin refuses the batch after a statement of its own, not the database: on Postgres a statement after a refused one would be
    // refused too, and the child would prove nothing. The steps of a dispatch before its write take longer than the rest of the unit.
    // A subscriber of the dispatch channel sends the dispatch through its tracing: once with, once without one.
    describe.each([
      ['without a subscriber', false],
      ['with a subscriber of queue.dispatch', true],
    ])('%s', (_, traced) => {
      it.each(starts)('is taken back with it, and nothing of it is queued or run: %s', async (_, start) => {
        await using application = await app();
        const queue = application.container.make(Queue);
        const connections = application.container.make(Connections);
        const other = databaseConnections(connectionOptions(target));
        const off = traced ? channels.subscribe(application, 'queue.dispatch', { end: () => {} }) : () => {};

        try {
          let child: Promise<string> = Promise.resolve('never started');
          let outcome: PromiseSettledResult<unknown> | undefined;

          await connections.transaction(async (trx) => {
            let results = 0;
            const plugin: Plugin = {
              transformQuery: ({ node }) => node,
              async transformResult({ result }) {
                results += 1;
                if (results === 1) {
                  child = start(queue, trx as Transaction<any>).then(
                    () => 'ran',
                    () => 'refused',
                  );
                }

                if (results === 2) throw new Error('refused by the plugin');

                return result;
              },
            };
            const batch = queue
              .using((trx as Transaction<any>).withPlugin(plugin) as Transaction<any>)
              .batch([[LookJob, { n: 51 }]], { queue: 'plugin-outer' });

            [outcome] = await Promise.allSettled([batch]);
            expect(await child).toBe('ran');
          });
          expect(outcome).toMatchObject({ status: 'rejected', reason: { message: 'refused by the plugin' } });
          expect(await jobIdsOf(other)).toEqual([]);
          expect(QueuedRecorder.seen).toEqual([]);
          expect(application.seen.entries).toEqual([]);
          // The rollback of the unit freed the key of a unique job again.
          expect(await queue.dispatch(ContextJob, { n: 52 }, { unique: 'plugin-k' })).toEqual(expect.any(String));
        } finally {
          off();
          await other.destroy();
        }
      });
    });
  });

  it('does not hold a batch up for a sync job that a plugin dispatches without await outside a transaction of the app', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);
    const connections = application.container.make(Connections);
    const { promise, resolve } = Promise.withResolvers<void>();

    gated.open = promise;
    try {
      let child: Promise<unknown> = Promise.resolve();
      let state: string | undefined;

      // A transaction of your own: nothing reports its commit, so the sync job runs at once, and nothing of it could be taken back.
      await connections
        .get()
        .transaction()
        .execute(async (trx: Transaction<any>) => {
          let started = false;
          const plugin: Plugin = {
            transformQuery: ({ node }) => node,
            async transformResult({ result }) {
              if (!started) {
                started = true;
                child = queue.dispatch(GatedJob, { n: 62 }, { connection: 'sync' });
              }

              return result;
            },
          };
          const batch = queue
            .using(trx.withPlugin(plugin) as Transaction<any>)
            .batch([[LookJob, { n: 63 }]], { queue: 'plugin-outer' });

          state = await Promise.race([batch.then(() => 'ended'), turns(trx, 200).then(() => 'blocked')]);
          resolve();
          await Promise.all([batch, child]);
        });
      expect(state).toBe('ended');
    } finally {
      resolve();
      gated.open = Promise.resolve();
    }
  });

  describe('inside transaction() of a repository bound with using(trx) that rolls back', () => {
    /** Runs `inside` in such a savepoint; the outer transaction swallows the failure of the savepoint and commits. */
    async function savepointThatRollsBack(
      application: Application,
      inside: (trx: Transaction<any>) => Promise<unknown>,
    ): Promise<void> {
      const connections = application.container.make(Connections);
      const handled = new Handled(connections as never);

      await connections.transaction(async (trx) => {
        await expect(
          handled.using(trx as Transaction<any>).transaction(async () => {
            await inside(trx as Transaction<any>);
            throw new Rollback();
          }),
        ).rejects.toBeInstanceOf(Rollback);
      });
    }

    it('fires no JobQueued for a job dispatched through queue.using(trx) inside transaction() of a bound repository that rolls back', async () => {
      await using application = await app();
      const queue = application.container.make(Queue);

      await savepointThatRollsBack(application, (trx) => queue.using(trx).dispatch(LookJob, { n: 20 }));
      expect(QueuedRecorder.seen).toEqual([]);
      expect(await queue.size()).toBe(0);
    });

    it('does not run a sync job dispatched inside such a savepoint that rolls back', async () => {
      await using application = await app({ QUEUE_DRIVER: 'sync' });
      const queue = application.container.make(Queue);

      await savepointThatRollsBack(application, () => queue.dispatch(LookJob, { n: 21 }));
      expect(application.seen.entries).toEqual([]);
    });

    it('fires no JobQueued for a batch through queue.using(trx) inside such a savepoint that rolls back', async () => {
      await using application = await app();
      const queue = application.container.make(Queue);

      await savepointThatRollsBack(application, (trx) =>
        queue.using(trx).batch([[LookJob, { n: 22 }]], { queue: 'savepoint-batch' }),
      );
      expect(QueuedRecorder.seen).toEqual([]);
      expect(await queue.size('savepoint-batch')).toBe(0);
    });

    it('frees the lock of a unique job dispatched inside such a savepoint when it rolls back, while the outer commits', async () => {
      await using application = await app();
      const queue = application.container.make(Queue);

      await savepointThatRollsBack(application, (trx) =>
        queue.using(trx).dispatch(ContextJob, { n: 23 }, { unique: 'savepoint-k' }),
      );
      expect(await queue.dispatch(ContextJob, { n: 24 }, { unique: 'savepoint-k' })).toEqual(expect.any(String));
      expect(await queue.size()).toBe(1);
    });

    // A rollback of the savepoint could not free the key on the file the outer transaction holds: the dispatch must never take it.
    it.runIf(kind === 'sqlite')(
      'refuses a unique job inside such a savepoint before it takes the key, with the cache on the same SQLite file',
      async () => {
        await using application = await app({ CACHE_DRIVER: 'database' });
        const queue = application.container.make(Queue);
        const connections = application.container.make(Connections);
        const handled = new Handled(connections as never);

        await connections.transaction(async (trx) => {
          await expect(
            handled
              .using(trx as Transaction<any>)
              .transaction(() =>
                queue.using(trx as Transaction<any>).dispatch(ContextJob, { n: 25 }, { unique: 'savepoint-file-k' }),
              ),
          ).rejects.toBeInstanceOf(InfrastructureTransactionError);
        });
        expect(QueuedRecorder.seen).toEqual([]);
        expect(await queue.size()).toBe(0);
        expect(await queue.dispatch(ContextJob, { n: 26 }, { unique: 'savepoint-file-k' })).toEqual(expect.any(String));
      },
    );
  });

  it('refuses a dispatch started inside a transaction that runs after it finished', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);
    let late!: Promise<unknown>;

    await application.container.make(Connections).transaction(async () => {
      late = sleep(20).then(() => queue.dispatch(LookJob, { n: 9 }));
    });
    await expect(late).rejects.toBeInstanceOf(TransactionFinishedError);
    expect(await queue.size()).toBe(0);
  });

  it('database queue: a dispatch beside a running nested connections.transaction() is refused and writes no job, and frees the lock of a unique job', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);
    const connections = application.container.make(Connections);
    let refused: unknown;

    await connections.transaction(async () => {
      let begun!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => (begun = resolve));
      const open = new Promise<void>((resolve) => (release = resolve));
      const nested = connections.transaction(async () => {
        await queue.dispatch(ContextJob, { n: 1 });
        begun();
        await open;
      });

      await started;
      refused = await queue.dispatch(ContextJob, { n: 2 }, { unique: 'k' }).catch((error: unknown) => error);
      release();
      await nested;
      // The nested one's own job is kept; the refused one wrote none and left its key free.
      expect(await queue.dispatch(ContextJob, { n: 3 }, { unique: 'k' })).toEqual(expect.any(String));
    });
    expect(refused).toBeInstanceOf(TransactionError);
    expect(await queue.size()).toBe(2);
    // Only the two written jobs are announced; the refused dispatch fires no JobQueued.
    expect(QueuedRecorder.seen).toHaveLength(2);
  });

  describe('a unique job whose dispatch never gives a job', () => {
    /** A dispatch begun inside a transaction that runs only once `finish()` is called — after the transaction ended. */
    function late(run: () => Promise<unknown>): { readonly result: Promise<unknown>; readonly finish: () => void } {
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => (finish = resolve));

      return { result: gate.then(run), finish };
    }

    it('frees the lock of a dispatch refused because its transaction finished, so the key can be dispatched again', async () => {
      await using application = await app();
      const queue = application.container.make(Queue);
      const connections = application.container.make(Connections);
      let held!: ReturnType<typeof late>;

      await connections.transaction(async () => {
        held = late(() => queue.dispatch(ContextJob, { n: 1 }, { unique: 'k' }));
      });
      held.finish();
      await expect(held.result).rejects.toBeInstanceOf(TransactionFinishedError);
      expect(await queue.dispatch(ContextJob, { n: 2 }, { unique: 'k' })).toEqual(expect.any(String));
      expect(await queue.size()).toBe(1);
    });

    it('QueueFake: frees the lock of a dispatch refused because its transaction finished', async () => {
      await using application = await app();
      const fake = new QueueFake(application.container);
      const connections = application.container.make(Connections);
      let held!: ReturnType<typeof late>;

      await connections.transaction(async () => {
        held = late(() => fake.dispatch(ContextJob, { n: 1 }, { unique: 'k' }));
      });
      held.finish();
      await expect(held.result).rejects.toBeInstanceOf(TransactionFinishedError);
      expect(await fake.dispatch(ContextJob, { n: 2 }, { unique: 'k' })).toEqual(expect.any(String));
    });

    it('sync queue: frees the lock when the job is refused at the commit, so the key can be dispatched again', async () => {
      await using application = await app({ QUEUE_DRIVER: 'sync' });
      const queue = application.container.make(Queue);
      const connections = application.container.make(Connections);

      try {
        await expect(
          connections.transaction(async () => {
            await queue.dispatch(RefusedJob, { n: 1 }, { unique: 'k' });
            refuse.now = true;
          }),
        ).rejects.toThrow('refused at the run');
      } finally {
        refuse.now = false;
      }

      expect(await queue.dispatch(RefusedJob, { n: 2 }, { unique: 'k' })).toEqual(expect.any(String));
    });

    it('sync queue: a failed commit frees only the lock its own job took, not a key another dispatch took since', async () => {
      await using application = await app({ QUEUE_DRIVER: 'sync' });
      const queue = application.container.make(Queue);
      const connections = application.container.make(Connections);
      const cache = application.container.make(Cache);
      const taken = cache.lock('queue:unique:test.refused:k', 60);

      try {
        await expect(
          connections.transaction(async () => {
            await queue.dispatch(RefusedJob, { n: 1 }, { unique: 'k' });
            refuse.now = true;
            // The first lock is gone (expired, say) and another dispatch took the key.
            await cache.lock('queue:unique:test.refused:k', 60).forceRelease();
            expect(await taken.get()).toBe(true);
          }),
        ).rejects.toThrow('refused at the run');
      } finally {
        refuse.now = false;
      }

      expect(await queue.dispatch(RefusedJob, { n: 2 }, { unique: 'k' })).toBeUndefined();
      expect(await taken.release()).toBe(true);
    });

    type Locks = Cache['lock'];
    /** The plain form of `Lock.get()`, which the tests replace. */
    type Patchable = { get: () => Promise<boolean> };

    /** Runs `use` with every lock the cache makes passed through `wrap`; the cache's own `lock` is back afterwards. */
    async function wrapping(
      cache: Cache,
      wrap: (lock: Patchable, made: number) => void,
      use: () => Promise<void>,
    ): Promise<void> {
      const real = cache.lock.bind(cache);
      let made = 0;

      cache.lock = ((...args: Parameters<Locks>) => {
        const lock = real(...args);

        wrap(lock as unknown as Patchable, made++);

        return lock;
      }) as Locks;
      try {
        await use();
      } finally {
        cache.lock = real;
      }
    }

    /** The first lock takes its key for real, says so through `reached`, then `get()` waits on `gate` before it answers. */
    function holdFirstGet(gate: Promise<void>, reached: () => void): (lock: Patchable, made: number) => void {
      return (lock, made) => {
        if (made > 0) return;
        const get = (lock.get as () => Promise<boolean>).bind(lock);

        lock.get = async () => {
          const taken = await get();

          reached();
          await gate;

          return taken;
        };
      };
    }

    for (const driver of ['database', 'sync'] as const) {
      it(`${driver} queue: never takes the lock of a dispatch that runs after its transaction finished`, async () => {
        await using application = await app({ QUEUE_DRIVER: driver });
        const queue = application.container.make(Queue);
        const connections = application.container.make(Connections);
        let gets = 0;
        let held!: ReturnType<typeof late>;

        await wrapping(
          application.container.make(Cache),
          (lock) => {
            const get = (lock.get as () => Promise<boolean>).bind(lock);

            lock.get = () => (gets++, get());
          },
          async () => {
            await connections.transaction(async () => {
              held = late(() => queue.dispatch(ContextJob, { n: 1 }, { unique: 'k' }));
            });
            held.finish();
            await expect(held.result).rejects.toBeInstanceOf(TransactionFinishedError);
          },
        );
        expect(gets).toBe(0);
      });

      it(`${driver} queue: frees the lock taken before its transaction finished, when the dispatch is refused after it`, async () => {
        await using application = await app({ QUEUE_DRIVER: driver });
        const queue = application.container.make(Queue);
        const connections = application.container.make(Connections);
        const cache = application.container.make(Cache);
        let open!: () => void;
        const gate = new Promise<void>((resolve) => (open = resolve));
        let reached!: () => void;
        const taken = new Promise<void>((resolve) => (reached = resolve));
        let outcome!: Promise<unknown>;

        await wrapping(
          cache,
          holdFirstGet(gate, () => reached()),
          async () => {
            await connections.transaction(async () => {
              outcome = queue.dispatch(RefusedJob, { n: 1 }, { unique: 'k' }).then(
                () => undefined,
                (error: unknown) => error,
              );
              await taken; // the lock is held before the transaction ends
            });
            open();
            expect(await outcome).toBeInstanceOf(TransactionFinishedError);
          },
        );
        expect(await cache.lock('queue:unique:test.refused:k', 60).get()).toBe(true);
      });
    }

    it('QueueFake: never takes the lock of a dispatch that runs after its transaction finished', async () => {
      await using application = await app();
      const fake = new QueueFake(application.container);
      const connections = application.container.make(Connections);
      let gets = 0;
      let held!: ReturnType<typeof late>;

      await wrapping(
        application.container.make(Cache),
        (lock) => {
          const get = (lock.get as () => Promise<boolean>).bind(lock);

          lock.get = () => (gets++, get());
        },
        async () => {
          await connections.transaction(async () => {
            held = late(() => fake.dispatch(ContextJob, { n: 1 }, { unique: 'k' }));
          });
          held.finish();
          await expect(held.result).rejects.toBeInstanceOf(TransactionFinishedError);
        },
      );
      expect(gets).toBe(0);
    });

    it('QueueFake: frees the lock taken before its transaction finished, when the dispatch is refused after it', async () => {
      await using application = await app();
      const fake = new QueueFake(application.container);
      const connections = application.container.make(Connections);
      const cache = application.container.make(Cache);
      let open!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      let reached!: () => void;
      const taken = new Promise<void>((resolve) => (reached = resolve));
      let outcome!: Promise<unknown>;

      await wrapping(
        cache,
        holdFirstGet(gate, () => reached()),
        async () => {
          await connections.transaction(async () => {
            outcome = fake.dispatch(ContextJob, { n: 1 }, { unique: 'k' }).then(
              () => undefined,
              (error: unknown) => error,
            );
            await taken; // the lock is held before the transaction ends
          });
          open();
          expect(await outcome).toBeInstanceOf(TransactionFinishedError);
        },
      );
      expect(await cache.lock('queue:unique:test.context:k', 60).get()).toBe(true);
    });

    it('frees the lock when taking it fails after the cache set it, so the key can be dispatched again', async () => {
      await using application = await app();
      const queue = application.container.make(Queue);
      const cache = application.container.make(Cache);

      await wrapping(
        cache,
        (lock, made) => {
          if (made > 0) return;
          const get = (lock.get as () => Promise<boolean>).bind(lock);

          lock.get = async () => {
            await get();
            throw new Error('the reply was lost');
          };
        },
        async () => {
          await expect(queue.dispatch(ContextJob, { n: 1 }, { unique: 'k' })).rejects.toThrow('the reply was lost');
        },
      );
      expect(await queue.dispatch(ContextJob, { n: 2 }, { unique: 'k' })).toEqual(expect.any(String));
    });

    it('QueueFake: frees the lock when taking it fails after the cache set it, so the key can be dispatched again', async () => {
      await using application = await app();
      const fake = new QueueFake(application.container);
      const cache = application.container.make(Cache);

      await wrapping(
        cache,
        (lock, made) => {
          if (made > 0) return;
          const get = (lock.get as () => Promise<boolean>).bind(lock);

          lock.get = async () => {
            await get();
            throw new Error('the reply was lost');
          };
        },
        async () => {
          await expect(fake.dispatch(ContextJob, { n: 1 }, { unique: 'k' })).rejects.toThrow('the reply was lost');
        },
      );
      expect(await fake.dispatch(ContextJob, { n: 2 }, { unique: 'k' })).toEqual(expect.any(String));
    });

    it('QueueFake: frees the lock of a dispatch that throws after it, like an invalid delay', async () => {
      await using application = await app();
      const fake = new QueueFake(application.container);

      await expect(fake.dispatch(ContextJob, { n: 1 }, { unique: 'k', delay: -1 })).rejects.toThrow(/delay/i);
      expect(await fake.dispatch(ContextJob, { n: 2 }, { unique: 'k' })).toEqual(expect.any(String));
    });

    it('still turns a duplicate away while the first job is queued', async () => {
      await using application = await app();
      const queue = application.container.make(Queue);

      expect(await queue.dispatch(ContextJob, { n: 1 }, { unique: 'k' })).toEqual(expect.any(String));
      expect(await queue.dispatch(ContextJob, { n: 2 }, { unique: 'k' })).toBeUndefined();
      expect(await queue.size()).toBe(1);
    });
  });

  it('database queue: bulk() in the transaction inserts in one statement, and its jobs are part of it', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);
    const connections = application.container.make(Connections);
    const inserts: string[] = [];

    connections.onQuery((query) => {
      if (/^insert into "?jobs"?/i.test(query.sql)) inserts.push(query.sql);
    });
    const batch = Array.from({ length: 50 }, (_, n) => [LookJob, { n }] as const);

    await expect(
      connections.transaction(async () => {
        await queue.bulk(batch);
        expect(await queue.size()).toBe(50);
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
    expect(await queue.size()).toBe(0);
    expect(inserts).toHaveLength(1);
    await connections.transaction(() => queue.bulk(batch));
    expect(await queue.size()).toBe(50);
    expect(inserts).toHaveLength(2);
  });

  it('holds the jobs of bulk() for a queue that cannot join the transaction until the commit, and pushes them in one call', async () => {
    await using application = await app();
    const container = application.container;

    class Counting extends MemoryQueueDriver {
      readonly calls: number[] = [];
      override async pushMany(entries: Parameters<MemoryQueueDriver['pushMany']>[0]): Promise<void> {
        this.calls.push(entries.length);

        return super.pushMany(entries);
      }
    }
    const memory = new Counting({ clock: container.make(Clock) });
    const queue = new QueueManager({
      connection: (name) =>
        name === 'outside' ? { driver: 'database', queue: 'default', connection: 'default', retryAfterSeconds: 90 } : undefined,
      connectionNames: () => ['outside'],
      default: 'outside',
      registry: container.make(JobRegistry),
      driver: () => memory,
      runner: () => new JobRunner(container, container.make(JobRegistry), () => Promise.reject(new Error('no cipher'))),
      cipher: () => Promise.reject(new Error('no cipher')),
      clock: container.make(Clock),
      logger: silent,
    });
    const connections = container.make(Connections);
    const batch = [
      [LookJob, { n: 1 }],
      [LookJob, { n: 2 }],
      [LookJob, { n: 3 }],
    ] as const;

    await expect(
      connections.transaction(async () => {
        await queue.bulk(batch);
        expect(await memory.size('default')).toBe(0);
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
    expect(memory.calls).toEqual([]);
    await connections.transaction(async () => {
      await queue.bulk(batch);
      expect(await memory.size('default')).toBe(0);
    });
    expect(memory.calls).toEqual([3]);
    expect(await memory.size('default')).toBe(3);
  });

  it('holds a job for a queue that cannot join the transaction (redis, another connection) until the commit', async () => {
    await using application = await app();
    const container = application.container;
    // A driver outside the database — like redis: no joinsTransaction().
    const memory = new MemoryQueueDriver({ clock: container.make(Clock) });
    const queue = new QueueManager({
      connection: (name) =>
        name === 'outside' ? { driver: 'database', queue: 'default', connection: 'default', retryAfterSeconds: 90 } : undefined,
      connectionNames: () => ['outside'],
      default: 'outside',
      registry: container.make(JobRegistry),
      driver: () => memory,
      runner: () => new JobRunner(container, container.make(JobRegistry), () => Promise.reject(new Error('no cipher'))),
      cipher: () => Promise.reject(new Error('no cipher')),
      clock: container.make(Clock),
      logger: silent,
    });
    const connections = container.make(Connections);

    await expect(
      connections.transaction(async () => {
        await queue.dispatch(LookJob, { n: 1 });
        expect(await memory.size('default')).toBe(0);
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
    expect(await memory.size('default')).toBe(0);
    await connections.transaction(async () => {
      await queue.dispatch(LookJob, { n: 2 });
      expect(await memory.size('default')).toBe(0);
    });
    expect(await memory.size('default')).toBe(1);
  });

  it('QueueFake: records a job dispatched in a transaction with its commit, not after a rollback', async () => {
    await using application = await app();
    const fake = new QueueFake(application.container);
    const connections = application.container.make(Connections);

    await connections
      .transaction(async () => {
        await fake.dispatch(LookJob, { n: 1 });
        throw new Rollback();
      })
      .catch(() => {});
    fake.assertNothingDispatched();
    await connections.transaction(() => fake.dispatch(LookJob, { n: 2 }));
    expect(fake.dispatched(LookJob)).toMatchObject([{ payload: { n: 2 }, inTransaction: true }]);
  });

  it('runs a job outside the transaction of whoever runs it (the job scope is a boundary)', async () => {
    await using application = await app();
    const container = application.container;
    const runner = new JobRunner(container, container.make(JobRegistry), () => Promise.reject(new Error('no cipher')));
    const prepared = await runner.prepare(
      JSON.stringify({ v: 1, uuid: 'u', job: 'test.context', data: { n: 1 }, tries: 1, backoff: [], dispatchedAt: 0 }),
    );

    if (prepared.kind !== 'ready') throw new Error(prepared.kind);
    await container.make(Connections).transaction(() =>
      runner.run(prepared, {
        attempt: 1,
        queue: 'default',
        connection: 'test',
        signal: new AbortController().signal,
        bookkeeping: () => {},
      }),
    );
    expect(application.seen.entries).toEqual([{ n: 1, found: false, inTransaction: false }]);
  });

  it('works the queue outside the transaction of whoever starts the worker — its acks survive a rollback there', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);
    const connections = application.container.make(Connections);

    await queue.dispatch(ContextJob, { n: 1 });
    const worker = application.container.make(QueueConnections).worker('database', 10);
    const run = connections.transaction(async () => {
      await worker.run({ queues: ['default'], stopWhenEmpty: true });
      throw new Rollback();
    });

    if (kind === 'sqlite') {
      // One physical connection, held by the transaction: the worker cannot claim outside of it — it says so at once.
      await expect(run).rejects.toBeInstanceOf(TransactionError);
      expect(await queue.size()).toBe(1);
    } else {
      await expect(run).rejects.toBeInstanceOf(Rollback);
      expect(application.seen.entries).toEqual([{ n: 1, found: false, inTransaction: false }]);
      expect(await queue.size()).toBe(0); // acked on its own connection, not undone with the transaction
    }
  });
});
