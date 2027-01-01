// An async transform() without .live() is a lookup: nothing in a live validation's answer may depend on what it would find.
import type { StandardSchemaV1 } from '@marmeon/core';
import { defineRequest, Router, ValidationError, type ContextOf } from '@marmeon/router';
import { VALIDATE_HEADER } from '@marmeon/router/internal';
import { describe, expect, it } from 'vitest';
import { rules as r } from './index.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

let lookups = 0;

/** A lookup that finds `taken`, does not find `free`, and fails for `boom`. */
const known = async (value: string): Promise<boolean> => {
  lookups++;
  if (value === 'boom') throw new Error('the lookup failed');

  return value === 'taken';
};

const look = () => r.string().transform(known);

/** A lookup whose answer is a time zone. */
const zoneOf = () => r.string().transform(async (value) => ((await known(value)) ? 'UTC' : 'Europe/Berlin'));

type Who = 'taken' | 'free' | 'boom';

interface Answer {
  readonly status: number;
  readonly body: string;
  readonly headers: readonly (readonly [string, string])[];
}

interface Options {
  /** What the client sends for the value `who`. */
  readonly body?: (who: Who) => unknown;
  /** The fields the live validation asks for. */
  readonly fields?: string;
  /** Another library's schema: the request says it may run in a live validation. */
  readonly foreign?: boolean;
}

const plain = (a: Who) => ({ a, b: 'x' });

/** The answer that says nothing: no content, and the headers name the fields that were asked for. */
const silent = (fields = 'a,b'): Answer => ({
  status: 204,
  body: '',
  headers: [
    ['cache-control', 'no-store'],
    ['x-marmeon-validated', fields],
  ],
});

const refused = (errors: Record<string, readonly string[]>): Answer => ({
  status: 422,
  body: JSON.stringify(errors),
  headers: [],
});

const shortB = { b: ['The b field must be at least 5 characters.'] };

const failsAtB = { message: 'check', field: 'b' } as const;

function endpoint(schema: StandardSchemaV1, { body = plain, fields = 'a,b', foreign = false }: Options = {}) {
  const Request_ = defineRequest(foreign ? { schema, live: true } : { schema });

  class Controller {
    static request = Request_;
    handle(ctx: ContextOf<typeof Request_>) {
      return { ok: ctx.body };
    }
  }

  const router = new Router({ resolve: (Class) => new (Class as new () => never)() }).load(
    openRoutes((Route) => {
      Route.post('/x', Controller);
    }),
  );

  const send = async (who: Who, live: boolean): Promise<Answer & { readonly lookups: number }> => {
    const request = new Request('http://app.test/x', {
      method: 'POST',
      body: JSON.stringify(body(who)),
      headers: { 'content-type': 'application/json', ...(live ? { [VALIDATE_HEADER]: fields } : {}) },
    });
    let answer: Answer;

    lookups = 0;

    try {
      const response = await router.dispatch(router.routes[0]!, { request, params: {} });

      answer = { status: response.status, body: await response.text(), headers: [...response.headers] };
    } catch (error) {
      answer =
        error instanceof ValidationError
          ? refused(error.errors as Record<string, string[]>)
          : { status: 500, body: (error as Error).message, headers: [] };
    }

    return { ...answer, lookups };
  };

  const live = async (who: Who) => {
    const { lookups: count, ...answer } = await send(who, true);

    return { answer, lookups: count };
  };

  const submit = async (who: Who) => {
    const { lookups: _, ...answer } = await send(who, false);

    return answer;
  };

  return {
    live,
    submit,
    /** The danger: the submit refuses `who` with `errors` and takes the other of taken and free. */
    async submitRefuses(who: 'taken' | 'free', errors: Record<string, readonly string[]>) {
      expect(await submit(who), `the submit refuses ${who}`).toEqual(refused(errors));
      expect((await submit(who === 'taken' ? 'free' : 'taken')).status).toBe(200);
    },
    /** The one answer of the live validation for a taken, a free and a failing lookup, none of which is made. */
    async silentLookup(): Promise<Answer> {
      const [taken, free, boom] = [await live('taken'), await live('free'), await live('boom')];

      expect(free.answer, 'free answers as taken does').toEqual(taken.answer);
      expect(boom.answer, 'a failing lookup answers as taken does').toEqual(taken.answer);
      expect([taken.lookups, free.lookups, boom.lookups], 'the lookup ran in a live validation').toEqual([0, 0, 0]);

      return taken.answer;
    },
  };
}

describe('an async transform() in a live validation', () => {
  it('is not run, nor is the check after it', async () => {
    const app = endpoint(r.object({ a: look().custom((found) => !found, 'taken') }));

    await app.submitRefuses('taken', { a: ['taken'] });
    expect((await app.submit('free')).body).toBe(JSON.stringify({ ok: { a: false } }));
    expect(await app.silentLookup()).toEqual(silent());
  });

  it('answers as the submit does where a date is the zone of another date', async () => {
    const app = endpoint(r.object({ z: zoneOf(), t: r.localDateTime({ field: 'z' }), u: r.localDateTime({ field: 't' }) }), {
      body: (z) => ({ z, t: '2026-06-01T09:00', u: '2026-06-01T10:00' }),
      fields: 'z,t,u',
    });
    const answer = await app.silentLookup();

    expect(answer.status).toBe(422);
    expect(answer.body).toBe((await app.submit('taken')).body);
  });

  it('runs where the rule says .live()', async () => {
    const app = endpoint(
      r.object({
        a: look()
          .custom((found) => !found, 'taken')
          .live(),
      }),
    );

    expect(await app.live('taken')).toEqual({ answer: refused({ a: ['taken'] }), lookups: 1 });
    expect(await app.live('free')).toEqual({ answer: silent(), lookups: 1 });
  });

  it('a rule opened in one schema stays closed in another', async () => {
    const shared = r.string().transform(known);
    const opened = r.object({ a: shared.optional().live() });

    lookups = 0;
    await opened['~standard'].validate(
      { a: 'x' },
      { libraryOptions: { marmeon: { resolve: (Class: new () => unknown) => new Class(), ctx: {}, live: true } } },
    );
    expect(lookups, 'the opened rule ran the lookup').toBe(1);
    const app = endpoint(r.object({ a: shared, b: r.string() }).custom((data) => !data.a, failsAtB));

    await app.submitRefuses('taken', { b: ['check'] });
    expect(await app.silentLookup()).toEqual(silent());
  });

  it('leaves the steps before it to report', async () => {
    const app = endpoint(r.object({ a: r.string().min(9).transform(known) }));

    expect(await app.silentLookup()).toEqual(refused({ a: ['The a field must be at least 9 characters.'] }));
  });

  it.each([
    ['reads the field', r.object({ a: look(), b: r.string() }).custom((data) => !data.a, failsAtB), plain],
    [
      'would throw on the raw string',
      r
        .object({ a: r.string().transform(async (value) => ({ n: await known(value) })), b: r.string() })
        .custom((data) => data.a.n.valueOf() !== true, failsAtB),
      plain,
    ],
    [
      'is one object further out',
      r.object({ n: r.object({ a: look() }), b: r.string() }).custom((data) => !data.n.a, failsAtB),
      (a: Who) => ({ n: { a }, b: 'x' }),
    ],
  ])('keeps the check of an object from running that %s', async (_, schema, body) => {
    const app = endpoint(schema, { body, fields: 'a,n.a,b' });

    await app.submitRefuses('taken', { b: ['check'] });
    expect(await app.silentLookup()).toEqual(silent('a,n.a,b'));
  });

  it.each([
    [
      "an object's transform()",
      r
        .object({ a: look(), b: r.string() })
        .transform((data) => ({ ...data, c: String(data.a) }))
        .custom((data) => data.c !== 'true' || [{ path: ['b'] as const, message: 'after' }]),
      { b: ['after'] },
    ],
    [
      'an async transform() of the body',
      r
        .object({ a: r.string() })
        .transform(async (data) => ({ a: await known(data.a) }))
        .custom((data) => !data.a || [{ path: ['a'] as const, message: 'after' }]),
      { a: ['after'] },
    ],
  ])('keeps a check after %s from running', async (_, schema, errors: Record<string, string[]>) => {
    const app = endpoint(schema);

    await app.submitRefuses('taken', errors);
    expect(await app.silentLookup()).toEqual(silent());
  });

  it.each([
    ['is truthy', r.object({ a: look() }).when((data) => Boolean(data.a), { b: r.string().min(5) }), plain, 'taken'],
    ['is not true', r.object({ a: look() }).when((data) => data.a !== true, { b: r.string().min(5) }), plain, 'free'],
    [
      'is nested',
      r.object({ n: r.object({ a: look() }) }).when((data) => data.n.a !== true, { b: r.string().min(5) }),
      (a: Who) => ({ n: { a }, b: 'x' }),
      'free',
    ],
    [
      'is in a list',
      r.object({ l: r.array(look()) }).when((data) => !data.l.includes(true), { b: r.string().min(5) }),
      (a: Who) => ({ l: ['x', a], b: 'x' }),
      'free',
    ],
    [
      'belongs to an earlier .when()',
      r
        .object({ k: r.string().default('k') })
        .when(() => true, { a: look() })
        .when((data) => data.a !== true, { b: r.string().min(5) }),
      plain,
      'free',
    ],
    [
      'is one of two nested in an earlier .when()',
      r
        .object({ k: r.string().default('k') })
        .when(() => true, { n: r.object({ a: look(), z: look() }) })
        .when((data) => data.n?.a !== true, { b: r.string().min(5) }),
      (a: Who) => ({ n: { a, z: a }, b: 'x' }),
      'free',
    ],
  ])('does not hold for a .when() whose condition reads a value that %s', async (_, schema, body, who) => {
    const app = endpoint(schema, { body, fields: 'a,n.a,n,l,b' });

    await app.submitRefuses(who as 'taken' | 'free', shortB);
    expect(await app.silentLookup()).toEqual(silent('a,n.a,n,l,b'));
  });

  it('leaves a .when() that does not read the value to report', async () => {
    const app = endpoint(
      r.object({ a: look(), c: r.string().default('x') }).when((data) => data.c === 'x', { b: r.string().min(5) }),
    );

    expect(await app.silentLookup()).toEqual(refused(shortB));
  });

  it.each([
    [
      'a nested object',
      r.object({ n: r.object({ a: look(), s: r.string() }) }).when((data) => data.n.s === 'x', { b: r.string().min(5) }),
      (a: Who) => ({ n: { a, s: 'x' }, b: 'x' }),
    ],
    [
      'a list item',
      r
        .object({ l: r.array(r.object({ a: look(), s: r.string() })) })
        .when((data) => data.l[0]?.s === 'x', { b: r.string().min(5) }),
      (a: Who) => ({ l: [{ a, s: 'x' }], b: 'x' }),
    ],
  ])('leaves a .when() that reads a sibling of the value in %s to report', async (_, schema, body) => {
    const app = endpoint(schema, { body });

    expect(await app.silentLookup()).toEqual(refused(shortB));
  });

  it('runs a synchronous transform() and the check after it', async () => {
    const app = endpoint(
      r.object({
        a: r
          .string()
          .transform((value) => value.toUpperCase())
          .custom((value) => value !== 'TAKEN', 'taken'),
      }),
    );

    expect((await app.live('taken')).answer).toEqual(refused({ a: ['taken'] }));
    expect((await app.live('free')).answer).toEqual(silent());
  });

  it.each([
    [
      'the next block reads it',
      r
        .object({ a: look(), b: r.string() })
        .when((data) => data.a === false, { c: r.string() })
        .when((data) => data.c === undefined, { b: r.string().min(5) }),
      'taken',
    ],
    [
      'a third block reads through two',
      r
        .object({ a: look(), b: r.string() })
        .when((data) => data.a === false, { c: r.string() })
        .when((data) => data.c === 'y', { e: r.string() })
        .when((data) => data.e === undefined, { b: r.string().min(5) }),
      'taken',
    ],
    [
      'the skipped block repeats a field the object has',
      r
        .object({ a: look(), c: r.string(), b: r.string() })
        .when((data) => data.a === true, { c: r.string().transform(() => 'replaced') })
        .when((data) => data.c === 'y', { b: r.string().min(5) }),
      'free',
    ],
  ])('a skipped .when() leaves its fields unknown where %s', async (_, schema, who) => {
    const app = endpoint(schema, { body: (a) => ({ a, b: 'x', c: 'y', e: 'z' }), fields: 'a,b,c,e' });

    await app.submitRefuses(who as 'taken' | 'free', shortB);
    expect(await app.silentLookup()).toEqual(silent('a,b,c,e'));
  });

  it.each([
    ['the zone field', { z: r.timeZone() }],
    ['the date field', { at: r.string() }],
  ])('converts no local date and time where a skipped .when() repeats %s', async (_, fields) => {
    const app = endpoint(
      r.object({ a: look(), z: r.timeZone(), at: r.localDateTime({ field: 'z' }) }).when((data) => data.a === true, fields),
      { body: (a) => ({ a, z: 'UTC', at: '2026-10-07T14:30' }), fields: 'a,z,at' },
    );

    expect(await app.silentLookup()).toEqual(silent('a,z,at'));
  });

  it.each([
    ['threw for another reason', (data: object) => (data as { missing?: { x: boolean } }).missing!.x],
    ['was false', () => false],
  ])('a later condition reads the fields of a .when() whose condition %s', async (_, condition) => {
    const app = endpoint(
      r
        .object({ a: look(), b: r.string() })
        .when(condition, { c: r.string() })
        .when((data) => data.c === undefined, { b: r.string().min(5) }),
    );

    expect(await app.silentLookup()).toEqual(refused(shortB));
  });

  it('hides a date and time whose zone was not computed from the object around it', async () => {
    const app = endpoint(
      r
        .object({ n: r.object({ z: zoneOf(), t: r.localDateTime({ field: 'z' }) }), b: r.string() })
        .when((data) => !data.n.t.endsWith('Z'), { b: r.string().min(5) }),
      { body: (a) => ({ n: { z: a, t: '2026-10-07T14:30' }, b: 'x' }), fields: 'n.z,n.t,b' },
    );

    expect((await app.submit('taken')).status).toBe(200);
    expect((await app.submit('free')).status).toBe(200);
    expect(await app.silentLookup()).toEqual(silent('n.z,n.t,b'));
  });

  it('hides a date and time from the object around it where a skipped .when() and a later one repeat the field', async () => {
    const app = endpoint(
      r
        .object({
          n: r
            .object({ a: look(), z: r.timeZone(), at: r.localDateTime({ field: 'z' }) })
            .when((data) => data.a === true, { at: r.string() })
            .when(() => true, { at: r.string() }),
          b: r.string(),
        })
        .when((data) => !String(data.n.at).endsWith('Z'), { b: r.string().min(5) }),
      { body: (a) => ({ n: { a, z: 'UTC', at: '2026-10-07T14:30' }, b: 'x' }), fields: 'n.a,n.z,n.at,b' },
    );

    expect((await app.submit('taken')).status).toBe(200);
    expect((await app.submit('free')).status).toBe(200);
    expect(await app.silentLookup()).toEqual(silent('n.a,n.z,n.at,b'));
  });

  it('reports a real error beside a .when() value that was not computed, inside a union, as the submit does', async () => {
    const app = endpoint(
      r.object({
        a: r.union([r.object({ c: r.string().min(5) }).when(() => true, { d: look() }), r.integer()]),
      }),
      { body: (a) => ({ a: { c: 'x', d: a } }), fields: 'a,a.c' },
    );
    const error = refused({ 'a.c': ['The a.c field must be at least 5 characters.'] });

    expect(await app.submit('taken')).toEqual(error);
    expect(await app.submit('free')).toEqual(error);
    expect(await app.silentLookup()).toEqual(error);
  });

  it('keeps the check of an object from running where only a .when() value was not computed', async () => {
    const app = endpoint(
      r
        .object({ b: r.string() })
        .when(() => true, { a: look() })
        .custom((data) => !data.a, failsAtB),
    );

    await app.submitRefuses('taken', { b: ['check'] });
    expect(await app.silentLookup()).toEqual(silent());
  });

  it('compares no confirmation of a field a skipped .when() repeats', async () => {
    const app = endpoint(
      r
        .object({ a: look(), p: r.string(), p_confirmation: r.string() })
        .confirmed('p')
        .when((data) => data.a !== undefined, { p: r.string().min(9) }),
      { body: (a) => ({ a, p: 'x', p_confirmation: 'no' }), fields: 'a,p,p_confirmation' },
    );
    const error = refused({ p: ['The p field must be at least 9 characters.'] });

    expect(await app.submit('taken')).toEqual(error);
    expect(await app.submit('free')).toEqual(error);
    expect(await app.silentLookup()).toEqual(silent('a,p,p_confirmation'));
  });

  it('takes a .when() block that repeats the field with a rule of its own', async () => {
    const app = endpoint(
      r
        .object({ a: look(), c: r.string() })
        .when((data) => data.a === true, { c: r.integer() })
        .when(() => true, { a: r.string() })
        .when((data) => String(data.a).length > 0, { b: r.string().min(5) }),
      { body: (a) => ({ a, b: 'x', c: 'y' }), fields: 'a,b,c' },
    );

    expect(await app.submit('taken')).toEqual(refused({ c: ['The c field must be a number.'], ...shortB }));
    expect(await app.submit('free')).toEqual(refused(shortB));
    expect(await app.silentLookup()).toEqual(refused(shortB));
  });

  it.each([
    [
      'r.array()',
      r.object({ a: r.array(look()).custom((found) => !found.includes(true), 'list') }),
      (a: Who) => ({ a: [a, 'y'] }),
    ],
    [
      'r.list()',
      r.object({
        a: r
          .list(look())
          .min(1)
          .custom((found) => !found.includes(true), 'list'),
      }),
      (a: Who) => ({ a: `${a},y` }),
    ],
  ])('keeps the check of %s from running', async (_, schema, body) => {
    const app = endpoint(schema, { body });

    await app.submitRefuses('taken', { a: ['list'] });
    expect(await app.silentLookup()).toEqual(silent());
  });

  it('leaves the size rule of a list to report', async () => {
    const app = endpoint(r.object({ a: r.list(look()).min(3) }), { body: (a) => ({ a: `${a},y` }) });

    expect(await app.silentLookup()).toEqual(refused({ a: ['The a field must have at least 3 items.'] }));
  });

  it('lets no later option of a union decide, nor refuse', async () => {
    const app = endpoint(r.object({ a: r.union([look().custom((found) => !found), r.string().min(9)]) }));

    await app.submitRefuses('taken', { a: ['The a field is invalid.'] });
    expect(await app.silentLookup()).toEqual(silent());
  });

  it('lets no later option of a union stand in for the value', async () => {
    const app = endpoint(
      r.object({ a: r.union([look(), r.string()]), b: r.string() }).custom((data) => data.a === false, failsAtB),
    );

    await app.submitRefuses('taken', { b: ['check'] });
    expect(await app.silentLookup()).toEqual(silent());
  });

  it('a union option with a real error beside the value refuses', async () => {
    const app = endpoint(r.object({ a: r.union([r.object({ x: look(), z: r.integer() }), r.object({ y: r.string() })]) }), {
      body: (a) => ({ a: { x: a } }),
    });

    expect(await app.silentLookup()).toEqual(refused({ a: ['The a field is invalid.'] }));
  });

  it('on a submit, a union goes on to the next option after a failed async check', async () => {
    const app = endpoint(
      r.object({
        a: r.union([r.string().custom(async (value) => value !== 'taken'), r.string().transform((value) => value.toUpperCase())]),
      }),
    );
    const answer = await app.submit('taken');

    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ ok: { a: 'TAKEN' } });
  });

  const dates: Record<Who, string> = { taken: '2001-01-01T10:00', free: '2003-01-01T10:00', boom: '2002-01-01T10:00' };

  it.each([
    [
      'the zone field',
      r
        .object({ a: zoneOf(), at: r.localDateTime({ field: 'a' }) })
        .custom((data) => data.a !== 'UTC', { message: 'check', field: 'a' }),
      (a: Who) => ({ a, at: '2026-10-07T14:30' }),
      'taken',
      { a: ['check'] },
    ],
    [
      'the date field',
      r
        .object({
          z: r.timeZone(),
          a: r
            .localDateTime({ field: 'z' })
            .transform(async (value) => known(value.startsWith('2001') ? 'taken' : value.startsWith('2002') ? 'boom' : 'free')),
        })
        .custom((data) => !data.a, { message: 'check', field: 'a' }),
      (a: Who) => ({ z: 'UTC', a: dates[a] }),
      'taken',
      { a: ['check'] },
    ],
    [
      'the zone field a .when() reads',
      r.object({ a: zoneOf(), at: r.localDateTime({ field: 'a' }) }).when((data) => data.a !== 'UTC', { b: r.string().min(5) }),
      (a: Who) => ({ a, at: '2026-10-07T14:30', b: 'x' }),
      'free',
      shortB,
    ],
  ])('converts no local date and time where it is %s', async (_, schema, body, who, errors: Record<string, string[]>) => {
    const app = endpoint(schema, { body, fields: 'a,z,at,b' });

    await app.submitRefuses(who as 'taken' | 'free', errors);
    expect(await app.silentLookup()).toEqual(silent('a,z,at,b'));
  });

  it('leaves confirmed() to compare what was sent', async () => {
    const app = endpoint(r.object({ a: look(), c: r.string() }).confirmed('a', 'c'), {
      body: (a) => ({ a, c: 'no' }),
      fields: 'a,c',
    });

    expect(await app.silentLookup()).toEqual(refused({ c: ['The c does not match.'] }));
  });

  it.each([
    [
      'an optional value left out',
      r.object({ a: look().optional(), b: r.string() }).custom((data) => data.a !== undefined, failsAtB),
      () => ({ b: 'x' }),
    ],
    [
      'null of a nullable value',
      r.object({ a: look().nullable(), b: r.string() }).custom((data) => data.a !== null, failsAtB),
      () => ({ a: null, b: 'x' }),
    ],
  ])('runs the check of the object for %s', async (_, schema, body) => {
    const app = endpoint(schema, { body });

    expect(await app.silentLookup()).toEqual(refused({ b: ['check'] }));
  });

  it("keeps another field's error", async () => {
    const app = endpoint(r.object({ a: look(), b: r.string().min(5) }));

    expect(await app.silentLookup()).toEqual(refused(shortB));
  });

  it("inside another library's schema, the check after it is not told", async () => {
    // Ours is called without the request there, so the lookup does run.
    const wrapped = (inner: StandardSchemaV1): StandardSchemaV1 => ({
      '~standard': { version: 1, vendor: 'other', validate: (value) => inner['~standard'].validate(value) },
    });
    const closed = endpoint(wrapped(r.object({ a: look().custom((found) => !found, 'taken') })), { foreign: true });
    const opened = endpoint(
      wrapped(
        r.object({
          a: look()
            .custom((found) => !found, 'taken')
            .live(),
        }),
      ),
      {
        foreign: true,
      },
    );

    await closed.submitRefuses('taken', { a: ['taken'] });
    expect((await closed.live('taken')).answer).toEqual(silent());
    expect((await closed.live('free')).answer).toEqual(silent());
    expect((await opened.live('taken')).answer).toEqual(refused({ a: ['taken'] }));
    expect((await opened.live('free')).answer).toEqual(silent());
  });
});

describe("a live validation hides nothing in an app's own object", () => {
  // The field's own rule passes on what the app holds; a block repeats the field with a lookup inside it.
  const replaced = <T>(value: () => T) => r.value<unknown>(() => undefined).transform(value);
  const inner = () => r.object({ x: look() });
  const body = (a: Who) => ({ a: { x: a }, c: 'keep', b: 'x' });

  /** A live validation, then a submit whose block does not hold: the app's object is what the handler gets. */
  async function expectUntouched(value: Record<string, unknown>) {
    const before = Object.getOwnPropertyDescriptors(value);
    const app = endpoint(
      r.object({ a: replaced(() => value), c: r.string() }).when((data) => data.c === 'replace', { a: inner() }),
      { body: (a) => ({ a: { x: a }, c: 'replace' }) },
    );
    const plainSubmit = endpoint(
      r.object({ a: replaced(() => value), c: r.string() }).when((data) => data.c === 'replace', { a: inner() }),
      { body },
    );

    expect(await app.silentLookup()).toEqual(silent());
    expect(Object.getOwnPropertyDescriptors(value)).toEqual(before);
    const answer = await plainSubmit.submit('free');

    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ ok: { a: value, c: 'keep' } });
  }

  it('a constant a transform() returned', async () => {
    await expectUntouched({ x: 'constant' });
  });

  it('an entry of a lookup table', async () => {
    const table = { one: { x: 'first', y: 'second' } };

    await expectUntouched(table.one);
  });

  it('a frozen object', async () => {
    await expectUntouched(Object.freeze({ x: 'frozen' }));
  });

  it('what r.value() passed on, with two blocks repeating the field', async () => {
    const app = endpoint(
      r
        .object({ a: r.value<unknown>(() => undefined), b: r.string() })
        .when(() => true, { a: inner() })
        .when(() => true, { a: inner() }),
      { body },
    );

    expect(await app.silentLookup()).toEqual(silent());
  });

  it('a value a nested block put in the place of one with a lookup, seen by the object around', async () => {
    const value = { x: 'constant' };
    const app = endpoint(
      r
        .object({
          n: r.object({ a: inner() }).when(() => true, { a: replaced(() => value) }),
        })
        .when(() => true, { b: r.string() }),
      { body: (a) => ({ n: { a: { x: a } }, b: 'x' }) },
    );

    expect(await app.silentLookup()).toEqual(silent());
    expect(Object.getOwnPropertyDescriptor(value, 'x')?.value).toBe('constant');
  });
});

describe('a .when() condition in a live validation', () => {
  const live = { libraryOptions: { marmeon: { resolve: (Class: new () => unknown) => new Class(), ctx: {}, live: true } } };
  const isObject = (value: unknown) => (typeof value === 'object' && value !== null ? undefined : 'Send the flags.');

  it('does not throw over a raw value that a check left out of the live validation would have refused', async () => {
    const form = r
      .object({ flags: r.value<{ agree: boolean }>(isObject).custom(async (value) => typeof value.agree === 'boolean') })
      .when((data) => data.flags.agree, { note: r.string().required() });
    const sent = { flags: { agree: 'x' } };

    expect(await form['~standard'].validate(sent, live)).toEqual({ value: sent });
    expect(await form['~standard'].validate(sent)).toMatchObject({
      issues: [{ message: 'The flags field is invalid.', path: ['flags'] }],
    });
  });

  const WRONG = 'The condition of .when() returned a value of type number — only true and false count';
  const one = (() => 1) as unknown as () => boolean;

  it('leaves the block out for a truthy answer that the submit throws for, where a body may leave a check out', async () => {
    const form = r.object({ a: r.string().custom(async () => true) }).when(one, { note: r.string().required() });

    expect(await form['~standard'].validate({ a: 'x' }, live)).toEqual({ value: { a: 'x' } });
    await expect(form['~standard'].validate({ a: 'x' })).rejects.toThrow(WRONG);
  });

  it('throws for a truthy answer where no check can be left out', () => {
    const form = r.object({ a: r.string() }).when(one, { note: r.string().required() });

    expect(() => form['~standard'].validate({ a: 'x' }, live)).toThrow(WRONG);
  });

  it('throws for a truthy answer in the query, where every check that is left out leaves an issue', async () => {
    const queryLive = { libraryOptions: { marmeon: { live: true } } };
    const query = (ref: string) => ({ a: 'x', ...(ref ? { ref } : {}) });
    const form = r
      .query({
        a: r.string().optional(),
        ref: r
          .string()
          .custom(async () => true)
          .optional(),
      })
      .when(one, { note: r.string().required() });

    await expect(form['~standard'].validate(query(''), queryLive)).rejects.toThrow(WRONG);
    expect(await form['~standard'].validate(query('x'), queryLive)).toMatchObject({ issues: [{ path: ['ref'] }] });
  });

  describe.each([
    ['a synchronous object', () => r.string()],
    [
      'an object with an async field',
      () =>
        r
          .string()
          .custom(async () => true)
          .live(),
    ],
  ])('with a condition that throws, in %s', (_name, field) => {
    const form = () =>
      r.object({ a: field() }).when(
        () => {
          throw new Error('the condition failed');
        },
        { note: r.string().required() },
      );

    it.each([
      ['a body', live],
      ['a query', { libraryOptions: { marmeon: { live: true } } }],
    ])('leaves the block out in a live validation of %s', async (_kind, options) => {
      expect(await form()['~standard'].validate({ a: 'x' }, options)).toEqual({ value: { a: 'x' } });
    });
  });
});
