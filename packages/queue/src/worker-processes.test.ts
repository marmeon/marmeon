import { setTimeout as sleep } from 'node:timers/promises';
import { sql, type Connections } from '@marmeon/database';
import { describe, expect, it } from 'vitest';
import {
  connectionOptions,
  databaseConnections,
  freshTarget,
  kill,
  openDriver,
  MYSQL_URL,
  PGSQL_URL,
  processKinds,
  redisConnections,
  REDIS_URL,
  startDispatcher,
  startPause,
  startRestart,
  startWorker,
  type SharedTarget,
  type WorkerProcess,
} from './__fixtures__/targets.ts';
import type { QueueDriver } from './driver.ts';

/** A job record as the queue stores it, for the fixture app's jobs. */
function record(job: string, data: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    uuid: crypto.randomUUID(),
    job,
    data,
    tries: 3,
    backoff: [],
    dispatchedAt: Date.now(),
    ...extra,
  });
}

interface Fixture {
  readonly target: SharedTarget;
  readonly connections: Connections;
  /** The target's queue, as this (the test's) process sees it. */
  readonly driver: QueueDriver;
  readonly workers: WorkerProcess[];
  handled(event?: string): Promise<{ uuid: string; n: number; attempt: number; pid: number; event: string; at: number }[]>;
  /** The jobs of the default queue, oldest first: their attempts, and whether a worker holds them. */
  jobs(): Promise<{ attempts: number; reserved: boolean }[]>;
  failed(): Promise<{ uuid: string; job: string; exception: string }[]>;
  until<T>(check: () => Promise<T | undefined | false>, ms?: number): Promise<T>;
  worker(args: readonly string[], env?: Record<string, string>): WorkerProcess;
  /** `marmeon fixture:dispatch …` — started, ready, waiting for "go". */
  dispatcher(args: readonly string[]): Promise<WorkerProcess>;
  /** The env name of the target's retryAfterSeconds. */
  retryAfterSeconds(seconds: number): Record<string, string>;
  /** Makes every claim of the default queue count as run out, as the passing of `retryAfterSeconds` would after its worker died. */
  expireClaims(): Promise<void>;
}

async function withFixture(kind: SharedTarget['kind'], test: (fixture: Fixture) => Promise<void>): Promise<void> {
  const { target: fresh, drop } = await freshTarget(kind);
  const target = fresh as SharedTarget;
  const connections = databaseConnections(connectionOptions(target));
  const db = connections.get();
  const queue = openDriver(target, connections);
  const workers: WorkerProcess[] = [];
  const fixture: Fixture = {
    target,
    connections,
    driver: queue.driver,
    workers,
    handled: async (event) =>
      (
        await sql<any>`select * from handled ${event ? sql`where event = ${event}` : sql``} order by n, attempt`.execute(db)
      ).rows.map((row) => ({
        ...row,
        n: Number(row.n),
        attempt: Number(row.attempt),
        pid: Number(row.pid),
        at: Number(row.at),
      })),
    jobs: async () => {
      if (target.kind !== 'redis') {
        const { rows } = await sql<any>`select attempts, reserved_at from jobs order by id`.execute(db);

        return rows.map((row) => ({ attempts: Number(row.attempts), reserved: row.reserved_at !== null }));
      }

      const redis = redisConnections(target.url, target.prefix);

      try {
        const key = redis.get().key('queues:default');
        const attempts = (member: string) => Number(member.split(':')[1]);
        const waiting = await redis.get().command<string[]>(['LRANGE', key, 0, -1]);
        const delayed = await redis.get().command<string[]>(['ZRANGE', `${key}:delayed`, 0, -1]);
        const reserved = await redis.get().command<string[]>(['ZRANGE', `${key}:reserved`, 0, -1]);

        return [
          ...reserved.map((member) => ({ attempts: attempts(member), reserved: true })),
          ...[...waiting, ...delayed].map((member) => ({ attempts: attempts(member), reserved: false })),
        ];
      } finally {
        await redis.close();
      }
    },
    failed: async () => (await sql<any>`select uuid, job, exception from failed_jobs`.execute(db)).rows,
    until: async (check, ms = 20_000) => {
      const deadline = Date.now() + ms;

      for (;;) {
        const value = await check();

        if (value !== undefined && value !== false) return value as never;
        if (Date.now() > deadline)
          throw new Error(
            `Timed out after ${ms} ms. Worker output:\n${workers.map((worker) => worker.stamped.join('\n')).join('\n---\n')}`,
          );
        await sleep(50);
      }
    },
    worker: (args, env) => {
      const worker = startWorker(target, args, env);

      workers.push(worker);

      return worker;
    },
    dispatcher: async (args) => {
      const dispatcher = startDispatcher(target, args);

      workers.push(dispatcher);
      await dispatcher.waitFor(/^ready$/);

      return dispatcher;
    },
    retryAfterSeconds: (seconds) => ({
      [target.kind === 'redis' ? 'QUEUE_REDIS_RETRY_AFTER_SECONDS' : 'QUEUE_DATABASE_RETRY_AFTER_SECONDS']: String(seconds),
    }),
    expireClaims: async () => {
      if (target.kind !== 'redis') {
        await sql`update jobs set reserved_at = 1 where queue = 'default' and reserved_at is not null`.execute(db);

        return;
      }

      // The reserved set is scored by the claim's expiry.
      const redis = redisConnections(target.url, target.prefix);

      try {
        const reserved = `${redis.get().key('queues:default')}:reserved`;

        for (const member of await redis.get().command<string[]>(['ZRANGE', reserved, 0, -1]))
          await redis.get().command(['ZADD', reserved, 'XX', 1, member]);
      } finally {
        await redis.close();
      }
    },
  };

  try {
    await test(fixture);
  } finally {
    for (const worker of workers) kill(worker);
    await Promise.all(workers.map((worker) => worker.exited(5000).catch(() => {})));
    await queue.close();
    await connections.destroy();
    await drop();
  }
}

// The queue core with real `marmeon queue:work` processes on a shared database: SQLite, Postgres, MySQL (MARMEON_TEST_MYSQL_URL, `pnpm test:mysql`) and Redis.
describe.each(processKinds)('queue:work processes on %s', (kind) => {
  it('runs each of 200 jobs exactly once with two workers taking from one queue', { timeout: 90_000 }, async () => {
    await withFixture(kind, async (fixture) => {
      const a = fixture.worker(['--sleep=0.01']);
      const b = fixture.worker(['--sleep=0.01']);

      await Promise.all([a.waitFor(/^Processing jobs of the /), b.waitFor(/^Processing jobs of the /)]);
      // Started is not taking jobs yet: under load one worker can take its first job only after the other took all 200.
      // So both first hold a gate job at the same time — a gate one worker took after the other is offered again, as
      // long as it takes — and the race starts when both are taking jobs, not after a guessed time.
      let gates = 0;
      const gate = () => fixture.driver.push('default', record('fixture.gate', { n: -++gates }), 0);

      await gate();
      await gate();
      const gateWorkers = await fixture.until(async () => {
        const workers = new Set((await fixture.handled('started')).filter((row) => row.n < 0).map((row) => row.pid));

        if (workers.size === 2) return workers;
        if ((await fixture.jobs()).length === 0) await gate(); // one worker took every gate so far: one more for the other

        return undefined;
      });
      // All 200 appear at once (with the commit; on Redis as fast as they are pushed) — then both gates open.
      const payloads = Array.from({ length: 200 }, (_, n) => record('fixture.record', { n }));

      if (fixture.driver.using) {
        await fixture.connections
          .get()
          .transaction()
          .execute(async (trx) => {
            const driver = fixture.driver.using!(trx);

            for (const payload of payloads) await driver.push('default', payload, 0);
          });
      } else {
        await Promise.all(payloads.map((payload) => fixture.driver.push('default', payload, 0)));
      }

      await sql`insert into handled (uuid, n, attempt, pid, event) values ('go', ${-1000}, ${0}, ${0}, 'go')`.execute(
        fixture.connections.get(),
      );
      const raced = async () => (await fixture.handled()).filter((row) => row.n >= 0);

      await fixture.until(async () => (await fixture.jobs()).length === 0 && (await raced()).length >= 200, 60_000);
      await sleep(200); // a duplicate still in flight would land now
      a.child.kill('SIGTERM');
      b.child.kill('SIGTERM');
      expect(await a.exited()).toBe(0);
      expect(await b.exited()).toBe(0);

      const handled = await raced();
      const runs = new Map<number, number>();

      for (const row of handled) runs.set(row.n, (runs.get(row.n) ?? 0) + 1);
      const twice = [...runs].filter(([, count]) => count > 1).map(([n]) => n);

      expect(twice, `jobs that ran more than once: ${twice.join(', ')}`).toEqual([]);
      expect(runs.size).toBe(200);
      // Both took part in the race (otherwise it proved nothing): both held a gate at once and were released together. How
      // many of the 200 each wins is up to the machine — a starved worker may win none, which is no duplicate risk.
      expect(gateWorkers).toEqual(new Set([a.child.pid, b.child.pid]));
    });
  });

  it(
    'lets two workers start no more jobs of a limited queue than its limit allows in a window, and leaves the others untouched',
    { timeout: 90_000 },
    async () => {
      await withFixture(kind, async (fixture) => {
        const window = 4;
        const env = { FIXTURE_QUEUE_LIMIT: '2', FIXTURE_QUEUE_WINDOW: String(window) };
        const a = fixture.worker(['--sleep=0.05'], env);
        const b = fixture.worker(['--sleep=0.05'], env);

        await Promise.all([a.waitFor(/^Processing jobs of the /), b.waitFor(/^Processing jobs of the /)]);
        for (let n = 0; n < 6; n++) await fixture.driver.push('default', record('fixture.record', { n }), 0);
        const ran = async () => (await fixture.handled('done')).filter((row) => row.n >= 0);

        await fixture.until(async () => (await ran()).length >= 2);
        // The jobs behind the limit have not started: their attempts are as they were, whatever a worker holds for the moment it takes to give one back.
        expect((await fixture.jobs()).filter((job) => !job.reserved).every((job) => job.attempts === 0)).toBe(true);
        await fixture.until(async () => (await ran()).length === 6, 60_000);
        const rows = (await ran()).sort((x, y) => x.at - y.at);

        expect(rows).toHaveLength(6);
        // No attempt was used up by waiting for a window, and no job started a third time in the span of one window.
        expect(rows.every((row) => row.attempt === 1)).toBe(true);
        // Two start together at the beginning of a window, not one by one: the limit is a count per window.
        for (const i of [0, 2])
          expect(rows[i + 1]!.at - rows[i]!.at, `jobs ${i} and ${i + 1} started in the same window`).toBeLessThan(
            window * 1000 - 1500,
          );
        for (const i of [0, 2])
          expect(rows[i + 2]!.at - rows[i]!.at, `job ${i + 2} started within a window of job ${i}`).toBeGreaterThanOrEqual(
            window * 1000 - 1500,
          );
        a.child.kill('SIGTERM');
        b.child.kill('SIGTERM');
        expect(await a.exited()).toBe(0);
        expect(await b.exited()).toBe(0);
      });
    },
  );

  it(
    'runs a job again after retryAfterSeconds when its worker was killed mid-job (SIGKILL) — attempt 2, same id',
    { timeout: 60_000 },
    async () => {
      await withFixture(kind, async (fixture) => {
        await fixture.driver.push('default', record('fixture.stubborn', { n: 1 }), 0);
        const env = fixture.retryAfterSeconds(3);
        const a = fixture.worker(['--stop-timeout=1', '--sleep=0.05'], env);
        const [started] = await fixture.until(async () => {
          const rows = await fixture.handled('started');

          return rows.length > 0 && rows;
        });

        a.child.kill('SIGKILL');
        expect(await a.exited()).toBe('SIGKILL');
        expect(await fixture.jobs()).toMatchObject([{ attempts: 1 }]);

        const b = fixture.worker(['--stop-timeout=1', '--sleep=0.05'], env);
        const [done] = await fixture.until(async () => {
          const rows = await fixture.handled('done');

          return rows.length > 0 && rows;
        }, 12_000);

        expect(done).toMatchObject({ uuid: started!.uuid, attempt: 2 });
        await fixture.until(async () => (await fixture.jobs()).length === 0);
        b.child.kill('SIGTERM');
        expect(await b.exited()).toBe(0);
      });
    },
  );

  it(
    'ends a worker whose job ignores its timeout (after the grace period), and a second worker takes the job over after retryAfterSeconds',
    { timeout: 60_000 },
    async () => {
      await withFixture(kind, async (fixture) => {
        await fixture.driver.push('default', record('fixture.stubborn', { n: 1 }), 0);
        const env = fixture.retryAfterSeconds(3);
        const a = fixture.worker(['--stop-timeout=1', '--sleep=0.05'], env);

        // The time to boot varies with the machine's load; the deadline below counts from when the job started.
        await fixture.until(async () => (await fixture.handled('started')).length > 0);
        // Timeout 1 s, grace 1 s: the worker must give up on its own, with the exit code supervisors see.
        expect(await a.exited(4000)).toBe(70);
        expect(a.lines.join('\n')).toMatch(/fixture\.stubborn ignored its timeout of 1s/);

        const b = fixture.worker(['--stop-timeout=1', '--sleep=0.05'], env);
        const [done] = await fixture.until(async () => {
          const rows = await fixture.handled('done');

          return rows.length > 0 && rows;
        }, 12_000);

        expect(done!.attempt).toBe(2);
        b.child.kill('SIGTERM');
        await b.exited();
      });
    },
  );

  it(
    'with --concurrency=2 ends a worker whose job ignores its timeout (70) after giving the other running job back with its attempt',
    { timeout: 60_000 },
    async () => {
      await withFixture(kind, async (fixture) => {
        await fixture.driver.push('default', record('fixture.stubborn', { n: 1 }), 0);
        await fixture.driver.push('default', record('fixture.patient', { n: 2, ms: 60_000 }, { tries: 1 }), 0);
        const worker = fixture.worker(['--concurrency=2', '--stop-timeout=0.3', '--sleep=0.05'], {
          ...fixture.retryAfterSeconds(20),
          FIXTURE_PATIENT_TIMEOUT: '6',
        });

        // Both run next to each other; the stubborn one is given up on after its timeout (1 s) and the grace period (0.3 s).
        await fixture.until(async () => (await fixture.handled('started')).length === 2);
        // The exit comes from the stuck path: the neighbour's own stop timeout (0.3 s) ends first, far before the deadline (19 s) of the stuck claim,
        // and before the neighbour's own timeout (6 s).
        expect(await worker.exited(15_000)).toBe(70);
        expect(worker.lines.join('\n')).toMatch(/fixture\.stubborn ignored its timeout of 1s/);
        expect(worker.lines.join('\n')).toMatch(/Released fixture\.patient: the worker is stopping/);
        // The stuck job keeps its claim (back after retryAfterSeconds); the other is back at once, its single try not used up.
        expect((await fixture.jobs()).sort((a, b) => a.attempts - b.attempts)).toEqual([
          { attempts: 0, reserved: false },
          { attempts: 1, reserved: true },
        ]);
        expect(await fixture.failed()).toEqual([]);
      });
    },
  );

  it('on SIGTERM finishes and acknowledges the running job, claims no other, and exits with 0', { timeout: 60_000 }, async () => {
    await withFixture(kind, async (fixture) => {
      await fixture.driver.push('default', record('fixture.slow', { n: 1, ms: 600 }), 0);
      await fixture.driver.push('default', record('fixture.record', { n: 2 }), 0);
      const worker = fixture.worker(['--stop-timeout=3', '--sleep=0.05']);

      await fixture.until(async () => (await fixture.handled('started')).length > 0);
      worker.child.kill('SIGTERM');
      expect(await worker.exited()).toBe(0);
      expect((await fixture.handled()).map((row) => `${row.n}:${row.event}`)).toEqual(['1:started', '1:done']);
      // The slow job is acknowledged (gone); the other was never claimed.
      expect(await fixture.jobs()).toEqual([{ attempts: 0, reserved: false }]);
      expect(await fixture.failed()).toEqual([]);
    });
  });

  it(
    'lets a one-at-a-time worker finish its running job after queue:restart from another process, claims no second job, and exits with 0',
    { timeout: 60_000 },
    async () => {
      await withFixture(kind, async (fixture) => {
        const worker = fixture.worker(['--concurrency=1', '--stop-timeout=3', '--sleep=0.05'], fixture.retryAfterSeconds(200));

        // A job that has run: the worker is up and has had its first look at the cache.
        await fixture.driver.push('default', record('fixture.record', { n: 0 }), 0);
        await fixture.until(async () => (await fixture.handled('done')).length === 1);
        // The running job lasts until the test releases it, and a second job waits behind it.
        await fixture.driver.push('default', record('fixture.held', { n: 1 }), 0);
        await fixture.until(async () => (await fixture.handled('started')).some((row) => row.n === 1));
        await fixture.driver.push('default', record('fixture.record', { n: 2 }), 0);
        const restart = startRestart(fixture.target);

        fixture.workers.push(restart);
        expect(await restart.exited()).toBe(0);
        // The worker has seen the signal while its job still runs, and has not claimed the second job.
        await worker.waitFor(/queue:restart was asked for/, 30_000);
        expect(worker.child.exitCode, 'the worker is still busy with its job').toBeNull();
        expect((await fixture.handled()).filter((row) => row.n === 2)).toEqual([]);
        await sql`insert into handled (uuid, n, attempt, pid, event) values ('release', ${-1001}, ${0}, ${0}, 'release')`.execute(
          fixture.connections.get(),
        );
        expect(await worker.exited(30_000)).toBe(0);
        expect(worker.lines.some((line) => /Worker stopped \(restart\)/.test(line))).toBe(true);
        const rows = await fixture.handled();

        expect(
          rows.filter((row) => row.n === 1).map((row) => row.event),
          'the running job was acknowledged',
        ).toEqual(['started', 'done']);
        expect(
          rows.filter((row) => row.n === 2),
          'the second job never started',
        ).toEqual([]);
        expect(await fixture.jobs(), 'and still waits, untouched').toEqual([{ attempts: 0, reserved: false }]);
        expect(await fixture.failed()).toEqual([]);
      });
    },
  );

  it(
    'leaves a job of a queue paused by queue:pause from another process unclaimed, and works it once queue:resume ran',
    { timeout: 60_000 },
    async () => {
      await withFixture(kind, async (fixture) => {
        const worker = fixture.worker(['--stop-timeout=3', '--sleep=0.05'], fixture.retryAfterSeconds(200));

        // A job that has run: the worker is up and has had its first look at the cache.
        await fixture.driver.push('default', record('fixture.record', { n: 0 }), 0);
        await fixture.until(async () => (await fixture.handled('done')).length === 1);
        const pause = startPause(fixture.target, 'queue:pause', ['default']);

        fixture.workers.push(pause);
        expect(await pause.exited()).toBe(0);
        await worker.waitFor(/Paused queues of \w+: "default"\./, 30_000);
        await fixture.driver.push('default', record('fixture.record', { n: 1 }), 0);
        // The same worker takes a job of another queue pushed after it: the paused job was there first and is still waiting.
        await fixture.driver.push('other', record('fixture.record', { n: 2 }), 0);
        await fixture.until(async () => (await fixture.handled('done')).some((row) => row.n === 2));
        // `done` is written inside handle(), and a job that ran is deleted only after it (n=2 on a database queue, n=0 on redis): wait for that,
        // so what is left is the paused job. A job claimed from the paused queue would leave fewer, which the checks below name.
        await fixture.until(async () => (await fixture.jobs()).length <= 1);
        expect(
          (await fixture.handled()).filter((row) => row.n === 1),
          'the paused queue is not claimed',
        ).toEqual([]);
        expect(await fixture.jobs(), 'and its job waits, untouched').toEqual([{ attempts: 0, reserved: false }]);
        const resume = startPause(fixture.target, 'queue:resume', ['default']);

        fixture.workers.push(resume);
        expect(await resume.exited()).toBe(0);
        await fixture.until(async () => (await fixture.handled('done')).some((row) => row.n === 1));
        expect(worker.child.exitCode).toBeNull();
        // Acknowledged after handle() wrote `done`: the job is gone once the worker has deleted it.
        await fixture.until(async () => (await fixture.jobs()).length === 0);
      });
    },
  );

  it(
    'on SIGTERM releases a job that does not finish within the stop timeout with its attempt back, and exits with 0',
    { timeout: 60_000 },
    async () => {
      await withFixture(kind, async (fixture) => {
        // A minute of work that ignores its signal (and keeps the process busy): the worker still ends, with 0, in seconds. Run
        // again, the job is quick.
        await fixture.driver.push('default', record('fixture.slow', { n: 1, ms: 60_000, againMs: 50 }, { tries: 1 }), 0);
        const env = fixture.retryAfterSeconds(30);
        const worker = fixture.worker(['--stop-timeout=0.1', '--sleep=0.05'], env);

        await fixture.until(async () => (await fixture.handled('started')).length > 0);
        worker.child.kill('SIGTERM');
        expect(await worker.exited(8000)).toBe(0);
        // Back in the queue for the next worker, the attempt given back: the stop was not the job's failure.
        expect(await fixture.jobs()).toEqual([{ attempts: 0, reserved: false }]);
        expect(await fixture.failed()).toEqual([]);
        expect(worker.lines.join('\n')).toMatch(/Released fixture\.slow: the worker is stopping/);

        // The next worker runs it as its first attempt — a job with a single try is not lost to a deploy.
        const next = fixture.worker(['--stop-timeout=1', '--sleep=0.05'], env);
        const done = await fixture.until(async () => {
          const rows = await fixture.handled('done');

          return rows.length > 0 && rows;
        });

        expect(done).toMatchObject([{ attempt: 1, pid: next.child.pid }]);
        await fixture.until(async () => (await fixture.jobs()).length === 0);
        expect(await fixture.failed()).toEqual([]);
        next.child.kill('SIGTERM');
        expect(await next.exited()).toBe(0);
      });
    },
  );

  it(
    'refuses to start when retryAfterSeconds is not longer than a job timeout plus the stop timeout',
    { timeout: 30_000 },
    async () => {
      await withFixture(kind, async (fixture) => {
        const worker = fixture.worker(['--stop-timeout=1', '--no-heartbeat'], fixture.retryAfterSeconds(2));

        expect(await worker.exited()).toBe(1);
        expect(worker.lines.join('\n')).toMatch(/gives a claimed job 2s \(retryAfterSeconds\).*fixture\.record \(timeout 1s\)/);
      });
    },
  );

  it(
    'runs a job whose timeout is longer than retryAfterSeconds exactly once: the worker renews its claim, a second worker never takes it',
    { timeout: 60_000 },
    async () => {
      await withFixture(kind, async (fixture) => {
        // A 6 s claim and a 9 s job: without renewals the other worker would take it between 6 s and 9 s. Renewals every
        // 2 s let the event loop stall up to about 2 s before the claim can count as lost (see
        // docs/queues.md#timeouts-and-retryafterseconds). Both workers run before the push, so the other one polls the whole run.
        const env = { ...fixture.retryAfterSeconds(6), FIXTURE_PATIENT_TIMEOUT: '15' };
        const args = ['--stop-timeout=1', '--sleep=0.05'];
        const first = fixture.worker(args, env);
        const second = fixture.worker(args, env);

        await Promise.all([
          first.waitFor(/^Processing jobs of the /, 30_000),
          second.waitFor(/^Processing jobs of the /, 30_000),
        ]);
        await fixture.driver.push('default', record('fixture.patient', { n: 1, ms: 9000 }, { tries: 3 }), 0);

        await fixture.until(async () => (await fixture.handled('done')).length === 1, 30_000);
        await fixture.until(async () => (await fixture.jobs()).length === 0);
        expect(
          await fixture.handled('started'),
          `the job must start exactly once. Worker output:\n${[first, second].map((worker) => worker.stamped.join('\n')).join('\n---\n')}`,
        ).toHaveLength(1);
        expect(await fixture.failed()).toEqual([]);
        for (const worker of [first, second]) worker.child.kill('SIGTERM');
        await Promise.all([first.exited(), second.exited()]);
      });
    },
  );

  it(
    'fails a job whose payload no longer matches its schema after ONE attempt (written straight into the table)',
    { timeout: 30_000 },
    async () => {
      await withFixture(kind, async (fixture) => {
        const uuid = crypto.randomUUID();
        const payload = JSON.stringify({
          v: 1,
          uuid,
          job: 'fixture.user',
          data: { userId: 'x' },
          tries: 5,
          backoff: [0],
          dispatchedAt: 0,
        });

        await fixture.driver.push('default', payload, 0);
        const worker = fixture.worker(['--stop-when-empty']);

        expect(await worker.exited()).toBe(0);
        expect(await fixture.jobs()).toEqual([]);
        expect(await fixture.handled()).toEqual([]);
        const [failed] = await fixture.failed();

        expect(failed).toMatchObject({ uuid, job: 'fixture.user' });
        expect(failed!.exception).toMatch(
          /The payload no longer matches the schema of fixture\.user: userId: Invalid type: Expected number but received "x"/,
        );
        const output = worker.lines.join('\n');

        expect(output).not.toMatch(/again in/);
        expect(output).toMatch(/Failed fixture\.user at once \(it cannot run\).*"attempt":1/);
      });
    },
  );

  // Unique jobs, withoutOverlapping and job.once across processes — each with its control (the same without the measure).
  it(
    'queues ONE job when two processes dispatch the same unique job at once (and 40 without unique)',
    { timeout: 60_000 },
    async () => {
      await withFixture(kind, async (fixture) => {
        const race = async (args: string[]) => {
          const [a, b] = await Promise.all([fixture.dispatcher(args), fixture.dispatcher(args)]);

          a.child.stdin!.end('go\n');
          b.child.stdin!.end('go\n');
          const counts = await Promise.all(
            [a, b].map(async (process) => Number((await process.waitFor(/^queued \d+$/)).split(' ')[1])),
          );

          expect(await a.exited()).toBe(0);
          expect(await b.exited()).toBe(0);

          return counts[0]! + counts[1]!;
        };

        expect(await race(['--count=20', '--unique=report', '--n=1'])).toBe(1);
        expect(await fixture.jobs()).toHaveLength(1);
        // The control: the same race without a unique key queues every dispatch.
        expect(await race(['--count=20', '--n=2'])).toBe(40);
        expect(await fixture.jobs()).toHaveLength(41);
      });
    },
  );

  it(
    'never runs two jobs with one withoutOverlapping key at once on two workers (the control without it overlaps)',
    { timeout: 60_000 },
    async () => {
      await withFixture(kind, async (fixture) => {
        const a = fixture.worker(['--sleep=0.02']);
        const b = fixture.worker(['--sleep=0.02']);

        await Promise.all([a.waitFor(/^Processing jobs of/), b.waitFor(/^Processing jobs of/)]);
        const overlaps = async (job: string, first: number) => {
          for (let n = first; n < first + 6; n++)
            await fixture.driver.push('default', record(job, { n, key: 'report', ms: 150 }, { tries: 50 }), 0);
          await fixture.until(
            async () => (await fixture.handled('end')).filter((row) => row.n >= first && row.n < first + 6).length === 6,
            30_000,
          );
          const rows = (await fixture.handled()).filter((row) => row.n >= first && row.n < first + 6);
          const runs = rows
            .filter((row) => row.event === 'start')
            .map((start) => ({
              start: start.at,
              end: rows.find((row) => row.event === 'end' && row.uuid === start.uuid && row.attempt === start.attempt)!.at,
              pid: start.pid,
            }));

          expect(runs).toHaveLength(6);
          let count = 0;

          for (const run of runs)
            for (const other of runs) if (run !== other && run.start < other.end && other.start < run.end) count++;

          return { count };
        };
        const guarded = await overlaps('fixture.guarded', 0);

        expect(guarded.count, 'runs with the same key overlapped').toBe(0);
        // Both workers went for the key — the lock, not luck, kept them apart: one of them was turned away at least once.
        expect([...a.lines, ...b.lines].some((line) => /Released fixture\.guarded \(by the job\)/.test(line))).toBe(true);
        const unguarded = await overlaps('fixture.unguarded', 100);

        expect(unguarded.count).toBeGreaterThan(0);
        a.child.kill('SIGTERM');
        b.child.kill('SIGTERM');
        expect(await a.exited()).toBe(0);
        expect(await b.exited()).toBe(0);
      });
    },
  );

  it(
    'sends a job.once mail once when the worker dies after the mail and before the acknowledgement (twice without the marker)',
    { timeout: 60_000 },
    async () => {
      await withFixture(kind, async (fixture) => {
        // The test ends the dead worker's claim itself. With a short retryAfterSeconds (3) a claim counts as lost after two
        // seconds without a confirmed renewal, which a loaded database can cause before the first worker reaches `hang`.
        const env = fixture.retryAfterSeconds(60);
        const run = async (n: number, once: boolean) => {
          await fixture.driver.push('default', record('fixture.mail-once', { n, once }), 0);
          const first = fixture.worker(['--stop-timeout=1', '--sleep=0.05'], env);

          await fixture.until(async () => (await fixture.handled('hang')).some((row) => row.n === n));
          first.child.kill('SIGKILL'); // after the mail, before the ack
          expect(await first.exited()).toBe('SIGKILL');
          await fixture.expireClaims();
          const second = fixture.worker(['--stop-timeout=1', '--sleep=0.05'], env);

          await fixture.until(async () => (await fixture.jobs()).length === 0, 15_000);
          expect(await fixture.failed()).toEqual([]); // the second attempt finished the job
          second.child.kill('SIGTERM');
          expect(await second.exited()).toBe(0);

          return (await fixture.handled('mail')).filter((row) => row.n === n).length;
        };

        expect(await run(1, true)).toBe(1);
        // The control: the same crash without job.once sends the mail again.
        expect(await run(2, false)).toBe(2);
      });
    },
  );
});

// A worker that runs normally and then ends through an error nobody handles. The output is the same on every driver.
describe('queue:work and an error nobody handles', () => {
  it.each([
    ['rejection', '✗ Unhandled rejection, the process ends:'],
    ['exception', '✗ Uncaught exception, the process ends:'],
  ])('queue:work masks an unhandled %s and ends with 1', { timeout: 60_000 }, async (kind, line) => {
    await withFixture('sqlite', async (fixture) => {
      const preload = new URL('../../cli/src/__fixtures__/crash-preload.mjs', import.meta.url).href;
      const worker = fixture.worker(['--sleep=0.01'], {
        NODE_OPTIONS: `--import ${preload}`,
        CRASH: kind,
        CRASH_ON: 'Processing jobs of the',
      });

      expect(await worker.exited(20_000)).toBe(1);
      // The exit can come before the last of the output is read.
      await worker.waitFor(/^Node\.js v/);
      expect(worker.lines).toContain(line);
      const output = worker.lines.join('\n');

      // Joined as the preload joins them.
      expect(output).not.toContain(['ROW', 'MARKER'].join(''));
      expect(output).not.toContain(['CAUSE', 'PASSWORD'].join(''));
      expect(output).toContain('duplicate key value violates unique constraint "users_email"');
      expect(output).toContain('"detail":"[redacted]"');
      expect(output).toContain('"password":"[redacted]"');
      expect(output).toContain('Caused by: ');
    });
  });
});

describe.runIf(Boolean(REDIS_URL))('queue:work --block on redis', () => {
  it(
    'takes a pushed job at once although --sleep is 30 seconds, and ends on SIGTERM while it waits',
    { timeout: 60_000 },
    async () => {
      await withFixture('redis', async (fixture) => {
        const worker = fixture.worker(['--block=30', '--sleep=30', '--stop-timeout=3']);

        await worker.waitFor(/^Processing jobs of the /);
        await fixture.driver.push('default', record('fixture.record', { n: 1 }), 0);
        await fixture.until(async () => (await fixture.handled('done')).length === 1);
        // The worker is idle in its wait once it pops this fixture's own wake marker: only BZPOPMIN removes the marker, and the key lies under
        // the fixture's prefix, so no other client of the server can take it. With nothing due, the driver looks again and blocks again at
        // once, with no claim between, so the next push can reach the worker only by waking it.
        const { target } = fixture;

        if (target.kind !== 'redis') throw new Error('this suite runs on redis');
        const redis = redisConnections(target.url, target.prefix);

        try {
          const marker = redis.get().key('queues-wake:default');

          await redis.get().command(['ZADD', marker, String(Date.now() + 600_000), 'w']);
          await fixture.until(async () => (await redis.get().command<string | null>(['ZSCORE', marker, 'w'])) === null);
        } finally {
          await redis.close();
        }

        await fixture.driver.push('default', record('fixture.record', { n: 2 }), 0);
        // Well inside the test's budget, and far inside the 30 seconds of --sleep and --block.
        await fixture.until(async () => (await fixture.handled('done')).length === 2, 5000);
        expect(worker.child.exitCode, 'the worker is still running').toBeNull();
        worker.child.kill('SIGTERM');
        expect(await worker.exited(5000)).toBe(0);
        expect(worker.lines.some((line) => /Worker stopped \(stopped\)/.test(line))).toBe(true);
        expect(await fixture.jobs()).toEqual([]);
      });
    },
  );
});

if (!PGSQL_URL)
  describe.skip('queue:work processes on pgsql (set MARMEON_TEST_PGSQL_URL: pnpm test:pgsql)', () => it('runs', () => {}));
if (!MYSQL_URL)
  describe.skip('queue:work processes on mysql (set MARMEON_TEST_MYSQL_URL: pnpm test:mysql)', () => it('runs', () => {}));
if (!REDIS_URL)
  describe.skip('queue:work processes on redis (set MARMEON_TEST_REDIS_URL: pnpm test:redis)', () => it('runs', () => {}));
