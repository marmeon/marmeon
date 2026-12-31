import { createHash, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { Logger, type StandardSchemaV1 } from '@marmeon/core';
import { sql } from '@marmeon/database';
import * as v from 'valibot';
import { afterEach, describe, expect, it } from 'vitest';
import { notificationApp, type TestApp } from './__fixtures__/app.ts';
import { NotificationFake } from './fake.ts';
import { Inbox, notificationData } from './inbox.ts';
import type { NotificationClass } from './notification.ts';
import { Notifications } from './notifications.ts';
import { NotificationDataError } from './validate.ts';

const ada = { type: 'member', id: 1 } as const;

const open: TestApp[] = [];

afterEach(async () => {
  for (const application of open.splice(0)) await application.close();
});

/** A logger that keeps each warning and error as one line. */
function lined(): { logger: Logger; warned: string[]; lines: string[] } {
  const warned: string[] = [];
  const lines: string[] = [];
  const logger: Logger = {
    debug() {},
    info: (message, context) => void lines.push(`${message} ${JSON.stringify(context ?? {})}`),
    warn: (message, context) => {
      const line = `${message} ${JSON.stringify(context ?? {})}`;

      warned.push(line);
      lines.push(line);
    },
    error: (message, context) => void lines.push(`${message} ${JSON.stringify(context ?? {})}`),
    child: () => logger,
  };

  return { logger, warned, lines };
}

async function app(notifications: readonly NotificationClass[], logger: Logger): Promise<TestApp> {
  const application = await notificationApp('sqlite', { notifications, logger });

  open.push(application);

  return application;
}

/** A notification whose `toDatabase()` returns what `row()` makes, checked by `database`. */
function kind(type: string, database: StandardSchemaV1, row: () => unknown): NotificationClass {
  class Probe {
    static readonly notification = type;
    static readonly schema = v.object({});
    static readonly database = database;

    via() {
      return ['database'] as const;
    }

    toDatabase() {
      return row();
    }
  }

  return Probe as never;
}

async function sendNow(application: TestApp, notification: NotificationClass): Promise<void> {
  await application.container.make(Notifications).sendNow(ada, notification as never, {} as never);
}

/** The recipient's rows, oldest first. */
async function stored(application: TestApp) {
  return (await application.container.make(Inbox).latest(ada)).reverse();
}

const read = (row: Awaited<ReturnType<typeof stored>>[number], notification: NotificationClass): unknown =>
  notificationData(structuredClone(row), notification as never);

const transformed = <T>(change: (input: string) => T) => v.pipe(v.string(), v.transform(change));
const prefixed = () => v.object({ code: transformed((code) => `INV-${code}`) });
const numbered = () => v.object({ total: transformed(Number) });
const hashed = (secret: string) => createHash('sha256').update(secret).digest('hex');

const secret = 'secret-value-31';

describe('a static database that does not read its own output back', () => {
  const changes = 'it changes what the row keeps, so notificationData() returns other data than the row';
  const rejects = (field: string) => `it rejects what the row keeps (fields: ${field}), so notificationData() returns undefined`;

  it.each([
    {
      name: 'a prefix',
      database: prefixed,
      row: () => ({ code: '90417' }),
      data: { code: 'INV-90417' },
      reads: { code: 'INV-INV-90417' },
      reason: changes,
      values: ['90417'],
    },
    {
      name: 'a number from a string',
      database: numbered,
      row: () => ({ total: '90417' }),
      data: { total: 90417 },
      reads: undefined,
      reason: rejects('total'),
      values: ['90417'],
    },
    {
      name: 'a Date behind isoDate',
      database: () =>
        v.object({
          day: v.pipe(
            v.string(),
            v.isoDate(),
            v.transform((day) => new Date(day)),
          ),
        }),
      row: () => ({ day: '2026-10-07' }),
      data: { day: '2026-10-07T00:00:00.000Z' },
      reads: undefined,
      reason: rejects('day'),
      values: ['2026-10-07'],
    },
    {
      name: 'a hash of a secret',
      database: () => v.object({ token: transformed(hashed) }),
      row: () => ({ token: secret }),
      data: { token: hashed(secret) },
      reads: { token: hashed(hashed(secret)) },
      reason: changes,
      values: [secret, hashed(secret)],
    },
    {
      name: 'a schema that throws on its own output',
      database: () =>
        v.pipe(
          v.any(),
          v.transform((data: { code: string; sealed?: boolean }) => {
            if (data.sealed) throw new RangeError(`already sealed: ${data.code}`);

            return { code: data.code, sealed: true };
          }),
        ),
      row: () => ({ code: secret }),
      data: { code: secret, sealed: true },
      reads: RangeError,
      reason: 'it throws on what the row keeps (RangeError), so notificationData() throws',
      values: [secret],
    },
    {
      name: 'a change of its input in place',
      database: () =>
        v.pipe(
          v.any(),
          v.transform((data: { code: string }) => {
            data.code = `x-${data.code}`;

            return data;
          }),
        ),
      row: () => ({ code: '90417' }),
      data: { code: 'x-90417' },
      reads: { code: 'x-x-90417' },
      reason: changes,
      values: ['90417'],
    },
  ])('warns once and stores the output where static database does not read it back: $name', async (one) => {
    const { logger, warned, lines } = lined();
    const Changing = kind('shop.changing', one.database(), one.row);
    const application = await app([Changing], logger);

    await sendNow(application, Changing);
    await sendNow(application, Changing);
    const rows = await stored(application);

    expect(rows.map((row) => row.data)).toEqual([one.data, one.data]);
    if (one.reads === RangeError) expect(() => read(rows[0]!, Changing)).toThrow(RangeError);
    else expect(read(rows[0]!, Changing)).toEqual(one.reads);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(
      `Probe (shop.changing): static database does not read its own output back unchanged: ${one.reason}. Change the data in toDatabase() and let static database only check it (docs/notifications.md#the-database-channel).`,
    );
    for (const value of one.values) expect(lines.join('\n')).not.toContain(value);
    if (one.name === 'a hash of a secret') expect(JSON.stringify(rows)).not.toContain(secret);
  });

  it.each([
    {
      way: 'send() and a worker',
      deliver: async (application: TestApp, notification: NotificationClass) => {
        await application.container.make(Notifications).send(ada, notification as never, {} as never);
        expect(await application.queue!.work()).toMatchObject({ processed: 1, failed: 0, released: 0 });
      },
    },
    { way: 'sendNow()', deliver: sendNow },
    {
      way: 'NotificationFake.deliver()',
      deliver: async (application: TestApp, notification: NotificationClass) => {
        const fake = new NotificationFake(application.container);

        await fake.send(ada, notification as never, {} as never);
        expect((await fake.deliver()).map((entry) => entry.outcome)).toEqual(['delivered']);
      },
    },
  ])('warns on every way to a delivery: $way', async ({ deliver }) => {
    const { logger, warned } = lined();
    const Changing = kind('shop.changing', prefixed(), () => ({ code: '7' }));
    const application = await app([Changing], logger);

    await deliver(application, Changing);

    expect((await stored(application)).map((row) => row.data)).toEqual([{ code: 'INV-7' }]);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('Probe (shop.changing)');
  });

  it('warns for each notification class, and in each app again', async () => {
    const First = kind('shop.first', prefixed(), () => ({ code: '7' }));
    const Second = kind('shop.second', numbered(), () => ({ total: '7' }));
    const one = lined();
    const application = await app([First, Second], one.logger);

    for (const notification of [First, Second, First, Second]) await sendNow(application, notification);

    expect(one.warned).toHaveLength(2);
    expect(one.warned[0]).toContain('(shop.first)');
    expect(one.warned[1]).toContain('(shop.second)');

    const two = lined();

    await sendNow(await app([First], two.logger), First);

    expect(two.warned).toHaveLength(1);
  });

  it('reads rows from before, too, once toDatabase() makes the change', async () => {
    const Prefixed = kind('shop.code', prefixed(), () => ({ code: '7' }));
    const Numbered = kind('shop.total', numbered(), () => ({ total: '7' }));
    const before = await app([Prefixed, Numbered], lined().logger);

    await sendNow(before, Prefixed);
    await sendNow(before, Numbered);
    const rows = await stored(before);
    const code = rows.find((row) => row.type === 'shop.code');
    const total = rows.find((row) => row.type === 'shop.total');
    const Code = kind('shop.code', v.object({ code: v.string() }), () => ({ code: 'INV-7' }));
    const Total = kind('shop.total', v.object({ total: v.number() }), () => ({ total: 7 }));

    expect(read(code!, Code)).toEqual({ code: 'INV-7' });
    expect(read(total!, Total)).toEqual({ total: 7 });

    const { logger, warned } = lined();
    const after = await app([Code], logger);

    await sendNow(after, Code);
    const [row] = await stored(after);

    expect(row!.data).toEqual(code!.data);
    expect(read(row!, Code)).toEqual({ code: 'INV-7' });
    expect(warned).toEqual([]);
  });
});

/** A code the schema wraps: the same JSON as the plain object, but another class. */
class Code {
  readonly code: string;

  constructor(code: string) {
    this.code = code;
  }
}

describe('a static database that reads its own output back', () => {
  const at = '2026-10-07T00:00:00.000Z';

  it.each([
    {
      name: 'only checks',
      database: v.object({ code: v.pipe(v.string(), v.minLength(1)) }),
      row: { code: '7' },
      expected: () => ({ code: '7' }),
    },
    {
      name: 'a trim',
      database: v.object({ code: v.pipe(v.string(), v.trim()) }),
      row: { code: ' 7 ' },
      expected: () => ({ code: '7' }),
    },
    {
      name: 'a random default',
      database: v.object({ id: v.optional(v.string(), () => randomUUID()) }),
      row: {},
      expected: (data: unknown) => data,
    },
    {
      name: 'a Date from an ISO string',
      database: v.object({
        at: v.pipe(
          v.string(),
          v.isoTimestamp(),
          v.transform((time) => new Date(time)),
        ),
      }),
      row: { at },
      expected: () => ({ at: new Date(at) }),
    },
    {
      name: 'a URL',
      database: v.object({ link: transformed((link) => new URL(link)) }),
      row: { link: 'https://example.com/orders' },
      expected: () => ({ link: new URL('https://example.com/orders') }),
    },
    {
      name: 'a class instance with the same JSON',
      database: v.pipe(
        v.object({ code: v.string() }),
        v.transform(({ code }) => new Code(code)),
      ),
      row: { code: '7' },
      expected: () => new Code('7'),
    },
    {
      name: 'an optional field that is undefined',
      database: v.object({ code: v.string(), note: v.optional(v.string()) }),
      row: { code: '7', note: undefined },
      expected: () => ({ code: '7' }),
    },
    {
      name: 'a field the schema leaves out',
      database: v.object({ code: v.string() }),
      row: { code: '7', secret },
      expected: () => ({ code: '7' }),
    },
  ])('does not warn where the read gives what was stored: $name', async (one) => {
    const { logger, warned } = lined();
    const Same = kind('shop.same', one.database, () => ({ ...one.row }));
    const application = await app([Same], logger);

    await sendNow(application, Same);
    const [row] = await stored(application);

    expect(read(row!, Same)).toStrictEqual(one.expected(row!.data));
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(warned).toEqual([]);
  });

  it('applies an asynchronous static database once and does not warn', async () => {
    let applied = 0;
    const database = v.pipeAsync(
      v.object({ code: v.string() }),
      v.checkAsync(async () => {
        applied++;

        return true;
      }),
    );
    const { logger, warned } = lined();
    const Late = kind('shop.late', database, () => ({ code: '7' }));
    const application = await app([Late], logger);

    await sendNow(application, Late);

    expect(applied).toBe(1);
    expect(warned).toEqual([]);
    const [row] = await stored(application);

    expect(() => read(row!, Late)).toThrow(TypeError);
  });
});

/** A schema that cannot be asked: `validate` throws, or rejects. */
const broken = (validate: (value: { code: string }) => never | Promise<never>): StandardSchemaV1 => ({
  '~standard': { version: 1, vendor: 'test', validate: validate as never },
});

describe('a static database that throws', () => {
  it.each([
    {
      name: 'a synchronous throw',
      database: broken((value) => {
        throw new TypeError(`cannot read ${value.code}`);
      }),
      thrown: 'TypeError',
    },
    {
      name: 'a rejected promise',
      database: broken((value) => Promise.reject(new RangeError(`cannot read ${value.code}`))),
      thrown: 'RangeError',
    },
    {
      name: 'a thrown string',
      database: broken((value) => {
        // oxlint-disable-next-line no-throw-literal -- a library may throw anything.
        throw `cannot read ${value.code}`;
      }),
      thrown: 'an error',
    },
  ])("names the error's class, not its text, where static database throws: $name", async ({ database, thrown }) => {
    const { logger, lines } = lined();
    const Broken = kind('shop.broken', database, () => ({ code: secret }));
    const application = await app([Broken], logger);
    const message = `Probe (shop.broken): static database threw on what toDatabase() returned (${thrown}).`;
    const error = await sendNow(application, Broken).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(NotificationDataError);
    expect((error as Error).message).toBe(message);
    expect((error as Error).cause).toBeUndefined();
    expect(inspect(error)).not.toContain(secret);
    expect(await stored(application)).toEqual([]);

    await application.container.make(Notifications).send(ada, Broken as never, {} as never);
    for (let round = 0; round < 4; round++) {
      await application.queue!.work();
      application.clock.travel({ minutes: 10 });
    }

    const failed = await application.queue!.failed();

    expect(failed).toHaveLength(1);
    expect(failed[0]!.exception).toContain('static database threw on what toDatabase() returned');
    expect(failed[0]!.exception).not.toContain(secret);
    expect(lines.join('\n')).not.toContain(secret);
    expect(await stored(application)).toEqual([]);
  });
});

/** A schema that answers its first read at once and hands each later one, of what that read gave, to `again`. */
const later = (again: () => unknown): StandardSchemaV1 => ({
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: ((value: { stored?: boolean }) => (value.stored ? again() : { value: { ...value, stored: true } })) as never,
  },
});

/** Runs `run`, then waits for what it left behind: the rejections nobody handled. */
async function unhandled(run: () => unknown): Promise<unknown[]> {
  const seen: unknown[] = [];
  const keep = (reason: unknown) => void seen.push(reason);

  process.on('unhandledRejection', keep);
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    process.off('unhandledRejection', keep);
  }

  return seen;
}

describe('the second read of a static database', () => {
  it('remembers a class only once it warned', async () => {
    const { logger, warned } = lined();
    let note: string | undefined;
    const database = v.object({ note: v.optional(transformed((text) => `INV-${text}`)) });
    const Sometimes = kind('shop.sometimes', database, () => (note === undefined ? {} : { note }));
    const application = await app([Sometimes], logger);

    await sendNow(application, Sometimes);
    expect(warned).toEqual([]);
    note = '7';
    await sendNow(application, Sometimes);

    expect(warned).toHaveLength(1);
  });

  it.each([
    { name: 'resolves', again: () => Promise.resolve({ value: {} }) },
    { name: 'rejects', again: () => Promise.reject(new Error(secret)) },
    { name: 'resolves as its value', again: () => ({ value: Promise.resolve({}) }) },
    { name: 'rejects as its value', again: () => ({ value: Promise.reject(new Error(secret)) }) },
  ])('warns where it answers with a promise that $name, and leaves no rejection unhandled', async ({ again }) => {
    const { logger, warned, lines } = lined();
    const Late = kind('shop.late', later(again), () => ({ code: '7' }));
    const application = await app([Late], logger);

    expect(await unhandled(() => sendNow(application, Late))).toEqual([]);
    const [row] = await stored(application);

    expect(row!.data).toEqual({ code: '7', stored: true });
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('it answers asynchronously on what the row keeps, so notificationData() throws');
    expect(lines.join('\n')).not.toContain(secret);
    expect(await unhandled(() => expect(() => read(row!, Late)).toThrow(TypeError))).toEqual([]);
  });

  it('warns where it gives a value without JSON', async () => {
    const { logger, warned } = lined();
    const Big = kind(
      'shop.big',
      later(() => ({ value: 1n })),
      () => ({ code: '7' }),
    );
    const application = await app([Big], logger);

    await sendNow(application, Big);

    expect(await stored(application)).toHaveLength(1);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('it changes what the row keeps');
  });

  it.each([
    {
      name: 'throws',
      warn: (): void => {
        throw new Error('the sink is down');
      },
    },
    { name: 'rejects', warn: (): void => Promise.reject(new Error('the sink is down')) as unknown as void },
  ])('delivers where the logger $name on the warning', async ({ warn }) => {
    let calls = 0;
    const logger: Logger = {
      ...lined().logger,
      warn: () => {
        calls++;

        return warn();
      },
      child: () => logger,
    };
    const Changing = kind('shop.changing', prefixed(), () => ({ code: '7' }));
    const application = await app([Changing], logger);

    expect(await unhandled(() => sendNow(application, Changing))).toEqual([]);

    expect(calls).toBe(1);
    expect(await stored(application)).toHaveLength(1);
  });

  it('delivers where it breaks the contract of a Standard Schema', async () => {
    const { logger, warned } = lined();
    const Odd = kind(
      'shop.odd',
      later(() => undefined),
      () => ({ code: '7' }),
    );
    const application = await app([Odd], logger);

    await sendNow(application, Odd);

    expect(await stored(application)).toHaveLength(1);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('it throws on what the row keeps (TypeError), so notificationData() throws');
  });

  it('logs through a child logger for the notifications channel', async () => {
    const parent = lined();
    const child = lined();
    const logger: Logger = {
      ...parent.logger,
      child: (context) => (context['channel'] === 'notifications' ? child.logger : logger),
    };
    const Changing = kind('shop.code', prefixed(), () => ({ code: '7' }));
    const application = await app([Changing], logger);

    await sendNow(application, Changing);

    expect(child.warned).toHaveLength(1);
    expect(parent.warned).toEqual([]);
  });
});

describe('a static database that returns a promise as its value', () => {
  const promising = (type: string, make: () => Promise<unknown>) =>
    kind(type, v.pipe(v.any(), v.transform(make)), () => ({ code: secret }));

  it('fails the delivery where the promise rejects, and leaves no rejection unhandled', async () => {
    const { logger, lines } = lined();
    const Rejecting = promising('shop.rejecting', () => Promise.reject(new RangeError(`cannot read ${secret}`)));
    const application = await app([Rejecting], logger);
    let error: unknown;
    const left = await unhandled(() =>
      sendNow(application, Rejecting).catch((reason: unknown) => {
        error = reason;
      }),
    );

    expect(left).toEqual([]);
    expect(error).toBeInstanceOf(NotificationDataError);
    expect((error as Error).message).toBe(
      'Probe (shop.rejecting): static database threw on what toDatabase() returned (RangeError).',
    );
    expect(inspect(error)).not.toContain(secret);
    expect(lines.join('\n')).not.toContain(secret);
    expect(await stored(application)).toEqual([]);
  });

  it('stores what the promise resolves to, and reads like an asynchronous schema', async () => {
    let applied = 0;
    const { logger, warned } = lined();
    const Resolving = promising('shop.resolving', () => {
      applied++;

      return Promise.resolve({ code: '7' });
    });
    const application = await app([Resolving], logger);

    await sendNow(application, Resolving);
    const [row] = await stored(application);

    expect(row!.data).toEqual({ code: '7' });
    expect(applied).toBe(1);
    expect(warned).toEqual([]);
    expect(() => read(row!, Resolving)).toThrow('static database of shop.resolving validates asynchronously');
  });
});

describe('a static database that rejects the data and gives a rejecting promise as its value', () => {
  // valibot gives both when a check after the transform fails.
  const rejecting = v.pipe(
    v.any(),
    v.transform((): unknown => Promise.reject(new RangeError(`cannot read ${secret}`))),
    v.check(() => false),
  );

  it('fails the delivery for the issues, and leaves no rejection unhandled', async () => {
    const Both = kind('shop.both', rejecting, () => ({ code: '7' }));
    const application = await app([Both], lined().logger);
    let error: unknown;
    const left = await unhandled(() =>
      sendNow(application, Both).catch((reason: unknown) => {
        error = reason;
      }),
    );

    expect(left).toEqual([]);
    expect((error as Error).message).toBe(
      'Probe (shop.both): toDatabase() returned what static database rejects (fields: (root)).',
    );
    expect(await stored(application)).toEqual([]);
  });

  it('warns and reads as undefined where only the second read does, and leaves no rejection unhandled', async () => {
    const { logger, warned } = lined();
    const Both = kind(
      'shop.both',
      later(() => rejecting['~standard'].validate({})),
      () => ({ code: '7' }),
    );
    const application = await app([Both], logger);

    expect(await unhandled(() => sendNow(application, Both))).toEqual([]);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('it rejects what the row keeps (fields: (root)), so notificationData() returns undefined');
    const [row] = await stored(application);

    expect(await unhandled(() => expect(read(row!, Both)).toBeUndefined())).toEqual([]);
  });
});

describe('reading a row through an odd static database', () => {
  it('leaves no rejection unhandled where an asynchronous schema gives a rejecting promise as its value', async () => {
    const { logger } = lined();
    const odd = v.pipeAsync(
      v.any(),
      v.transform((): unknown => Promise.reject(new RangeError(`cannot read ${secret}`))),
    );
    const Plain = kind('shop.nested', v.any(), () => ({ code: '7' }));
    const Nested = kind('shop.nested', odd, () => ({ code: '7' }));
    const application = await app([Plain], logger);

    await sendNow(application, Plain);
    const [row] = await stored(application);

    expect(await unhandled(() => expect(() => read(row!, Nested)).toThrow(TypeError))).toEqual([]);
  });

  it('answers with the issues where the value next to them cannot be read', async () => {
    const refusing = {
      issues: [{ message: 'no', path: ['code'] }],
      get value(): never {
        throw new RangeError(`cannot read ${secret}`);
      },
    };
    const { logger, warned } = lined();
    const Refusing = kind(
      'shop.refusing',
      later(() => refusing),
      () => ({ code: '7' }),
    );
    const Always = kind('shop.always', broken((() => refusing) as never), () => ({ code: '7' }));
    const application = await app([Refusing, Always], logger);

    await sendNow(application, Refusing);
    const [row] = await stored(application);

    expect(read(row!, Refusing)).toBeUndefined();
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('it rejects what the row keeps (fields: code)');
    await expect(sendNow(application, Always)).rejects.toThrow(
      'Probe (shop.always): toDatabase() returned what static database rejects (fields: code).',
    );
  });
});

describe('a static database whose issues cannot be read', () => {
  const unreadable = () => ({
    get issues(): never {
      throw new RangeError(`cannot read ${secret}`);
    },
  });

  it('fails the delivery without the text of what was thrown', async () => {
    const { logger } = lined();
    const Unreadable = kind('shop.unreadable', broken(unreadable as never), () => ({ code: secret }));
    const application = await app([Unreadable], logger);
    const error = await sendNow(application, Unreadable).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(NotificationDataError);
    expect((error as Error).message).toBe(
      'Probe (shop.unreadable): static database threw on what toDatabase() returned (RangeError).',
    );
    expect(inspect(error)).not.toContain(secret);
    expect(await stored(application)).toEqual([]);
  });

  it('delivers and warns where only the second read has them', async () => {
    const { logger, lines, warned } = lined();
    const Unreadable = kind('shop.unreadable', later(unreadable), () => ({ code: '7' }));
    const application = await app([Unreadable], logger);

    await sendNow(application, Unreadable);

    expect(await stored(application)).toHaveLength(1);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('it throws on what the row keeps (RangeError), so notificationData() throws');
    expect(lines.join('\n')).not.toContain(secret);
  });
});

describe('an output of static database that cannot be made JSON', () => {
  it('is refused without the text of what was thrown', async () => {
    const { logger } = lined();
    const database = v.pipe(
      v.any(),
      v.transform(() => ({
        toJSON: () => {
          throw new TypeError(`cannot write ${secret}`);
        },
      })),
    );
    const Unwritable = kind('shop.unwritable', database, () => ({}));
    const application = await app([Unwritable], logger);
    const error = await sendNow(application, Unwritable).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(NotificationDataError);
    expect((error as Error).message).toBe(
      'Probe (shop.unwritable): the output of static database cannot be stored as JSON (TypeError).',
    );
    expect(inspect(error)).not.toContain(secret);
    expect(await stored(application)).toEqual([]);
  });
});

describe('the JSON of the row', () => {
  it('keeps the digits of a number JavaScript cannot hold', async () => {
    const { rawJSON } = JSON as unknown as { rawJSON(text: string): unknown };
    const database = v.pipe(
      v.any(),
      v.transform(() => ({ total: rawJSON('9007199254740993') })),
    );
    const { logger } = lined();
    const Exact = kind('shop.exact', database, () => ({}));
    const application = await app([Exact], logger);

    await sendNow(application, Exact);
    // Asked in SQL: read back, the driver parses the JSON and rounds.
    const { rows } = await sql<{ exact: number }>`select data = '{"total":9007199254740993}' as exact from notifications`.execute(
      application.connections.get(),
    );

    expect(rows).toEqual([{ exact: 1 }]);
  });

  it('is made once: a toJSON() with a state is stored as it first answered', async () => {
    let calls = 0;
    const database = v.pipe(
      v.any(),
      v.transform((row: { sequence?: number }) =>
        row.sequence === undefined
          ? {
              toJSON: () => {
                calls++;
                if (calls > 1) throw new TypeError(`cannot write ${secret}`);

                return { sequence: calls };
              },
            }
          : row,
      ),
    );
    const { logger, warned } = lined();
    const Counting = kind('shop.counting', database, () => ({}));
    const application = await app([Counting], logger);

    await sendNow(application, Counting);
    const [row] = await stored(application);

    expect(row!.data).toEqual({ sequence: 1 });
    expect(calls).toBe(1);
    expect(warned).toEqual([]);
  });
});
