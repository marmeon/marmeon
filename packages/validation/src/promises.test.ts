import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { rules as r, validate } from './index.ts';
import { HOLDS_VALUE, type ValueQuestion } from './holds-value.ts';
import { collectUnhandledRejections, settle } from './test-helpers/unhandled.ts';

const TRANSFORM_ERROR =
  'A .transform() function returned a Promise — write it as an async function (async (value) => …), then the rule validates asynchronously.';
const CUSTOM_ERROR =
  'A .custom() check returned a Promise — write it as an async function (async (value) => …), then the rule validates asynchronously.';
const VALUE_ERROR =
  'An r.value() check returned a Promise — it is synchronous: check the value, or add an async .custom() after it.';
const NORMALIZE_ERROR =
  'normalize() takes a function that returns a string, got a Promise — a function that waits belongs in transform(), written as async.';
const WHEN_ERROR = 'The condition of .when() returned a Promise — it is synchronous: return true or false from the data.';
const WHERE_ERROR = (kind: 'unique' | 'exists') =>
  `The where of ${kind}() returned a Promise — it must return the query it was given: where: (query, ctx) => query.where(…).`;

// Plain functions: a mock would take the rejection itself.
const lost = (): Promise<any> => Promise.reject(new Error('the-input'));

class FakeQuery {
  withTrashed() {
    return this;
  }

  select() {
    return this;
  }

  where() {
    return this;
  }

  limit() {
    return this;
  }

  async execute() {
    return [];
  }

  async executeTakeFirst() {
    return undefined;
  }
}

class Repo {
  query() {
    return new FakeQuery();
  }
}

class ExactRepo {
  query() {
    return new FakeQuery();
  }

  async exactComparison() {
    return { column: 'a', value: 'x', matches: () => true };
  }
}

let thenCalls = 0;
// oxlint-disable-next-line unicorn/no-thenable -- a lazy thenable is the case
const lazyCondition = { then: () => void thenCalls++ };

class RejectingRepo {
  query() {
    return lost();
  }
}

const options = {
  libraryOptions: { marmeon: { resolve: (Class: new () => unknown) => new Class(), ctx: {}, live: false } },
};

/** Validates in a request; a throw and a rejection both come out as a rejection. */
const run = async (schema: any, value: unknown): Promise<any> => schema['~standard'].validate(value, options);

const messagesOf = (result: any): unknown[] => (result.issues ?? []).map((issue: any) => issue.message);

async function thrownBy(schema: any, value: unknown): Promise<Error> {
  try {
    const result = await run(schema, value);

    throw new Error(`expected a throw, got ${result.issues ? 'issues' : 'a value'}`);
  } catch (error) {
    return error as Error;
  }
}

describe('a transform() that is not async', () => {
  it('is a TypeError when it returns a promise, resolved or rejected', async () => {
    const unhandled = collectUnhandledRejections();

    for (const convert of [(value: string) => Promise.resolve(value), lost]) {
      const error = await thrownBy(r.string().transform(convert), 'the-input');

      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toBe(TRANSFORM_ERROR);
      expect(error.message).not.toContain('the-input');
      expect(error.cause).toBeUndefined();
    }

    await settle();
    expect(unhandled).toEqual([]);
  });

  it('does not run for an optional field that is missing', async () => {
    const schema = r.query({ a: r.string().transform(lost).optional() });

    expect(await schema['~standard'].validate({})).toEqual({ value: {} });
  });

  it('runs the function once', async () => {
    let calls = 0;
    const schema = r.string().transform((value) => {
      calls++;

      return Promise.resolve(value);
    });

    expect((await thrownBy(schema, 'x')).message).toBe(TRANSFORM_ERROR);
    expect(calls).toBe(1);
  });

  it('keeps a check after it from judging the promise', async () => {
    const schema = r
      .string()
      .transform((value) => Promise.resolve(value.toLowerCase()))
      .custom((value: any) => !['admin'].includes(value));

    expect((await thrownBy(schema, 'Admin')).message).toBe(TRANSFORM_ERROR);
  });

  const lostText: () => Promise<string> = lost;
  const bad = () => r.string().transform(lost);
  const slow = () => r.string().custom(async () => true);
  const late = () => r.string().unique(Repo, 'a').transform(lost);

  it.each<[string, () => unknown, unknown]>([
    ['an object beside a field that fails', () => r.object({ a: bad(), b: r.string().min(9) }), { a: 'x', b: 'x' }],
    ['an object beside an async field', () => r.object({ a: bad(), b: slow() }), { a: 'x', b: 'x' }],
    ['an async rule, after unique()', late, 'x'],
    [
      'a whole object with a failing check after it',
      () =>
        r
          .object({ a: r.string() })
          .transform(lost)
          .custom(() => 'no'),
      { a: 'x' },
    ],
    ['r.query', () => r.query({ a: r.string().transform(lostText).optional() }), { a: 'x' }],
    ['r.array', () => r.array(bad()), ['x']],
    ['r.array of an async item', () => r.array(late()), ['x']],
    ['r.list', () => r.list(bad()), 'a,b'],
    ['r.list of an async item', () => r.list(late()), 'a,b'],
    ['the first option of r.union', () => r.union([bad(), r.string()]), 'x'],
    ['the first option of an async r.union', () => r.union([late(), slow()]), 'x'],
  ])('is a TypeError in %s', async (_name, schema, value) => {
    const unhandled = collectUnhandledRejections();
    const error = await thrownBy(schema(), value);

    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(TRANSFORM_ERROR);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('is a TypeError through a plain wrapper around an async function', async () => {
    const inner = async (): Promise<string> => {
      throw new Error('the-input');
    };
    const unhandled = collectUnhandledRejections();

    expect(
      (
        await thrownBy(
          r.string().transform(() => inner()),
          'x',
        )
      ).message,
    ).toBe(TRANSFORM_ERROR);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('is not one with a bound async function: it stays async and its value is awaited', async () => {
    const convert = async (value: string) => `${value}!`;

    expect(await run(r.string().transform(convert.bind(null)), 'x')).toEqual({ value: 'x!' });
  });

  it('takes the rejection of a promise of another realm', async () => {
    const unhandled = collectUnhandledRejections();
    const schema = r.string().transform(() => runInNewContext('Promise.reject(new Error("the-input"))') as unknown);

    expect((await thrownBy(schema, 'x')).message).toBe(TRANSFORM_ERROR);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('takes the rejection of a promise whose own then was replaced, without calling it', async () => {
    let calls = 0;
    const unhandled = collectUnhandledRejections();
    // oxlint-disable-next-line unicorn/no-thenable -- a promise whose own then was replaced is the case
    const schema = r.string().transform(() => Object.assign(lost(), { then: () => void calls++ }) as unknown);

    expect((await thrownBy(schema, 'x')).message).toBe(TRANSFORM_ERROR);
    await settle();
    expect(unhandled).toEqual([]);
    expect(calls).toBe(0);
  });

  it('is a TypeError for a lazy thenable, whose then is never called', async () => {
    let calls = 0;
    // oxlint-disable-next-line unicorn/no-thenable -- a lazy thenable is the case
    const lazy = { then: () => void calls++ };

    expect(
      (
        await thrownBy(
          r.string().transform(() => lazy),
          'x',
        )
      ).message,
    ).toBe(TRANSFORM_ERROR);
    await settle();
    expect(calls).toBe(0);
  });

  it('is a TypeError for a function with a then method, which is never called', async () => {
    let calls = 0;
    // oxlint-disable-next-line unicorn/no-thenable -- a callable thenable is the case
    const callable = Object.assign(() => {}, { then: () => void calls++ });

    expect(
      (
        await thrownBy(
          r.string().transform(() => callable),
          'x',
        )
      ).message,
    ).toBe(TRANSFORM_ERROR);
    expect(calls).toBe(0);
  });

  it('is a TypeError for an object that only calls itself a Promise', async () => {
    let calls = 0;
    // oxlint-disable-next-line unicorn/no-thenable -- a tagged fake is the case
    const fake = { [Symbol.toStringTag]: 'Promise', then: () => void calls++ };

    expect(
      (
        await thrownBy(
          r.string().transform(() => fake),
          'x',
        )
      ).message,
    ).toBe(TRANSFORM_ERROR);
    expect(calls).toBe(0);
  });

  it('keeps a thenable inside the result', async () => {
    let calls = 0;
    // oxlint-disable-next-line unicorn/no-thenable -- a nested thenable is the case
    const lazy = { then: () => void calls++ };
    const result = await run(
      r.string().transform(() => ({ lazy })),
      'x',
    );

    expect(result.value.lazy).toBe(lazy);
    expect(calls).toBe(0);
  });

  it('takes the rejection of a subclass whose constructor refuses the executor then gives it', async () => {
    class Refusing extends Promise<unknown> {
      constructor(marker: unknown, executor?: (resolve: unknown, reject: (reason: Error) => void) => void) {
        if (marker !== 'ok') throw new Error('refused');
        super(executor!);
      }
    }

    let made: Refusing | undefined;
    const unhandled = collectUnhandledRejections();
    const schema = r
      .string()
      .transform(() => (made = new Refusing('ok', (_resolve, reject) => reject(new Error('the-input')))) as unknown);

    expect((await thrownBy(schema, 'x')).message).toBe(TRANSFORM_ERROR);
    await settle();
    expect(unhandled).toEqual([]);
    expect(Object.hasOwn(made!, 'constructor')).toBe(false);
  });

  it('passes on the error of a then getter that throws', async () => {
    const value = {
      // oxlint-disable-next-line unicorn/no-thenable -- a throwing then getter is the case
      get then(): never {
        throw new Error('getter');
      },
    };

    expect(
      (
        await thrownBy(
          r.string().transform(() => value),
          'x',
        )
      ).message,
    ).toBe('getter');
  });

  it.each<[string, () => object]>([
    [
      'whose Symbol.toStringTag getter throws',
      () => ({
        get [Symbol.toStringTag](): never {
          throw new Error('tag');
        },
      }),
    ],
    [
      'whose prototype trap throws',
      () =>
        new Proxy(
          {},
          {
            getPrototypeOf() {
              throw new Error('trap');
            },
          },
        ),
    ],
  ])('keeps an object %s as the value', (_name, make) => {
    const value = make();
    const result: any = r
      .string()
      .transform(() => value)
      ['~standard'].validate('x');

    expect(result.issues).toBeUndefined();
    expect(result.value).toBe(value);
  });

  it('runs the constructor of a promise subclass once', async () => {
    let runs = 0;

    class Working extends Promise<unknown> {
      constructor(executor: (resolve: (value: unknown) => void, reject: (reason: Error) => void) => void) {
        super(executor);
        runs++;
      }
    }

    const unhandled = collectUnhandledRejections();
    const schema = r.string().transform(() => new Working((_resolve, reject) => reject(new Error('the-input'))) as unknown);

    expect((await thrownBy(schema, 'x')).message).toBe(TRANSFORM_ERROR);
    await settle();
    expect(unhandled).toEqual([]);
    expect(runs).toBe(1);
  });

  it('gives a promise its own constructor property back', async () => {
    const unhandled = collectUnhandledRejections();
    const own = { value: class Marker {}, writable: false, enumerable: false, configurable: true };
    let made: Promise<unknown> | undefined;
    const schema = r.string().transform(() => (made = Object.defineProperty(lost(), 'constructor', own)) as unknown);

    expect((await thrownBy(schema, 'x')).message).toBe(TRANSFORM_ERROR);
    await settle();
    expect(unhandled).toEqual([]);
    expect(Object.getOwnPropertyDescriptor(made!, 'constructor')).toEqual(own);
  });

  it('takes the rejection of a frozen promise', async () => {
    const unhandled = collectUnhandledRejections();

    expect(
      (
        await thrownBy(
          r.string().transform(() => Object.freeze(lost()) as unknown),
          'x',
        )
      ).message,
    ).toBe(TRANSFORM_ERROR);
    await settle();
    expect(unhandled).toEqual([]);
  });
});

describe('a promise where a function of the app is to answer at once', () => {
  const rejecting = lost as any;

  it.each<[string, () => unknown, string]>([
    ['custom()', () => r.string().custom(rejecting), CUSTOM_ERROR],
    ['custom({ validate })', () => r.string().custom({ validate: rejecting }), CUSTOM_ERROR],
    ['r.value()', () => r.value(rejecting), VALUE_ERROR],
    ['normalize()', () => r.string().normalize(rejecting), NORMALIZE_ERROR],
  ])('%s: is a TypeError', async (_name, schema, text) => {
    const unhandled = collectUnhandledRejections();
    const error = await thrownBy(schema(), 'x');

    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(text);
    await settle();
    expect(unhandled).toEqual([]);
  });

  const invalid = /is invalid\.$/;

  it.each<[string, () => unknown, unknown, number, RegExp]>([
    ['a list of promises from custom()', () => r.string().custom((() => [lost(), lost()]) as any), 'x', 2, invalid],
    ['a list of promises from an async custom()', () => r.string().custom((async () => [lost()]) as any), 'x', 1, invalid],
    [
      'a CheckIssue with a promise as message',
      () => r.string().custom((() => ({ path: [], message: lost() })) as any),
      'x',
      1,
      invalid,
    ],
    [
      'a CheckIssue with a promise as path',
      () => r.string().custom((() => ({ path: lost(), message: 'no' })) as any),
      'x',
      1,
      /^no$/,
    ],
    [
      'a CheckIssue with a promise in its path',
      () => r.string().custom((() => ({ path: [lost()], message: 'no' })) as any),
      'x',
      1,
      /^no$/,
    ],
    ['the zone function of r.localDateTime()', () => r.localDateTime(rejecting), '2026-01-01T10:00', 1, /time zone/],
  ])('%s: is refused', async (_name, schema, value, count, text) => {
    const unhandled = collectUnhandledRejections();
    const result = await run(schema(), value);

    expect(result.issues).toHaveLength(count);
    expect(String(messagesOf(result)[0])).toMatch(text);
    await settle();
    expect(unhandled).toEqual([]);
  });

  // The value is refused, and the message of the issue is what the function answered.
  it.each<[string, () => unknown]>([
    ['custom()', () => r.string().custom(() => false, rejecting)],
    ['a CheckIssue', () => r.string().custom((() => ({ path: [], message: lost })) as any)],
    ['regex()', () => r.string().regex(/y/, rejecting)],
    ['exists()', () => r.string().exists(Repo, 'a', { message: rejecting })],
    ['r.value()', () => r.value((() => lost) as any)],
  ])('a message function of %s that returns a promise leaves it as the message of a refusal', async (_name, schema) => {
    const unhandled = collectUnhandledRejections();
    const result = await run(schema(), 'x');

    expect(result.issues).toHaveLength(1);
    expect(messagesOf(result)[0]).toBeInstanceOf(Promise);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('leaves no rejection behind when a message function throws before a later item of the list', async () => {
    const unhandled = collectUnhandledRejections();
    const throwing = () => {
      throw new Error('message function');
    };
    const schema = r.string().custom((() => [{ path: [], message: throwing }, lost(), { path: [], message: lost() }]) as any);

    expect((await thrownBy(schema, 'x')).message).toBe('message function');
    await settle();
    expect(unhandled).toEqual([]);
  });

  it.each<[string, () => any]>([
    ['a sync object', () => r.object({ k: r.string() })],
    ['an object with an async field', () => r.object({ k: r.string().custom(async () => true) })],
  ])('a .when() condition that rejects is a TypeError in %s', async (_name, object) => {
    const unhandled = collectUnhandledRejections();
    const condition = async (data: any) => data.missing.field;
    const error = await thrownBy(object().when(condition as any, { a: r.string() }), { k: 'x', a: 'x' });

    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(WHEN_ERROR);
    await settle();
    expect(unhandled).toEqual([]);
  });

  const holes = () => {
    const list: unknown[] = [];

    list[1] = { path: [], message: 'no' };
    list.length = 3;

    return list;
  };

  it.each<[string, () => unknown]>([
    ['custom()', () => r.string().custom((() => holes()) as any)],
    ['an async custom()', () => r.string().custom((async () => holes()) as any)],
  ])('refuses a list with holes from %s with a message for each place', async (_name, schema) => {
    const messages = messagesOf(await run(schema(), 'x'));

    expect(messages).toEqual(['The value field is invalid.', 'no', 'The value field is invalid.']);
  });

  it('takes the rejection of a later answer when a getter of an earlier one throws', async () => {
    const unhandled = collectUnhandledRejections();
    const throwing = {
      get message(): never {
        throw new Error('getter');
      },
    };

    expect((await thrownBy(r.string().custom((() => [throwing, lost()]) as any), 'x')).message).toBe('getter');
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('reads only the segments of a long path that count', async () => {
    let reads = 0;
    const path = new Proxy(
      Array.from({ length: 10_000 }, () => 'a'),
      {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) reads++;

          return Reflect.get(target, key, receiver) as unknown;
        },
      },
    );

    expect(messagesOf(await run(r.string().custom((() => ({ path, message: 'no' })) as any), 'x'))).toEqual(['no']);
    // Once for promises, once for the path of the issue: 32 segments each.
    expect(reads).toBeLessThanOrEqual(64);
  });

  it.each<[string, () => unknown]>([
    ['a lazy thenable', () => lazyCondition],
    ['an async function that resolves to true', () => Promise.resolve(true)],
  ])('a .when() condition that returns %s is a TypeError', async (_name, answer) => {
    thenCalls = 0;
    const schema = r.object({ k: r.string() }).when(answer as any, { a: r.string() });

    expect((await thrownBy(schema, { k: 'x', a: 'x' })).message).toBe(WHEN_ERROR);
    expect(thenCalls).toBe(0);
  });

  it('passes on the error of a then getter of what a .when() condition returns', async () => {
    const value = {
      // oxlint-disable-next-line unicorn/no-thenable -- a throwing then getter is the case
      get then(): never {
        throw new Error('getter');
      },
    };
    const schema = r.object({ k: r.string() }).when((() => value) as any, { a: r.string() });

    expect((await thrownBy(schema, { k: 'x', a: 'x' })).message).toBe('getter');
  });

  it.each<[string, 'unique' | 'exists', new () => any]>([
    ['unique() on a plain repository', 'unique', Repo],
    ['unique() with an exact comparison', 'unique', ExactRepo],
    ['exists() with an exact comparison', 'exists', ExactRepo],
  ])('a where of %s that returns a promise is a TypeError', async (_name, kind, Repository) => {
    const unhandled = collectUnhandledRejections();
    const error = await thrownBy(r.string()[kind](Repository, 'a', { where: rejecting }), 'x');

    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(WHERE_ERROR(kind));
    await settle();
    expect(unhandled).toEqual([]);
  });

  it.each<[string, 'unique' | 'exists', new () => any]>([
    ['unique() on a plain repository', 'unique', Repo],
    ['unique() with an exact comparison', 'unique', ExactRepo],
    ['exists() with an exact comparison', 'exists', ExactRepo],
  ])('calls the where of %s on its options', async (_name, kind, Repository) => {
    const seen: unknown[] = [];
    const where = {
      where(this: unknown, query: any) {
        seen.push(this);

        return query;
      },
    };

    await run(r.string()[kind](Repository, 'a', where), 'x');
    expect(seen).toEqual([where]);
    expect(seen[0]).toBe(where);
  });

  class AnsweringRepo {
    query() {
      return new FakeQuery();
    }

    async [HOLDS_VALUE](question: ValueQuestion) {
      question.narrow!(new FakeQuery() as never);

      return true;
    }
  }

  it.each(['unique', 'exists'] as const)(
    'a where of %s() that returns a promise of another realm is a TypeError for a repository that answers itself',
    async (kind) => {
      const unhandled = collectUnhandledRejections();
      const where = (() => runInNewContext('Promise.reject(new Error("the-input"))')) as any;
      const error = await thrownBy(r.string()[kind](AnsweringRepo, 'a', { where }), 'x');

      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toBe(WHERE_ERROR(kind));
      await settle();
      expect(unhandled).toEqual([]);
    },
  );

  it('is a TypeError when the resolve of a validation returns a promise, and takes its rejection', async () => {
    const unhandled = collectUnhandledRejections();
    const resolve = (() => Promise.reject(new Error('the-input'))) as never;
    const error = await validate(r.string().exists(RejectingRepo, 'a'), 'x', { resolve }).then(
      () => new Error('expected a throw, got a value'),
      (thrown: Error) => thrown,
    );

    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(
      'The resolve that r.…exists() was given returned a Promise — it is synchronous: resolve: (Repository) => container.make(Repository).',
    );
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('takes the rejection of a repository whose query() rejects', async () => {
    const unhandled = collectUnhandledRejections();

    const error = await thrownBy(r.string().unique(RejectingRepo, 'a'), 'x');

    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe('query.select is not a function');
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('leaves no rejection behind when one field of a .when() rejects and the next throws at once', async () => {
    const unhandled = collectUnhandledRejections();
    const schema = r.object({ k: r.string() }).when(() => true, {
      a: r.string().custom(async () => {
        await Promise.resolve();
        throw new Error('the-input');
      }),
      b: r.string().custom(() => {
        throw new Error('sync-b');
      }),
    });

    expect((await thrownBy(schema, { k: 'x', a: 'x', b: 'x' })).message).toBe('sync-b');
    await settle();
    expect(unhandled).toEqual([]);
  });
});
