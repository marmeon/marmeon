import { inspect } from 'node:util';
import {
  Clock,
  createApplication,
  EventDispatcher,
  listen,
  Logger,
  type Application,
  type StandardSchemaV1,
} from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { migrate, silent } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import { QueueFake } from './fake.ts';
import { Queue, QueueServiceProvider } from './index.ts';
import { CallQueuedListener } from './listeners.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// What a queued listener's handle() gets when the event's `static schema` changes what it reads.

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';
const EVENT = 'shop.probed';

/** An event class per schema; a test adds getters in a subclass. */
function eventOf(schema: StandardSchemaV1) {
  return class Probed {
    static readonly event = EVENT;
    static readonly schema = schema;
    readonly #event = true;
    constructor(fields: object = {}) {
      Object.assign(this, fields);
    }
  };
}

type EventOf = ReturnType<typeof eventOf>;

interface Probe {
  readonly event: InstanceType<EventOf>;
  readonly schema: StandardSchemaV1;
}

/** A listener class that keeps what it gets; `failures` first attempts throw. */
function listenerOf(seen: unknown[], name = 'shop.probe', settings: object = {}, failures = 0) {
  let left = failures;

  return class Probe {
    static readonly listener = name;
    static readonly queue = settings;
    handle(payload: unknown): void {
      seen.push(structuredClone(payload));
      if (left-- > 0) throw new Error('first attempt');
    }
  };
}

async function app(
  event: EventOf,
  listeners: readonly ReturnType<typeof listenerOf>[],
  options: { fake?: boolean; logger?: Logger; env?: Record<string, string> } = {},
): Promise<Application & { clock: TestClock }> {
  const clock = new TestClock();
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-listener-payload-'),
      discover: false,
      providers: [DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider],
      modules: [{ name: 'shop', listeners: listeners.map((listener) => listen(event as never, listener as never)) }],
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

const dispatch = (application: Application, event: object) =>
  application.container.createScope().make(EventDispatcher).dispatch(event);

const work = (application: Application) =>
  application.container.make(QueueConnections).worker('database', 10).run({ stopWhenEmpty: true });

/** Queues the job as it would be stored: the payload is taken as given. */
const queueStored = (application: Application, payload: unknown) =>
  application.container
    .make(Queue)
    .dispatch(CallQueuedListener as never, { event: EVENT, listener: 'shop.probe', payload } as never);

/** The job payload of a dispatch, as the queue was given it. */
async function queued(event: InstanceType<EventOf>, type: EventOf): Promise<unknown> {
  await using application = await app(type, [listenerOf([])], { fake: true });
  await dispatch(application, event);
  const [job] = (application.container.make(Queue) as QueueFake).dispatched(CallQueuedListener as never);

  return (job!.payload as { payload: unknown }).payload;
}

/** One dispatch: the payload the job was given, and what one worker run does with it. */
async function delivered({ type, event }: { readonly type: EventOf; readonly event: object }) {
  const seen: unknown[] = [];

  await using application = await app(type, [listenerOf(seen)], { fake: true });
  await dispatch(application, event);
  const queue = application.container.make(Queue) as QueueFake;
  const [job] = queue.dispatched(CallQueuedListener as never);
  const stored = (job!.payload as { payload: unknown }).payload;

  return { stored, result: await queue.work(), seen };
}

const blanked = () =>
  v.pipe(
    v.nullable(v.string()),
    v.transform((): string | null => null),
  );

function logged() {
  const lines: string[] = [];
  const write = (message: string, context?: unknown) => void lines.push(`${message} ${JSON.stringify(context ?? {})}`);
  const logger: Logger = { debug: write, info: write, warn: write, error: write, child: () => logger };

  return { lines, logger };
}

const number = () => v.pipe(v.string(), v.transform(Number));
const prefix = () =>
  v.pipe(
    v.string(),
    v.transform((code) => `INV-${code}`),
  );
const instant = () =>
  v.pipe(
    v.union([v.date(), v.pipe(v.string(), v.isoTimestamp())]),
    v.transform((at) => (at instanceof Date ? at.toISOString() : at)),
  );
const appending = () =>
  v.pipe(
    v.custom<string[]>(Array.isArray),
    v.transform((lines) => {
      lines.push('end');

      return lines;
    }),
  );

function make(schema: StandardSchemaV1, fields: object): Probe & { readonly type: EventOf } {
  const type = eventOf(schema);

  return { type, event: new type(fields), schema };
}

function withCodeGetter(code: string): Probe & { readonly type: EventOf } {
  const schema = v.object({ code: prefix() });

  class Private extends eventOf(schema) {
    readonly #code = code;
    get code(): string {
      return this.#code;
    }
  }

  return { type: Private, event: new Private(), schema };
}

function withFreshLines(): Probe & { readonly type: EventOf } {
  const schema = v.object({ lines: appending() });

  class Fresh extends eventOf(schema) {
    get lines(): string[] {
      return ['a'];
    }
  }

  return { type: Fresh, event: new Fresh(), schema };
}

describe('the payload of a queued listener when the schema changes what it reads', () => {
  it.each([
    { name: 'a number from a string', of: () => make(v.object({ total: number() }), { total: '19.00' }), payload: { total: 19 } },
    { name: 'a prefix', of: () => make(v.object({ code: prefix() }), { code: '7' }), payload: { code: 'INV-7' } },
    { name: 'a prefix behind a getter over a private field', of: () => withCodeGetter('7'), payload: { code: 'INV-7' } },
    {
      name: 'a nested record',
      of: () => make(v.object({ order: v.object({ code: prefix() }) }), { order: { code: '7' } }),
      payload: { order: { code: 'INV-7' } },
    },
    {
      name: 'a list of records',
      of: () => make(v.object({ lines: v.array(v.object({ code: prefix() })) }), { lines: [{ code: '1' }, { code: '2' }] }),
      payload: { lines: [{ code: 'INV-1' }, { code: 'INV-2' }] },
    },
    {
      name: 'a Date stored as text and read as milliseconds',
      of: () =>
        make(
          v.object({
            at: v.pipe(
              instant(),
              v.transform((at) => Date.parse(at)),
            ),
          }),
          { at: new Date('2020-01-02T03:04:05.000Z') },
        ),
      payload: { at: Date.parse('2020-01-02T03:04:05.000Z') },
    },
    { name: 'a list changed in place that a getter makes anew', of: withFreshLines, payload: { lines: ['a', 'end'] } },
  ])('a worker hands the listener what the schema made of the event, once: $name', async ({ of, payload }) => {
    const { type, event } = of();
    const seen: unknown[] = [];

    await using application = await app(type, [listenerOf(seen)]);
    await dispatch(application, event);

    expect(await work(application)).toMatchObject({ failed: 0, released: 0 });
    expect(seen).toEqual([payload]);
  });

  it('applies a change in place once in the worker', async () => {
    const seen: unknown[] = [];

    await using application = await app(eventOf(v.object({ lines: appending() })), [listenerOf(seen)]);
    await queueStored(application, { lines: ['a'] });

    expect(await work(application)).toMatchObject({ failed: 0, released: 0 });
    expect(seen).toEqual([{ lines: ['a', 'end'] }]);
  });

  it('two queued listeners of one event get the same payload', async () => {
    const { type, event } = make(v.object({ code: prefix() }), { code: '7' });
    const first: unknown[] = [];
    const second: unknown[] = [];

    await using application = await app(type, [listenerOf(first, 'shop.first'), listenerOf(second, 'shop.second')]);
    await dispatch(application, event);

    expect(await work(application)).toMatchObject({ failed: 0, released: 0 });
    expect(first).toEqual([{ code: 'INV-7' }]);
    expect(second).toEqual([{ code: 'INV-7' }]);
  });

  it('the sync connection runs the listener with the changed payload', async () => {
    const { type, event } = make(v.object({ total: number() }), { total: '19.00' });
    const seen: unknown[] = [];

    await using application = await app(type, [listenerOf(seen)], { env: { QUEUE_DRIVER: 'sync' } });
    await dispatch(application, event);

    expect(seen).toEqual([{ total: 19 }]);
  });

  it('keeps the default the schema made at the dispatch beside a field it changes', async () => {
    let made = 0;
    const { type, event } = make(
      v.object({
        code: prefix(),
        token: v.optional(v.string(), () => String(++made)),
      }),
      { code: '7' },
    );
    const seen: unknown[] = [];

    await using application = await app(type, [listenerOf(seen, 'shop.probe', { tries: 2 }, 1)]);
    await dispatch(application, event);
    await work(application);

    expect(seen).toEqual([
      { code: 'INV-7', token: '1' },
      { code: 'INV-7', token: '1' },
    ]);
  });

  it("stores the event's own values of the described fields only", async () => {
    const { type, event } = make(v.object({ order: v.object({ total: number() }) }), {
      order: { total: '1', card: '4242-secret' },
      user: { id: 7, password: 'pw-secret' },
    });

    expect(await queued(event, type)).toStrictEqual({ order: { total: '1' } });
  });

  it.each([
    {
      name: 'a number',
      of: () => make(v.object({ total: number() }), { total: '19.00' }),
      stored: { total: '19.00' },
      value: { total: 19 },
    },
    {
      name: 'a prefix',
      of: () => make(v.object({ code: prefix() }), { code: '7' }),
      stored: { code: '7' },
      value: { code: 'INV-7' },
    },
  ])('a worker of the release before reads a payload of this one: $name', async ({ of, stored, value }) => {
    const { type, event, schema } = of();
    const payload = await queued(event, type);

    expect(payload).toStrictEqual(stored);
    // The reading of the release before: one object, validated by the target check and again for handle().
    const data: unknown = JSON.parse(JSON.stringify(payload));

    await schema['~standard'].validate(data);
    const result = await schema['~standard'].validate(data);

    expect(result).toHaveProperty('value', value);
  });

  it.each([
    {
      name: 'a plain schema with an undescribed record',
      of: () => make(v.object({ userId: v.number() }), { userId: 7, user: { id: 7, password: 'pw-secret' } }),
      stored: { userId: 7 },
    },
    { name: 'a trim', of: () => make(v.object({ code: v.pipe(v.string(), v.trim()) }), { code: ' 7 ' }), stored: { code: '7' } },
    {
      name: 'a random default',
      of: () => make(v.object({ id: v.number(), token: v.optional(v.string(), 'made-once') }), { id: 1 }),
      stored: { id: 1, token: 'made-once' },
    },
    {
      name: 'an instant like that of the auth events',
      of: () => make(v.object({ at: instant() }), { at: new Date('2020-01-02T03:04:05.000Z') }),
      stored: { at: '2020-01-02T03:04:05.000Z' },
    },
  ])('stores the same payload as the release before where the schema reads it back: $name', async ({ of, stored }) => {
    const { type, event } = of();

    expect(await queued(event, type)).toStrictEqual(stored);
  });

  it('does not store a record the schema turned into something else', async () => {
    const record = make(
      v.object({
        user: v.pipe(
          v.object({ id: v.number() }),
          v.transform((user) => user.id),
        ),
      }),
      { user: { id: 424_242, password: 'pw-secret' } },
    );
    const filtered = make(
      v.object({
        members: v.pipe(
          v.array(v.object({ id: v.number(), active: v.boolean() })),
          v.transform((members) => members.filter((member) => member.active).map((member) => member.id)),
        ),
      }),
      {
        members: [
          { id: 1, active: true, password: 'pw-secret' },
          { id: 2, active: false, password: 'pw-secret' },
        ],
      },
    );

    expect(await queued(record.event, record.type)).toStrictEqual({ user: 424_242 });
    expect(await queued(filtered.event, filtered.type)).toStrictEqual({ members: [1] });

    const { lines, logger } = logged();
    const seen: unknown[] = [];

    await using application = await app(record.type, [listenerOf(seen)], { logger });
    await dispatch(application, record.event);

    expect(await work(application)).toMatchObject({ failed: 0, released: 1 });
    expect(seen).toEqual([]);
    expect(lines.join('\n')).toContain('fields: user');
    expect(lines.join('\n')).not.toContain('424242');
    expect(lines.join('\n')).not.toContain('pw-secret');
  });

  it('delivers as before what no form reads back as the same value', async () => {
    const infinite = make(v.object({ limit: v.nullable(v.number()) }), { limit: Infinity });
    let runs = 0;
    const timed = make(
      v.pipe(
        v.object({ id: v.number() }),
        v.transform((data) => ({ ...data, at: ++runs })),
      ),
      { id: 1 },
    );

    expect(await queued(infinite.event, infinite.type)).toStrictEqual({ limit: null });
    for (const { probe, expected } of [
      { probe: infinite, expected: { limit: null } },
      { probe: timed, expected: { id: 1, at: expect.any(Number) } },
    ]) {
      const seen: unknown[] = [];

      await using application = await app(probe.type, [listenerOf(seen)]);
      await dispatch(application, probe.event);

      expect(await work(application)).toMatchObject({ processed: 1, failed: 0, released: 0 });
      expect(seen).toEqual([expected]);
    }
  });

  it('a getter that throws when it is read again does not fail the dispatch, and its text is not logged', async () => {
    const schema = v.object({ code: prefix() });
    let reads = 0;

    class Once extends eventOf(schema) {
      get code(): string {
        if (++reads > 1) throw new Error('secret-text-77');

        return '7';
      }
    }

    const { lines, logger } = logged();
    const seen: unknown[] = [];
    const consoles = (['debug', 'error', 'info', 'log', 'trace', 'warn'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );

    onTestFinished(() => consoles.forEach((spy) => spy.mockRestore()));
    await using application = await app(Once, [listenerOf(seen)], { logger });
    await dispatch(application, new Once());

    expect(await work(application)).toMatchObject({ processed: 1, failed: 0 });
    // The checked payload is stored, so the worker applies the schema to it once more, as before.
    expect(seen).toEqual([{ code: 'INV-INV-7' }]);
    expect(reads).toBeGreaterThan(1);
    expect(lines.join('\n')).not.toContain('secret-text-77');
    expect(inspect(consoles.flatMap((spy) => spy.mock.calls))).not.toContain('secret-text-77');
  });

  it.each([
    { name: 'a value the schema does not read', schema: () => v.object({ total: number() }), stored: { total: 1_919_191 } },
    { name: 'a value the schema changes once more', schema: () => v.object({ code: prefix() }), stored: { code: 'INV-7' } },
    { name: 'a plain payload', schema: () => v.object({ userId: v.number() }), stored: { userId: 7 } },
  ])('reads a payload of the release before as that release did: $name', async ({ name, schema, stored }) => {
    const { lines, logger } = logged();
    const seen: unknown[] = [];

    await using application = await app(eventOf(schema()), [listenerOf(seen)], { logger });
    await queueStored(application, stored);
    const result = await work(application);

    if (name === 'a value the schema does not read') {
      expect(result).toMatchObject({ failed: 0, released: 1 });
      expect(seen).toEqual([]);
      expect(lines.join('\n')).toContain('fields: total');
      expect(lines.join('\n')).not.toContain('1919191');
    } else {
      expect(result).toMatchObject({ processed: 1, failed: 0 });
      expect(seen).toEqual([name === 'a plain payload' ? { userId: 7 } : { code: 'INV-INV-7' }]);
    }
  });

  it('keeps a value a getter makes anew as it was checked, beside a field the schema changes', async () => {
    const schema = v.object({ code: prefix(), at: v.number() });
    let reads = 0;

    class Timed extends eventOf(schema) {
      get at(): number {
        return ++reads;
      }
    }

    const { stored, result, seen } = await delivered({ type: Timed, event: new Timed({ code: '7' }) });

    expect(stored).toStrictEqual({ code: '7', at: 1 });
    expect(result).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(seen).toEqual([{ code: 'INV-7', at: 1 }]);
  });

  it('keeps the default of the dispatch for a null given, beside a field the schema changes', async () => {
    let made = 0;
    const { stored, result, seen } = await delivered(
      make(v.object({ code: prefix(), token: v.nullish(v.string(), () => `token-${++made}`) }), { code: '7', token: null }),
    );

    expect(stored).toStrictEqual({ code: '7', token: 'token-1' });
    expect(result).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(seen).toEqual([{ code: 'INV-7', token: 'token-1' }]);
  });

  it('delivers a changed field beside an infinite number as null', async () => {
    const { stored, result, seen } = await delivered(
      make(v.object({ code: prefix(), limit: v.nullable(v.number()) }), { code: '7', limit: Infinity }),
    );

    expect(stored).toStrictEqual({ code: '7', limit: null });
    expect(result).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(seen).toEqual([{ code: 'INV-7', limit: null }]);
  });

  it.each([
    {
      name: 'in a nested record',
      of: () =>
        make(v.object({ user: v.object({ id: number(), password: blanked() }) }), {
          user: { id: '7', password: 'pw-secret' },
        }),
      stored: { user: { id: '7', password: null } },
      payload: { user: { id: 7, password: null } },
    },
    {
      name: 'at the top level',
      of: () => make(v.object({ id: number(), token: blanked() }), { id: '7', token: 'pw-secret' }),
      stored: { id: '7', token: null },
      payload: { id: 7, token: null },
    },
  ])('does not store a value the schema blanked beside a field it changes: $name', async ({ of, stored, payload }) => {
    const run = await delivered(of());

    expect(run.stored).toStrictEqual(stored);
    expect(run.result).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(run.seen).toEqual([payload]);
  });

  it('does not store a record with a toJSON() that gives an object, turned into its id', async () => {
    const user = { id: 7, toJSON: () => ({ id: 7, password: 'pw-secret' }) };
    const { stored, result, seen } = await delivered(
      make(
        v.object({
          user: v.pipe(
            v.object({ id: v.number() }),
            v.transform((record) => record.id),
          ),
        }),
        { user },
      ),
    );

    expect(stored).toStrictEqual({ user: 7 });
    expect(result).toMatchObject({ failed: 0, released: 1 });
    expect(seen).toEqual([]);
  });

  it('stores the checked hash, never the clear text, of a field hashed with another salt on each run', async () => {
    let salt = 0;
    const { stored, result, seen } = await delivered(
      make(
        v.object({
          email: v.pipe(
            v.string(),
            v.transform(() => `hash-${++salt}`),
          ),
        }),
        { email: 'ada@example.com' },
      ),
    );

    expect(stored).toStrictEqual({ email: 'hash-1' });
    expect(result).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(seen).toEqual([{ email: expect.stringMatching(/^hash-\d+$/) }]);
  });

  it('keeps the checked payload of a list of records that the schema cuts, as before', async () => {
    const { stored, result, seen } = await delivered(
      make(
        v.object({
          lines: v.pipe(
            v.array(v.object({ code: prefix() })),
            v.transform((lines) => lines.slice(0, 1)),
          ),
        }),
        { lines: [{ code: '1' }, { code: '2' }] },
      ),
    );

    expect(stored).toStrictEqual({ lines: [{ code: 'INV-1' }] });
    expect(result).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(seen).toEqual([{ lines: [{ code: 'INV-INV-1' }] }]);
  });

  it('keeps the checked payload of a list of records that the schema makes longer', async () => {
    const probe = make(
      v.object({
        rows: v.pipe(
          v.array(v.object({ total: number() })),
          v.transform((rows) => (rows.some((row) => row.total === 0) ? rows : [...rows, { total: 0 }])),
        ),
      }),
      { rows: [{ total: '5' }] },
    );

    expect(await queued(probe.event, probe.type)).toStrictEqual({ rows: [{ total: 5 }, { total: 0 }] });
  });

  it('stores a filtered list of strings whole where its members change', async () => {
    const { stored, result, seen } = await delivered(
      make(
        v.object({
          lines: v.pipe(
            v.array(prefix()),
            v.transform((lines) => lines.filter((line) => !line.endsWith('skip'))),
          ),
        }),
        { lines: ['0skip', '1'] },
      ),
    );

    expect(stored).toStrictEqual({ lines: ['0skip', '1'] });
    expect(result).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(seen).toEqual([{ lines: ['INV-1'] }]);
  });

  it('takes nothing of a record that the schema filtered out of a list', async () => {
    const masked = v.pipe(
      v.string(),
      v.transform((password) => `masked:${password.length}`),
    );
    const probe = make(
      v.object({
        members: v.pipe(
          v.array(v.object({ active: v.boolean(), password: masked })),
          v.transform((members) => members.filter((member) => member.active)),
        ),
      }),
      {
        members: [
          { active: false, password: 'pw-dropped' },
          { active: true, password: 'pw-keeping' },
        ],
      },
    );

    expect(await queued(probe.event, probe.type)).toStrictEqual({ members: [{ active: true, password: 'masked:10' }] });
  });

  const dropping = () =>
    v.pipe(
      v.object({ id: number(), password: v.optional(v.string()) }),
      v.transform(({ id }) => ({ id })),
    );

  it.each([
    {
      name: 'a required one',
      of: () =>
        make(
          v.object({
            user: v.pipe(
              v.object({ id: v.number(), password: v.string() }),
              v.transform(({ id }) => ({ id })),
            ),
          }),
          { user: { id: 7, password: 'pw-secret' } },
        ),
      stored: { user: { id: 7 } },
    },
    {
      name: 'beside a changed field',
      of: () => make(v.object({ code: prefix(), user: dropping() }), { code: '7', user: { id: '7', password: 'pw-secret' } }),
      stored: { code: '7', user: { id: '7' } },
    },
    {
      name: 'in a payload taken whole',
      of: () =>
        make(v.union([v.object({ user: dropping() }), v.object({ reference: v.number() })]), {
          user: { id: '7', password: 'pw-secret' },
        }),
      stored: { user: { id: '7' } },
    },
  ])('does not store a field the schema drops: $name', async ({ of, stored }) => {
    const { type, event } = of();

    expect(await queued(event, type)).toStrictEqual(stored);
  });

  it('keeps the counted default of a payload taken whole', async () => {
    let made = 0;
    const { stored, result, seen } = await delivered(
      make(
        v.union([
          v.object({ total: number(), token: v.optional(v.string(), () => `t-${++made}`) }),
          v.object({ reference: v.number() }),
        ]),
        { total: '19.00' },
      ),
    );

    expect(stored).toStrictEqual({ total: '19.00', token: 't-1' });
    expect(result).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(seen).toEqual([{ total: 19, token: 't-1' }]);
  });

  it('takes a list of records of the same length member by member', async () => {
    const { stored, result, seen } = await delivered(
      make(v.union([v.object({ lines: v.array(v.object({ total: number() })) }), v.object({ reference: v.number() })]), {
        lines: [
          { total: '1', card: '4242-secret' },
          { total: '2', card: '4242-secret' },
        ],
      }),
    );

    expect(stored).toStrictEqual({ lines: [{ total: '1' }, { total: '2' }] });
    expect(result).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(seen).toEqual([{ lines: [{ total: 1 }, { total: 2 }] }]);
  });

  it("takes the event's values where what the schema reads back has no JSON form", async () => {
    const { stored, result, seen } = await delivered(
      make(
        v.object({
          n: v.union([
            v.pipe(v.string(), v.transform(Number)),
            v.pipe(
              v.number(),
              v.transform((n) => BigInt(n)),
            ),
          ]),
        }),
        {
          n: '5',
        },
      ),
    );

    expect(stored).toStrictEqual({ n: '5' });
    expect(result).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(seen).toEqual([{ n: 5 }]);
  });

  it('reads a payload back that a schema rejects one field at a time, with more fields than tries', async () => {
    const keys = Array.from({ length: 30 }, (_, index) => `field${index}`);
    let runs = 0;
    const strict: StandardSchemaV1 = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate(value) {
          runs++;
          const data = value as Record<string, unknown>;
          const wrong = keys.find((key) => typeof data[key] !== 'string');

          if (wrong) return { issues: [{ message: 'a string', path: [wrong] }] };

          return { value: Object.fromEntries(keys.map((key) => [key, Number(data[key])])) };
        },
      },
    };
    const fields = Object.fromEntries(keys.map((key, index) => [key, String(index)]));
    const { stored, result, seen } = await delivered(make(strict, fields));

    expect(stored).toStrictEqual(fields);
    expect(result).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(seen).toEqual([Object.fromEntries(keys.map((key, index) => [key, index]))]);
    // The check, ten rounds, the last try and its read, and the worker's two: not one per field.
    expect(runs).toBeLessThanOrEqual(15);
  });

  it('reads a list of the event a few times, however many of its members change', async () => {
    const schema = v.object({ lines: v.array(v.object({ code: prefix() })) });
    const codes = Array.from({ length: 200 }, (_, index) => ({ code: String(index) }));
    let reads = 0;

    class Long extends eventOf(schema) {
      get lines(): { code: string }[] {
        reads++;

        return codes;
      }
    }

    expect(await queued(new Long(), Long)).toStrictEqual({ lines: codes });
    expect(reads).toBeLessThanOrEqual(3);
  });

  it('keeps a key named __proto__ a key of its own', async () => {
    const entries = (value: unknown, of: (entry: unknown) => unknown) =>
      Object.fromEntries(Object.entries((value as { map: object }).map).map(([key, entry]) => [key, of(entry)]));
    const schema: StandardSchemaV1 = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: (value) => ({ value: { map: entries(value, (entry) => `INV-${String(entry)}`) } }),
      },
    };
    const map = Object.fromEntries([
      ['__proto__', '1'],
      ['other', '2'],
    ]);
    const probe = make(schema, { map });
    const stored = (await queued(probe.event, probe.type)) as { map: object };

    expect(Object.entries(stored.map)).toEqual([
      ['__proto__', '1'],
      ['other', '2'],
    ]);
  });

  it('takes the whole payload from the event where the schema rejects it without a path', async () => {
    const probe = make(v.union([v.object({ total: number() }), v.object({ reference: number() })]), { total: '19.00' });
    const rejected = await probe.schema['~standard'].validate({ total: 19 });

    expect(rejected.issues?.map((issue) => issue.path)).toEqual([undefined]);
    const { stored, result, seen } = await delivered(probe);

    expect(stored).toStrictEqual({ total: '19.00' });
    expect(result).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(seen).toEqual([{ total: 19 }]);
  });

  it('takes a rejected field first and then one that is read back changed', async () => {
    const { stored, result, seen } = await delivered(
      make(v.object({ total: number(), code: prefix() }), { total: '19.00', code: '7' }),
    );

    expect(stored).toStrictEqual({ total: '19.00', code: '7' });
    expect(result).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(seen).toEqual([{ total: 19, code: 'INV-7' }]);
  });

  it('the QueueFake shows the payload the listener gets', async () => {
    const { type, event } = make(v.object({ total: number() }), { total: '19.00' });
    const seen: unknown[] = [];
    const listener = listenerOf(seen);

    await using application = await app(type, [listener], { fake: true });
    await dispatch(application, event);
    const queue = application.container.make(Queue) as QueueFake;

    queue.assertListenerQueued(listener, { total: 19 }).assertListenerNotQueued(listener, { total: '19.00' });
    expect(await queue.work()).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(seen).toEqual([{ total: 19 }]);
  });
});
