import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import {
  Clock,
  createApplication,
  EventDispatcher,
  listen,
  Logger,
  providerJobs,
  type Application,
  type ServiceProviderClass,
  type StandardSchemaV1,
} from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { CacheServiceProvider } from '@marmeon/cache';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { Encrypter, EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { migrate, silent } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import { QueueFake } from './fake.ts';
import { JobPayloadError, Queue, QueueServiceProvider, type JobClass } from './index.ts';
import { CallQueuedListener } from './listeners.ts';
import { cipherContext } from './runner.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// What the queue stores when a job's schema changes its input in place.

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

type Payload = any;

/** A schema that changes its input and passes it on. */
const inPlace = (change: (payload: Payload) => unknown): StandardSchemaV1 => ({
  '~standard': {
    version: 1,
    vendor: 'test',
    validate(value) {
      const done = change(value);

      return done instanceof Promise ? done.then(() => ({ value })) : { value };
    },
  },
});

const pushing = () => inPlace((p) => void p.tags.push('end'));

/** A job class that keeps what `handle()` gets; `failures` first attempts throw. */
function jobOf(
  schema: StandardSchemaV1,
  seen: unknown[] = [],
  statics: Record<string, unknown> = {},
  { name = 'payload.job', failures = 0 } = {},
): JobClass {
  let left = failures;
  const Job = class {
    static readonly job = name;
    static readonly schema = schema;
    handle(payload: unknown): void {
      seen.push(structuredClone(payload));
      if (left-- > 0) throw new Error('first attempt');
    }
  };

  for (const [key, value] of Object.entries(statics)) Object.defineProperty(Job, key, { value });

  return Job as unknown as JobClass;
}

interface Options {
  readonly jobs?: readonly JobClass[];
  readonly listeners?: readonly unknown[];
  readonly event?: unknown;
  readonly providers?: readonly ServiceProviderClass[];
  readonly fake?: boolean;
  readonly logger?: Logger;
  readonly env?: Record<string, string>;
}

async function app(options: Options = {}): Promise<Application & { clock: TestClock }> {
  const clock = new TestClock();
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-job-payload-'),
      discover: false,
      providers: [
        DatabaseServiceProvider,
        CacheServiceProvider,
        EncryptionServiceProvider,
        QueueServiceProvider,
        ...(options.providers ?? []),
      ],
      modules: [
        {
          name: 'shop',
          jobs: [...(options.jobs ?? [])],
          listeners: (options.listeners ?? []).map((listener) => listen(options.event as never, listener as never)),
        },
      ],
    },
    {
      env: {
        DB_MANAGED: 'false',
        DB_DRIVER: 'sqlite',
        DB_DATABASE: ':memory:',
        APP_KEY: KEY,
        NODE_ENV: 'test',
        ...options.env,
      },
      override: (container) => {
        container.instance(Clock, clock);
        container.instance(Logger, options.logger ?? silent);
        if (options.fake) container.instance(Queue, new QueueFake(container));
      },
    },
  );

  await migrate(application.container.make(Connections));

  return Object.assign(application, { clock });
}

const queueOf = (application: Application) => application.container.make(Queue);

const work = (application: Application) =>
  application.container.make(QueueConnections).worker('database', 10).run({ stopWhenEmpty: true });

/** The records of the jobs table, as their text. */
async function records(application: Application): Promise<string[]> {
  const connections = application.container.make(Connections);
  const { rows } = await sql<{ payload: string }>`select payload from jobs order by id`.execute(connections.get());

  return rows.map((row) => row.payload);
}

/** The text of `data` in the one stored record. */
async function storedData(application: Application): Promise<string> {
  const [record, ...rest] = await records(application);

  expect(rest).toEqual([]);

  return /"data":(.*),"tries":/.exec(record!)![1]!;
}

/** One dispatch and one worker run: the stored text and what `handle()` got. */
async function delivered(schema: StandardSchemaV1, payload: unknown, statics: Record<string, unknown> = {}) {
  const seen: unknown[] = [];
  const Job = jobOf(schema, seen, statics);

  await using application = await app({ jobs: [Job] });
  await queueOf(application).dispatch(Job, payload as never);
  const stored = await storedData(application);
  const result = await work(application);

  return { stored, result, seen };
}

function logged() {
  const lines: string[] = [];
  const write = (message: string, context?: unknown) => void lines.push(`${message} ${JSON.stringify(context ?? {})}`);
  const logger: Logger = { debug: write, info: write, warn: write, error: write, child: () => logger };

  return { lines, logger };
}

const sha = (text: unknown) => createHash('sha256').update(String(text)).digest('hex');

describe('the stored payload of a job whose schema changes it in place', () => {
  it.each<{ name: string; schema: () => StandardSchemaV1; payload: unknown; stored: string; handled: unknown }>([
    { name: 'a push', schema: pushing, payload: { tags: ['a'] }, stored: '{"tags":["a"]}', handled: { tags: ['a', 'end'] } },
    {
      name: 'an async push',
      schema: () =>
        inPlace(async (p) => {
          await Promise.resolve();
          p.tags.push('end');
        }),
      payload: { tags: ['a'] },
      stored: '{"tags":["a"]}',
      handled: { tags: ['a', 'end'] },
    },
    {
      name: 'an unshift',
      schema: () => inPlace((p) => void p.tags.unshift('start')),
      payload: { tags: ['a'] },
      stored: '{"tags":["a"]}',
      handled: { tags: ['start', 'a'] },
    },
    {
      name: 'a push onto a list the schema makes',
      schema: () => inPlace((p) => void (p.tags ??= []).push('end')),
      payload: {},
      stored: '{}',
      handled: { tags: ['end'] },
    },
    {
      name: 'a counter without a value',
      schema: () => inPlace((p) => void (p.n = (p.n ?? 0) + 1)),
      payload: {},
      stored: '{}',
      handled: { n: 1 },
    },
    {
      name: 'a prefix',
      schema: () => inPlace((p) => void (p.code = `INV-${p.code}`)),
      payload: { code: '7' },
      stored: '{"code":"7"}',
      handled: { code: 'INV-7' },
    },
    {
      name: 'a prefix in a list of records',
      schema: () =>
        inPlace((p) => {
          for (const line of p.lines) line.code = `INV-${line.code}`;
        }),
      payload: { lines: [{ code: '1' }, { code: '2' }] },
      stored: '{"lines":[{"code":"1"},{"code":"2"}]}',
      handled: { lines: [{ code: 'INV-1' }, { code: 'INV-2' }] },
    },
    {
      name: 'a list as the whole payload',
      schema: () => inPlace((p) => void p.push('end')),
      payload: ['a'],
      stored: '["a"]',
      handled: ['a', 'end'],
    },
    {
      name: 'a transform of v.any()',
      schema: () =>
        v.pipe(
          v.any(),
          v.transform((p: Payload) => {
            p.tags.push('end');

            return p;
          }),
        ),
      payload: { tags: ['a'] },
      stored: '{"tags":["a"]}',
      handled: { tags: ['a', 'end'] },
    },
    {
      name: 'a wrap around a text',
      schema: () => inPlace((p) => void (p.code = `<${p.code}>`)),
      payload: { code: '7' },
      stored: '{"code":"7"}',
      handled: { code: '<7>' },
    },
    {
      name: 'a push onto an empty list',
      schema: pushing,
      payload: { tags: [] },
      stored: '{"tags":[]}',
      handled: { tags: ['end'] },
    },
    {
      name: 'a push of a member the list has',
      schema: pushing,
      payload: { tags: ['end'] },
      stored: '{"tags":["end"]}',
      handled: { tags: ['end', 'end'] },
    },
    {
      name: 'a counter under the key constructor',
      schema: () => inPlace((p) => void (p.constructor = (Object.hasOwn(p, 'constructor') ? p.constructor : 0) + 1)),
      payload: {},
      stored: '{}',
      handled: { constructor: 1 },
    },
    {
      name: 'a long prefix',
      schema: () => inPlace((p) => void (p.code = `${'-'.repeat(60)}${p.code}`)),
      payload: { code: '7' },
      stored: '{"code":"7"}',
      handled: { code: `${'-'.repeat(60)}7` },
    },
    {
      name: 'a long suffix',
      schema: () => inPlace((p) => void (p.code = `${p.code}${'-'.repeat(60)}`)),
      payload: { code: '7' },
      stored: '{"code":"7"}',
      handled: { code: `7${'-'.repeat(60)}` },
    },
    {
      name: 'a long addition on both sides',
      schema: () => inPlace((p) => void (p.code = `${'<'.repeat(60)}${p.code}${'>'.repeat(60)}`)),
      payload: { code: '7' },
      stored: '{"code":"7"}',
      handled: { code: `${'<'.repeat(60)}7${'>'.repeat(60)}` },
    },
    {
      name: 'a wrap that looks like the value',
      schema: () => inPlace((p) => void (p.code = `ab${p.code}a`)),
      payload: { code: 'ab' },
      stored: '{"code":"ab"}',
      handled: { code: 'ababa' },
    },
    {
      name: 'a wrap of tags around a tag',
      schema: () => inPlace((p) => void (p.code = `<b>${p.code}</b>`)),
      payload: { code: '<br>' },
      stored: '{"code":"<br>"}',
      handled: { code: '<b><br></b>' },
    },
    {
      name: 'a first and a last member around a list',
      schema: () =>
        inPlace((p) => {
          p.tags.unshift('first');
          p.tags.push('last');
        }),
      payload: { tags: ['a'] },
      stored: '{"tags":["a"]}',
      handled: { tags: ['first', 'a', 'last'] },
    },
  ])('applies a change in place once: $name', async ({ schema, payload, stored, handled }) => {
    const run = await delivered(schema(), payload);

    expect(run.stored).toBe(stored);
    expect(run.result).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(run.seen).toEqual([handled]);
  });

  const once = { tags: ['a', 'end'] };
  const given = () => ({ tags: ['a'] });

  /** Every job pushes onto its own payload; `expected` is how many `handle()` calls the way of queuing makes. */
  it.each([
    {
      name: 'a delayed dispatch',
      expected: 1,
      queue: async (queue: Queue, { Job }: Jobs, clock: TestClock) => {
        await queue.dispatch(Job, given() as never, { delay: 60 });
        clock.travel(61);
      },
    },
    {
      name: 'a unique job',
      expected: 1,
      queue: (queue: Queue, { Job }: Jobs) => queue.dispatch(Job, given() as never, { unique: 'one' }),
    },
    {
      name: 'an encrypted job',
      expected: 1,
      queue: (queue: Queue, { Encrypted }: Jobs) => queue.dispatch(Encrypted, given() as never),
    },
    {
      name: 'bulk',
      expected: 2,
      queue: (queue: Queue, { Job }: Jobs) =>
        queue.bulk([
          [Job, given()],
          [Job, given()],
        ] as never),
    },
    {
      name: 'both links of a chain',
      expected: 2,
      queue: (queue: Queue, { Job }: Jobs) =>
        queue.chain([
          [Job, given()],
          [Job, given()],
        ] as never),
    },
    {
      name: 'a batch with then',
      expected: 2,
      // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
      queue: (queue: Queue, { Job }: Jobs) => queue.batch([[Job, given()]] as never, { then: [Job, given()] } as never),
    },
    {
      name: 'a job added by job.batch.add()',
      expected: 1,
      queue: (queue: Queue, { Adding }: Jobs) => queue.batch([[Adding, {}]] as never),
    },
    {
      name: 'the parent and the child of a flow',
      expected: 2,
      queue: (queue: Queue, { Job }: Jobs) => queue.flow(Job, given() as never, [[Job, given()]] as never),
    },
    {
      name: 'the sync connection',
      expected: 1,
      sync: true,
      queue: (queue: Queue, { Job }: Jobs) => queue.dispatch(Job, given() as never),
    },
    {
      name: 'a batch on the sync connection',
      expected: 2,
      sync: true,
      // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
      queue: (queue: Queue, { Job }: Jobs) => queue.batch([[Job, given()]] as never, { then: [Job, given()] } as never),
    },
    {
      name: "a provider's job",
      expected: 1,
      queue: (queue: Queue, { Provided }: Jobs) => queue.dispatch(Provided, given() as never),
    },
    {
      name: 'the fake with work()',
      expected: 1,
      fake: true,
      queue: (queue: Queue, { Job }: Jobs) => queue.dispatch(Job, given() as never),
    },
  ])('applies it once however the job is queued: $name', async ({ queue, expected, sync, fake }) => {
    const seen: unknown[] = [];
    const jobs = jobsKeeping(seen);
    const Provider = class {
      static readonly [providerJobs] = [jobs.Provided];
    };

    await using application = await app({
      jobs: [jobs.Job, jobs.Encrypted, jobs.Adding],
      providers: [Provider as unknown as ServiceProviderClass],
      fake,
      env: sync ? { QUEUE_DRIVER: 'sync' } : {},
    });
    await queue(queueOf(application), jobs, application.clock);
    if (fake) await (queueOf(application) as QueueFake).work();
    else if (!sync) await work(application);

    expect(seen).toEqual(Array.from({ length: expected }, () => once));
  });

  it('keeps what the schema fixed at the dispatch beside a change it makes on each run', async () => {
    let made = 0;
    const seen: unknown[] = [];
    const Job = jobOf(
      inPlace((p) => {
        p.at ??= ++made;
        p.tags.push('end');
      }),
      seen,
      { tries: 2 },
      { failures: 1 },
    );

    await using application = await app({ jobs: [Job] });
    await queueOf(application).dispatch(Job, { tags: ['a'] } as never);
    await work(application);

    expect(seen).toEqual([
      { tags: ['a', 'end'], at: 1 },
      { tags: ['a', 'end'], at: 1 },
    ]);
  });

  it.each([
    {
      name: 'a mask',
      change: (p: Payload) => void (p.card = '****'),
      stored: '{"card":"****","tags":["a"]}',
      handled: { card: '****', tags: ['a', 'end'] },
    },
    {
      name: 'a delete',
      change: (p: Payload) => void delete p.card,
      stored: '{"tags":["a"]}',
      handled: { tags: ['a', 'end'] },
    },
    {
      name: 'an assignment of undefined',
      change: (p: Payload) => void (p.card = undefined),
      stored: '{"tags":["a"]}',
      handled: { tags: ['a', 'end'] },
    },
  ])(
    'stores no value the schema masked or removed beside a change it makes on each run: $name',
    async ({ change, stored, handled }) => {
      const run = await delivered(
        inPlace((p) => {
          change(p);
          p.tags.push('end');
        }),
        { card: '4242', tags: ['a'] },
      );

      expect(run.stored).toBe(stored);
      expect(run.seen).toEqual([handled]);
    },
  );

  const leak = ['secret', 'value', '91'].join('-');

  it.each([
    {
      name: 'a BigInt in a plain job',
      change: (p: Payload) => void (p.n = BigInt(1)),
      encrypted: false,
      message: 'The payload of payload.job cannot be stored as JSON: Do not know how to serialize a BigInt',
    },
    {
      name: 'a BigInt in an encrypted job',
      change: (p: Payload) => void (p.n = BigInt(1)),
      encrypted: true,
      message: 'The payload of payload.job cannot be stored as JSON (a cycle, a BigInt or a throwing toJSON()).',
    },
    {
      name: 'a toJSON() that throws in an encrypted job',
      change: (p: Payload) =>
        void (p.n = {
          toJSON() {
            throw new Error(p.secret);
          },
        }),
      encrypted: true,
      message: 'The payload of payload.job cannot be stored as JSON (a cycle, a BigInt or a throwing toJSON()).',
    },
  ])('refuses a change in place that has no JSON form: $name', async ({ change, encrypted, message }) => {
    const Job = jobOf(inPlace(change), [], encrypted ? { encrypted: true } : {});

    await using application = await app({ jobs: [Job] });
    const error = await queueOf(application)
      .dispatch(Job, { secret: leak } as never)
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );

    expect(error).toBeInstanceOf(JobPayloadError);
    expect((error as Error).message).toBe(message);
    expect((error as Error).message).not.toContain(leak);
    expect(await records(application)).toEqual([]);
  });

  it('stores a payload that one validation turns into what the schema yields, as the release before read it', async () => {
    const schema = pushing();
    const run = await delivered(schema, { tags: ['a'] });

    expect(run.stored).toBe('{"tags":["a"]}');
    // The reading of the release before: one validation of the parsed JSON.
    const data: unknown = JSON.parse(run.stored);
    const result = await schema['~standard'].validate(data);

    expect(result).toHaveProperty('value', { tags: ['a', 'end'] });
  });

  it.each([
    {
      name: 'at ??= a counter',
      of: () => {
        let made = 0;

        return inPlace((p) => void (p.at ??= ++made));
      },
      payload: { id: 1 },
      stored: '{"id":1,"at":1}',
    },
    { name: 'a mask', of: () => inPlace((p) => void (p.card = '****')), payload: { card: '4242' }, stored: '{"card":"****"}' },
    { name: 'a delete', of: () => inPlace((p) => void delete p.card), payload: { id: 1, card: '4242' }, stored: '{"id":1}' },
    { name: 'a sort', of: () => inPlace((p) => void p.list.sort()), payload: { list: [3, 1, 2] }, stored: '{"list":[1,2,3]}' },
    {
      name: 'a new Date',
      of: () => inPlace((p) => void (p.at = new Date(p.at))),
      payload: { at: '2020-01-02T03:04:05Z' },
      stored: '{"at":"2020-01-02T03:04:05.000Z"}',
    },
    {
      name: 'the order of the keys only',
      of: () =>
        inPlace((p) => {
          const { a } = p;

          delete p.a;
          p.a = a;
        }),
      payload: { a: 1, b: 2 },
      stored: '{"b":2,"a":1}',
    },
    {
      name: 'a trim before a freeze',
      of: () =>
        inPlace((p) => {
          p.code = p.code.trim();
          Object.freeze(p);
        }),
      payload: { code: ' 7 ' },
      stored: '{"code":"7"}',
    },
    {
      name: 'at ??= beside a returned BigInt',
      of: () =>
        v.pipe(
          v.any(),
          v.transform((p: Payload) => {
            p.at ??= 5;

            return { ...p, id: BigInt(p.id) };
          }),
        ),
      payload: { id: '1' },
      stored: '{"id":"1","at":5}',
    },
    {
      name: 'a plain schema with keys in an odd order',
      of: () => v.object({ a: v.number(), b: v.number() }),
      payload: { b: 2, a: 1 },
      stored: '{"b":2,"a":1}',
    },
  ])('stores the same bytes as the release before: $name', async ({ of, payload, stored }) => {
    const Job = jobOf(of());

    await using application = await app({ jobs: [Job] });
    await queueOf(application).dispatch(Job, payload as never);

    expect(await storedData(application)).toBe(stored);
  });

  it('runs a schema once more at the dispatch to prove what it fixed', async () => {
    let runs = 0;
    const Job = jobOf(
      inPlace((p) => {
        runs++;
        p.at ??= runs;
      }),
    );

    await using application = await app({ jobs: [Job] });
    await queueOf(application).dispatch(Job, {} as never);

    expect(runs).toBe(2);
  });

  it.each([
    {
      name: 'a hash',
      change: (p: Payload) => void (p.v = sha(p.v)),
      payload: { v: 'secret' },
      stored: `{"v":"${sha('secret')}"}`,
    },
    {
      name: 'a hash of fixed length whose output contains the input',
      change: (p: Payload) => void (p.v = p.v.length === 2 ? 'zz' : `x${p.v}`),
      payload: { v: '1' },
      stored: '{"v":"x1"}',
    },
    {
      name: 'a hash beside a push',
      change: (p: Payload) => {
        p.v = sha(p.v);
        p.tags.push('end');
      },
      payload: { v: 'secret', tags: ['a'] },
      stored: `{"v":"${sha('secret')}","tags":["a","end"]}`,
    },
    {
      name: 'a filter that drops a record and then pushes',
      change: (p: Payload) => {
        p.records = p.records.filter((record: Payload) => !record.secret);
        p.records.push({ id: 'end' });
      },
      payload: { records: [{ id: 1 }, { id: 2, secret: 'secret' }] },
      stored: '{"records":[{"id":1},{"id":"end"}]}',
    },
    {
      name: 'a mask whose own text contains the value',
      change: (p: Payload) => void (p.password = `hidden:${'*'.repeat(p.password.length)}`),
      payload: { password: 'hidden' },
      stored: '{"password":"hidden:******"}',
    },
    {
      name: 'a list blanked and then extended with its length',
      change: (p: Payload) => {
        p.pins = p.pins.map(() => 0);
        p.pins.push(p.pins.length);
      },
      payload: { pins: [2, 0] },
      stored: '{"pins":[0,0,2]}',
    },
    {
      name: 'a mask that grows when it reads itself',
      change: (p: Payload) => void (p.card = p.card.startsWith('*') ? `${p.card}*` : '****'),
      payload: { card: '4242' },
      stored: '{"card":"****"}',
    },
  ])('stores no original of a value the schema replaces on each run: $name', async ({ change, payload, stored }) => {
    const Job = jobOf(inPlace(change));

    await using application = await app({ jobs: [Job] });
    await queueOf(application).dispatch(Job, payload as never);

    expect(await storedData(application)).toBe(stored);
  });

  it.each([
    {
      name: 'a number times 100',
      of: () => inPlace((p) => void (p.amount *= 100)),
      payload: { amount: 5 },
      stored: '{"amount":500}',
    },
    { name: 'a shift', of: () => inPlace((p) => void p.list.shift()), payload: { list: [1, 2, 3] }, stored: '{"list":[2,3]}' },
    {
      name: 'a reverse',
      of: () => inPlace((p) => void p.list.reverse()),
      payload: { list: [1, 2, 3] },
      stored: '{"list":[3,2,1]}',
    },
    {
      name: 'a random id beside a push',
      of: () => {
        let made = 0;

        return inPlace((p) => {
          p.id = `id-${++made}`;
          p.tags.push('end');
        });
      },
      payload: { tags: ['a'] },
      stored: '{"tags":["a","end"],"id":"id-1"}',
    },
  ])('stores what the release before did where the change cannot be put back: $name', async ({ of, payload, stored }) => {
    const Job = jobOf(of());

    await using application = await app({ jobs: [Job] });
    await queueOf(application).dispatch(Job, payload as never);

    expect(await storedData(application)).toBe(stored);
  });

  const rejections = [
    { name: 'issues', reject: (code: string) => ({ issues: [{ message: `bad ${code}` }] }) },
    {
      name: 'a throw',
      reject: (code: string): never => {
        throw new Error(`bad ${code}`);
      },
    },
    { name: 'a rejecting promise', reject: (code: string) => Promise.reject(new Error(`bad ${code}`)) },
  ];

  /** Prefixes its input, and rejects an input that has the prefix. */
  const rejectingItsOwnChange = (reject: (code: string) => unknown, seen: unknown[] = []) =>
    jobOf(
      {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate(value) {
            const data = value as { code: string };

            if (data.code.startsWith('INV-')) return reject(data.code) as never;
            data.code = `INV-${data.code}`;

            return { value };
          },
        },
      },
      seen,
    );

  it('dispatches a long text that is slow to search, and stores it as changed', async () => {
    const run = 'a'.repeat(470_000);
    const special = run.length / 8;
    const Job = jobOf(inPlace((p) => void (p.text = p.text.replaceAll('&', '&amp;'))));

    await using application = await app({ jobs: [Job] });
    await queueOf(application).dispatch(Job, { text: `${run}${'&'.repeat(special)}${run}` } as never);

    expect((await storedData(application)) === `{"text":"${run}${'&amp;'.repeat(special)}${run}"}`).toBe(true);
  });

  it.each(rejections)(
    'a schema that rejects or throws only when it reads its own change does not fail the dispatch, and its text is not logged: $name',
    async ({ reject }) => {
      const Job = rejectingItsOwnChange(reject);
      const { lines, logger } = logged();
      const consoles = (['debug', 'error', 'info', 'log', 'trace', 'warn'] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation(() => {}),
      );

      onTestFinished(() => consoles.forEach((spy) => spy.mockRestore()));
      await using application = await app({ jobs: [Job], logger });
      await queueOf(application).dispatch(Job, { code: 'secret-code-77' } as never);

      expect(await storedData(application)).toBe('{"code":"INV-secret-code-77"}');
      expect(lines.join('\n')).not.toContain('secret-code-77');
      expect(inspect(consoles.flatMap((spy) => spy.mock.calls))).not.toContain('secret-code-77');
    },
  );

  it.each([
    { ...rejections[0]!, error: 'The payload no longer matches the schema of payload.job: bad INV-7' },
    { ...rejections[1]!, error: 'bad INV-7' },
    { ...rejections[2]!, error: 'bad INV-7' },
  ])('the sync dispatch of a schema that rejects its own change rejects: $name', async ({ reject, error }) => {
    const seen: unknown[] = [];
    const Job = rejectingItsOwnChange(reject, seen);

    await using application = await app({ jobs: [Job], env: { QUEUE_DRIVER: 'sync' } });

    await expect(queueOf(application).dispatch(Job, { code: '7' } as never)).rejects.toMatchObject({
      name: 'QueueError',
      message: error,
    });
    expect(seen).toEqual([]);
  });

  it.each(rejections)(
    'a worker puts back a job whose schema rejects its own change, and does not run it: $name',
    async ({ reject }) => {
      const seen: unknown[] = [];
      const Job = rejectingItsOwnChange(reject, seen);

      await using application = await app({ jobs: [Job] });
      await queueOf(application).dispatch(Job, { code: '7' } as never);

      expect(await work(application)).toMatchObject({ failed: 0, released: 1 });
      expect(seen).toEqual([]);
      expect(await records(application)).toHaveLength(1);
    },
  );

  it.each([
    { name: 'passes its input on', of: (ran: () => void) => inPlace(ran) },
    {
      name: 'returns a new value',
      of: (ran: () => void) =>
        v.pipe(
          v.object({ n: v.string() }),
          v.transform(({ n }) => {
            ran();

            return { n: Number(n) };
          }),
        ),
    },
  ])('runs a schema that changes nothing in place once at the dispatch: $name', async ({ of }) => {
    let runs = 0;
    const Job = jobOf(of(() => void runs++));

    await using application = await app({ jobs: [Job] });
    await queueOf(application).dispatch(Job, { n: '1' } as never);

    expect(runs).toBe(1);
  });

  it("does not run an event's schema more often for a queued listener that changes its input in place", async () => {
    let runs = 0;
    const schema = inPlace((p) => {
      runs++;
      p.tags.push('end');
    });

    class Probed {
      static readonly event = 'shop.probed';
      static readonly schema = schema;
      readonly tags = ['a'];
    }
    class Listener {
      static readonly listener = 'shop.probe';
      static readonly queue = {};
      handle(): void {}
    }

    await using application = await app({ event: Probed, listeners: [Listener] });
    await application.container.createScope().make(EventDispatcher).dispatch(new Probed());

    expect(runs).toBe(3);
    const [record] = await records(application);
    const encrypter = application.container.make(Encrypter);
    const data = await encrypter.decrypt((JSON.parse(record!) as { data: string }).data, cipherContext(CallQueuedListener.job));

    expect(data).toBe('{"event":"shop.probed","listener":"shop.probe","payload":{"tags":["a","end"]}}');
  });

  it("leaves the caller's payload as it was, and the fake shows it as dispatched", async () => {
    const Job = jobOf(pushing());
    const payload = { tags: ['a'] };

    await using application = await app({ jobs: [Job], fake: true });
    await queueOf(application).dispatch(Job, payload as never);
    const [dispatched] = (queueOf(application) as QueueFake).dispatched(Job);

    expect(payload).toEqual({ tags: ['a'] });
    expect(dispatched!.payload).toEqual({ tags: ['a'] });
  });

  it('takes 10,000 changed keys in a small constant number of schema runs', async () => {
    let runs = 0;
    const Job = jobOf(
      inPlace((p) => {
        runs++;
        for (const key of Object.keys(p)) p[key] = `x-${p[key]}`;
      }),
    );
    const payload = Object.fromEntries(Array.from({ length: 10_000 }, (_, index) => [`k${index}`, String(index)]));

    await using application = await app({ jobs: [Job] });
    await queueOf(application).dispatch(Job, payload as never);

    expect(runs).toBe(3);
    expect(await storedData(application)).toBe(JSON.stringify(payload));
  });
});

/** The jobs the ways of queuing above take, all pushing into `seen`. */
function jobsKeeping(seen: unknown[]) {
  const Job = jobOf(pushing(), seen, { uniqueFor: 3600 });
  let added = false;
  const Adding = class {
    static readonly job = 'payload.adding';
    static readonly schema = v.object({});
    async handle(_payload: unknown, job: { batch?: { add(jobs: unknown): Promise<unknown> } }): Promise<void> {
      if (added) return;
      added = true;
      await job.batch!.add([[Job, { tags: ['a'] }]]);
    }
  } as unknown as JobClass;

  return {
    Job,
    Adding,
    Encrypted: jobOf(pushing(), seen, { encrypted: true }, { name: 'payload.encrypted' }),
    Provided: jobOf(pushing(), seen, {}, { name: 'pkg.provided' }),
  };
}

type Jobs = ReturnType<typeof jobsKeeping>;
