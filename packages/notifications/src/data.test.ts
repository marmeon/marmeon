import { inspect } from 'node:util';
import { Logger, type StandardSchemaV1 } from '@marmeon/core';
import { JobRegistry, Queue } from '@marmeon/queue';
import * as v from 'valibot';
import { afterEach, describe, expect, it } from 'vitest';
import { notificationApp, type TestApp } from './__fixtures__/app.ts';
import { NotificationFake } from './fake.ts';
import { SendQueuedNotification } from './job.ts';
import { Notifications } from './notifications.ts';
import { NotificationDataError } from './validate.ts';

const ada = { type: 'member', id: 1 } as const;
const alan = { type: 'member', id: 2 } as const;

let open: TestApp | undefined;

afterEach(async () => {
  await open?.close();
  open = undefined;
});

async function app(...args: Parameters<typeof notificationApp>): Promise<TestApp> {
  open = await notificationApp(...args);

  return open;
}

/** A notification that keeps what `via()` and `toDatabase()` get (`copy`: how it is kept). */
function probe(schema: StandardSchemaV1, copy: (data: any) => unknown = (data) => data) {
  const seen: unknown[] = [];

  class Probe {
    static readonly notification = 'shop.probe';
    static readonly schema = schema;
    static readonly database = v.object({});

    via(_member: unknown, data: unknown) {
      seen.push(copy(data));

      return ['database'] as const;
    }

    toDatabase(data: unknown) {
      seen.push(copy(data));

      return {};
    }
  }

  return { Probe: Probe as never, seen };
}

const prefixed = () =>
  v.object({
    code: v.pipe(
      v.string(),
      v.trim(),
      v.transform((code) => `INV-${code}`),
    ),
  });

const dated = () =>
  v.object({
    day: v.pipe(
      v.string(),
      v.isoDate(),
      v.transform((day) => new Date(day)),
    ),
  });

/** An amount only its accessor shows: every instance has the same JSON and the same own properties. */
class Money {
  readonly #cents: number;

  constructor(cents: number) {
    this.#cents = cents;
  }

  get cents(): number {
    return this.#cents;
  }
}

/** A Date that says more than its time, where JSON does not show it. */
class Zoned extends Date {
  readonly #zone: string;

  constructor(zone: string) {
    super(0);
    this.#zone = zone;
  }

  get zone(): string {
    return this.#zone;
  }
}

/** The same for an array. */
class Measured extends Array<number> {
  #unit = 'none';

  static of_(unit: string): Measured {
    const list = new Measured();

    list.push(1);
    list.#unit = unit;

    return list;
  }

  get unit(): string {
    return this.#unit;
  }
}

const zone = Symbol('zone');
const text = (input: unknown): string => (typeof input === 'string' ? input : 'none');

interface Case {
  readonly name: string;
  readonly schema: () => StandardSchemaV1;
  readonly input: () => unknown;
  readonly expected: unknown;
  readonly read?: (data: any) => unknown;
}

const changing: readonly Case[] = [
  { name: 'a prefix', schema: prefixed, input: () => ({ code: ' 7 ' }), expected: { code: 'INV-7' } },
  { name: 'a Date', schema: dated, input: () => ({ day: '2026-10-07' }), expected: { day: new Date('2026-10-07') } },
  {
    name: 'a BigInt',
    schema: () =>
      v.object({
        total: v.pipe(
          v.string(),
          v.transform((total) => BigInt(total)),
        ),
      }),
    input: () => ({ total: '7' }),
    expected: { total: 7n },
  },
  {
    name: 'a change of its input in place',
    schema: () =>
      v.pipe(
        v.any(),
        v.transform((data: { code: string }) => {
          data.code = `x-${data.code}`;

          return data;
        }),
      ),
    input: () => ({ code: '7' }),
    expected: { code: 'x-7' },
  },
  {
    name: 'a private field',
    schema: () =>
      v.pipe(
        v.any(),
        v.transform((euros: unknown) => new Money(typeof euros === 'number' ? euros * 100 : 0)),
      ),
    input: () => 5,
    expected: 500,
    read: (data: Money) => data.cents,
  },
  {
    name: 'a later time',
    schema: () =>
      v.object({
        at: v.pipe(
          v.string(),
          v.isoTimestamp(),
          v.transform((at) => new Date(Date.parse(at) + 3_600_000)),
        ),
      }),
    input: () => ({ at: '2026-10-07T00:00:00.000Z' }),
    expected: { at: new Date('2026-10-07T01:00:00.000Z') },
  },
  {
    name: 'a longer array',
    schema: () =>
      v.object({
        list: v.pipe(
          v.array(v.string()),
          v.transform((list) => [...list, 'end']),
        ),
      }),
    input: () => ({ list: ['a'] }),
    expected: { list: ['a', 'end'] },
  },
  {
    name: 'a key that only a second read adds',
    schema: () =>
      v.pipe(
        v.any(),
        v.transform((data: { seen?: true }) => (data.seen ? { ...data, again: true } : { seen: true })),
      ),
    input: () => ({}),
    expected: { seen: true },
  },
  {
    name: 'a Date subclass',
    schema: () =>
      v.pipe(
        v.any(),
        v.transform((input: unknown) => new Zoned(text(input))),
      ),
    input: () => 'Berlin',
    expected: 'Berlin',
    read: (data: Zoned) => data.zone,
  },
  {
    name: 'an array subclass',
    schema: () =>
      v.pipe(
        v.any(),
        v.transform((input: unknown) => Measured.of_(text(input))),
      ),
    input: () => 'kg',
    expected: 'kg',
    read: (data: Measured) => data.unit,
  },
  {
    name: 'a symbol key',
    schema: () =>
      v.pipe(
        v.any(),
        v.transform((input: unknown) => ({ [zone]: text(input) })),
      ),
    input: () => 'Berlin',
    expected: 'Berlin',
    read: (data: { [zone]: string }) => data[zone],
  },
  {
    name: 'a property on a Date',
    schema: () =>
      v.pipe(
        v.any(),
        v.transform((input: unknown) => Object.assign(new Date(0), { zone: text(input) })),
      ),
    input: () => 'Berlin',
    expected: 'Berlin',
    read: (data: { zone: string }) => data.zone,
  },
  {
    name: 'a property on an array',
    schema: () =>
      v.pipe(
        v.any(),
        v.transform((input: unknown) => Object.assign([1], { unit: text(input) })),
      ),
    input: () => 'kg',
    expected: 'kg',
    read: (data: { unit: string }) => data.unit,
  },
  {
    name: 'a non-enumerable property',
    schema: () =>
      v.pipe(
        v.any(),
        v.transform((input: unknown) => Object.defineProperty({}, 'zone', { value: text(input) })),
      ),
    input: () => 'Berlin',
    expected: 'Berlin',
    read: (data: { zone: string }) => data.zone,
  },
  {
    name: 'a time zone only a second read changes',
    // The second read gets the string form, with the zone in brackets, and makes the same instant in UTC.
    schema: () =>
      v.pipe(
        v.string(),
        v.transform((at) => new Temporal.ZonedDateTime(0n, at.includes('[') ? 'UTC' : at)),
      ),
    input: () => 'Europe/Berlin',
    expected: 'Europe/Berlin',
    read: (data: Temporal.ZonedDateTime) => data.timeZoneId,
  },
  {
    // Its text is the same as that of 90 seconds.
    name: 'a Temporal.Duration in units its text does not keep',
    schema: () =>
      v.pipe(
        v.union([v.number(), v.string()]),
        v.transform((time) => Temporal.Duration.from(typeof time === 'number' ? { milliseconds: time } : time)),
      ),
    input: () => 90_000,
    expected: 90_000,
    read: (data: Temporal.Duration) => data.milliseconds,
  },
];

describe('data a static schema changes', () => {
  it.each(changing)('sendNow hands the channels what the schema made, once: $name', async (one) => {
    const { Probe, seen } = probe(one.schema());
    const application = await app('sqlite', { notifications: [Probe] });

    await application.container.make(Notifications).sendNow(ada, Probe, one.input() as never);

    expect(seen.map(one.read ?? ((data) => data))).toStrictEqual([one.expected, one.expected]);
  });

  it.each(changing)('a worker hands the channels the same value as sendNow: $name', async (one) => {
    const { Probe, seen } = probe(one.schema());
    const application = await app('sqlite', { notifications: [Probe] });

    await application.container.make(Notifications).send(ada, Probe, one.input() as never);

    expect(await application.queue!.work()).toMatchObject({ failed: 0, released: 0 });
    expect(seen.map(one.read ?? ((data) => data))).toStrictEqual([one.expected, one.expected]);
  });

  it.each(changing)('the fake records and delivers the same value as sendNow: $name', async (one) => {
    const { Probe, seen } = probe(one.schema());
    const application = await app('sqlite', { notifications: [Probe] });
    const fake = new NotificationFake(application.container);
    const read = one.read ?? ((data: unknown) => data);

    await fake.send(ada, Probe, one.input());

    expect(read(fake.sent(Probe)[0]!.data)).toStrictEqual(one.expected);
    expect((await fake.deliver()).map((entry) => entry.outcome)).toEqual(['delivered']);
    expect(seen.map(read)).toStrictEqual([one.expected, one.expected]);
  });

  it.each([
    { name: 'a prefix', schema: prefixed, input: { code: ' 7 ' }, expected: { code: 'INV-7' } },
    { name: 'a Date', schema: dated, input: { day: '2026-10-07' }, expected: { day: new Date('2026-10-07') } },
  ])('a worker of the release before reads a payload of this one: $name', async (one) => {
    const { Probe } = probe(one.schema());
    const application = await app('sqlite', { notifications: [Probe] });

    await application.container.make(Notifications).send(ada, Probe, one.input as never);
    const payload = JSON.parse(JSON.stringify(application.queue!.dispatched(SendQueuedNotification)[0]!.payload));

    // How that release reads a job: its payload schema, then `static schema` once over `data`. This holds for schemas that leave
    // their input alone: that release applies a change made in place twice.
    const job = v.parse(
      v.object({
        id: v.string(),
        notification: v.string(),
        recipient: v.object({ type: v.string(), id: v.union([v.string(), v.number()]) }),
        data: v.unknown(),
      }),
      payload,
    );
    const result = await one.schema()['~standard'].validate(job.data);

    expect(result).toMatchObject({ value: one.expected });
    expect(result.issues).toBeUndefined();
    expect(Object.keys(payload).sort()).toEqual(['data', 'id', 'notification', 'recipient']);
  });

  it('hands each recipient of sendNow one change of an input changed in place', async () => {
    const inPlace = changing.find((one) => one.name === 'a change of its input in place')!;
    const { Probe, seen } = probe(inPlace.schema());
    const application = await app('sqlite', { notifications: [Probe] });

    await application.container.make(Notifications).sendNow([ada, alan], Probe, inPlace.input() as never);

    expect(seen).toEqual(Array.from({ length: 4 }, () => ({ code: 'x-7' })));
  });

  it('reads the data for every recipient before the first delivery', async () => {
    let reads = 0;
    // The read at the send, the trial read, then one per recipient: the second recipient's fails.
    const { Probe, seen } = probe(
      v.pipe(
        v.object({ code: v.string() }),
        v.check(() => ++reads !== 4),
      ),
    );
    const application = await app('sqlite', { notifications: [Probe] });

    await expect(application.container.make(Notifications).sendNow([ada, alan], Probe, { code: '7' } as never)).rejects.toThrow(
      NotificationDataError,
    );
    expect(reads).toBe(4);
    expect(seen).toEqual([]);
  });

  it("one recipient's channels cannot change the next one's data", async () => {
    const seen: unknown[] = [];

    class Tagged {
      static readonly notification = 'shop.tagged';
      static readonly schema = v.object({ tags: v.array(v.string()) });
      static readonly database = v.object({});

      via(_member: unknown, data: { tags: string[] }) {
        data.tags.push('via');

        return ['database'] as const;
      }

      toDatabase(data: { tags: string[] }) {
        seen.push([...data.tags]);

        return {};
      }
    }
    const application = await app('sqlite', { notifications: [Tagged as never] });
    const once = ['a', 'via'];

    await application.container.make(Notifications).sendNow([ada, alan], Tagged as never, { tags: ['a'] } as never);

    expect(seen).toEqual([once, once]);
    seen.length = 0;
    const fake = new NotificationFake(application.container);

    await fake.send([ada, alan], Tagged, { tags: ['a'] });
    await fake.deliver();

    expect(seen).toEqual([once, once]);
  });
});

describe('what the queue keeps of a notification', () => {
  it('stores a default the schema made when it was sent', async () => {
    let made = 0;
    const { Probe, seen } = probe(v.object({ at: v.optional(v.string(), () => `time-${++made}`) }));
    const application = await app('sqlite', { notifications: [Probe] });

    await application.container.make(Notifications).send([ada, alan], Probe, {} as never, { delay: { minutes: 5 } });

    const stored = application.queue!.dispatched(SendQueuedNotification).map((job) => job.payload.data);

    expect(stored).toEqual([{ at: 'time-1' }, { at: 'time-1' }]);
    application.clock.travel({ minutes: 6 });
    expect(await application.queue!.work()).toMatchObject({ processed: 2, failed: 0, released: 0 });
    expect(seen).toEqual(Array.from({ length: 4 }, () => ({ at: 'time-1' })));
  });

  it('does not store a field the schema leaves out', async () => {
    const { Probe } = probe(v.object({ code: v.string() }));
    const application = await app('sqlite', { notifications: [Probe] });
    const record = { code: '7', secret: 'hash' };

    await application.container.make(Notifications).send(ada, Probe, record as never);

    expect(application.queue!.dispatched(SendQueuedNotification)[0]!.payload.data).toStrictEqual({ code: '7' });
  });

  it('takes an object with accessors, as the schema does', async () => {
    class Ticket {
      get code(): string {
        return 'T-1';
      }
    }
    const { Probe, seen } = probe(v.object({ code: v.string() }));
    const application = await app('sqlite', { notifications: [Probe] });

    await application.container.make(Notifications).send(ada, Probe, new Ticket() as never);

    expect(await application.queue!.work()).toMatchObject({ failed: 0, released: 0 });
    expect(seen).toEqual([{ code: 'T-1' }, { code: 'T-1' }]);
  });

  it('keeps a field the schema leaves out where it keeps the data as sent', async () => {
    const { Probe } = probe(prefixed());
    const application = await app('sqlite', { notifications: [Probe] });
    const record = { code: ' 7 ', secret: 'hash' };

    await application.container.make(Notifications).send(ada, Probe, record as never);

    expect(application.queue!.dispatched(SendQueuedNotification)[0]!.payload.data).toStrictEqual(record);
  });

  it('makes a default of a schema that changes its data at each delivery', async () => {
    let made = 0;
    const { Probe, seen } = probe(v.object({ ...prefixed().entries, at: v.optional(v.string(), () => `time-${++made}`) }));
    const application = await app('sqlite', { notifications: [Probe] });

    await application.container.make(Notifications).send([ada, alan], Probe, { code: '7' } as never);
    await application.queue!.work();

    const times = seen.map((data) => (data as { at: string }).at);

    expect(times).toHaveLength(4);
    expect(new Set(times).size).toBe(2);
    expect(times).not.toContain('time-1');
  });

  it.each([
    {
      name: 'Infinity',
      schema: () => v.object({ limit: v.nullable(v.number()) }),
      data: () => ({ limit: Number.POSITIVE_INFINITY }),
      stored: { limit: null },
    },
    {
      name: 'a value with toJSON()',
      schema: () => v.any(),
      data: () => ({ toJSON: () => ({ code: '7' }) }),
      stored: { code: '7' },
    },
  ])('keeps the JSON of the checked data where the data is not plain JSON: $name', async (one) => {
    const { Probe, seen } = probe(one.schema());
    const application = await app('sqlite', { notifications: [Probe] });

    await application.container.make(Notifications).send(ada, Probe, one.data() as never);

    expect(application.queue!.dispatched(SendQueuedNotification)[0]!.payload.data).toStrictEqual(one.stored);
    expect(await application.queue!.work()).toMatchObject({ failed: 0, released: 0 });
    expect(seen).toStrictEqual([one.stored, one.stored]);
  });

  it('shows no text of what toJSON() threw when the data cannot be stored', async () => {
    const { Probe, seen } = probe(prefixed());
    const application = await app('sqlite', { notifications: [Probe] });
    const data = {
      code: '7',
      extra: {
        toJSON() {
          // A name is assignable, so it can carry data as well as a text.
          throw Object.assign(new Error('secret-41'), { name: 'secret41' });
        },
      },
    };
    const error: unknown = await application.container
      .make(Notifications)
      .send(ada, Probe, data as never)
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(NotificationDataError);
    expect((error as Error).message).toContain('cannot be stored as JSON (Error).');
    expect(inspect(error)).not.toContain('secret-41');
    expect(inspect(error)).not.toContain('secret41');
    expect(seen).toEqual([]);
  });

  it('carries data that is not JSON where the schema leaves that out, else says why it cannot', async () => {
    const data = () => ({ code: '7', extra: 1n });
    const plain = probe(v.object({ code: v.string() }));
    let application = await app('sqlite', { notifications: [plain.Probe] });

    await application.container.make(Notifications).sendNow(ada, plain.Probe, data() as never);

    expect(plain.seen).toEqual([{ code: '7' }, { code: '7' }]);
    await application.close();
    const changed = probe(prefixed());

    application = await app('sqlite', { notifications: [changed.Probe] });

    await expect(application.container.make(Notifications).send(ada, changed.Probe, data() as never)).rejects.toThrow(
      'cannot be stored as JSON',
    );
    application.queue!.assertNothingDispatched();
  });

  it.each([
    {
      name: 'a Temporal.PlainDate',
      made: () =>
        v.pipe(
          v.string(),
          v.transform((day) => Temporal.PlainDate.from(day)),
        ),
      sent: '2026-10-07',
    },
    {
      name: 'a URL',
      made: () =>
        v.pipe(
          v.string(),
          v.transform((href) => new URL(href)),
        ),
      sent: 'https://example.com/a',
    },
  ])('keeps the checked data of a schema that makes $name', async (one) => {
    let defaults = 0;
    const { Probe, seen } = probe(v.object({ value: one.made(), at: v.optional(v.string(), () => `time-${++defaults}`) }));
    const application = await app('sqlite', { notifications: [Probe] });

    await application.container.make(Notifications).send([ada, alan], Probe, { value: one.sent, secret: 'hash' } as never);

    const stored = application.queue!.dispatched(SendQueuedNotification).map((job) => job.payload.data);

    expect(stored).toStrictEqual([
      { value: one.sent, at: 'time-1' },
      { value: one.sent, at: 'time-1' },
    ]);
    expect(await application.queue!.work()).toMatchObject({ failed: 0, released: 0 });
    expect(seen.map((data) => (data as { at: string }).at)).toEqual(Array.from({ length: 4 }, () => 'time-1'));
  });

  it('refuses a member that is only there as undefined, which JSON drops', async () => {
    const { Probe } = probe(v.object({ ...prefixed().entries, note: v.undefined() }));
    const application = await app('sqlite', { notifications: [Probe] });

    await expect(
      application.container.make(Notifications).send(ada, Probe, { code: '7', note: undefined } as never),
    ).rejects.toThrow('(fields: note)');
    application.queue!.assertNothingDispatched();
  });

  it('delivers data that is not plain JSON where the read-back holds a class instance with the same JSON', async () => {
    class Price {
      readonly #amount: string;

      constructor(amount: string) {
        this.#amount = amount;
      }

      get amount(): string {
        return this.#amount;
      }

      toJSON(): string {
        return this.#amount;
      }
    }
    const { Probe, seen } = probe(
      v.object({
        price: v.pipe(
          v.string(),
          v.transform((amount) => new Price(amount)),
        ),
      }),
      (data: { price: Price }) => data.price.amount,
    );
    const application = await app('sqlite', { notifications: [Probe] });

    await application.container.make(Notifications).send(ada, Probe, { price: '7', created: new Date() } as never);

    expect(application.queue!.dispatched(SendQueuedNotification)[0]!.payload.data).toStrictEqual({ price: '7' });
    expect(await application.queue!.work()).toMatchObject({ failed: 0, released: 0 });
    expect(seen).toEqual(['7', '7']);
  });

  /** A logger that keeps what it is given, as text. */
  function lined(): { lines: string[]; logger: Logger } {
    const lines: string[] = [];
    const push = (message: string, context?: unknown) => void lines.push(`${message} ${JSON.stringify(context ?? {})}`);
    const logger: Logger = { debug() {}, info() {}, warn: push, error: push, child: () => logger };

    return { lines, logger };
  }

  /** Queues a payload as written here: what a job of the release before holds. */
  async function dispatchBefore(application: TestApp, data: unknown): Promise<void> {
    await application.container
      .make(Queue)
      .dispatch(
        SendQueuedNotification as never,
        { id: crypto.randomUUID(), notification: 'shop.probe', recipient: ada, data } as never,
      );
  }

  it.each([
    { name: 'a plain schema', schema: v.object({ code: v.string() }), data: { code: '7' }, expected: { code: '7' } },
    {
      name: 'a timestamp made a Date',
      schema: v.object({
        at: v.pipe(
          v.string(),
          v.isoTimestamp(),
          v.transform((at) => new Date(at)),
        ),
      }),
      data: { at: '2026-10-07T00:00:00.000Z' },
      expected: { at: new Date('2026-10-07T00:00:00.000Z') },
    },
  ])('delivers a payload of the release before whose schema reads its output back: $name', async (one) => {
    const { Probe, seen } = probe(one.schema);
    const application = await app('sqlite', { notifications: [Probe] });

    await dispatchBefore(application, one.data);

    expect(await application.queue!.work()).toMatchObject({ failed: 0, released: 0 });
    expect(seen).toStrictEqual([one.expected, one.expected]);
  });

  it('holds a payload of the release before whose schema rejects its output, and names no value', async () => {
    const { lines, logger } = lined();
    const { Probe, seen } = probe(dated());
    const application = await app('sqlite', { notifications: [Probe], logger });

    await dispatchBefore(application, { day: '2026-10-07T00:00:00.000Z' });

    expect(await application.queue!.work()).toMatchObject({ failed: 0, released: 1 });
    expect(seen).toEqual([]);
    expect(lines.join('\n')).toContain('fields: day');
    expect(lines.join('\n')).not.toContain('2026-10-07');
  });

  it('reads a payload of the release before as that release did where the schema changes it again', async () => {
    const { Probe, seen } = probe(prefixed());
    const application = await app('sqlite', { notifications: [Probe] });

    // The stored value cannot be told from an input, so it is read as one.
    await dispatchBefore(application, { code: 'INV-7' });

    expect(await application.queue!.work()).toMatchObject({ failed: 0, released: 0 });
    expect(seen).toEqual([{ code: 'INV-INV-7' }, { code: 'INV-INV-7' }]);
  });

  it('holds a job whose schema throws on its data, and shows no value of it', async () => {
    const { lines, logger } = lined();
    const { Probe, seen } = probe(
      v.object({
        total: v.pipe(
          v.string(),
          v.transform((total) => BigInt(total)),
        ),
      }),
    );
    const application = await app('sqlite', { notifications: [Probe], logger });

    await dispatchBefore(application, { total: 'secret-41' });

    expect(await application.queue!.work()).toMatchObject({ failed: 0, released: 1 });
    application.clock.travel({ hours: 7 });
    expect(await application.queue!.work()).toMatchObject({ failed: 1 });
    const [failed] = await application.queue!.failed();

    expect(failed!.exception).toContain('The static schema of shop.probe threw on the data (SyntaxError).');
    expect(failed!.exception).not.toContain('secret-41');
    expect(lines.join('\n')).toContain('threw on the data');
    expect(lines.join('\n')).not.toContain('secret-41');
    expect(seen).toEqual([]);
  });

  it('retries a job whose schema throws only when it is delivered, and shows no value of it', async () => {
    const { lines, logger } = lined();
    let reads = 0;
    // Each attempt reads twice: the check before the job runs passes, the delivery's read throws.
    const { Probe, seen } = probe(
      v.pipe(
        v.any(),
        v.transform((data: { code: string }) => {
          if (++reads % 2 === 0) throw new TypeError(`cannot read ${data.code}`);

          return data;
        }),
      ),
    );
    const application = await app('sqlite', { notifications: [Probe], logger });

    await dispatchBefore(application, { code: 'secret-41' });
    for (let attempt = 0; attempt < 3; attempt++) {
      await application.queue!.work();
      application.clock.travel({ minutes: 10 });
    }

    const [failed] = await application.queue!.failed();

    expect(reads).toBe(6);
    expect(failed!.exception).toContain('The static schema of shop.probe threw on the data (TypeError).');
    expect(failed!.exception).not.toContain('secret-41');
    expect(lines.join('\n')).not.toContain('secret-41');
    expect(seen).toEqual([]);
  });

  it.each([
    {
      name: 'an error whose name is no identifier',
      thrown: () => Object.assign(new Error('x'), { name: 'secret-41 !' }),
      secret: 'secret-41',
      named: '(Error)',
    },
    {
      name: 'an error whose name is an identifier',
      thrown: () => Object.assign(new Error('x'), { name: 'secret41' }),
      secret: 'secret41',
      named: '(Error)',
    },
    { name: 'a string', thrown: () => 'secret-41', secret: 'secret-41', named: '(an error)' },
  ])('names no text of its own where the schema throws $name', async (one) => {
    const { lines, logger } = lined();
    const { Probe } = probe(
      v.pipe(
        v.any(),
        v.transform(() => {
          throw one.thrown();
        }),
      ),
    );
    const application = await app('sqlite', { notifications: [Probe], logger });

    await dispatchBefore(application, {});

    expect(await application.queue!.work()).toMatchObject({ failed: 0, released: 1 });
    application.clock.travel({ hours: 7 });
    expect(await application.queue!.work()).toMatchObject({ failed: 1 });
    const [failed] = await application.queue!.failed();

    expect(failed!.exception).toContain(`threw on the data ${one.named}.`);
    expect(failed!.exception).not.toContain(one.secret);
    expect(lines.join('\n')).toContain(`threw on the data ${one.named}.`);
    expect(lines.join('\n')).not.toContain(one.secret);
  });

  const urls = () =>
    v.pipe(
      v.string(),
      v.transform((href) => new URL(href)),
    );

  /** The raw error keeps the value in a property of its own, so its absence says something. */
  function expectUrlErrorCarries(value: string): void {
    let raw: unknown;

    try {
      new URL(value);
    } catch (error) {
      raw = error;
    }

    expect(inspect(raw)).toContain(value);
  }

  it.each(['send', 'sendNow', 'NotificationFake.send'] as const)(
    'shows no text of a schema that throws on the data as it is sent: %s',
    async (how) => {
      expectUrlErrorCarries('secret-41');
      const { Probe, seen } = probe(urls());
      const application = await app('sqlite', { notifications: [Probe] });
      const notifications = application.container.make(Notifications);
      const fake = new NotificationFake(application.container);
      const send = {
        send: () => notifications.send(ada, Probe, 'secret-41' as never),
        sendNow: () => notifications.sendNow(ada, Probe, 'secret-41' as never),
        'NotificationFake.send': () => fake.send(ada, Probe, 'secret-41'),
      }[how];

      const error = await send().then(
        () => undefined,
        (thrown: unknown) => thrown,
      );

      expect(error).toBeInstanceOf(NotificationDataError);
      expect((error as Error).message).toContain('(the schema threw: TypeError)');
      expect((error as Error).cause).toBeUndefined();
      expect(inspect(error, { showHidden: true })).not.toContain('secret-41');
      application.queue!.assertNothingDispatched();
      fake.assertNothingSent();
      expect(seen).toEqual([]);
    },
  );

  it('keeps the text of a throwing schema out of the failed job that sends the notification', async () => {
    expectUrlErrorCarries('secret-41');
    const { lines, logger } = lined();
    const { Probe, seen } = probe(urls());
    const application = await app('sqlite', { notifications: [Probe], logger });

    class SendsProbe {
      static readonly job = 'shop.sends-probe';
      static readonly schema = v.object({});
      static readonly tries = 1;

      async handle(): Promise<void> {
        await application.container.make(Notifications).send(ada, Probe, 'secret-41' as never);
      }
    }
    application.container.make(JobRegistry).add([SendsProbe], 'test');
    await application.container.make(Queue).dispatch(SendsProbe, {});

    expect(await application.queue!.work()).toMatchObject({ failed: 1 });
    const [failed] = await application.queue!.failed();

    expect(failed!.exception).toContain('(the schema threw: TypeError)');
    expect(failed!.exception).not.toContain('secret-41');
    expect(lines.join('\n')).toContain('(the schema threw: TypeError)');
    expect(lines.join('\n')).not.toContain('secret-41');
    expect(seen).toEqual([]);
  });

  const quoting = (): never => {
    throw new Error('secret-41');
  };

  /** Answers of a schema whose text shows only when they are read. */
  const unreadable = [
    {
      what: 'a getter on issues that throws',
      answer: () => ({
        get issues(): never {
          return quoting();
        },
      }),
    },
    {
      what: 'a getter on the path of an issue that throws',
      answer: () => ({
        issues: [
          {
            message: 'x',
            get path(): never {
              return quoting();
            },
          },
        ],
      }),
    },
    {
      what: 'a path key whose toString() throws',
      answer: () => ({ issues: [{ message: 'x', path: [{ key: { toString: quoting } }] }] }),
    },
    // What an async transform in a pipe that is not async gives.
    { what: 'a value that is a promise that rejects', answer: () => ({ value: Promise.reject(new Error('secret-41')) }) },
    {
      what: 'a value with a then getter that throws',
      answer: () => ({
        value: {
          // oxlint-disable-next-line unicorn/no-thenable -- the throwing `then` getter is what the test is about
          get then(): never {
            return quoting();
          },
        },
      }),
    },
  ];

  /** Collects what rejects with nobody listening while `run` runs: it would end a worker. */
  async function unhandledIn(run: () => Promise<void>): Promise<unknown[]> {
    const rejections: unknown[] = [];
    const listener = (reason: unknown) => void rejections.push(reason);

    process.on('unhandledRejection', listener);
    try {
      await run();
      // The event fires after the microtasks of a turn: one macrotask later is enough.
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', listener);
    }

    return rejections;
  }

  const answering = (validate: (value: unknown) => unknown) =>
    ({ '~standard': { version: 1, vendor: 'test', validate } }) as never as StandardSchemaV1;

  it.each(unreadable)('shows no text of a schema answer with $what when it is sent', async (one) => {
    const { Probe, seen } = probe(answering(() => one.answer()));
    const application = await app('sqlite', { notifications: [Probe] });
    const notifications = application.container.make(Notifications);
    const rejections = await unhandledIn(async () => {
      for (const send of [
        () => notifications.send(ada, Probe, {} as never),
        () => notifications.sendNow(ada, Probe, {} as never),
      ]) {
        const error = await send().then(
          () => undefined,
          (thrown: unknown) => thrown,
        );

        expect(error).toBeInstanceOf(NotificationDataError);
        expect((error as Error).message).toContain('(the schema threw: Error)');
        expect(inspect(error, { showHidden: true })).not.toContain('secret-41');
      }
    });

    expect(rejections).toEqual([]);
    application.queue!.assertNothingDispatched();
    expect(seen).toEqual([]);
  });

  it.each(unreadable)('shows no text of a schema answer with $what when it is delivered', async (one) => {
    const { lines, logger } = lined();
    let reads = 0;
    // The check before the job runs passes; the delivery's read gets the answer.
    const { Probe, seen } = probe(answering((value) => (++reads % 2 === 0 ? one.answer() : { value })));
    const application = await app('sqlite', { notifications: [Probe], logger });

    await dispatchBefore(application, {});
    const rejections = await unhandledIn(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        await application.queue!.work();
        application.clock.travel({ minutes: 10 });
      }
    });

    expect(rejections).toEqual([]);
    const [failed] = await application.queue!.failed();

    expect(failed!.exception).toContain('The static schema of shop.probe threw on the data (Error).');
    expect(failed!.exception).not.toContain('secret-41');
    expect(lines.join('\n')).not.toContain('secret-41');
    expect(seen).toEqual([]);
  });

  it.each(unreadable.slice(3))('holds a notification whose schema answers with $what', async (one) => {
    const { lines, logger } = lined();
    const { Probe, seen } = probe(answering(() => one.answer()));
    const application = await app('sqlite', { notifications: [Probe], logger });

    await dispatchBefore(application, {});
    const rejections = await unhandledIn(async () => {
      expect(await application.queue!.work()).toMatchObject({ failed: 0, released: 1 });
    });

    expect(rejections).toEqual([]);
    expect(lines.join('\n')).toContain('The static schema of shop.probe threw on the data (Error).');
    expect(lines.join('\n')).not.toContain('secret-41');
    expect(seen).toEqual([]);
  });

  it('delivers what an async transform in a pipe that is not async gives', async () => {
    const { Probe, seen } = probe(
      v.pipe(
        v.object({ code: v.string() }),
        v.transform(async (data) => ({ code: `INV-${data.code}` })),
      ),
    );
    const application = await app('sqlite', { notifications: [Probe] });

    await application.container.make(Notifications).send(ada, Probe, { code: '7' } as never);

    expect(await application.queue!.work()).toMatchObject({ failed: 0, released: 0 });
    expect(seen).toStrictEqual([{ code: 'INV-7' }, { code: 'INV-7' }]);
  });

  it.each([
    { name: 'a required field', schema: prefixed },
    { name: 'an optional field', schema: () => v.object({ code: v.optional(prefixed().entries.code) }) },
  ])('refuses data that is not plain JSON where the schema changes it: $name', async (one) => {
    class Ticket {
      get code(): string {
        return 'secret-value-41';
      }
    }
    const { Probe, seen } = probe(one.schema());
    const application = await app('sqlite', { notifications: [Probe] });
    const notifications = application.container.make(Notifications);
    const fake = new NotificationFake(application.container);
    const sends = [
      () => notifications.send(ada, Probe, new Ticket() as never),
      () => notifications.sendNow(ada, Probe, new Ticket() as never),
      () => fake.send(ada, Probe, new Ticket()),
    ];

    for (const send of sends) {
      const error = await send().then(
        () => undefined,
        (thrown: unknown) => thrown,
      );

      expect(error).toBeInstanceOf(NotificationDataError);
      expect((error as Error).message).toContain(
        'cannot be sent: the data is not plain JSON, and its static schema does not read it back the same from JSON.',
      );
      expect((error as Error).message).not.toContain('secret-value-41');
    }

    application.queue!.assertNothingDispatched();
    fake.assertNothingSent();
    expect(seen).toEqual([]);
  });
});
