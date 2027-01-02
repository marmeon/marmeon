import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import { HttpError } from './errors.ts';
import {
  defineRequest,
  keepDefaultInQuery,
  ValidationError,
  parseQuery,
  queryInput,
  type ContextOf,
  type QueryOf,
} from './request-definition.ts';
import { claimResponse } from './response.ts';
import { Route } from './route.ts';
import { Router, type ResponseContext } from './router.ts';
import type { EmptyObject, HttpContext } from './types.ts';
import { toSearchParams, type Query } from './url.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

/** Whether `response` belongs to the request that got it from the router: another request is refused (an untracked response goes to both). */
function belongsToOneRequest(response: Response): boolean {
  try {
    claimResponse(response, {});

    return false;
  } catch {
    return true;
  }
}

const SORTS = ['name', '-name', 'last_login', '-last_login'] as const;

/** The query of the people list in the web app — every form a query field takes. */
const peopleQuery = v.object({
  q: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(60)), ''),
  sort: v.optional(v.picklist(SORTS), 'name'),
  page: v.optional(v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(1)), '1'),
  archived: v.optional(v.pipe(v.string(), v.parseBoolean()), 'false'),
  tag: v.optional(v.array(v.picklist(['admin', 'staff', 'guest'])), []),
  cursor: v.optional(v.string()),
});

const ListPeopleRequest = defineRequest({ query: peopleQuery });
const CanonicalPeopleRequest = defineRequest({ query: peopleQuery, queryOptions: { onInvalid: 'redirect' } });

class ListPeopleController {
  static request = ListPeopleRequest;
  handle(ctx: ContextOf<typeof ListPeopleRequest>) {
    return { query: ctx.query };
  }
}

const DatedRequest = defineRequest({
  query: v.object({ expires: v.optional(v.picklist(['soon', 'late']), 'soon') }),
  queryOptions: { onInvalid: 'redirect' },
});

const SealedRequest = defineRequest({
  query: v.object({ signature: v.optional(v.picklist(['one', 'two']), 'one') }),
  queryOptions: { onInvalid: 'redirect' },
});

class SealedController {
  static request = SealedRequest;
  handle(ctx: ContextOf<typeof SealedRequest>) {
    return { query: ctx.query };
  }
}

// The types refuse a loose object as a query schema; an untyped caller can still pass one.
const LooseRequest = defineRequest({
  query: v.looseObject({ sort: v.optional(v.picklist(['name', '-name']), 'name') }) as never,
  queryOptions: { onInvalid: 'redirect' },
});

class LooseController {
  static request = LooseRequest;
  handle() {
    return null;
  }
}

/** A field named like a signed-URL key, with no default, published through a JSON Schema converter. */
const publishing = (name: string) => {
  const schema = v.object({ [name]: v.optional(v.picklist(['one', 'two'])) });
  const standard = schema['~standard'];

  return {
    '~standard': {
      version: standard.version,
      vendor: standard.vendor,
      validate: standard.validate,
      jsonSchema: { input: () => ({ properties: { [name]: {} } }) },
    },
  } as unknown as typeof schema;
};

class DatedController {
  static request = DatedRequest;
  handle(ctx: ContextOf<typeof DatedRequest>) {
    return { query: ctx.query };
  }
}

const StrictPeopleRequest = defineRequest({ query: peopleQuery, queryOptions: { onInvalid: 'reject' } });
const ForbiddenStrictRequest = defineRequest({
  query: peopleQuery,
  queryOptions: { onInvalid: 'reject' },
  authorize: () => false,
});
let strictCalls = 0;

class StrictPeopleController {
  static request = StrictPeopleRequest;
  handle(ctx: ContextOf<typeof StrictPeopleRequest>) {
    strictCalls++;

    return { query: ctx.query };
  }
}

class ForbiddenStrictController {
  static request = ForbiddenStrictRequest;
  handle() {
    return null;
  }
}

class CanonicalPeopleController {
  static request = CanonicalPeopleRequest;
  handle(ctx: ContextOf<typeof CanonicalPeopleRequest>) {
    return { query: ctx.query };
  }
}

const parse = async (search: string) => parseQuery(peopleQuery, new URLSearchParams(search));

describe('query schema', () => {
  it('parses the query: defaults filled in, strings turned into numbers, booleans and lists', async () => {
    const parsed = await parse('q=%20ada%20&sort=-name&page=3&archived=true&tag=admin&tag=staff');

    expect(parsed.value).toEqual({ q: 'ada', sort: '-name', page: 3, archived: true, tag: ['admin', 'staff'] });
    expect(parsed.dropped).toEqual([]);
    expect((await parse('')).value).toEqual({ q: '', sort: 'name', page: 1, archived: false, tag: [] });
  });

  it('an invalid field falls back to its default — the others stay, nothing answers 422', async () => {
    const parsed = await parse('sort=DROP%20TABLE&page=0&q=ada&archived=maybe');

    expect(parsed.value).toEqual({ q: 'ada', sort: 'name', page: 1, archived: false, tag: [] });
    expect([...parsed.dropped].sort()).toEqual(['archived', 'page', 'sort']);
    // Without the fallback, the schema alone rejects it (what would be a 422).
    expect((await peopleQuery['~standard'].validate(queryInput(new URLSearchParams('sort=DROP%20TABLE')))).issues).toBeDefined();
  });

  it('reads a repeated key as a list', () => {
    expect(queryInput(new URLSearchParams('tag=a')).tag).toBe('a');
    expect(queryInput(new URLSearchParams('tag=a&tag=b')).tag).toEqual(['a', 'b']);

    const count = 50_000;
    const input = queryInput(new URLSearchParams('tag=x&'.repeat(count)));

    expect(input.tag).toHaveLength(count);
  });

  it('takes one value as a list of one where the schema wants a list, and drops a list where it wants one value', async () => {
    expect((await parse('tag=admin')).value.tag).toEqual(['admin']);
    expect((await parse('tag=admin&tag=root')).value.tag).toEqual([]);
    const twice = await parse('sort=-name&sort=name');

    expect(twice.value.sort).toBe('name');
    expect(twice.dropped).toEqual(['sort']);
  });

  it('leaves unknown keys and defaults out of the canonical query (what the page object carries)', async () => {
    const parsed = await parse('utm_source=mail&sort=name&q=ada&page=2');

    expect(parsed.canonical).toEqual({ q: 'ada', page: 2 });
    expect(parsed.defaults).toEqual({ q: '', sort: 'name', page: 1, archived: false, tag: [] });
    expect(parsed.dropped).toEqual(['utm_source']);
  });

  it('round-trip: what a link writes into the URL (toSearchParams) parses back to the same value — for every field form', async () => {
    const values: Query[] = [
      { q: 'Ada Lovelace', sort: '-last_login', page: 7, archived: true, tag: ['staff', 'guest'], cursor: 'eyJpZCI6M30' },
      { q: 'x&y=z?#', sort: 'name', page: 1, archived: false, tag: ['admin'] },
      { q: 'ümlaut ß', tag: [] },
      {},
    ];

    for (const value of values) {
      const parsed = await parse(toSearchParams(value).toString());

      expect(parsed.dropped).toEqual([]);
      expect(parsed.value).toEqual({ ...parsed.defaults, ...value });
    }
  });

  it('is no place for prototype pollution', async () => {
    const parsed = await parse('__proto__=x&constructor=y');

    expect(parsed.value).toEqual(parsed.defaults);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it('refuses a schema that an empty query fails, naming the field (the types refuse it first)', async () => {
    const partial = v.object({ page: v.string() });

    await expect(parseQuery(partial, new URLSearchParams('page=2'))).rejects.toThrow(
      "A query schema must accept an empty query — every field needs a default or must be optional ('page' is required)",
    );
  });

  describe('on a route', () => {
    const router = new Router().load(
      openRoutes((Route) => {
        Route.get('/people', ListPeopleController);
        Route.get('/members', CanonicalPeopleController);
        Route.post('/people', ListPeopleController); // a query schema on a POST: parsed too, never redirected
        Route.get('/strict', StrictPeopleController);
        Route.post('/strict', StrictPeopleController);
        Route.get('/forbidden', ForbiddenStrictController);
      }),
    );
    let seen: ResponseContext | undefined;
    const dispatch = (method: string, path: string) => {
      const route = router.routes.find((r) => r.path === path.split('?')[0] && r.methods.includes(method as 'GET'))!;

      return router.dispatch(
        route,
        { request: new Request(`http://app.test${path}`, { method }), params: {} },
        {
          toResponse: (result, ctx) => {
            seen = ctx;

            return Response.json(result);
          },
        },
      );
    };

    it('hands handle() the parsed query as ctx.query, and the response factory the page query', async () => {
      const response = await dispatch('GET', '/people?sort=-name&page=2&nope=1');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ query: { q: '', sort: '-name', page: 2, archived: false, tag: [] } });
      expect(seen?.pageQuery).toEqual({
        values: { sort: '-name', page: 2 },
        defaults: { q: '', sort: 'name', page: 1, archived: false, tag: [] },
      });
    });

    it('falls back to the default for ?sort=DROP TABLE — 200, never a 422', async () => {
      const response = await dispatch('GET', '/people?sort=DROP%20TABLE');

      expect(response.status).toBe(200);
      expect(((await response.json()) as { query: { sort: string } }).query.sort).toBe('name');
    });

    it('answers the redirect to the canonical URL as the response of one request', async () => {
      expect(belongsToOneRequest(await dispatch('GET', '/members?sort=nope&token=alice'))).toBe(true);
    });

    it("onInvalid: 'redirect' → 302 to the canonical URL, without the broken or unknown keys (GET only)", async () => {
      const response = await dispatch('GET', '/members?sort=DROP%20TABLE&q=ada&page=2&utm=x');

      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('/members?q=ada&page=2');
      expect((await dispatch('GET', '/members?sort=nope')).headers.get('location')).toBe('/members');
      // Valid (an explicit default is no error): no redirect.
      expect((await dispatch('GET', '/members?sort=name&q=ada')).status).toBe(200);
    });

    describe("onInvalid: 'redirect' on a signed URL", () => {
      const HEX = 'a'.repeat(64);
      const SIGNED = `expires=1&signature=${HEX}`;
      const invalid = (keys: string) => expect.objectContaining({ status: 400, message: `Invalid query parameters: ${keys}.` });

      it('lets a signed link with valid fields through — no redirect, handler runs', async () => {
        const response = await dispatch('GET', `/members?sort=-name&${SIGNED}`);

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ query: { q: '', sort: '-name', page: 1, archived: false, tag: [] } });
      });

      it('answers 400 naming the key of a signed link with an invalid field, never a 302', async () => {
        await expect(dispatch('GET', `/members?sort=nope&${SIGNED}`)).rejects.toEqual(invalid('"sort"'));
      });

      it('answers 400 for a signed HEAD with an invalid field', async () => {
        const members = router.routes.find((r) => r.path === '/members')!;
        const head = router.dispatch(members, {
          request: new Request(`http://app.test/members?sort=nope&${SIGNED}`, { method: 'HEAD' }),
          params: {},
        });

        await expect(head).rejects.toEqual(invalid('"sort"'));
      });

      it('answers 400 for a signed link with an unknown key', async () => {
        await expect(dispatch('GET', `/members?signature=${HEX}&nope=1`)).rejects.toEqual(invalid('"nope"'));
      });

      it('still redirects an unsigned URL with an invalid field', async () => {
        const response = await dispatch('GET', '/members?sort=nope&q=ada');

        expect(response.status).toBe(302);
        expect(response.headers.get('location')).toBe('/members?q=ada');
      });

      it('takes only the signature for a signed link: expires alone still redirects', async () => {
        const response = await dispatch('GET', '/members?sort=nope&expires=1');

        expect(response.status).toBe(302);
        expect(response.headers.get('location')).toBe('/members');
      });

      it('takes the signature without expires for a signed link (a forever link): 400', async () => {
        await expect(dispatch('GET', `/members?sort=nope&signature=${HEX}`)).rejects.toEqual(invalid('"sort"'));
      });

      it('answers 400, not a redirect, for a signed link to a schema that keeps unknown keys', async () => {
        const loose = new Router().load(openRoutes((Route) => Route.get('/loose', LooseController)));
        const send = (search: string) =>
          loose.dispatch(loose.routes[0]!, { request: new Request(`http://app.test/loose${search}`), params: {} });

        await expect(send(`?sort=nope&${SIGNED}`)).rejects.toEqual(invalid('"sort"'));
        // Without a signature the kept `expires` is a plain value: the redirect keeps it.
        expect((await send('?sort=nope&expires=1')).headers.get('location')).toBe('/loose?expires=1');
        expect((await send(`?sort=-name&${SIGNED}`)).status).toBe(204);
      });

      describe('a schema that takes the field', () => {
        it.each(['signature', 'expires'])(
          'counts an invalid %s without a default as dropped when its JSON Schema publishes it',
          async (name) => {
            class Publishing {
              static request = defineRequest({ query: publishing(name), queryOptions: { onInvalid: 'redirect' } });
              handle() {
                return null;
              }
            }
            const taking = new Router().load(openRoutes((Route) => Route.get('/p', Publishing)));
            const response = await taking.dispatch(taking.routes[0]!, {
              request: new Request(`http://app.test/p?${name}=bad`),
              params: {},
            });

            expect(response.status).toBe(302);
            expect(response.headers.get('location')).toBe('/p');
          },
        );

        it('counts an invalid expires as dropped: a redirect, and a 400 when the link carries a signature', async () => {
          const taking = new Router().load(openRoutes((Route) => Route.get('/dated', DatedController)));
          const send = (search: string) =>
            taking.dispatch(taking.routes[0]!, { request: new Request(`http://app.test/dated${search}`), params: {} });
          const response = await send('?expires=bad');

          expect(response.status).toBe(302);
          expect(response.headers.get('location')).toBe('/dated');
          await expect(send(`?expires=bad&signature=${HEX}`)).rejects.toEqual(invalid('"expires"'));
        });

        it('counts an invalid signature as dropped: a redirect, never skipped as a signed key', async () => {
          const taking = new Router().load(openRoutes((Route) => Route.get('/sealed', SealedController)));
          const response = await taking.dispatch(taking.routes[0]!, {
            request: new Request('http://app.test/sealed?signature=bad'),
            params: {},
          });

          expect(response.status).toBe(302);
          expect(response.headers.get('location')).toBe('/sealed');
        });
      });
    });

    it('redirects a canonical query to this site even when the request path begins with several slashes', async () => {
      const route = router.routes.find((r) => r.path === '/members')!;

      for (const path of ['//evil.example/x', '///evil.example/x', '/\\evil.example/x', '/\\/evil.example/x']) {
        const response = await router.dispatch(route, {
          request: new Request(`http://app.test${path}?sort=nope&q=ada&bad=1`),
          params: {},
        });

        expect(response.headers.get('location'), path).toBe('/evil.example/x?q=ada');
      }
    });

    it('parses the query of other methods too — and falls back there, never redirecting', async () => {
      const response = await dispatch('POST', '/people?sort=bad&page=4');

      expect(response.status).toBe(200);
      expect(((await response.json()) as { query: { sort: string; page: number } }).query).toMatchObject({
        sort: 'name',
        page: 4,
      });
    });

    it('keeps a raw URLSearchParams in ctx.query without a query schema', async () => {
      const raw = new Router().load(openRoutes((Route) => Route.get('/raw', (ctx) => ({ q: ctx.query.get('q') }))));
      const response = await raw.dispatch(raw.routes[0]!, { request: new Request('http://app.test/raw?q=ada'), params: {} });

      expect(await response.json()).toEqual({ q: 'ada' });
    });

    describe("onInvalid: 'reject'", () => {
      const outcome = async (method: string, path: string) => {
        strictCalls = 0;
        try {
          return { response: await dispatch(method, path), error: undefined };
        } catch (error) {
          return { response: undefined, error: error as HttpError };
        }
      };

      it('answers 400 naming an unknown key, and does not run the handler', async () => {
        const { error } = await outcome('GET', '/strict?srot=name');

        expect(error).toBeInstanceOf(HttpError);
        expect(error?.status).toBe(400);
        expect(error?.message).toBe('Invalid query parameters: "srot".');
        expect(strictCalls).toBe(0);
      });

      it('answers 400 naming a key with an invalid value, not the value', async () => {
        const { error } = await outcome('GET', '/strict?sort=DROP%20TABLE&page=2');

        expect(error?.status).toBe(400);
        expect(error?.message).toBe('Invalid query parameters: "sort".');
      });

      it('answers 400 for a repeated key of a scalar field', async () => {
        const { error } = await outcome('GET', '/strict?sort=name&sort=-name');

        expect(error?.status).toBe(400);
        expect(error?.message).toBe('Invalid query parameters: "sort".');
      });

      it('lets a valid query and an empty query through', async () => {
        const valid = await outcome('GET', '/strict?sort=-name&page=2&tag=admin');

        expect(strictCalls).toBe(1);
        const empty = await outcome('GET', '/strict');

        expect(valid.response?.status).toBe(200);
        expect(await valid.response?.json()).toEqual({
          query: { q: '', sort: '-name', page: 2, archived: false, tag: ['admin'] },
        });
        expect(empty.response?.status).toBe(200);
        expect(strictCalls).toBe(1);
      });

      it('never refuses the signature and expires of a signed URL, and keeps them out of ctx.query', async () => {
        const { response } = await outcome('GET', `/strict?sort=name&expires=1&signature=${'a'.repeat(64)}`);

        expect(response?.status).toBe(200);
        expect(await response?.json()).toEqual({ query: { q: '', sort: 'name', page: 1, archived: false, tag: [] } });
      });

      it('counts an empty value a schema rejects (Valibot toNumber) as invalid', async () => {
        const { error } = await outcome('GET', '/strict?page=');

        expect(error?.message).toBe('Invalid query parameters: "page".');
      });

      describe('a schema whose JSON Schema converter fails', () => {
        const SIGNED = `?expires=1&signature=${'a'.repeat(64)}`;
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);

        const withConverter = (input: () => unknown) => {
          const schema = v.object({ sort: v.optional(v.picklist(['name']), 'name') });
          const standard = schema['~standard'];
          const wrapped = {
            '~standard': {
              version: standard.version,
              vendor: standard.vendor,
              validate: standard.validate,
              jsonSchema: { input },
            },
          } as unknown as typeof schema;
          const request = defineRequest({ query: wrapped, queryOptions: { onInvalid: 'reject' } });

          class Converting {
            static request = request;
            handle() {
              return null;
            }
          }
          const converting = new Router().load(openRoutes((Route) => Route.get('/c', Converting)));

          return (search: string) =>
            converting
              .dispatch(converting.routes[0]!, { request: new Request(`http://app.test/c${search}`), params: {} })
              .catch((caught: unknown) => caught);
        };

        const flush = () => new Promise((resolve) => setImmediate(resolve));

        beforeEach(() => {
          unhandled.length = 0;
          process.on('unhandledRejection', onUnhandled);
        });
        afterEach(() => void process.off('unhandledRejection', onUnhandled));

        it.each([
          [
            'throws',
            () => {
              throw new Error('boom');
            },
          ],
          ['rejects', () => Promise.reject(new Error('later'))],
        ])('still refuses a stray key and passes a signed link when it %s', async (_name, input) => {
          const send = withConverter(input);

          expect(((await send('?srot=1')) as HttpError).status).toBe(400);
          expect(((await send(SIGNED)) as Response).status).toBe(204);
          await flush();
          await flush();
          expect(unhandled).toEqual([]);
        });

        it('reads the fields of an object under anyOf', async () => {
          const send = withConverter(() => ({ anyOf: [{ properties: { expires: {} } }] }));

          expect(((await send('?expires=garbage')) as HttpError).status).toBe(400);
        });

        it('is not asked when no signed key was dropped', async () => {
          let asked = 0;
          const send = withConverter(() => {
            asked++;

            return {};
          });

          await send('');
          await send('?srot=1');
          expect(asked).toBe(0);
          await send(SIGNED);
          expect(asked).toBe(1);
        });
      });

      it('lets an invalid expires of a Valibot field without a default through (the remaining miss)', async () => {
        const request = defineRequest({
          query: v.object({ expires: v.optional(v.picklist(['day', 'week'])) }),
          queryOptions: { onInvalid: 'reject' },
        });

        class Taking {
          static request = request;
          handle() {
            return null;
          }
        }
        const taking = new Router().load(openRoutes((Route) => Route.get('/t', Taking)));
        const response = await taking.dispatch(taking.routes[0]!, {
          request: new Request('http://app.test/t?expires=garbage'),
          params: {},
        });

        expect(response.status).toBe(204); // the handler ran: nothing refused it
      });

      it('names a repeated unknown key once', async () => {
        const { error } = await outcome('GET', '/strict?x=1&x=2');

        expect(error?.message).toBe('Invalid query parameters: "x".');
      });

      it('lists every key when a check over the whole object fails', async () => {
        const wholeObject = defineRequest({
          query: v.pipe(
            v.object({ a: v.optional(v.string(), '') }),
            v.check((input) => input.a === '' || input.a === 'ok'),
          ),
          queryOptions: { onInvalid: 'reject' },
        });

        class WholeController {
          static request = wholeObject;
          handle() {
            return null;
          }
        }
        const whole = new Router().load(openRoutes((Route) => Route.get('/whole', WholeController)));
        const error = await whole
          .dispatch(whole.routes[0]!, { request: new Request('http://app.test/whole?a=no&b=2'), params: {} })
          .catch((caught: HttpError) => caught);

        expect((error as HttpError).message).toBe('Invalid query parameters: "a", "b".');
      });

      it('exempts signature and expires only where the schema does not take them', async () => {
        const takes = defineRequest({
          query: v.object({ expires: v.optional(v.picklist(['soon', 'late']), 'soon') }),
          queryOptions: { onInvalid: 'reject' },
        });

        class TakesController {
          static request = takes;
          handle() {
            return null;
          }
        }
        const taking = new Router().load(openRoutes((Route) => Route.get('/takes', TakesController)));
        const error = await taking
          .dispatch(taking.routes[0]!, { request: new Request('http://app.test/takes?expires=garbage'), params: {} })
          .catch((caught: HttpError) => caught);

        expect((error as HttpError).status).toBe(400);
        expect((error as HttpError).message).toBe('Invalid query parameters: "expires".');
        expect((await outcome('GET', '/strict?signature=x&expires=1')).response?.status).toBe(200);
      });

      it('answers 400 before the body is validated', async () => {
        const withBody = defineRequest({
          schema: v.object({ name: v.string() }),
          query: peopleQuery,
          queryOptions: { onInvalid: 'reject' },
        });

        class BodyController {
          static request = withBody;
          handle() {
            return null;
          }
        }
        const posting = new Router().load(openRoutes((Route) => Route.post('/body', BodyController)));
        const error = await posting
          .dispatch(posting.routes[0]!, {
            request: new Request('http://app.test/body?srot=1', {
              method: 'POST',
              body: '{}',
              headers: { 'content-type': 'application/json' },
            }),
            params: {},
          })
          .catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(HttpError);
        expect(error).not.toBeInstanceOf(ValidationError);
        expect((error as HttpError).status).toBe(400);
      });

      it('refuses a request an interceptor claims, without calling the interceptor', async () => {
        let answered = 0;
        const claiming = new Router().load(openRoutes((Route) => Route.post('/claimed', StrictPeopleController)));

        claiming.intercept({
          claims: (request) => request.headers.has('x-upload'),
          answer: () => {
            answered += 1;

            return new Response('uploaded');
          },
        });
        const send = (path: string) =>
          claiming
            .dispatch(claiming.routes[0]!, {
              request: new Request(`http://app.test${path}`, { method: 'POST', headers: { 'x-upload': '1' } }),
              params: {},
            })
            .catch((caught: unknown) => caught);

        expect(((await send('/claimed?srot=1')) as HttpError).status).toBe(400);
        expect(answered).toBe(0);
        expect(((await send('/claimed')) as Response).status).toBe(200);
        expect(answered).toBe(1);
      });

      it('refuses __proto__', async () => {
        const { error } = await outcome('GET', '/strict?__proto__=x');

        expect(error?.status).toBe(400);
        expect(error?.message).toBe('Invalid query parameters: "__proto__".');
      });

      it('refuses on every method', async () => {
        const { error } = await outcome('POST', '/strict?srot=1');

        expect(error?.status).toBe(400);
      });

      it('escapes a key, shows at most five and cuts a long one to 40 characters', async () => {
        const escaped = await outcome('GET', '/strict?a%22%0Ab=1');

        expect(escaped.error?.message).toBe('Invalid query parameters: "a\\"\\nb".');
        expect(escaped.error?.message).not.toContain('\n');

        // JSON leaves U+2028, U+202E, U+009B and U+0085 as they are: the message shows them as \uXXXX.
        const invisible = [0x2028, 0x202e, 0x9b, 0x85].map((code) => String.fromCodePoint(code));
        const hidden = await outcome('GET', `/strict?a${invisible.map(encodeURIComponent).join('b')}c=1`);

        expect(hidden.error?.message).toBe('Invalid query parameters: "a\\u2028b\\u202eb\\u009bb\\u0085c".');
        for (const char of invisible) expect(hidden.error?.message).not.toContain(char);

        const many = await outcome('GET', '/strict?k1=1&k2=1&k3=1&k4=1&k5=1&k6=1');

        expect(many.error?.message).toBe('Invalid query parameters: "k1", "k2", "k3", "k4", "k5", ….');

        const long = await outcome('GET', `/strict?${'x'.repeat(100)}=1`);

        expect(long.error?.message).toBe(`Invalid query parameters: "${'x'.repeat(40)}".`);
      });

      it('answers 403 before 400 when authorize refuses', async () => {
        const { error } = await outcome('GET', '/forbidden?srot=1');

        expect(error?.status).toBe(403);
      });

      it('carries its translation key and the shown keys', async () => {
        const { error } = await outcome('GET', '/strict?srot=1');

        expect(error?.translation).toEqual({ key: 'marmeon.errors.query', params: { keys: '"srot"' } });
      });

      const register = (request: unknown) => {
        class Untyped {
          static request = request;
          handle() {
            return null;
          }
        }

        return () =>
          new Router().load(openRoutes((Route) => (Route.get as (path: string, action: unknown) => void)('/x', Untyped)));
      };

      it('refuses an unknown onInvalid at boot', () => {
        expect(register({ query: peopleQuery, queryOptions: { onInvalid: 'strict' } })).toThrow(
          `Route GET /x: queryOptions.onInvalid is "strict" — use 'fallback', 'redirect' or 'reject'.`,
        );
        expect(register({ query: peopleQuery, queryOptions: { onInvalid: 3 } })).toThrow('onInvalid is number');
        expect(register({ query: peopleQuery, queryOptions: 'reject' })).toThrow('queryOptions is string');
        expect(register({ query: peopleQuery, queryOptions: ['reject'] })).toThrow('queryOptions is an array');
        expect(register({ query: peopleQuery, queryOptions: null })).not.toThrow();
        expect(register({ query: peopleQuery, queryOptions: { onInvalid: null } })).not.toThrow();
        expect(register({ query: peopleQuery, queryOptions: { onInvalid: 'reject', extra: true } })).not.toThrow();
      });

      it("refuses 'reject' without a query schema at boot, and still accepts the other two", () => {
        expect(register({ queryOptions: { onInvalid: 'reject' } })).toThrow(
          "Route GET /x: queryOptions.onInvalid 'reject' needs a query schema",
        );
        expect(register({ queryOptions: { onInvalid: 'fallback' } })).not.toThrow();
        expect(register({ queryOptions: { onInvalid: 'redirect' } })).not.toThrow();
      });
    });

    it('refuses a GET route whose request validates a body — at boot, for code the types did not check', () => {
      const WithBody = defineRequest({ schema: v.object({ name: v.string() }) });

      class ShowWithBodyController {
        static request = WithBody;
        handle() {
          return null;
        }
      }
      expect(() =>
        new Router().load(
          openRoutes((Route) => (Route.get as (path: string, action: unknown) => void)('/show', ShowWithBodyController)),
        ),
      ).toThrow(
        'Route GET /show: a GET request has no body — validate its URL with `query` (defineRequest({ query })) — ShowWithBodyController has a body schema.',
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Type guarantees. Never called.
// ---------------------------------------------------------------------------

declare const GuestRoute: Route<EmptyObject>;

export function queryTypeTests(): void {
  // ctx.query is the schema's output, defaults filled in.
  expectTypeOf<QueryOf<ListPeopleController>>().toEqualTypeOf<{
    q: string;
    sort: 'name' | '-name' | 'last_login' | '-last_login';
    page: number;
    archived: boolean;
    tag: ('admin' | 'staff' | 'guest')[];
    cursor?: string | undefined;
  }>();
  GuestRoute.get('/people', ListPeopleController);

  // A body schema on a GET route: a GET request has no body.
  const ShowRequest = defineRequest({ schema: v.object({ name: v.string() }) });

  class ShowController {
    static request = ShowRequest;
    handle(ctx: ContextOf<typeof ShowRequest>) {
      return ctx.body.name;
    }
  }
  // @ts-expect-error -- 1: "a GET request has no body — validate its URL with `query` (defineRequest({ query }))"
  GuestRoute.get('/show', ShowController);
  GuestRoute.post('/show', ShowController); // fine on a POST

  // A query field without a default: an invalid one would have nothing to fall back to.
  // @ts-expect-error -- 2: "query fields need a default or must be optional: 'page' is required"
  defineRequest({ query: v.object({ page: v.string() }) });

  // A query field the URL can never fill: the URL has strings.
  // @ts-expect-error -- 3: "query fields are read from the URL as strings: 'page' does not take one — parse the string, …"
  defineRequest({ query: v.object({ page: v.optional(v.number(), 1) }) });

  // An output a link cannot write back into the URL.
  // @ts-expect-error -- 4: "query field 'since' cannot go back into a URL — a query value is a string, number, boolean or an array of them"
  defineRequest({ query: v.object({ since: v.optional(v.pipe(v.string(), v.toDate())) }) });

  // A handler that reads the raw query behind a query schema reads what is not there.
  class RawReader {
    static request = ListPeopleRequest;
    handle(ctx: HttpContext & { query: URLSearchParams }) {
      return ctx.query.get('q');
    }
  }
  // @ts-expect-error -- 5: ctx.query is the parsed query, not URLSearchParams
  GuestRoute.get('/raw', RawReader);

  // onInvalid is a union of three strings, not `string`.
  // @ts-expect-error -- 6: 'strict' is not an onInvalid value
  defineRequest({ query: peopleQuery, queryOptions: { onInvalid: 'strict' } });

  defineRequest({ query: peopleQuery, queryOptions: { onInvalid: 'reject' } });
  defineRequest({ schema: v.object({ name: v.string() }), query: peopleQuery, queryOptions: { onInvalid: 'reject' } });
  defineRequest({ queryOptions: { onInvalid: 'redirect' } });
}

describe('a field registered to keep its default', () => {
  const sort = v.optional(v.picklist(['name', '-name']), 'name');
  const page = v.optional(v.picklist(['1', '2']), '1');

  keepDefaultInQuery(sort);
  const schema = v.object({ sort, page });

  it('stays in the canonical query when the URL names it, and no other field does', async () => {
    const parsed = await parseQuery(schema, new URLSearchParams('sort=name&page=1'));

    expect(parsed.canonical).toEqual({ sort: 'name' });
    expect(parsed.value).toEqual({ sort: 'name', page: '1' });
  });

  it('is not added when the URL does not name it, or names it with a value that falls back', async () => {
    expect((await parseQuery(schema, new URLSearchParams(''))).canonical).toEqual({});
    expect((await parseQuery(schema, new URLSearchParams('sort=nope'))).canonical).toEqual({});
  });
});
