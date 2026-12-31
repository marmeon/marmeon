import { inspect } from 'node:util';
import { getEventListeners } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { Clock, createApplication, Logger, type ServiceProviderClass } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  composingQueue,
  queueKindsAndMysql,
  queueUnderTest,
  silent,
  type QueueKind,
  type QueueUnderTest,
} from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import type { FailedJobStore, QueueComposition, QueueDriver, ReservedJob, ResultWrite } from './driver.ts';
import { channels } from '@marmeon/core/diagnostics';
import { MemoryQueueDriver } from './drivers/memory.ts';
import { QueueFake } from './fake.ts';
import { JobResultError, Queue, QueueError, QueueServiceProvider, type JobContext, type JobPayload } from './index.ts';
import { JobRegistry, QueueSetupError } from './registry.ts';
import { MAX_RESULT_BYTES, pollResult, RESULT_READERS, resultContext, writeResult } from './results.ts';
import { JobRunner } from './runner.ts';
import { Worker } from './worker.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// Job results: `static result` keeps what `handle()` returns, `queue.result(Job, id)` reads it typed. The worker tests run on every driver
// that keeps results; a driver gets its flag here when its store passes the table of drivers/composition.test.ts.

/** Whether a driver offers `composition()` — the flag a driver's step turns on. */
const COMPOSES: Record<QueueKind | 'mysql', boolean> = { memory: true, sqlite: true, pgsql: true, redis: true, mysql: true };
// Runs on MySQL when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`), through the driver of the database queue.
const kinds = queueKindsAndMysql.filter((kind) => COMPOSES[kind]);

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';
const SECRET = 'secret-token-xyz';

const calls: string[] = [];

class ReportJob {
  static readonly job = 'test.report';
  static readonly schema = v.object({ id: v.number() });
  static readonly result = v.object({ url: v.string() });
  static readonly tries = 3;
  handle(payload: JobPayload<typeof ReportJob>): { url: string } {
    calls.push(`report:${payload.id}`);

    return { url: `https://example.com/reports/${payload.id}` };
  }
}

/** Keeps its result for a minute. */
class ShortJob {
  static readonly job = 'test.short';
  static readonly schema = v.object({});
  static readonly result = v.object({ url: v.string() });
  static readonly resultFor = 60;
  handle(): { url: string } {
    return { url: 'https://example.com/short' };
  }
}

/** Another class whose schema takes any result: it must never read the result of another job. */
class LooseJob {
  static readonly job = 'test.loose';
  static readonly schema = v.object({});
  static readonly result = v.unknown();
  handle(): number {
    return 1;
  }
}

class SecretJob {
  static readonly job = 'test.secret-report';
  static readonly schema = v.object({});
  static readonly result = v.object({ url: v.string() });
  static readonly encrypted = true;
  handle(): { url: string } {
    return { url: `https://example.com/${SECRET}` };
  }
}

class PlainJob {
  static readonly job = 'test.plain';
  static readonly schema = v.object({});
  handle(): void {
    calls.push('plain');
  }
}

/** A JS job that returns a value without keeping it. */
class ForgetfulJob {
  static readonly job = 'test.forgetful';
  static readonly schema = v.object({});
  handle(): never {
    return 'lost' as never;
  }
}

class BigJob {
  static readonly job = 'test.big';
  static readonly schema = v.object({});
  static readonly result = v.string();
  static readonly tries = 3;
  handle(): string {
    calls.push('big');

    return 'x'.repeat(MAX_RESULT_BYTES);
  }
}

class WrongJob {
  static readonly job = 'test.wrong';
  static readonly schema = v.object({});
  static readonly result = v.object({ n: v.number() });
  static readonly tries = 3;
  handle(): { n: number } {
    calls.push('wrong');

    return { n: 'twelve' } as never;
  }

  failed(_payload: unknown, error: Error): void {
    calls.push(`wrong failed: ${error.constructor.name}`);
  }
}

class SecretWrongJob {
  static readonly job = 'test.secret-wrong';
  static readonly schema = v.object({});
  static readonly result = v.object({ token: v.string() });
  static readonly encrypted = true;
  handle(): { token: string } {
    return { token: 12345678 } as never;
  }
}

/** Encrypted when its jobs were queued; a test removes `static encrypted` before they run, as a deploy could. */
class UnsealedJob {
  static readonly job = 'test.unsealed';
  static readonly schema = v.object({ secret: v.string(), cycle: v.boolean() });
  static readonly result = v.object({ n: v.number() });
  static encrypted = true;
  handle(payload: JobPayload<typeof UnsealedJob>): { n: number } {
    if (!payload.cycle) return { n: payload.secret } as never;
    const looped: Record<string, unknown> = {};

    looped[payload.secret] = { back: looped };

    return looped as never;
  }
}

class DiscardingJob {
  static readonly job = 'test.discarding';
  static readonly schema = v.object({});
  static readonly result = v.object({ url: v.string() });
  handle(_payload: unknown, job: JobContext): { url: string } {
    job.discard('nothing to report');

    return { url: 'https://example.com/never' };
  }
}

class ThrowingJob {
  static readonly job = 'test.throwing';
  static readonly schema = v.object({});
  static readonly result = v.object({ url: v.string() });
  handle(): { url: string } {
    throw new Error('the report service is down');
  }
}

class NoJsonJob {
  static readonly job = 'test.no-json';
  static readonly schema = v.object({});
  static readonly result = v.unknown();
  handle(): never {
    return 10n as never;
  }
}

/** Its result has a `toJSON()` that throws no error. */
class ThrowsNullJsonJob {
  static readonly job = 'test.throws-null-json';
  static readonly schema = v.object({});
  static readonly result = v.unknown();
  static readonly tries = 3;
  handle(): never {
    calls.push('throws-null-json');

    return {
      toJSON() {
        throw null;
      },
    } as never;
  }
}

/** Its result schema is asked asynchronously and answers only once the attempt is aborted: the check lives inside the attempt's timeout. */
let attemptSignal: AbortSignal | undefined;

class SlowCheckJob {
  static readonly job = 'test.slow-check';
  static readonly schema = v.object({});
  static readonly timeout = 0.05;
  static readonly result = {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: () =>
        new Promise((resolve) =>
          attemptSignal?.aborted
            ? resolve({ value: {} })
            : attemptSignal!.addEventListener('abort', () => resolve({ value: {} }), { once: true }),
        ),
    },
  } as never as ReturnType<typeof v.object>;

  handle(_payload: unknown, job: JobContext): Record<string, never> {
    attemptSignal = job.signal;

    return {};
  }
}

/** An encrypted class whose result has a cycle under a key that is data. */
class CycleJob {
  static readonly job = 'test.cycle';
  static readonly schema = v.object({});
  static readonly result = v.unknown();
  static readonly encrypted = true;
  handle(): never {
    const value: Record<string, unknown> = {};

    value['alice@example.com'] = value;

    return value as never;
  }
}

/** A middleware that returns without calling `next()` and asks for nothing: `handle()` never runs. */
const swallow = { handle: async () => {} };

class SwallowedJob {
  static readonly job = 'test.swallowed';
  static readonly schema = v.object({});
  static readonly result = v.object({ url: v.string() });
  static readonly middleware = [swallow];
  handle(): { url: string } {
    calls.push('swallowed');

    return { url: 'never' };
  }
}

class DateResultJob {
  static readonly job = 'test.date-result';
  static readonly schema = v.object({});
  static readonly result = v.object({ d: v.string(), u: v.optional(v.string()) });
  handle(): { d: string } {
    return { d: new Date(0), u: undefined } as never;
  }
}

/** Throws on its first attempt, returns on its second. */
class FlakyJob {
  static readonly job = 'test.flaky';
  static readonly schema = v.object({});
  static readonly result = v.object({ url: v.string() });
  static readonly tries = 2;
  handle(_payload: unknown, job: JobContext): { url: string } {
    if (job.attempt === 1) throw new Error('first attempt');

    return { url: `https://example.com/attempt-${job.attempt}` };
  }
}

/** Names its connection: it reads and runs there, whatever the default is. */
class RoutedJob {
  static readonly job = 'test.routed';
  static readonly schema = v.object({});
  static readonly result = v.object({ url: v.string() });
  static readonly connection = 'result-x';
  handle(): { url: string } {
    return { url: 'https://example.com/routed' };
  }
}

/** Handle returns a value; its result schema, asked asynchronously, discards the job meanwhile. */
let late: JobContext | undefined;

class DiscardedLateJob {
  static readonly job = 'test.discarded-late';
  static readonly schema = v.object({});
  static readonly result = {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: async (value: unknown) => {
        await Promise.resolve();
        late!.discard('changed its mind');

        return { value };
      },
    },
  } as never as ReturnType<typeof v.object>;

  handle(_payload: unknown, job: JobContext): Record<string, never> {
    late = job;

    return {};
  }
}

/** Like DiscardedLateJob, but the result it would write is one the schema refuses. */
let lateRefused: JobContext | undefined;

class DiscardedLateRefusedJob {
  static readonly job = 'test.discarded-late-refused';
  static readonly schema = v.object({});
  static readonly result = {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: async () => {
        await Promise.resolve();
        lateRefused!.discard('changed its mind');

        return { issues: [{ message: 'no' }] };
      },
    },
  } as never as ReturnType<typeof v.object>;

  handle(_payload: unknown, job: JobContext): Record<string, never> {
    lateRefused = job;

    return {};
  }
}

/** Its `static result` throws with the value in an own property of the error. */
class SecretThrowsJob {
  static readonly job = 'test.secret-throws';
  static readonly schema = v.object({});
  static readonly result = v.pipe(
    v.string(),
    v.transform((href) => new URL(href)),
  );

  static readonly encrypted = true;
  static readonly tries = 2;
  static readonly backoff = 0;
  handle(): string {
    calls.push('secret-throws');

    return SECRET;
  }
}

/** The same, not encrypted. */
class UrlResultJob {
  static readonly job = 'test.url-result';
  static readonly schema = v.object({});
  static readonly result = v.pipe(
    v.string(),
    v.transform((href) => new URL(href)),
  );

  handle(): string {
    return SECRET;
  }
}

const OWN_ERROR = new Error('the check lost its database');

class OwnErrorResultJob {
  static readonly job = 'test.own-error-result';
  static readonly schema = v.object({});
  static readonly result = v.pipe(
    v.any(),
    v.transform((): never => {
      throw OWN_ERROR;
    }),
  );

  handle(): void {}
}

const JOBS = [
  SecretThrowsJob,
  UrlResultJob,
  OwnErrorResultJob,
  ThrowsNullJsonJob,
  UnsealedJob,
  DiscardedLateRefusedJob,
  DiscardedLateJob,
  SlowCheckJob,
  CycleJob,
  SwallowedJob,
  DateResultJob,
  FlakyJob,
  RoutedJob,
  ReportJob,
  ShortJob,
  LooseJob,
  SecretJob,
  PlainJob,
  ForgetfulJob,
  BigJob,
  WrongJob,
  SecretWrongJob,
  DiscardingJob,
  ThrowingJob,
  NoJsonJob,
];

interface Line {
  readonly level: 'warn' | 'error';
  readonly message: string;
}

function recorder(): { logger: Logger; lines: Line[] } {
  const lines: Line[] = [];
  const logger: Logger = {
    ...silent,
    warn: (message: string) => void lines.push({ level: 'warn', message }),
    error: (message: string) => void lines.push({ level: 'error', message }),
    child: () => logger,
  };

  return { logger, lines };
}

function provider(driver: QueueDriver, failed: FailedJobStore, others: Record<string, QueueDriver> = {}): ServiceProviderClass {
  const Package = class {
    static queueDrivers = {
      'result-x': () => ({ driver, queue: 'default', retryAfterSeconds: 90 }),
      ...Object.fromEntries(
        Object.entries(others).map(([name, other]) => [name, () => ({ driver: other, queue: 'default', retryAfterSeconds: 90 })]),
      ),
    };

    static failedJobDrivers = { 'failed-x': () => failed };
  };

  Object.defineProperty(Package, 'name', { value: 'ResultsPackage' });

  return Package as unknown as ServiceProviderClass;
}

/** An app on the driver of `queue`, the clock of `queue` and a logger that keeps what it is told. */
async function boot(
  queue: QueueUnderTest,
  options: {
    driver?: QueueDriver;
    others?: Record<string, QueueDriver>;
    encryption?: boolean;
    env?: Record<string, string>;
    logger?: Logger;
  } = {},
) {
  const recorded = recorder();
  const { lines } = recorded;
  const logger = options.logger ?? recorded.logger;
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-results-'),
      discover: false,
      providers: [
        ...(options.encryption === false ? [] : [EncryptionServiceProvider]),
        QueueServiceProvider,
        provider(options.driver ?? queue.driver, queue.failed, options.others),
      ],
      modules: [{ name: 'test', jobs: options.encryption === false ? JOBS.filter((job) => !('encrypted' in job)) : JOBS }],
    },
    {
      env: { APP_KEY: KEY, NODE_ENV: 'test', QUEUE_DRIVER: 'result-x', QUEUE_FAILED_DRIVER: 'failed-x', ...options.env },
      override: (container) => {
        container.instance(Logger, logger);
        container.instance(Clock, queue.clock);
      },
    },
  );
  const connections = application.container.make(QueueConnections);

  return {
    application,
    lines,
    queue: application.container.make(Queue),
    connections,
    work: () => connections.worker('result-x', 10).run({ queues: ['default'], stopWhenEmpty: true }),
    [Symbol.asyncDispose]: () => application[Symbol.asyncDispose](),
  };
}

async function storeOf(driver: QueueDriver): Promise<QueueComposition> {
  const store = await driver.composition?.();

  if (store === undefined) throw new Error('This driver keeps no results.');

  return store;
}

/** Writes a result the way a worker's acknowledgement does, for a job that never ran. */
async function plant(driver: QueueDriver, write: ResultWrite): Promise<void> {
  await driver.push('plant', JSON.stringify({ planted: write.id }), 0);
  const job = (await driver.reserve(['plant'])) as ReservedJob;

  expect(await driver.ack(job, [], { result: write })).toBe(true);
}

/** The driver of `queue` without `composition`, as a custom driver may be. */
function withoutStore(queue: QueueUnderTest): QueueDriver {
  return {
    push: (name, payload, delay, options) => queue.driver.push(name, payload, delay, options),
    reserve: (queues) => queue.driver.reserve(queues),
    ack: (job, next) => queue.driver.ack(job, next),
    release: (job, delay, options) => queue.driver.release(job, delay, options),
    fail: (job) => queue.driver.fail(job),
    size: (name) => queue.driver.size(name),
    queues: () => queue.driver.queues(),
  };
}

const FORMATS = new URL('./__fixtures__/formats/', import.meta.url);
const fixtures = (format: string) =>
  readdirSync(new URL(`${format}/`, FORMATS)).map((name) => ({
    name,
    text: readFileSync(new URL(`${format}/${name}`, FORMATS), 'utf8'),
  }));

describe.each(kinds)('job results on the %s queue', (kind) => {
  async function setup(
    options: {
      driver?: (queue: QueueUnderTest) => QueueDriver;
      others?: (queue: QueueUnderTest) => Record<string, QueueDriver>;
      encryption?: boolean;
      env?: Record<string, string>;
    } = {},
  ) {
    const queue = await composingQueue(kind);

    queue.clock.freeze(new Date('2031-01-01T00:00:00Z'));
    const app = await boot(queue, {
      ...(options.driver ? { driver: options.driver(queue) } : {}),
      ...(options.others ? { others: options.others(queue) } : {}),
      ...(options.encryption === undefined ? {} : { encryption: options.encryption }),
      ...(options.env ? { env: options.env } : {}),
    });

    return {
      ...app,
      under: queue,
      [Symbol.asyncDispose]: async () => {
        await app[Symbol.asyncDispose]();
        await queue.close();
      },
    };
  }

  it('stores what handle() returns and reads it typed', async () => {
    calls.length = 0;
    await using ctx = await setup();
    const id = await ctx.queue.dispatch(ReportJob, { id: 7 });

    expect(await ctx.queue.result(ReportJob, id)).toBeUndefined();
    expect(await ctx.work()).toMatchObject({ processed: 1, failed: 0 });
    expect(await ctx.queue.result(ReportJob, id)).toEqual({ url: 'https://example.com/reports/7' });
    // Read again: reading keeps it.
    expect(await ctx.queue.result(ReportJob, id)).toEqual({ url: 'https://example.com/reports/7' });
    expect(JSON.parse((await (await storeOf(ctx.under.driver)).result(id))!.value)).toEqual({
      v: 1,
      data: { url: 'https://example.com/reports/7' },
    });
  });

  it('keeps the result for resultFor, a day without one — and expires it after', async () => {
    await using ctx = await setup();
    const short = await ctx.queue.dispatch(ShortJob, {});
    const day = await ctx.queue.dispatch(ReportJob, { id: 1 });

    await ctx.work();
    ctx.under.clock.travel({ seconds: 59 });
    expect(await ctx.queue.result(ShortJob, short)).toEqual({ url: 'https://example.com/short' });
    ctx.under.clock.travel({ seconds: 2 });
    expect(await ctx.queue.result(ShortJob, short)).toBeUndefined();
    ctx.under.clock.travel({ hours: 23 });
    expect(await ctx.queue.result(ReportJob, day)).toEqual({ url: 'https://example.com/reports/1' });
    ctx.under.clock.travel({ hours: 1 });
    expect(await ctx.queue.result(ReportJob, day)).toBeUndefined();
  });

  it('gives another class nothing for the id of a job it did not run', async () => {
    await using ctx = await setup();
    const id = await ctx.queue.dispatch(ReportJob, { id: 3 });

    await ctx.work();
    // The schema of LooseJob would take it; the name of the job decides.
    expect(await ctx.queue.result(LooseJob, id)).toBeUndefined();
    expect(await ctx.queue.result(ReportJob, id)).toBeDefined();
  });

  it('writes no result for a job that did not succeed, discarded itself, or whose class keeps none', async () => {
    await using ctx = await setup();
    const discarded = await ctx.queue.dispatch(DiscardingJob, {});
    const thrown = await ctx.queue.dispatch(ThrowingJob, {});
    const forgetful = await ctx.queue.dispatch(ForgetfulJob, {});

    expect(await ctx.work()).toMatchObject({ failed: 1 });
    const store = await storeOf(ctx.under.driver);

    for (const id of [discarded, thrown, forgetful]) expect(await store.result(id)).toBeUndefined();
    expect(await ctx.queue.result(DiscardingJob, discarded)).toBeUndefined();
  });

  it('never reads an id that is no UUID: the store is not asked', async () => {
    await using ctx = await setup();
    const store = await storeOf(ctx.under.driver);
    const asked = vi.spyOn(store, 'result');

    for (const id of [
      '',
      'x',
      '../../etc',
      ' ',
      'C0000000-0000-4000-8000-000000000001',
      `${crypto.randomUUID()}\n`,
      '1'.repeat(10_000),
    ]) {
      expect(await ctx.queue.result(ReportJob, id), id).toBeUndefined();
    }

    expect(asked).not.toHaveBeenCalled();
  });

  it('refuses a class without static result', async () => {
    await using ctx = await setup();
    await expect(ctx.queue.result(PlainJob as never, crypto.randomUUID())).rejects.toThrow(
      /PlainJob keeps no result: add static result/,
    );
    await expect(ctx.queue.result(PlainJob as never, crypto.randomUUID())).rejects.toBeInstanceOf(QueueError);
  });

  describe('that are encrypted (static encrypted)', () => {
    it('keeps the plaintext out of the store and reads it back', async () => {
      await using ctx = await setup();
      const id = await ctx.queue.dispatch(SecretJob, {});

      await ctx.work();
      const stored = (await (await storeOf(ctx.under.driver)).result(id))!;

      expect(stored.value).not.toContain(SECRET);
      expect(JSON.parse(stored.value)).toMatchObject({ v: 1, encrypted: true, data: expect.any(String) });
      expect(await ctx.queue.result(SecretJob, id)).toEqual({ url: `https://example.com/${SECRET}` });
    });

    it('gives nothing back for a ciphertext made under the context of another job', async () => {
      await using ctx = await setup();
      const cipher = await ctx.connections.cipher();
      const id = crypto.randomUUID();
      const value = (context: string) =>
        cipher
          .encrypt(JSON.stringify({ url: 'https://example.com/moved' }), context)
          .then((data) => JSON.stringify({ v: 1, encrypted: true, data }));
      const expiresAt = ctx.under.clock.now() + 60_000;

      // The same envelope under this job's own context reads …
      await plant(ctx.under.driver, {
        id,
        job: 'test.secret-report',
        value: await value(resultContext('test.secret-report', id)),
        expiresAt,
      });
      expect(await ctx.queue.result(SecretJob, id)).toEqual({ url: 'https://example.com/moved' });
      // … and under the context of another job, another version or its payload it does not.
      const other = crypto.randomUUID();

      for (const context of [
        resultContext('test.report', other),
        resultContext('test.secret-report', other, 2),
        `queue:v1:test.secret-report`,
        `queue-result:v1:test.secret-report`,
      ]) {
        const moved = crypto.randomUUID();

        await plant(ctx.under.driver, { id: moved, job: 'test.secret-report', value: await value(context), expiresAt });
        expect(await ctx.queue.result(SecretJob, moved), context).toBeUndefined();
      }
    });

    it('gives nothing back for the ciphertext of another run of the same class', async () => {
      await using ctx = await setup();
      const first = await ctx.queue.dispatch(SecretJob, {});
      const second = await ctx.queue.dispatch(SecretJob, {});

      await ctx.work();
      const store = await storeOf(ctx.under.driver);
      const stored = (await store.result(first))!;

      expect(await ctx.queue.result(SecretJob, first)).toBeDefined();
      // The value of one job written as the result of another: it decrypts under the id of the first only.
      const moved = crypto.randomUUID();

      await plant(ctx.under.driver, { id: moved, job: 'test.secret-report', value: stored.value, expiresAt: stored.expiresAt });
      expect(await ctx.queue.result(SecretJob, moved)).toBeUndefined();
      expect(await ctx.queue.result(SecretJob, second)).toBeDefined();
    });

    it('gives nothing back for a plain envelope, and warns without the value', async () => {
      await using ctx = await setup();
      const id = crypto.randomUUID();

      await plant(ctx.under.driver, {
        id,
        job: 'test.secret-report',
        value: JSON.stringify({ v: 1, data: { url: `https://example.com/${SECRET}` } }),
        expiresAt: ctx.under.clock.now() + 60_000,
      });
      expect(await ctx.queue.result(SecretJob, id)).toBeUndefined();
      expect(ctx.lines).toEqual([{ level: 'warn', message: expect.stringContaining('test.secret-report is not encrypted') }]);
      expect(ctx.lines[0]!.message).not.toContain(SECRET);
    });

    it('fails a result the schema refuses and names its fields only', async () => {
      await using ctx = await setup();
      await ctx.queue.dispatch(SecretWrongJob, {});
      expect(await ctx.work()).toMatchObject({ failed: 1 });
      const [entry] = await ctx.under.failed.all();

      expect(entry!.exception).toContain('The result of test.secret-wrong does not match its schema (fields: token).');
      expect(entry!.exception).not.toContain('12345678');
      expect(ctx.lines.map((line) => line.message).join('\n')).not.toContain('12345678');
    });

    it('names the fields only for a job queued encrypted whose class is no longer encrypted', async () => {
      await using ctx = await setup();
      await ctx.queue.dispatch(UnsealedJob, { secret: SECRET, cycle: false });
      await ctx.queue.dispatch(UnsealedJob, { secret: SECRET, cycle: true });
      UnsealedJob.encrypted = false;
      try {
        expect(await ctx.work()).toMatchObject({ failed: 2 });
      } finally {
        UnsealedJob.encrypted = true;
      }

      const exceptions = (await ctx.under.failed.all()).map((entry) => entry.exception);

      expect(
        exceptions.some((exception) => exception.includes('The result of test.unsealed does not match its schema (fields: n).')),
      ).toBe(true);
      expect(
        exceptions.some((exception) =>
          exception.includes('The result of test.unsealed cannot be stored as JSON (a cycle, a BigInt or a throwing toJSON())'),
        ),
      ).toBe(true);
      expect(exceptions.join('\n')).not.toContain(SECRET);
      expect(ctx.lines.map((line) => line.message).join('\n')).not.toContain(SECRET);
    });
  });

  describe('whose static result throws', () => {
    const thrownText = 'The static result of test.secret-throws threw (TypeError).';

    it('names the class only when the class is encrypted, and still retries', async () => {
      calls.length = 0;
      await using ctx = await setup();
      await ctx.queue.dispatch(SecretThrowsJob, {});
      await ctx.work();
      expect(calls).toEqual(['secret-throws', 'secret-throws']);
      const [entry] = await ctx.under.failed.all();
      const lines = ctx.lines.map((line) => line.message).join('\n');

      expect(entry!.exception).toContain(thrownText);
      expect(entry!.exception).not.toContain(SECRET);
      expect(entry!.exception).not.toContain('"input"');
      expect(lines).toContain(thrownText);
      expect(lines).not.toContain(SECRET);
    });

    it.each([
      { name: 'an encrypted class', job: SecretThrowsJob },
      { name: 'a stored encrypted result of a class that is no longer encrypted', job: UrlResultJob },
    ])('names the class only when the stored result is read: $name', async (one) => {
      let raw: unknown;

      try {
        new URL(SECRET);
      } catch (error) {
        raw = error;
      }

      expect(raw).toMatchObject({ input: SECRET });
      await using ctx = await setup();
      const id = crypto.randomUUID();
      const cipher = await ctx.connections.cipher();
      const value = JSON.stringify({
        v: 1,
        encrypted: true,
        data: await cipher.encrypt(JSON.stringify(SECRET), resultContext(one.job.job, id)),
      });
      const write = { id, job: one.job.job, value, expiresAt: ctx.under.clock.now() + 60_000 };

      await plant(ctx.under.driver, write);
      const fake = new QueueFake(ctx.application.container);
      const composition = MemoryQueueDriver.prototype.composition;
      const spy = vi.spyOn(MemoryQueueDriver.prototype, 'composition').mockImplementation(async function (
        this: MemoryQueueDriver,
      ) {
        const store = await composition.call(this);

        return { ...store, result: async () => write };
      });
      const reads = [() => ctx.queue.result(one.job, id), () => fake.result(one.job, id)];

      try {
        for (const read of reads) {
          const error = await read().then(
            () => undefined,
            (thrown: unknown) => thrown,
          );

          expect(error).toBeInstanceOf(QueueError);
          expect(error).not.toBeInstanceOf(JobResultError);
          expect((error as Error).message).toContain(`The static result of ${one.job.job} threw (TypeError).`);
          expect((error as Error).cause).toBeUndefined();
          expect(inspect(error, { showHidden: true })).not.toContain(SECRET);
        }
      } finally {
        spy.mockRestore();
      }
    });

    it('keeps the error itself for a class that is not encrypted', async () => {
      await using ctx = await setup();
      const id = crypto.randomUUID();

      await plant(ctx.under.driver, {
        id,
        job: 'test.own-error-result',
        value: JSON.stringify({ v: 1, data: null }),
        expiresAt: ctx.under.clock.now() + 60_000,
      });
      await expect(ctx.queue.result(OwnErrorResultJob, id)).rejects.toBe(OWN_ERROR);
    });
  });

  describe('that break a rule', () => {
    it('fails a result of more than 64 KiB for good, with its reason, after one attempt', async () => {
      calls.length = 0;
      await using ctx = await setup();
      const id = await ctx.queue.dispatch(BigJob, {});

      expect(await ctx.work()).toMatchObject({ processed: 1, failed: 1, released: 0 });
      expect(calls).toEqual(['big']);
      const [entry] = await ctx.under.failed.all();

      expect(entry).toMatchObject({
        job: 'test.big',
        exception: expect.stringContaining(`a result may take at most ${MAX_RESULT_BYTES}`),
      });
      expect(entry!.exception).toContain('JobResultError');
      expect(await (await storeOf(ctx.under.driver)).result(id)).toBeUndefined();
      expect(await ctx.under.driver.size('default')).toBe(0);
    });

    it('fails a result the schema refuses for good after one attempt, and still calls failed()', async () => {
      calls.length = 0;
      await using ctx = await setup();
      const id = await ctx.queue.dispatch(WrongJob, {});

      expect(await ctx.work()).toMatchObject({ failed: 1, released: 0 });
      expect(calls).toEqual(['wrong', 'wrong failed: JobResultError']);
      const [entry] = await ctx.under.failed.all();

      expect(entry!.exception).toContain('does not match its static result: n:');
      expect(await (await storeOf(ctx.under.driver)).result(id)).toBeUndefined();
    });

    it('fails for good a result whose toJSON() throws null', async () => {
      calls.length = 0;
      await using ctx = await setup();
      await ctx.queue.dispatch(ThrowsNullJsonJob, {});

      expect(await ctx.work()).toMatchObject({ failed: 1, released: 0 });
      expect(calls).toEqual(['throws-null-json']);
      const [entry] = await ctx.under.failed.all();

      expect(entry!.exception).toContain('JobResultError');
      expect(entry!.exception).toContain('The result of test.throws-null-json cannot be stored as JSON: null.');
    });

    it('fails a value that is no JSON for good', async () => {
      await using ctx = await setup();
      await ctx.queue.dispatch(NoJsonJob, {});
      expect(await ctx.work()).toMatchObject({ failed: 1 });
      expect((await ctx.under.failed.all())[0]!.exception).toContain('The result of test.no-json cannot be stored as JSON');
    });
  });

  it('writes no result when the claim ran out before the acknowledgement', async () => {
    await using ctx = await setup();
    const { under } = ctx;
    const store = await storeOf(under.driver);
    // The acknowledgement comes late: the claim expired, and another worker holds the job.
    const late: QueueDriver = {
      push: (queue, payload, delay, options) => under.driver.push(queue, payload, delay, options),
      reserve: (queues) => under.driver.reserve(queues),
      release: (job, delay, options) => under.driver.release(job, delay, options),
      fail: (job, settlement) => under.driver.fail(job, settlement),
      size: (queue) => under.driver.size(queue),
      queues: () => under.driver.queues(),
      composition: () => under.driver.composition!(),
      async ack(job, next, settlement) {
        under.clock.travel({ seconds: 91 });
        expect(await under.driver.reserve(['default'])).toMatchObject({ attempts: 2 });

        return under.driver.ack(job, next, settlement);
      },
    };
    const container = ctx.application.container;
    const runner = new JobRunner(container, container.make(JobRegistry), () => ctx.connections.cipher());
    const worker = new Worker({
      driver: late,
      connection: 'result-x',
      runner,
      failed: under.failed,
      clock: under.clock,
      logger: container.make(Logger),
    });
    const id = await ctx.queue.dispatch(ReportJob, { id: 9 });

    await worker.run({ queues: ['default'], stopWhenEmpty: true });
    expect(ctx.lines.map((line) => line.message)).toContainEqual(expect.stringContaining('finished after its claim expired'));
    expect(await store.result(id)).toBeUndefined();
  });

  it('writes no result for a job whose id is no lowercase UUID, warns once, and acknowledges it', async () => {
    await using ctx = await setup();
    const id = 'C0000000-0000-4000-8000-0000000000B1';
    const record = (uuid: string) =>
      JSON.stringify({
        v: 1,
        uuid,
        job: 'test.report',
        data: { id: 1 },
        tries: 1,
        backoff: [],
        dispatchedAt: ctx.under.clock.now(),
      });

    await ctx.under.driver.push('default', record(id), 0);
    await ctx.under.driver.push('default', record(id.replace('B1', 'B2')), 0);
    expect(await ctx.work()).toMatchObject({ processed: 2, failed: 0 });
    expect(await ctx.under.driver.size('default')).toBe(0);
    expect(await ctx.queue.result(ReportJob, id.toLowerCase())).toBeUndefined();
    expect(ctx.lines.filter((line) => line.message.includes('no lowercase UUID'))).toHaveLength(1);
  });

  it('writes no result for a job whose name is longer than the stores keep, warns once, and acknowledges it: the job runs once', async () => {
    await using ctx = await setup();
    // A registry of an app's own cannot be told apart from the real one, so the worker does not rely on the start check alone.
    class LongNamedJob {
      static readonly job = 'a'.repeat(256);
      static readonly schema = v.object({});
      static readonly result = v.object({ ok: v.boolean() });
      static readonly tries = 3;
      handle(): { ok: boolean } {
        calls.push('long-named');

        return { ok: true };
      }
    }
    calls.length = 0;
    const standIn = {
      get: (name: string) => (name === LongNamedJob.job ? LongNamedJob : undefined),
      has: (job: unknown) => job === LongNamedJob,
      all: () => [LongNamedJob],
    } as unknown as JobRegistry;
    const container = ctx.application.container;
    const runner = new JobRunner(container, standIn, () => ctx.connections.cipher());
    const worker = new Worker({
      driver: ctx.under.driver,
      connection: 'result-x',
      runner,
      failed: ctx.under.failed,
      clock: ctx.under.clock,
      logger: container.make(Logger),
    });
    const record = (uuid: string) =>
      JSON.stringify({ v: 1, uuid, job: LongNamedJob.job, data: {}, tries: 3, backoff: [], dispatchedAt: ctx.under.clock.now() });

    await ctx.under.driver.push('default', record(crypto.randomUUID()), 0);
    await ctx.under.driver.push('default', record(crypto.randomUUID()), 0);
    expect(await worker.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 2, failed: 0 });
    expect(calls).toEqual(['long-named', 'long-named']);
    expect(await ctx.under.driver.size('default')).toBe(0);
    expect(await ctx.under.failed.all()).toEqual([]);
    expect(ctx.lines.filter((line) => line.message.includes('longer than 255 characters'))).toHaveLength(1);
    // The name is never echoed whole: a name that long is shortened in the message.
    expect(ctx.lines.some((line) => line.message.includes('a'.repeat(100)))).toBe(false);
  });

  it('checks the result inside the attempt: its timeout reaches a schema that waits for the signal', async () => {
    await using ctx = await setup();
    const id = await ctx.queue.dispatch(SlowCheckJob, {});

    // The schema answers only when job.signal aborts, which only the timeout of a running attempt does; a check after the attempt would wait for ever.
    expect(await ctx.work()).toMatchObject({ processed: 1, failed: 0 });
    expect(attemptSignal!.aborted).toBe(true);
    expect(await ctx.queue.result(SlowCheckJob, id)).toEqual({});
  });

  it("keeps the engine's text out of the error of an encrypted class whose result has a cycle", async () => {
    await using ctx = await setup();
    await ctx.queue.dispatch(CycleJob, {});
    expect(await ctx.work()).toMatchObject({ failed: 1 });
    const [entry] = await ctx.under.failed.all();

    expect(entry!.exception).toContain(
      'The result of test.cycle cannot be stored as JSON (a cycle, a BigInt or a throwing toJSON()).',
    );
    expect(entry!.exception).not.toContain('alice');
    expect(ctx.lines.map((line) => line.message).join('\n')).not.toContain('alice');
  });

  it('acknowledges a job whose middleware never called next() without a result and without a failure', async () => {
    calls.length = 0;
    await using ctx = await setup();
    const id = await ctx.queue.dispatch(SwallowedJob, {});

    expect(await ctx.work()).toMatchObject({ processed: 1, failed: 0 });
    expect(calls).toEqual([]);
    expect(await ctx.queue.result(SwallowedJob, id)).toBeUndefined();
  });

  it('checks the JSON of the result, not the value handle() returned', async () => {
    await using ctx = await setup();
    const id = await ctx.queue.dispatch(DateResultJob, {});

    expect(await ctx.work()).toMatchObject({ processed: 1, failed: 0 });
    expect((await (await storeOf(ctx.under.driver)).result(id))!.value).toBe('{"v":1,"data":{"d":"1970-01-01T00:00:00.000Z"}}');
    expect(await ctx.queue.result(DateResultJob, id)).toEqual({ d: '1970-01-01T00:00:00.000Z' });
  });

  it('ends a job that threw and succeeded on its second attempt with its result', async () => {
    await using ctx = await setup();
    const id = await ctx.queue.dispatch(FlakyJob, {});

    expect(await ctx.work()).toMatchObject({ failed: 0 });
    expect(await ctx.queue.result(FlakyJob, id)).toEqual({ url: 'https://example.com/attempt-2' });
  });

  it('keeps the result of every job of a chain, also with a priority', async () => {
    await using ctx = await setup();
    const [first, second] = await ctx.queue.chain(
      [
        [ReportJob, { id: 1 }],
        [ShortJob, {}],
      ],
      { priority: 5 },
    );

    expect(await ctx.work()).toMatchObject({ processed: 2, failed: 0 });
    expect(await ctx.queue.result(ReportJob, first!)).toEqual({ url: 'https://example.com/reports/1' });
    expect(await ctx.queue.result(ShortJob, second!)).toEqual({ url: 'https://example.com/short' });
  });

  it('reads from the connection of the option, else of the class, else the default', async () => {
    const withoutStore = (queue: QueueUnderTest): QueueDriver => ({
      push: (name, payload, delay, options) => queue.driver.push(name, payload, delay, options),
      reserve: (queues) => queue.driver.reserve(queues),
      ack: (job, next) => queue.driver.ack(job, next),
      release: (job, delay, options) => queue.driver.release(job, delay, options),
      fail: (job) => queue.driver.fail(job),
      size: (name) => queue.driver.size(name),
      queues: () => queue.driver.queues(),
    });

    // The default connection keeps no results; `result-x` does.
    await using ctx = await setup({
      driver: (queue) => queue.driver,
      others: (queue) => ({ 'plain-x': withoutStore(queue) }),
      env: { QUEUE_DRIVER: 'plain-x' },
    });
    const id = await ctx.queue.dispatch(RoutedJob, {});
    const report = await ctx.queue.dispatch(ReportJob, { id: 4 }, { connection: 'result-x' });

    expect(await ctx.work()).toMatchObject({ processed: 2 });
    // The class names its connection.
    expect(await ctx.queue.result(RoutedJob, id)).toEqual({ url: 'https://example.com/routed' });
    // The option wins over the default, which has no store.
    expect(await ctx.queue.result(ReportJob, report, { connection: 'result-x' })).toEqual({
      url: 'https://example.com/reports/4',
    });
    await expect(ctx.queue.result(ReportJob, report)).rejects.toThrow(/cannot keep job results/);
    await expect(ctx.queue.result(RoutedJob, id, { connection: 'plain-x' })).rejects.toThrow(/cannot keep job results/);
    await expect(ctx.queue.result(ReportJob, report, { connection: 'nowhere' })).rejects.toThrow(/"nowhere" is not configured/);
  });

  it('gives nothing for an id that is no UUID, however long it would wait', async () => {
    await using ctx = await setup();
    expect(await ctx.queue.result(ReportJob, 'nope', { wait: { hours: 1 } })).toBeUndefined();
    expect(await ctx.queue.result(ReportJob, 5 as never, { wait: { hours: 1 } })).toBeUndefined();
    expect(await ctx.queue.result(ReportJob, undefined as never)).toBeUndefined();
    const fake = new QueueFake(ctx.application.container);

    expect(await fake.result(ReportJob, 'nope', { wait: { hours: 1 } })).toBeUndefined();
    expect(await fake.result(ReportJob, 5 as never, { wait: { hours: 1 } })).toBeUndefined();
  });

  describe('that cannot be decrypted for another reason than a wrong context', () => {
    it('throws what the cipher throws, and gives undefined for a DecryptError', async () => {
      await using ctx = await setup();
      const id = crypto.randomUUID();

      await plant(ctx.under.driver, {
        id,
        job: 'test.secret-report',
        value: JSON.stringify({ v: 1, encrypted: true, data: 'AAAA' }),
        expiresAt: ctx.under.clock.now() + 60_000,
      });
      // A ciphertext that does not belong: no result.
      expect(await ctx.queue.result(SecretJob, id)).toBeUndefined();
      const cipher = await ctx.connections.cipher();

      vi.spyOn(ctx.connections, 'cipher').mockResolvedValue({
        encrypt: cipher.encrypt.bind(cipher),
        decrypt: () => Promise.reject(new Error('the key store is down')),
      });
      await expect(ctx.queue.result(SecretJob, id)).rejects.toThrow('the key store is down');
    });

    it('throws for an app without an Encrypter', async () => {
      await using ctx = await setup({ encryption: false });
      const id = crypto.randomUUID();

      await plant(ctx.under.driver, {
        id,
        job: 'test.secret-report',
        value: JSON.stringify({ v: 1, encrypted: true, data: 'AAAA' }),
        expiresAt: ctx.under.clock.now() + 60_000,
      });
      await expect(ctx.queue.result(SecretJob, id)).rejects.toBeInstanceOf(Error);
    });
  });

  it('gives nothing for a stored value of more than 64 KiB, a ciphertext of no JSON, and a ciphertext that is no string', async () => {
    await using ctx = await setup();
    const expiresAt = ctx.under.clock.now() + 60_000;
    const big = crypto.randomUUID();

    await plant(ctx.under.driver, {
      id: big,
      job: 'test.report',
      value: JSON.stringify({ v: 1, data: { url: 'x'.repeat(MAX_RESULT_BYTES) } }),
      expiresAt,
    });
    expect(await ctx.queue.result(ReportJob, big)).toBeUndefined();
    const cipher = await ctx.connections.cipher();
    const noJson = crypto.randomUUID();
    const data = await cipher.encrypt('this is not json', resultContext('test.secret-report', noJson));

    await plant(ctx.under.driver, {
      id: noJson,
      job: 'test.secret-report',
      value: JSON.stringify({ v: 1, encrypted: true, data }),
      expiresAt,
    });
    expect(await ctx.queue.result(SecretJob, noJson)).toBeUndefined();
    const number = crypto.randomUUID();

    await plant(ctx.under.driver, {
      id: number,
      job: 'test.secret-report',
      value: '{"v":1,"encrypted":true,"data":5}',
      expiresAt,
    });
    expect(await ctx.queue.result(SecretJob, number)).toBeUndefined();
  });

  it('gives nothing when the store answers with the result of another id', async () => {
    await using ctx = await setup();
    const id = await ctx.queue.dispatch(ReportJob, { id: 2 });

    await ctx.work();
    const store = await storeOf(ctx.under.driver);
    const stored = (await store.result(id))!;

    vi.spyOn(store, 'result').mockResolvedValue({ ...stored, id: crypto.randomUUID() });
    expect(await ctx.queue.result(ReportJob, id)).toBeUndefined();
  });

  it('keeps no result for a job that discards itself while its result is checked', async () => {
    await using ctx = await setup();
    const id = await ctx.queue.dispatch(DiscardedLateJob, {});

    expect(await ctx.work()).toMatchObject({ processed: 1, failed: 0 });
    expect(await (await storeOf(ctx.under.driver)).result(id)).toBeUndefined();
    expect(await ctx.under.driver.size('default')).toBe(0);
  });

  it('reports a result that cannot be kept as a failed attempt on queue.job', async () => {
    await using ctx = await setup();
    const ended: { outcome?: string; error?: unknown }[] = [];
    const off = channels.subscribe(ctx.application, 'queue.job', { end: (message) => void ended.push(message) });

    try {
      await ctx.queue.dispatch(BigJob, {});
      await ctx.work();
    } finally {
      off();
    }

    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ outcome: 'failed', error: expect.any(JobResultError) });
  });

  it("expires a result from the clock the worker is given, not the container's", async () => {
    await using ctx = await setup();
    const container = ctx.application.container;
    const later = new TestClock();

    later.freeze(new Date('2040-06-01T00:00:00Z'));
    const runner = new JobRunner(container, container.make(JobRegistry), () => ctx.connections.cipher());
    const worker = new Worker({
      driver: ctx.under.driver,
      connection: 'result-x',
      runner,
      failed: ctx.under.failed,
      clock: later,
      logger: container.make(Logger),
    });
    const id = await ctx.queue.dispatch(ReportJob, { id: 8 });

    await worker.run({ queues: ['default'], stopWhenEmpty: true });
    expect((await (await storeOf(ctx.under.driver)).result(id))!.expiresAt).toBe(
      new Date('2040-06-01T00:00:00Z').getTime() + 86_400_000,
    );
  });

  it('names a store that is missing after it warned about an id that is no UUID, for the same job', async () => {
    await using ctx = await setup({ driver: withoutStore });
    const record = (uuid: string) =>
      JSON.stringify({
        v: 1,
        uuid,
        job: 'test.report',
        data: { id: 1 },
        tries: 1,
        backoff: [],
        dispatchedAt: ctx.under.clock.now(),
      });

    await ctx.under.driver.push('default', record('C0000000-0000-4000-8000-0000000000B1'), 0);
    await ctx.queue.dispatch(ReportJob, { id: 2 });
    expect(await ctx.work()).toMatchObject({ processed: 2, failed: 0 });
    const lines = ctx.lines.map((line) => line.message);

    expect(lines.filter((line) => line.includes('no lowercase UUID'))).toHaveLength(1);
    expect(lines.filter((line) => line.includes('cannot keep job results'))).toHaveLength(1);
  });

  describe('wait', () => {
    it('resolves as soon as the job has run', async () => {
      await using ctx = await setup();
      const id = await ctx.queue.dispatch(ReportJob, { id: 5 });
      const asked = vi.spyOn(await storeOf(ctx.under.driver), 'result');
      const reading = ctx.queue.result(ReportJob, id, { wait: { seconds: 30 } });

      // The first look finds nothing; the job runs while the call waits.
      await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
      await ctx.work();
      expect(await reading).toEqual({ url: 'https://example.com/reports/5' });
    });

    it('gives undefined when the time is over, and ends at once when its signal aborts', async () => {
      await using ctx = await setup();
      const id = await ctx.queue.dispatch(ReportJob, { id: 6 });

      expect(await ctx.queue.result(ReportJob, id, { wait: 0.1 })).toBeUndefined();
      const abort = new AbortController();
      const reading = ctx.queue.result(ReportJob, id, { wait: { hours: 1 }, signal: abort.signal });

      abort.abort();
      expect(await reading).toBeUndefined();
      // An aborted signal ends the wait before the first look, too.
      expect(await ctx.queue.result(ReportJob, id, { wait: { hours: 1 }, signal: abort.signal })).toBeUndefined();
    });

    it('ends a look that never answers when the time is over, and when its signal aborts', async () => {
      await using ctx = await setup();
      const id = await ctx.queue.dispatch(ReportJob, { id: 7 });
      const asked = vi.spyOn(await storeOf(ctx.under.driver), 'result').mockImplementation(() => new Promise(() => {}));

      expect(await ctx.queue.result(ReportJob, id, { wait: 0.1 })).toBeUndefined();
      const abort = new AbortController();
      const reading = ctx.queue.result(ReportJob, id, { wait: { hours: 1 }, signal: abort.signal });

      await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
      abort.abort();
      expect(await reading).toBeUndefined();
    });

    it('bounds a driver that never hands over its store by the wait and the signal, and asks none when the signal has aborted', async () => {
      await using ctx = await setup();
      const id = await ctx.queue.dispatch(ReportJob, { id: 8 });
      const composition = vi.spyOn(ctx.under.driver, 'composition').mockImplementation(() => new Promise(() => {}));

      expect(await ctx.queue.result(ReportJob, id, { wait: 0.1 })).toBeUndefined();
      expect(composition).toHaveBeenCalledTimes(1);
      const abort = new AbortController();

      abort.abort();
      expect(await ctx.queue.result(ReportJob, id, { wait: { hours: 1 }, signal: abort.signal })).toBeUndefined();
      expect(composition).toHaveBeenCalledTimes(1);
      // A driver without a store: an aborted wait asks nothing and gives undefined; a wait that looks gets the QueueError.
      composition.mockResolvedValue(undefined);
      expect(await ctx.queue.result(ReportJob, id, { wait: { hours: 1 }, signal: abort.signal })).toBeUndefined();
      await expect(ctx.queue.result(ReportJob, id, { wait: 0.1 })).rejects.toThrow(/cannot keep job results/);
    });

    it('reads nothing from a store that is handed over after the call ended', async () => {
      await using ctx = await setup();
      const id = await ctx.queue.dispatch(ReportJob, { id: 9 });

      await ctx.work();
      const store = await storeOf(ctx.under.driver);
      const read = vi.spyOn(store, 'result');
      let handOver!: () => void;

      vi.spyOn(ctx.under.driver, 'composition').mockImplementation(
        () => new Promise((resolve) => (handOver = () => resolve(store))),
      );
      expect(await ctx.queue.result(ReportJob, id, { wait: 0.05 })).toBeUndefined();
      handOver();
      // The dropped look resumes in microtasks: past a macrotask, any read it would start has started.
      await new Promise((resolve) => setImmediate(resolve));
      expect(read).not.toHaveBeenCalled();
    });

    it('refuses a wait that is no span above zero', async () => {
      await using ctx = await setup();
      for (const wait of [0, -1, Number.NaN, 2_147_483_648, 'soon' as never]) {
        await expect(ctx.queue.result(ReportJob, crypto.randomUUID(), { wait }), String(wait)).rejects.toBeInstanceOf(QueueError);
      }
    });
  });

  it('warns once per job name and process and acknowledges the job, for a driver without a store', async () => {
    calls.length = 0;
    const acks: unknown[][] = [];
    const withoutStore = (queue: QueueUnderTest): QueueDriver => ({
      push: (name, payload, delay, options) => queue.driver.push(name, payload, delay, options),
      reserve: (queues) => queue.driver.reserve(queues),
      ack: (...args) => {
        acks.push(args);

        return queue.driver.ack(...args);
      },
      release: (job, delay, options) => queue.driver.release(job, delay, options),
      fail: (job) => queue.driver.fail(job),
      size: (name) => queue.driver.size(name),
      queues: () => queue.driver.queues(),
    });

    await using ctx = await setup({ driver: withoutStore });
    const first = await ctx.queue.dispatch(ReportJob, { id: 1 });

    await ctx.queue.dispatch(ReportJob, { id: 2 });
    await ctx.queue.dispatch(ShortJob, {});
    expect(await ctx.work()).toMatchObject({ processed: 3, failed: 0 });
    // Acknowledged without a settlement: the driver is not asked to keep anything.
    expect(acks).toHaveLength(3);
    for (const args of acks) expect(args).toHaveLength(2);
    const warnings = ctx.lines.map((line) => line.message).filter((message) => message.includes('cannot keep job results'));

    expect(warnings).toHaveLength(2);
    expect(warnings.filter((message) => message.includes('test.report'))).toHaveLength(1);
    await expect(ctx.queue.result(ReportJob, first)).rejects.toThrow(/cannot keep job results/);
    await expect(ctx.queue.result(ReportJob, first)).rejects.toBeInstanceOf(QueueError);
  });

  // The encrypted fixture is the result of the job with this id, made with the public test key (KEY) and the context
  // `queue-result:v1:test.secret-report:<id>`, as `new AesGcmEncrypter(key).encrypt('{"url":"https://example.com/reports/7"}', context)` gives it.
  const FIXTURE_ID = 'c0000000-0000-4000-8000-0000000000a1';

  it('reads every fixture of the format, and nothing of a later version', async () => {
    await using ctx = await setup();
    const files = fixtures('job-result');

    expect(files.map(({ name }) => name).sort()).toEqual(['v1-encrypted.json', 'v1.json']);
    const expiresAt = ctx.under.clock.now() + 60_000;
    const jobs = { 'v1.json': [ReportJob, 'test.report'], 'v1-encrypted.json': [SecretJob, 'test.secret-report'] } as const;

    for (const { name, text } of files) {
      const [job, jobName] = jobs[name as keyof typeof jobs];

      await plant(ctx.under.driver, { id: FIXTURE_ID, job: jobName, value: text, expiresAt });
      expect(await ctx.queue.result(job, FIXTURE_ID), name).toEqual({
        url: expect.stringContaining('https://example.com/reports/'),
      });
      const later = crypto.randomUUID();

      await plant(ctx.under.driver, { id: later, job: jobName, value: JSON.stringify({ ...JSON.parse(text), v: 2 }), expiresAt });
      expect(await ctx.queue.result(job, later), `${name} as version 2`).toBeUndefined();
    }

    expect(Object.keys(RESULT_READERS)).toEqual(['1']);
  });

  it('gives nothing for an envelope that is none: broken JSON, no data, a version that is no whole number', async () => {
    await using ctx = await setup();
    const expiresAt = ctx.under.clock.now() + 60_000;

    for (const value of [
      'not json',
      '[]',
      'null',
      '{"v":1}',
      '{"v":1.5,"data":{"url":"x"}}',
      '{"v":"1","data":{"url":"x"}}',
      '{"v":"__proto__","data":{}}',
      '{"data":{"url":"x"}}',
      '{"v":1,"encrypted":true,"data":5}',
    ]) {
      const id = crypto.randomUUID();

      await plant(ctx.under.driver, { id, job: 'test.report', value, expiresAt });
      expect(await ctx.queue.result(ReportJob, id), value).toBeUndefined();
    }
  });

  it('throws a JobResultError for a stored value that no longer matches the schema', async () => {
    await using ctx = await setup();
    const id = crypto.randomUUID();

    await plant(ctx.under.driver, {
      id,
      job: 'test.report',
      value: JSON.stringify({ v: 1, data: { url: 5 } }),
      expiresAt: ctx.under.clock.now() + 60_000,
    });
    await expect(ctx.queue.result(ReportJob, id)).rejects.toBeInstanceOf(JobResultError);
  });

  it('names the fields only when an encrypted result of a class that is no longer encrypted does not match the schema', async () => {
    await using ctx = await setup();
    const cipher = await ctx.connections.cipher();
    const id = crypto.randomUUID();
    // Written while the class was encrypted; the deploy since removed static encrypted from it.
    const data = await cipher.encrypt(JSON.stringify({ n: SECRET }), resultContext('test.wrong', id));

    await plant(ctx.under.driver, {
      id,
      job: 'test.wrong',
      value: JSON.stringify({ v: 1, encrypted: true, data }),
      expiresAt: ctx.under.clock.now() + 60_000,
    });
    const error = await ctx.queue.result(WrongJob, id).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(JobResultError);
    expect((error as Error).message).toBe('The result of test.wrong does not match its schema (fields: n).');
    expect(JSON.stringify(ctx.lines)).not.toContain(SECRET);
    // The fake reads through the same reader.
    const fake = new QueueFake(ctx.application.container);
    const stored = (await (await storeOf(ctx.under.driver)).result(id))!;
    const spy = vi.spyOn(MemoryQueueDriver.prototype, 'composition').mockImplementation(async function (this: MemoryQueueDriver) {
      return { result: async () => stored } as unknown as QueueComposition;
    });

    try {
      await expect(fake.result(WrongJob, id)).rejects.toThrow('The result of test.wrong does not match its schema (fields: n).');
    } finally {
      spy.mockRestore();
    }
  });

  it('reads the result through the fake after work()', async () => {
    await using ctx = await setup();
    const fake = new QueueFake(ctx.application.container);
    const id = await fake.dispatch(ReportJob, { id: 11 });

    expect(await fake.result(ReportJob, id)).toBeUndefined();
    await fake.work();
    expect(await fake.result(ReportJob, id)).toEqual({ url: 'https://example.com/reports/11' });
    const secret = await fake.dispatch(SecretJob, {});

    await fake.work();
    expect(await fake.result(SecretJob, secret)).toEqual({ url: `https://example.com/${SECRET}` });
    expect(await fake.result(LooseJob, id)).toBeUndefined();
    await expect(fake.result(PlainJob as never, id)).rejects.toBeInstanceOf(QueueError);
  });
});

describe('the result of the fake', () => {
  async function setup(env: Record<string, string> = {}, logger?: Logger) {
    const queue = await queueUnderTest('memory');

    queue.clock.freeze(new Date('2031-01-01T00:00:00Z'));
    const app = await boot(queue, { env, logger });

    return {
      ...app,
      [Symbol.asyncDispose]: async () => {
        await app[Symbol.asyncDispose]();
        await queue.close();
      },
    };
  }

  it('finds a result that is written while it waits', async () => {
    await using ctx = await setup();
    const fake = new QueueFake(ctx.application.container);
    const id = await fake.dispatch(ReportJob, { id: 12 });
    const composition = MemoryQueueDriver.prototype.composition;
    let looks = 0;
    const spy = vi.spyOn(MemoryQueueDriver.prototype, 'composition').mockImplementation(async function (this: MemoryQueueDriver) {
      const store = await composition.call(this);

      return { ...store, result: async (given: string) => (looks++, store.result(given)) };
    });

    try {
      const reading = fake.result(ReportJob, id, { wait: { seconds: 30 } });

      // The first look found nothing: the job has not run yet.
      await vi.waitFor(() => expect(looks).toBe(1));
      await fake.work();
      expect(await reading).toEqual({ url: 'https://example.com/reports/12' });
      expect(looks).toBeGreaterThan(1);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['throws', 'rejects'] as const)(
    'gives nothing back for a plain envelope of an encrypted class when the logger %s on the warning, as the real queue does',
    async (how) => {
      const told: string[] = [];
      const rejections: unknown[] = [];
      const listener = (reason: unknown) => void rejections.push(reason);
      // A plain function, not vi.fn: a spy would handle the rejection itself.
      const broken: Logger = {
        ...silent,
        warn: (message: string) => {
          told.push(message);
          if (how === 'throws') throw new Error('log sink down');

          return Promise.reject(new Error('log sink down')) as unknown as void;
        },
        child: () => broken,
      };

      process.on('unhandledRejection', listener);
      onTestFinished(() => void process.off('unhandledRejection', listener));
      await using ctx = await setup({}, broken);
      const fake = new QueueFake(ctx.application.container);
      const id = crypto.randomUUID();
      const composition = MemoryQueueDriver.prototype.composition;
      const spy = vi.spyOn(MemoryQueueDriver.prototype, 'composition').mockImplementation(async function (
        this: MemoryQueueDriver,
      ) {
        const store = await composition.call(this);
        const value = JSON.stringify({ v: 1, data: { url: `https://example.com/${SECRET}` } });

        return {
          ...store,
          result: async (given: string) =>
            given === id ? { id, job: 'test.secret-report', value, expiresAt: Number.MAX_SAFE_INTEGER } : undefined,
        };
      });

      try {
        expect(await fake.result(SecretJob, id)).toBeUndefined();
      } finally {
        spy.mockRestore();
      }

      expect(told).toEqual([expect.stringContaining('test.secret-report is not encrypted')]);
      // The event fires after the microtasks of a turn: one macrotask later is enough.
      await new Promise((resolve) => setImmediate(resolve));
      expect(rejections).toEqual([]);
    },
  );

  it('reads on a sync default connection, where the real queue keeps nothing', async () => {
    await using ctx = await setup({ QUEUE_DRIVER: 'sync' });
    const fake = new QueueFake(ctx.application.container);
    const id = await fake.dispatch(ReportJob, { id: 13 });

    await fake.work();
    expect(await fake.result(ReportJob, id)).toEqual({ url: 'https://example.com/reports/13' });
    expect(await fake.result(ReportJob, id, { connection: 'sync' })).toEqual({ url: 'https://example.com/reports/13' });
  });

  it('refuses a connection that is not configured, as the real queue does, also for the connection of the class', async () => {
    await using ctx = await setup();
    const fake = new QueueFake(ctx.application.container);
    const id = crypto.randomUUID();

    await expect(fake.result(ReportJob, id, { connection: 'nowhere' })).rejects.toThrow(
      /The queue connection "nowhere" is not configured/,
    );
    class Elsewhere extends ReportJob {
      static readonly connection = 'elsewhere';
    }
    await expect(fake.result(Elsewhere, id)).rejects.toBeInstanceOf(QueueError);
  });
});

describe('job results on the sync connection', () => {
  async function setup(env: Record<string, string> = {}) {
    const queue = await queueUnderTest('memory');
    const app = await boot(queue, { env: { QUEUE_DRIVER: 'sync', ...env } });

    return {
      ...app,
      [Symbol.asyncDispose]: async () => {
        await app[Symbol.asyncDispose]();
        await queue.close();
      },
    };
  }

  it('keeps no result: reading one is a QueueError', async () => {
    await using ctx = await setup();
    const id = await ctx.queue.dispatch(ReportJob, { id: 1 });

    await expect(ctx.queue.result(ReportJob, id)).rejects.toThrow(/sync queue connection "sync" keeps no results/);
    await expect(ctx.queue.result(ReportJob, id)).rejects.toBeInstanceOf(QueueError);
  });

  it('resolves for a job that discards itself while a result it would not get through is checked', async () => {
    await using ctx = await setup();
    await expect(ctx.queue.dispatch(DiscardedLateRefusedJob, {})).resolves.toEqual(expect.any(String));
  });

  it('checks a result as a worker does: what a worker would refuse fails the dispatch', async () => {
    calls.length = 0;
    await using ctx = await setup();
    await expect(ctx.queue.dispatch(BigJob, {})).rejects.toBeInstanceOf(JobResultError);
    await expect(ctx.queue.dispatch(WrongJob, {})).rejects.toBeInstanceOf(JobResultError);
    // failed() ran, as for any final failure on sync.
    expect(calls).toContain('wrong failed: JobResultError');
    await expect(ctx.queue.dispatch(ReportJob, { id: 2 })).resolves.toEqual(expect.any(String));
    // A discard returns no result to check.
    await expect(ctx.queue.dispatch(DiscardingJob, {})).resolves.toEqual(expect.any(String));
  });
});

describe('pollResult', () => {
  const never = () => new Promise<never>(() => {});
  /** Runs `body` on fake timers, so that `vi.getTimerCount()` counts only the timers the code under test armed. */
  const onFakeTimers = async (body: () => Promise<void>) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      await body();
    } finally {
      vi.useRealTimers();
    }
  };

  it('gives undefined at the end of the wait while a look has not answered, and leaves no timer behind', async () => {
    await onFakeTimers(async () => {
      let looks = 0;
      let found: unknown = 'pending';

      void pollResult(() => (looks++, never()), 0.05, undefined).then((read) => (found = read));
      await vi.advanceTimersByTimeAsync(50);
      expect(found).toBeUndefined();
      expect(looks).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('gives a later look only the time that is left of the wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      let looks = 0;
      let ended = false;

      // The first look finds nothing; the second, 50 ms in, never answers: the call ends at 1000 ms, not 50 ms plus a whole wait.
      void pollResult(() => (++looks === 1 ? Promise.resolve(undefined) : never()), 1, undefined).then(() => (ended = true));
      await vi.advanceTimersByTimeAsync(999);
      expect(looks).toBe(2);
      expect(ended).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(ended).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a look at the very end of the wait 50 ms to answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      let found: unknown = 'pending';

      void pollResult(() => new Promise((resolve) => setTimeout(() => resolve({ value: 1 }), 40)), 0.001, undefined).then(
        (read) => (found = read),
      );
      await vi.advanceTimersByTimeAsync(40);
      expect(found).toEqual({ value: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends a look that aborts the signal itself, and handles its later rejection', async () => {
    const abort = new AbortController();

    // A rejection nothing handles would fail the run (an unhandled rejection).
    expect(await pollResult(() => (abort.abort(), Promise.reject(new Error('late'))), 3600, abort.signal)).toBeUndefined();
  });

  it('gives undefined at once when the signal aborts during a look, and leaves no timer or listener behind', async () => {
    const abort = new AbortController();
    const added = vi.spyOn(abort.signal, 'addEventListener');
    const removed = vi.spyOn(abort.signal, 'removeEventListener');

    await onFakeTimers(async () => {
      let looked!: () => void;
      const started = new Promise<void>((resolve) => (looked = resolve));
      const reading = pollResult(() => (looked(), never()), 3600, abort.signal);

      await started;
      expect(vi.getTimerCount()).toBe(1);
      abort.abort();
      expect(await reading).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    });
    expect(removed.mock.calls.length).toBe(added.mock.calls.length);
    expect(getEventListeners(abort.signal, 'abort')).toHaveLength(0);
  });

  it('drops a value that a look delivers after the signal aborted', async () => {
    const abort = new AbortController();
    let answer!: (value: { value: unknown }) => void;
    const reading = pollResult(() => new Promise((resolve) => (answer = resolve)), 3600, abort.signal);

    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    abort.abort();
    answer({ value: { url: 'late' } });
    expect(await reading).toBeUndefined();
  });

  it('drops an error that a look throws after the wait ended, and passes on one thrown before', async () => {
    let fail!: (error: Error) => void;

    expect(await pollResult(() => new Promise((_, reject) => (fail = reject)), 0.02, undefined)).toBeUndefined();
    fail(new Error('late'));
    await expect(pollResult(() => Promise.reject(new JobResultError('early')), 3600, undefined)).rejects.toThrow('early');
  });

  it('does not look at all when the signal has already aborted', async () => {
    const abort = new AbortController();

    abort.abort();
    let looks = 0;

    expect(await pollResult(async () => (looks++, { value: 1 }), 3600, abort.signal)).toBeUndefined();
    expect(looks).toBe(0);
  });

  it('cleans up after a look that answers in time', async () => {
    const abort = new AbortController();
    const added = vi.spyOn(abort.signal, 'addEventListener');
    const removed = vi.spyOn(abort.signal, 'removeEventListener');

    await onFakeTimers(async () => {
      expect(await pollResult(async () => ({ value: 1 }), 3600, abort.signal)).toEqual({ value: 1 });
      expect(vi.getTimerCount()).toBe(0);
    });
    expect(removed.mock.calls.length).toBe(added.mock.calls.length);
    expect(getEventListeners(abort.signal, 'abort')).toHaveLength(0);
  });
});

describe('writeResult', () => {
  const prepared = (job: typeof ReportJob | typeof SecretJob | typeof ShortJob) => ({
    record: { uuid: crypto.randomUUID(), job: job.job } as never,
    job: job as never,
  });
  const noCipher = () => Promise.reject(new Error('no cipher'));

  it('wraps the JSON in a versioned envelope and expires it after resultFor, a day by default', async () => {
    const write = await writeResult(prepared(ReportJob), { url: 'u' }, noCipher, 1_000);

    expect(write).toMatchObject({ job: 'test.report', value: '{"v":1,"data":{"url":"u"}}', expiresAt: 1_000 + 86_400_000 });
    expect((await writeResult(prepared(ShortJob), { url: 'u' }, noCipher, 1_000)).expiresAt).toBe(61_000);
  });

  it('counts the bytes of the envelope, not the characters of the value', async () => {
    const wide = (characters: number) => '€'.repeat(characters);

    // Each "€" takes three bytes: 21 845 of them are 65 535 bytes, plus the envelope and quotes.
    await expect(writeResult(prepared(BigJob as never), wide(21_845), noCipher, 0)).rejects.toBeInstanceOf(JobResultError);
    const exact = 'x'.repeat(MAX_RESULT_BYTES - '{"v":1,"data":""}'.length);

    expect((await writeResult(prepared(BigJob as never), exact, noCipher, 0)).value).toHaveLength(MAX_RESULT_BYTES);
    await expect(writeResult(prepared(BigJob as never), `${exact}x`, noCipher, 0)).rejects.toBeInstanceOf(JobResultError);
  });

  it('keeps the text of an Encrypter that rejects with a string', async () => {
    const cipher = async () => ({
      encrypt: () => Promise.reject('the key store is down'),
      decrypt: async (payload: string) => payload,
    });

    await expect(writeResult(prepared(SecretJob), { url: 'u' }, cipher, 0)).rejects.toThrow(
      'The result of test.secret-report could not be encrypted: the key store is down',
    );
  });

  it('turns an encryption that fails into a JobResultError', async () => {
    await expect(writeResult(prepared(SecretJob), { url: 'u' }, noCipher, 0)).rejects.toBeInstanceOf(JobResultError);
  });

  it('does not enumerate the issues, which quote the rejected value', async () => {
    const error = await writeResult(prepared(ReportJob), { url: 5 }, noCipher, 0).catch((caught: JobResultError) => caught);

    expect(error).toBeInstanceOf(JobResultError);
    expect(Object.keys(error)).not.toContain('issues');
    expect((error as JobResultError).issues).toHaveLength(1);
  });
});

describe('static result and static resultFor at the start', () => {
  const register = (statics: Record<string, unknown>) =>
    new JobRegistry().add(
      [
        class Checked {
          static readonly job = 'test.checked';
          static readonly schema = v.object({});
          handle() {}
          static {
            Object.assign(this, statics);
          }
        } as never,
      ],
      'module test',
    );

  it('accepts a schema, with and without resultFor', () => {
    expect(() => register({ result: v.string() })).not.toThrow();
    expect(() => register({ result: v.string(), resultFor: { hours: 1 } })).not.toThrow();
    expect(() => register({ result: v.string(), resultFor: 2_147_483_647 })).not.toThrow();
  });

  it('refuses a result that is no Standard Schema', () => {
    for (const result of [5, 'string', {}, () => 1, null]) {
      expect(() => register({ result }), String(result)).toThrow(QueueSetupError);
    }

    expect(() => register({ result: 5 })).toThrow(
      /\[marmeon:Q4\].*static result must be a Standard Schema of what handle\(\) returns/,
    );
  });

  it('refuses resultFor without result, and a span that is not above 0 up to 2147483647 seconds', () => {
    expect(() => register({ resultFor: 60 })).toThrow(
      /static resultFor sets how long a result is kept, but the class has no static result/,
    );
    for (const resultFor of [0, -1, 2_147_483_648, Number.NaN, 'a day', {}, { hours: 0 }, { hour: 1 }]) {
      expect(() => register({ result: v.string(), resultFor }), JSON.stringify(resultFor)).toThrow(
        /static resultFor must be seconds > 0 and at most 2147483647/,
      );
    }
  });
});
