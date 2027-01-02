import type { StandardSchemaV1 } from '@marmeon/core';
import { parseQuery } from '@marmeon/router';
import { NOT_LIVE } from '@marmeon/router/internal';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { ITEM_CONCURRENCY, unionEngine, type Engine } from './engine.ts';
import { rules as r, validate } from './index.ts';

// Refusing an input stops costing more once it has this many problems.
const LIMIT = 1000;

type Issue = { message: string; path?: readonly PropertyKey[] };
type Result = { value?: unknown; issues?: readonly Issue[] };

const inRequest = (schema: StandardSchemaV1, value: unknown, live = false) =>
  schema['~standard'].validate(value, {
    libraryOptions: { marmeon: { resolve: (C: any) => new C(), ctx: {} as never, live } },
  } as never) as Promise<Result>;

const many = <T>(count: number, make: (index: number) => T) => Array.from({ length: count }, (_, index) => make(index));

/** A check that counts its runs, synchronous or not. */
function counting(async: boolean, test: (value: unknown) => boolean = () => false) {
  const counter = { runs: 0 };
  const check = (value: unknown) => {
    counter.runs++;

    return test(value);
  };
  const base = r.value(() => undefined);
  const rule = async ? base.custom(async (value) => check(value)) : base.custom(check);

  return { counter, rule };
}

const MODES = [
  ['synchronous', false],
  ['asynchronous', true],
] as const;

describe('a list is checked until the input has 1,000 problems', () => {
  it('checks no entry after 1,000 problems', async () => {
    const { counter, rule } = counting(false);
    const result = await inRequest(
      r.array(rule),
      many(5000, () => 1),
    );

    expect(counter.runs).toBe(LIMIT);
    expect(result.issues).toHaveLength(LIMIT);
    expect(result.issues!.at(-1)!.path).toEqual([999]);
  });

  it('starts no asynchronous check after 1,000 problems', async () => {
    const { counter, rule } = counting(true);
    const result = await inRequest(
      r.array(rule),
      many(5000, () => 1),
    );

    // Up to seven others were running when the thousandth problem arrived.
    expect(counter.runs).toBeLessThanOrEqual(LIMIT + ITEM_CONCURRENCY - 1);
    expect(counter.runs).toBeGreaterThanOrEqual(LIMIT);
    expect(result.issues).toHaveLength(counter.runs);
  });

  it('starts no database query after 1,000 problems', async () => {
    let queries = 0;

    class Nothing {
      query() {
        const chain = {
          select: () => chain,
          where: () => chain,
          limit: () => chain,
          executeTakeFirst: async () => {
            queries++;

            return undefined;
          },
        };

        return chain;
      }
    }

    const result = await inRequest(
      r.array(r.integer().exists(Nothing, 'id')),
      many(5000, () => 1),
    );

    expect(queries).toBeGreaterThanOrEqual(LIMIT);
    expect(queries).toBeLessThanOrEqual(LIMIT + ITEM_CONCURRENCY - 1);
    expect(result.issues).toHaveLength(queries);
  });

  it('counts nested lists together', async () => {
    const { counter, rule } = counting(false);
    const result = await inRequest(
      r.array(r.array(rule)),
      many(100, () => many(100, () => 1)),
    );

    expect(counter.runs).toBe(LIMIT);
    expect(result.issues).toHaveLength(LIMIT);
  });

  it.each(MODES)('counts neighbouring lists together and still checks the fields outside them (%s)', async (_mode, async) => {
    const { counter, rule } = counting(async);
    const result = await inRequest(r.object({ a: r.array(rule), b: r.array(rule), name: r.string() }), {
      a: many(5000, () => 1),
      b: many(5000, () => 1),
    });

    expect(counter.runs).toBeLessThanOrEqual(LIMIT + 2 * ITEM_CONCURRENCY);
    expect(result.issues!.filter((issue) => issue.path![0] === 'name')).toHaveLength(1);
  });

  it('stops the split entries of r.list(), optional too', async () => {
    const result = await inRequest(r.object({ a: r.list(r.integer()).optional() }), { a: many(5000, () => 'x').join(',') });

    expect(result.issues).toHaveLength(LIMIT);
  });

  it('gives validate() 1,000 fields', async () => {
    const result = await validate(r.object({ a: r.array(r.integer()) }), { a: many(5000, () => 'x') });

    expect(result.ok).toBe(false);
    expect(Object.keys(result.ok ? {} : result.error.errors)).toHaveLength(LIMIT);
  });

  it('takes 1,000 of the problems a custom() answers as a list', async () => {
    const schema = r.value(() => undefined).custom((value) => (value as unknown[]).map((_, i) => ({ path: [i], message: 'no' })));
    const result = await inRequest(
      schema,
      many(5000, () => 1),
    );

    expect(result.issues).toHaveLength(LIMIT);
  });

  it('a validation that runs at the same time keeps its own count', async () => {
    const { rule } = counting(true, (value) => value !== 'bad');
    const schema = r.array(rule);
    const good = many(3000, () => 'ok');
    const [refused, taken] = await Promise.all([
      inRequest(
        schema,
        many(3000, () => 'bad'),
      ),
      inRequest(schema, good),
    ]);

    expect(refused.issues!.length).toBeGreaterThanOrEqual(LIMIT);
    expect(refused.issues!.length).toBeLessThanOrEqual(LIMIT + ITEM_CONCURRENCY - 1);
    expect(taken).toEqual({ value: good });
  });

  it('keeps the count of a list with 1,000 problems whole', async () => {
    const result = await inRequest(
      r.array(r.integer()),
      many(3000, (i) => (i < 2000 ? i : 'x')),
    );

    expect(result.issues).toHaveLength(LIMIT);
  });
});

describe('a list that was not read to its end', () => {
  it.each(MODES)('is never handed to a check, a transform or a condition (%s)', async (_mode, async) => {
    const entry = async ? r.integer().custom(async () => true) : r.integer();
    const seen: [string, number][] = [];
    const schema = r
      .object({
        a: r.array(entry),
        b: r
          .array(entry)
          .custom((value) => void seen.push(['custom', value.length]))
          .transform((value) => (seen.push(['transform', value.length]), value)),
        c: r.array(entry).default([1]),
      })
      .when((data) => (seen.push(['when', data.b.length]), true), { x: r.string().optional() });
    const result = await inRequest(schema, { a: many(5000, () => 'x'), b: many(2000, (i) => i), c: many(10, () => 1) });

    expect(seen.filter(([, length]) => length !== 2000)).toEqual([]);
    expect(result.value).toBeUndefined();
    expect(result.issues!.filter((issue) => issue.path![0] !== 'a')).toEqual([]);
  });

  it('parseQuery drops the parameter with the problems and keeps the others', async () => {
    const schema = r.object({ a: r.array(r.integer()).default([]), b: r.array(r.integer()).default([]) });
    const search = new URLSearchParams([...many(2000, () => 'a=x'), ...many(3, (i) => `b=${i}`)].join('&'));
    const parsed = await parseQuery(schema, search);

    expect(parsed.value).toEqual({ a: [], b: [0, 1, 2] });
    expect(parsed.dropped).toEqual(['a']);
  });

  it("an app's own setting of Valibot, to stop at the first problem, does not reach the rules", async () => {
    const number = r.integer().custom(async () => true);
    const schema = r.object({ b: r.array(number).default([]), c: r.array(number).default([]) });
    const search = new URLSearchParams([...many(20, (i) => `b=${i}`), 'c=x'].join('&'));

    v.setGlobalConfig({ abortEarly: true });

    try {
      const parsed = await parseQuery(schema, search);

      expect(parsed.value).toEqual({ b: many(20, (i) => i), c: [] });
      expect(parsed.dropped).toEqual(['c']);
    } finally {
      v.deleteGlobalConfig();
    }
  });

  it('a live validation tells nothing about it', async () => {
    const schema = r.object({ a: r.array(r.integer()), b: r.array(r.integer()) });
    const result = await inRequest(schema, { a: many(5000, () => 'x'), b: many(5, () => 1) }, true);
    const told = result.issues!.filter((issue) => !(NOT_LIVE in issue));

    expect(result.value).toBeUndefined();
    expect(told).toHaveLength(LIMIT);
    expect(told.filter((issue) => issue.path![0] !== 'a')).toEqual([]);
  });
});

describe('a union under the limit', () => {
  const inList = [
    ['alone', false],
    ['in a list', true],
  ] as const;

  describe.each(MODES)('%s', (_mode, async) => {
    const text = async ? r.string().custom(async () => true) : r.string();

    it.each(inList)('still takes a later option that fits (%s)', async (_where, wrapped) => {
      const union = r.union([r.array(text), r.array(r.integer())]);
      const schema: StandardSchemaV1 = wrapped ? r.array(union) : union;
      const wrap = (entry: unknown) => (wrapped ? [entry, entry, entry] : entry);
      const good = wrap(many(5000, (i) => i));

      expect(await inRequest(schema, good)).toEqual({ value: good });
      const refused = await inRequest(schema, wrap(many(5000, () => true)));

      expect(refused.value).toBeUndefined();
      expect(refused.issues!.map((issue) => issue.path)).toEqual(wrapped ? [[0], [1], [2]] : [undefined]);
    });

    it('does not count the problems of an option that did not fit', async () => {
      const value = many(20_000, (i) => i);

      expect(await inRequest(r.array(r.union([text, r.integer()])), value)).toEqual({ value });
    });

    it('stops a list of it at 1,000 problems', async () => {
      const { counter, rule } = counting(async);
      const result = await inRequest(
        r.array(r.union([rule, r.integer()])),
        many(5000, () => 'x'),
      );

      expect(counter.runs).toBeGreaterThanOrEqual(LIMIT);
      expect(counter.runs).toBeLessThanOrEqual(async ? LIMIT + ITEM_CONCURRENCY - 1 : LIMIT);
      expect(result.issues).toHaveLength(counter.runs);
    });

    it('starts no check of a list in it once the input is full', async () => {
      const { counter, rule } = counting(async, () => true);
      const schema = r.object({ a: r.array(r.integer()), b: r.union([r.union([r.array(rule), r.string()]), r.integer()]) });
      const result = await inRequest(schema, { a: many(5000, () => 'x'), b: many(20_000, (i) => i) });

      expect(counter.runs).toBe(0);
      expect(result.issues!.filter((issue) => issue.path![0] !== 'a')).toEqual([]);
      expect(result.issues).toHaveLength(LIMIT);
    });

    it('keeps no issues of its options', async () => {
      const options = [v.string(), v.number()] as unknown as Engine[];
      const schema = unionEngine(options, async) as never;
      const result = (async ? await v.safeParseAsync(schema, true) : v.safeParse(schema, true)) as {
        issues?: { issues?: unknown }[];
      };

      expect(result.issues).toHaveLength(1);
      expect(result.issues![0]!.issues).toBeUndefined();
    });
  });

  // Synchronous only: an asynchronous neighbour starts before the union is decided.
  it('counts the problems of the list it holds for the lists after it', async () => {
    const first = counting(false);
    const second = counting(false);
    const schema = r.object({ a: r.union([r.array(first.rule), r.integer()]), b: r.array(second.rule) });

    await inRequest(schema, { a: many(5000, () => 1), b: many(5000, () => 1) });
    expect(first.counter.runs).toBe(LIMIT);
    expect(second.counter.runs).toBe(0);
  });

  it('starts no database query for a list in it once the input is full', async () => {
    let queries = 0;

    class Everything {
      query() {
        const chain = {
          select: () => chain,
          where: () => chain,
          limit: () => chain,
          executeTakeFirst: async () => {
            queries++;

            return { id: 1 };
          },
        };

        return chain;
      }
    }

    const ids = r.array(r.integer().exists(Everything, 'id'));
    const schema = r.object({ a: r.array(r.integer()), b: r.union([ids, r.string()]) });
    const result = await inRequest(schema, { a: many(5000, () => 'x'), b: many(20_000, (i) => i) });

    expect(queries).toBe(0);
    expect(result.issues).toHaveLength(LIMIT);
  });

  it('parseQuery keeps a valid parameter whose rule is a union of lists', async () => {
    const schema = r.object({
      a: r.array(r.integer()).default([]),
      b: r.union([r.array(r.integer()), r.array(r.string())]).default([]),
    });
    const search = new URLSearchParams([...many(2000, () => 'a=x'), ...many(3, (i) => `b=${i}`)].join('&'));
    const parsed = await parseQuery(schema, search);

    expect(parsed.value).toEqual({ a: [], b: [0, 1, 2] });
    expect(parsed.dropped).toEqual(['a']);
  });

  it('a rejection inside it stops the lists around it', async () => {
    let started = 0;
    const rule = r.string().custom(async (value) => {
      started++;
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (value === 'boom') throw new Error('database gone');

      return true;
    });
    const schema = r.object({ first: r.union([r.array(rule), r.integer()]), tags: r.array(rule) });
    const filler = (count: number) => many(count, () => 'ok');

    await expect(inRequest(schema, { first: ['boom', ...filler(100)], tags: filler(200) })).rejects.toThrow('database gone');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started).toBeLessThanOrEqual(ITEM_CONCURRENCY * 2);
  });
});

describe('unions in unions', () => {
  const OPTIONS = 4;
  const TOP = 10;

  describe.each(MODES)('%s', (_mode, async) => {
    it('do not multiply the limit by their options', async () => {
      const { counter, rule } = counting(async);
      let block: any = rule;

      for (let level = 0; level < 2; level++) {
        const items = r.array(block);

        block = r.union(many(OPTIONS, () => r.object({ items })) as never);
      }

      const leaves = { items: many(50, () => 1) };
      const result = await inRequest(
        r.array(block),
        many(TOP, () => ({ items: many(50, () => leaves) })),
      );

      expect(result.value).toBeUndefined();
      expect(counter.runs).toBeGreaterThanOrEqual(LIMIT);
      // The limit, and then one entry for each option of each option, in every entry of the outermost list (without the shared
      // count: 400,000). Asynchronous: also what was running when the count filled, three lists deep.
      const running = async ? ITEM_CONCURRENCY ** 3 : 0;

      expect(counter.runs).toBeLessThanOrEqual(LIMIT + TOP * OPTIONS ** 2 + running);
    });

    const spending = () => r.union([r.array(r.integer()), r.array(r.string())]);
    const words = () => many(5000, () => 'x');

    it('still take a value that fits only the last option, whole, after thousands of problems', async () => {
      const text = async ? r.string().custom(async () => true) : r.string();
      const block = r.union([
        r.object({ items: r.array(r.array(text)) }),
        r.object({ items: r.array(r.union([r.array(text), r.array(r.integer())])) }),
      ]);
      const value = { first: words(), blocks: many(20, () => ({ items: many(20, () => many(20, (i) => i)) })) };

      expect(await inRequest(r.object({ first: spending(), blocks: r.array(block) }), value)).toEqual({ value });
    });

    it('read no list of an option whose field has already failed', async () => {
      const { counter, rule } = counting(async, () => true);
      const option = (name: string) =>
        r.object({ type: r.string().custom((type) => type === name), items: r.union([r.array(rule), r.integer()]) });
      const value = { first: words(), block: { type: 'c', items: many(5000, () => 1) } };
      const result = await inRequest(
        r.object({ first: spending(), block: r.union([option('a'), option('b'), option('c')]) }),
        value,
      );

      expect(result).toEqual({ value });
      expect(counter.runs).toBe(5000);
    });

    it("read no list of an option whose condition's field has failed", async () => {
      const { counter, rule } = counting(async, () => true);
      const option = (name: string) =>
        r
          .object({ id: r.integer() })
          .when(() => true, { type: r.string().custom((type) => type === name) })
          .when(() => true, { items: r.array(rule) });
      const value = { first: words(), block: { id: 1, type: 'b', items: many(5000, () => 1) } };
      const result = await inRequest(r.object({ first: spending(), block: r.union([option('a'), option('b')]) }), value);

      expect(result).toEqual({ value });
      expect(counter.runs).toBe(5000);
    });
  });
});
