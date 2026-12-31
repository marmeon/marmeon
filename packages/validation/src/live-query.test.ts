// A live validation of a route with a query: nothing in its answer may depend on what a lookup in the query would find.
import type { StandardSchemaV1 } from '@marmeon/core';
import { defineRequest, HttpError, Router, ValidationError, type ContextOf, type ValidationHook } from '@marmeon/router';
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

const found = (value: boolean) => value;

const look = () => r.string().transform(known);

/** The query of most tests: the lookup, and a check of what it found. */
const looked = () => look().custom(found).optional();

type Who = 'taken' | 'free' | 'boom';

type Mode = 'reject' | 'fallback' | 'redirect';

interface Answer {
  readonly status: number;
  readonly body: string;
  readonly headers: readonly (readonly [string, string])[];
}

interface Options {
  readonly mode?: Mode;
  /** The URL's query for the value `who`. */
  readonly url?: (who: Who) => string;
  /** The body's schema or its factory; `null` for a route without one. */
  readonly schema?: unknown;
  /** Another library's query schema runs live too. */
  readonly live?: boolean;
  readonly hooks?: readonly ValidationHook[];
}

const byRef = (who: Who) => `?ref=${who}`;

const bodySchema = r.object({ b: r.string().min(5) });

/** The answer that says nothing: no content, and the headers name the field that was asked for. */
const silent: Answer = {
  status: 204,
  body: '',
  headers: [
    ['cache-control', 'no-store'],
    ['x-marmeon-validated', 'b'],
  ],
};

const refused = (errors: Record<string, readonly string[]>): Answer => ({
  status: 422,
  body: JSON.stringify(errors),
  headers: [],
});

/** The body's rules ran. */
const shortB = refused({ b: ['The b field must be at least 5 characters.'] });

const badRequest = (message: string): Answer => ({ status: 400, body: message, headers: [] });

const badQuery = (...keys: string[]) => badRequest(`Invalid query parameters: ${keys.map((key) => `"${key}"`).join(', ')}.`);

const noBodySchema = badRequest('A live validation needs a route with a request schema: this route validates no body.');

function endpoint(
  query: StandardSchemaV1,
  { mode = 'reject', url = byRef, schema = bodySchema, live = false, hooks = [] }: Options = {},
) {
  const Request_ = defineRequest({
    ...(schema === null ? {} : { schema: schema as typeof bodySchema }),
    query: query as never,
    queryOptions: { onInvalid: mode },
    ...(live ? { live } : {}),
  });

  class Controller {
    static request = Request_;
    handle(ctx: ContextOf<typeof Request_>) {
      return { q: ctx.query };
    }
  }

  const router = new Router({ resolve: (Class) => new (Class as new () => never)() }).load(
    openRoutes((Route) => {
      Route.post('/x', Controller);
    }),
  );

  for (const hook of hooks) router.beforeValidation(hook);

  const send = async (who: Who, isLive: boolean, b: string): Promise<Answer & { readonly lookups: number }> => {
    const request = new Request(`http://app.test/x${url(who)}`, {
      method: 'POST',
      body: JSON.stringify({ b }),
      headers: { 'content-type': 'application/json', ...(isLive ? { [VALIDATE_HEADER]: 'b' } : {}) },
    });
    let answer: Answer;

    lookups = 0;

    try {
      const response = await router.dispatch(router.routes[0]!, { request, params: {} });

      answer = { status: response.status, body: await response.text(), headers: [...response.headers] };
    } catch (error) {
      if (error instanceof ValidationError) answer = refused(error.errors as Record<string, string[]>);
      else if (error instanceof HttpError) answer = { status: error.status, body: error.message, headers: [] };
      else answer = { status: 500, body: (error as Error).message, headers: [] };
    }

    return { ...answer, lookups };
  };

  /** A live validation; its body is wrong unless `b` says otherwise. */
  const liveSend = async (who: Who, b = 'x') => {
    const { lookups: count, ...answer } = await send(who, true, b);

    return { answer, lookups: count };
  };

  const submit = async (who: Who) => {
    const { lookups: _, ...answer } = await send(who, false, 'long enough');

    return answer;
  };

  return {
    live: liveSend,
    submit,
    /** The danger: the ordinary request takes `taken` and refuses `free` by its query. */
    async submitRefusesFree() {
      expect((await submit('taken')).status, 'the submit takes taken').toBe(200);
      expect(await submit('free'), 'the submit refuses free').toEqual(badQuery('ref'));
    },
    /** The one answer of the live validation for a taken, a free and a failing lookup, none of which is made. */
    async silentLookup(b = 'x'): Promise<Answer> {
      const [taken, free, boom] = [await liveSend('taken', b), await liveSend('free', b), await liveSend('boom', b)];

      expect(free.answer, 'free answers as taken does').toEqual(taken.answer);
      expect(boom.answer, 'a failing lookup answers as taken does').toEqual(taken.answer);
      expect([taken.lookups, free.lookups, boom.lookups], 'the lookup ran in a live validation').toEqual([0, 0, 0]);

      return taken.answer;
    },
  };
}

/** A hand-written schema that refuses with an empty list of issues: every input with a key, or `{}` too. */
function refusesWithNoIssues({ empty = false } = {}): StandardSchemaV1 {
  return {
    '~standard': {
      version: 1,
      vendor: 'other',
      validate: (value: unknown) => (!empty && !Object.hasOwn(value as object, 'ref') ? { value: {} } : { issues: [] }),
    },
  };
}

/** A schema of another library that asks the lookup, and records how it was called. */
function foreign() {
  const calls: unknown[][] = [];
  const schema: StandardSchemaV1 = {
    '~standard': {
      version: 1,
      vendor: 'other',
      validate: async (...args: unknown[]) => {
        calls.push(args);
        const { ref } = args[0] as { ref?: string };

        if (ref === undefined) return { value: {} };

        return (await known(ref)) ? { value: { ref } } : { issues: [{ message: 'unknown', path: ['ref'] }] };
      },
    },
  };

  return { schema, calls };
}

/** A schema of another library that refuses `free` by throwing. */
function throwing(called: () => void): StandardSchemaV1 {
  return {
    '~standard': {
      version: 1,
      vendor: 'other',
      validate: (value: unknown) => {
        called();
        if ((value as { ref?: string }).ref === 'free') throw new HttpError(403, 'Not yours.');

        return { value: {} };
      },
    },
  };
}

describe('a lookup in the query of a live validation', () => {
  it.each([
    ['an async transform() and the custom() after it', r.query({ ref: looked() })],
    ['an async custom() alone', r.query({ ref: r.string().custom(known).optional() })],
  ])('is not made under reject: %s', async (_, query) => {
    const app = endpoint(query);

    await app.submitRefusesFree();
    expect(await app.silentLookup()).toEqual(silent);
    expect(await app.silentLookup('long enough')).toEqual(silent);
  });

  it("keeps the body's factory, a beforeValidation hook and a .live() rule from running behind it", async () => {
    let built = 0;
    let hooked = 0;
    let asked = 0;
    const app = endpoint(r.query({ ref: looked() }), {
      schema: () => {
        built++;

        return r.object({
          b: r
            .string()
            .custom(async () => {
              asked++;

              return true;
            })
            .live(),
        });
      },
      hooks: [
        () => {
          hooked++;
        },
      ],
    });

    expect((await app.submit('taken')).status).toBe(200);
    expect([built, hooked, asked]).toEqual([1, 1, 1]);
    expect(await app.submit('free')).toEqual(badQuery('ref'));
    expect([built, hooked, asked]).toEqual([1, 1, 1]);
    expect(await app.silentLookup()).toEqual(silent);
    expect([built, hooked, asked], 'factory, hook and .live() rule of the body').toEqual([1, 1, 1]);
  });

  it.each(['fallback', 'redirect'] as const)('is not made under %s, which goes on to the body', async (mode) => {
    const app = endpoint(r.query({ ref: looked() }), { mode });

    expect((await app.submit('boom')).body).toBe('the lookup failed');
    expect(await app.silentLookup()).toEqual(shortB);
  });

  it.each([
    ['a list from one key', r.query({ ref: r.array(look().custom(found)).default([]) }), byRef],
    ['a list from a repeated key', r.query({ ref: r.array(look().custom(found)).default([]) }), (w: Who) => `?ref=${w}&ref=${w}`],
    ['a union', r.query({ ref: r.union([r.string().custom(known), r.string().min(9)]).optional() }), byRef],
    [
      "the whole object's async transform()",
      r
        .query({ ref: r.string().optional() })
        .transform(async (data) => ({ ...data, ok: data.ref === undefined || (await known(data.ref)) }))
        .custom((data) => data.ok),
      byRef,
    ],
    [
      "the whole object's async custom()",
      r.query({ ref: r.string().optional() }).custom(async (data) => data.ref === undefined || known(data.ref)),
      byRef,
    ],
    [
      "the whole object's async custom() that reports at a field",
      r
        .query({ ref: r.string().optional() })
        .custom(async (data) => data.ref === undefined || known(data.ref), { message: 'unknown', field: 'ref' }),
      byRef,
    ],
  ])('is not made under reject in %s', async (_, query, url) => {
    const app = endpoint(query, { url });

    await app.submitRefusesFree();
    expect(await app.silentLookup()).toEqual(silent);
  });

  it('is not made for a .when() that reads the value', async () => {
    const app = endpoint(
      r.query({ ref: look().optional(), b: r.string().optional() }).when((data) => data.ref === false, { c: r.string().min(5) }),
      { url: (who) => `?ref=${who}&c=xx` },
    );

    expect(await app.submit('taken')).toEqual(badQuery('c'));
    expect(await app.submit('free')).toEqual(badQuery('c', 'ref'));
    expect(await app.silentLookup()).toEqual(silent);
  });

  it('leaves the 400 of another key to that key alone', async () => {
    const app = endpoint(r.query({ ref: looked(), page: r.integer().default(1) }), { url: (who) => `?ref=${who}&page=x` });

    expect(await app.silentLookup()).toEqual(badQuery('page'));
  });

  it('leaves a synchronous rule before the lookup to refuse the same key', async () => {
    const app = endpoint(r.query({ ref: r.string().min(9).transform(known).custom(found).optional() }));

    expect(await app.silentLookup()).toEqual(badQuery('ref'));
  });

  it('refuses a list with one item that a synchronous rule fails', async () => {
    const app = endpoint(r.query({ ref: r.array(r.string().min(3).transform(known).custom(found)).default([]) }), {
      url: (who) => `?ref=${who}&ref=x`,
    });

    expect(await app.silentLookup()).toEqual(badQuery('ref'));
  });

  it('answers 204 for an unknown key beside it', async () => {
    const app = endpoint(r.query({ ref: looked() }), { url: (who) => `?ref=${who}&zzz=1` });

    expect(await app.silentLookup()).toEqual(silent);
  });

  it.each([
    ['an unknown key', '?zzz=1', 'zzz'],
    ['__proto__', '?__proto__=1', '__proto__'],
    ['a synchronous rule that fails', '?page=x', 'page'],
  ])('still answers 400 as the submit does: %s', async (_, search, key) => {
    const app = endpoint(r.query({ ref: looked(), page: r.integer().default(1) }), { url: () => search });

    expect(await app.submit('taken')).toEqual(badQuery(key));
    expect(await app.silentLookup()).toEqual(badQuery(key));
  });

  it.each([
    ['no key in the URL', ''],
    ['only another key', '?page=2'],
    ['only the keys of a signed URL', '?expires=1&signature=aa'],
  ])("goes on to the body's rules: %s", async (_, search) => {
    const app = endpoint(r.query({ ref: looked(), page: r.integer().default(1) }), { url: () => search });

    expect(await app.silentLookup()).toEqual(shortB);
  });

  it('takes a default that goes through an async transform() for no broken query', async () => {
    const query = r.query({ ref: r.string().default('taken').transform(known).custom(found), page: r.integer().default(1) });

    expect(await endpoint(query, { url: () => '' }).silentLookup()).toEqual(shortB);
    expect(await endpoint(query, { url: () => '?page=2' }).silentLookup()).toEqual(silent);
  });

  it('still throws for a query that is not total', async () => {
    const app = endpoint(r.object({ ref: r.string() }));

    expect((await app.live('taken')).answer.body).toContain('must accept an empty query');
  });

  it.each([
    [
      'transform()',
      r.query({
        ref: look().custom(found).live().optional(),
      }),
    ],
    ['custom()', r.query({ ref: r.string().custom(known).live().optional() })],
  ])('is made where the %s says .live()', async (_, query) => {
    const app = endpoint(query);

    expect(await app.live('taken')).toEqual({ answer: shortB, lookups: 1 });
    expect(await app.live('free')).toEqual({ answer: badQuery('ref'), lookups: 1 });
  });

  it('shows the rules of a query no request, live or not', async () => {
    const app = endpoint(
      r.query({
        ref: r
          .string()
          .custom((_, { request }) => request === undefined)
          .optional(),
      }),
    );

    expect((await app.submit('taken')).status).toBe(200);
    expect((await app.live('taken')).answer).toEqual(shortB);
  });

  it('is not made where only the request says live: true', async () => {
    const app = endpoint(r.query({ ref: looked() }), { live: true });

    await app.submitRefusesFree();
    expect(await app.silentLookup()).toEqual(silent);
  });

  it('ends the live validation where only the default of a .when() field was left out', async () => {
    const app = endpoint(
      r
        .query({ ref: r.string().optional() })
        .when((data) => data.ref === undefined, { sort: r.string().default('taken').custom(known) }),
    );

    expect(await app.silentLookup()).toEqual(silent);
  });

  it.each(['unique', 'exists'] as const)('leaves %s() without .live() out of a query: 204', async (rule) => {
    class Users {
      query(): never {
        throw new Error('asked');
      }
    }

    const app = endpoint(r.query({ ref: r.string()[rule](Users, 'slug').optional() }));

    expect((await app.submit('taken')).body).toContain('asks the database');
    expect(await app.silentLookup()).toEqual(silent);
  });

  it('asks a unique().live() of a query as the submit does: there is no database for it', async () => {
    class Users {
      query(): never {
        throw new Error('asked');
      }
    }

    const app = endpoint(r.query({ ref: r.string().unique(Users, 'slug').live().optional() }));

    expect((await app.submit('taken')).body).toContain('asks the database');
    expect((await app.live('taken')).answer.body).toContain('asks the database');
  });
});

describe("another library's query schema in a live validation", () => {
  it('is not run under reject with a key: 204', async () => {
    const other = foreign();
    const app = endpoint(other.schema);

    await app.submitRefusesFree();
    other.calls.length = 0;
    expect(await app.silentLookup()).toEqual(silent);
    expect(other.calls).toHaveLength(0);
  });

  it("goes on to the body's rules without a key", async () => {
    const app = endpoint(foreign().schema, { url: () => '' });

    expect(await app.silentLookup()).toEqual(shortB);
  });

  it('runs with live: true, called as on the ordinary request', async () => {
    const other = foreign();
    const app = endpoint(other.schema, { live: true });

    expect(await app.live('taken')).toEqual({ answer: shortB, lookups: 1 });
    expect((await app.live('free')).answer).toEqual(badQuery('ref'));
    expect(other.calls.length).toBeGreaterThan(0);
    expect(other.calls.every((args) => args.length === 1)).toBe(true);
  });

  it('ends the live validation where our async custom() fails inside it, with live: true: 204', async () => {
    const ours = r.query({ ref: r.string().custom(known).optional() });
    const around: StandardSchemaV1 = {
      '~standard': { version: 1, vendor: 'other', validate: (value) => ours['~standard'].validate(value) },
    };
    const app = endpoint(around, { live: true });

    expect(await app.live('taken')).toEqual({ answer: shortB, lookups: 1 });
    expect(await app.live('free')).toEqual({ answer: silent, lookups: 1 });
  });

  it('is not run under fallback', async () => {
    const other = foreign();
    const app = endpoint(other.schema, { mode: 'fallback' });

    expect(await app.silentLookup()).toEqual(shortB);
    expect(other.calls).toHaveLength(0);
  });
});

const forbidden = () => new HttpError(403, 'Not yours.');

const forbiddenAnswer: Answer = { status: 403, body: 'Not yours.', headers: [] };

describe('a rule of the query that throws', () => {
  it.each(['fallback', 'redirect', 'reject'] as const)(
    'stops a live validation under %s as it stops the submit, before the factory and a hook',
    async (mode) => {
      let built = 0;
      let hooked = 0;
      const query = r.query({
        ref: r
          .string()
          .custom((value) => {
            if (value === 'free') throw forbidden();

            return true;
          })
          .optional(),
      });
      const app = endpoint(query, {
        mode,
        schema: () => {
          built++;

          return bodySchema;
        },
        hooks: [
          () => {
            hooked++;
          },
        ],
      });

      expect(await app.submit('free')).toEqual(forbiddenAnswer);
      expect((await app.live('free')).answer).toEqual(forbiddenAnswer);
      expect([built, hooked]).toEqual([0, 0]);
      expect((await app.live('taken')).answer).toEqual(shortB);
      expect([built, hooked]).toEqual([1, 1]);
    },
  );

  it.each(['fallback', 'reject'] as const)('stops it under %s without a key in the URL', async (mode) => {
    let closed = false;
    const query = r.query({ ref: r.string().optional() }).custom(() => {
      if (closed) throw forbidden();

      return true;
    });
    const app = endpoint(query, { mode, url: () => '' });

    expect((await app.submit('taken')).status).toBe(200);
    expect((await app.live('taken')).answer).toEqual(shortB);
    closed = true;
    expect(await app.submit('taken')).toEqual(forbiddenAnswer);
    expect((await app.live('taken')).answer).toEqual(forbiddenAnswer);
  });

  it.each([
    [
      'custom()',
      r.query({
        ref: r
          .string()
          .custom(async (value) => {
            await known(value);
            if (value === 'free') throw forbidden();

            return true;
          })
          .optional(),
      }),
    ],
    [
      'transform()',
      r.query({
        ref: r
          .string()
          .transform(async (value) => {
            await known(value);
            if (value === 'free') throw forbidden();

            return value;
          })
          .optional(),
      }),
    ],
  ])('does not stop it from an async %s, which is left out', async (_, query) => {
    const app = endpoint(query, { mode: 'fallback' });

    expect(await app.submit('free')).toEqual(forbiddenAnswer);
    expect(await app.silentLookup()).toEqual(shortB);
  });

  it('does not stop it from the schema of another library without live: true', async () => {
    let calls = 0;
    const app = endpoint(
      throwing(() => calls++),
      { mode: 'fallback' },
    );

    expect(await app.submit('free')).toEqual(forbiddenAnswer);
    calls = 0;
    expect((await app.live('free')).answer).toEqual(shortB);
    expect(calls).toBe(0);
  });

  it('stops it from the schema of another library with live: true', async () => {
    const app = endpoint(
      throwing(() => {}),
      { mode: 'fallback', live: true },
    );

    expect((await app.live('free')).answer).toEqual(forbiddenAnswer);
  });
});

describe('a check that waits for a left-out rule of the query', () => {
  const refuseTaken = (value: unknown) => {
    if (value === 'taken') throw forbidden();

    return true;
  };

  it.each([
    ['a custom() after it on the same rule', r.query({ ref: r.string().custom(known).custom(refuseTaken).optional() })],
    [
      'a custom() of the whole query',
      r.query({ ref: r.string().custom(known).optional() }).custom((data) => refuseTaken(data.ref)),
    ],
  ])('does not stop a live validation under fallback, not even by throwing: %s', async (_, query) => {
    const app = endpoint(query, { mode: 'fallback' });

    expect(await app.submit('taken')).toEqual(forbiddenAnswer);
    expect(await app.live('taken')).toEqual({ answer: shortB, lookups: 0 });
  });
});

describe('a .live() rule of a query under fallback', () => {
  it.each([
    [
      'transform()',
      r.query({
        ref: look().custom(found).live().optional(),
      }),
    ],
    ['custom()', r.query({ ref: r.string().custom(known).live().optional() })],
  ])('runs live: %s', async (_, query) => {
    const app = endpoint(query, { mode: 'fallback' });

    expect(await app.live('taken')).toEqual({ answer: shortB, lookups: 1 });
    expect(await app.live('free')).toEqual({ answer: shortB, lookups: 1 });
  });
});

describe('a URL without a key under reject', () => {
  it.each([
    [
      'an async rule of the whole query',
      r.query({ ref: r.string().optional() }).custom(async (data) => data.ref !== undefined || known('taken')),
    ],
    ['an async default', r.query({ ref: r.string().default('taken').transform(known) })],
  ])("goes on to the body's rules behind %s", async (_, query) => {
    const app = endpoint(query, { url: () => '' });

    expect(await app.silentLookup()).toEqual(shortB);
  });
});

describe('a route without a body schema', () => {
  it('refuses a live validation before its query is judged', async () => {
    const app = endpoint(r.query({ ref: looked() }), { schema: null });

    await app.submitRefusesFree();
    expect(await app.silentLookup()).toEqual(noBodySchema);
  });
});

describe('a query schema that refuses with an empty list of issues', () => {
  it('refuses the key on the ordinary request and with live: true', async () => {
    const app = endpoint(refusesWithNoIssues(), { live: true });

    expect(await app.submit('taken')).toEqual(badQuery('ref'));
    expect((await app.live('taken')).answer).toEqual(badQuery('ref'));
  });

  it('is not total when it refuses the empty query that way', async () => {
    const app = endpoint(refusesWithNoIssues({ empty: true }), { live: true });

    expect((await app.submit('taken')).body).toContain('must accept an empty query');
    expect((await app.live('taken')).answer.body).toContain('must accept an empty query');
  });
});

describe('the ordinary request', () => {
  it('counts a failed async custom() of the query, under fallback and under reject', async () => {
    const query = r.query({ ref: r.string().custom(known).optional() });

    expect((await endpoint(query, { mode: 'fallback' }).submit('free')).body).toBe(JSON.stringify({ q: {} }));
    expect(await endpoint(query).submit('free')).toEqual(badQuery('ref'));
  });
});
