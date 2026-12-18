import { describe, expect, it } from 'vitest';
import { defineMiddleware, runPipeline } from './middleware.ts';
import { editableResponse, isPlatformResponse, ownResponse } from './response.ts';
import type { AnyMiddleware } from './types.ts';

const REFUSAL =
  'A response was read, locked or made for another request. Build a Response for each request instead of keeping one in a middleware or a variable.';

const alice = { request: new Request('http://localhost/a') };
const bob = { request: new Request('http://localhost/b') };

/** Runs one request through `middleware`; `onError` answers 500 and records what it was given. */
function runAs(
  who: { request: Request },
  middleware: readonly AnyMiddleware[],
  destination: (ctx: object) => Promise<Response> = async () => new Response('route'),
  errors: unknown[] = [],
) {
  return runPipeline(who, middleware, destination, {
    owner: who.request,
    onError: (error) => {
      errors.push(error);

      return new Response('error', { status: 500 });
    },
  });
}

describe('runPipeline claims what every layer returns', () => {
  it('refuses a response with a body that a middleware built for one request when it returns it for another', async () => {
    let cached: Response | undefined;
    const keeper = defineMiddleware(
      'Keeper',
      async () => (cached ??= new Response('a', { headers: { 'set-cookie': 's=alice' } })),
    );
    const errors: unknown[] = [];

    expect((await runAs(alice, [keeper], undefined, errors)).headers.get('set-cookie')).toBe('s=alice');
    const second = await runAs(bob, [keeper], undefined, errors);

    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe(REFUSAL);
    expect(second.status).toBe(500);
    expect(second.headers.get('set-cookie')).toBeNull();
  });

  it('never lets an outer middleware of the second request see the kept response', async () => {
    let cached: Response | undefined;
    const keeper = defineMiddleware('Keeper', async () => (cached ??= new Response('a')));
    let seen: Response | undefined;
    const outer = defineMiddleware('Outer', async (_ctx, next) => {
      seen = await next();
      editableResponse(seen).headers.set('x-who', 'bob');

      return seen;
    });

    const errors: unknown[] = [];

    await runAs(alice, [keeper]);
    await runAs(bob, [outer, keeper], undefined, errors);

    expect(errors.map((error) => (error as Error).message)).toEqual([REFUSAL]);
    expect(seen!.status).toBe(500);
    expect(seen).not.toBe(cached);
    expect(cached!.headers.get('x-who')).toBeNull();
  });

  it('refuses an owned body-less response a middleware kept', async () => {
    let cached: Response | undefined;
    const keeper = defineMiddleware('Keeper', async () => (cached ??= ownResponse(new Response(null, { status: 204 }))));
    const errors: unknown[] = [];

    expect((await runAs(alice, [keeper], undefined, errors)).status).toBe(204);
    expect((await runAs(bob, [keeper], undefined, errors)).status).toBe(500);
    expect((errors[0] as Error).message).toBe(REFUSAL);
  });

  it('still refuses after a clone replaced the stream of a kept response', async () => {
    let cached: Response | undefined;
    let calls = 0;
    const keeper = defineMiddleware('Keeper', async () => {
      cached ??= new Response('a');
      if (++calls === 2) cached.clone();

      return cached;
    });
    const errors: unknown[] = [];

    expect((await runAs(alice, [keeper], undefined, errors)).status).toBe(200);
    expect((await runAs(bob, [keeper], undefined, errors)).status).toBe(500);
    expect((errors[0] as Error).message).toBe(REFUSAL);
  });

  it('lets a body-less response the app built go to every request', async () => {
    const constant = new Response(null, { status: 204 });
    const keeper = defineMiddleware('Keeper', async () => constant);
    const errors: unknown[] = [];

    expect((await runAs(alice, [keeper], undefined, errors)).status).toBe(204);
    expect((await runAs(bob, [keeper], undefined, errors)).status).toBe(204);
    expect(errors).toEqual([]);
  });

  it('passes one request’s response through every layer in place', async () => {
    const made = ownResponse(new Response('page'));
    const layer = (name: string) =>
      defineMiddleware(name, async (_ctx, next) => {
        const answer = await next();

        editableResponse(answer).headers.set(`x-${name}`, 'yes');

        return answer;
      });
    const errors: unknown[] = [];

    const result = await runAs(alice, [layer('one'), layer('two'), layer('three')], async () => made, errors);

    expect(result).toBe(made);
    expect(errors).toEqual([]);
    expect(made.headers.get('x-one')).toBe('yes');
    expect(made.headers.get('x-three')).toBe('yes');
  });

  it('rejects without onError', async () => {
    let cached: Response | undefined;
    const keeper = defineMiddleware('Keeper', async () => (cached ??= new Response('a')));

    await runPipeline(alice, [keeper], async () => new Response('route'), { owner: alice.request });
    await expect(runPipeline(bob, [keeper], async () => new Response('route'), { owner: bob.request })).rejects.toThrow(REFUSAL);
  });

  it('refuses a layer that returns no Response', async () => {
    const nothing = defineMiddleware('Nothing', (async () => undefined) as never);
    const hollow = defineMiddleware('Hollow', (async () => ({})) as never);
    const lookalike = defineMiddleware('Lookalike', (async () => ({ body: null, status: 200 })) as never);
    const errors: unknown[] = [];

    for (const layer of [nothing, hollow, lookalike]) expect((await runAs(alice, [layer], undefined, errors)).status).toBe(500);
    expect(errors.map((error) => (error as Error).message)).toEqual([
      expect.stringContaining('Middleware "Nothing" returned undefined, which is not a platform Response'),
      expect.stringContaining('Middleware "Hollow" returned a value of type object, which is not a platform Response'),
      expect.stringContaining('Middleware "Lookalike" returned a value of type object, which is not a platform Response'),
    ]);
  });

  it('answers a layer that returns a revoked Proxy with an error at that layer, and does not take it for a Response', async () => {
    const { proxy, revoke } = Proxy.revocable({}, {});

    revoke();
    const layer = defineMiddleware('Revoked', (async () => proxy) as never);
    const errors: unknown[] = [];

    expect((await runAs(alice, [layer], undefined, errors)).status).toBe(500);
    expect(errors[0]).toBeInstanceOf(TypeError);
    expect((errors[0] as Error).message).toContain('revoked');
    expect(isPlatformResponse(proxy)).toBe(false);
  });

  it('refuses what the error handler hands back when it was made for another request', async () => {
    const kept = new Response('kept');
    const keeper = defineMiddleware('Keeper', async () => kept);
    const failing = defineMiddleware('Failing', async () => {
      throw new Error('boom');
    });

    await runAs(alice, [keeper]);

    await expect(
      runPipeline(bob, [failing], async () => new Response('route'), { owner: bob.request, onError: () => kept }),
    ).rejects.toThrow(REFUSAL);
  });

  it('refuses an error handler that returns no Response', async () => {
    const failing = defineMiddleware('Failing', async () => {
      throw new Error('boom');
    });

    await expect(
      runPipeline(alice, [failing], async () => new Response('route'), {
        owner: alice.request,
        onError: (() => undefined) as never,
      }),
    ).rejects.toThrow('The error handler returned undefined, which is not a platform Response');
  });

  it('refuses a destination without middleware that returns a kept response to a second request', async () => {
    const kept = new Response('kept');
    const errors: unknown[] = [];

    expect((await runAs(alice, [], async () => kept, errors)).status).toBe(200);
    expect((await runAs(bob, [], async () => kept, errors)).status).toBe(500);
    expect((errors[0] as Error).message).toBe(REFUSAL);
  });

  it('refuses a destination that returns no Response', async () => {
    const errors: unknown[] = [];

    expect((await runAs(alice, [], (async () => undefined) as never, errors)).status).toBe(500);
    expect((errors[0] as Error).message).toContain('returned undefined, which is not a platform Response');
  });

  it('refuses to run without an owner', async () => {
    let ran = false;
    const layer = defineMiddleware('Layer', async (_ctx, next) => {
      ran = true;

      return next();
    });

    await expect(runPipeline(alice, [layer], async () => new Response('route'), {} as never)).rejects.toThrow(TypeError);
    expect(ran).toBe(false);
  });
});
