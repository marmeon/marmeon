import { describe, expect, it } from 'vitest';
import { Container, errorCodeOf, REDACTED } from '@marmeon/core';
import { Gate } from './gate.ts';
import { SERVED_ROUTE, servedRouteOf, type Auth } from './auth.ts';
import { missingMiddleware } from './guard-stamp.ts';
import {
  bindRequestGuard,
  markNamingMiddleware,
  newRequestGuard,
  notedRequestGuard,
  noteRequestGuard,
  RequestGuard,
  routeGuardOf,
  withRequestGuard,
} from './request-guard.ts';

describe('making a RequestGuard', () => {
  it('is not something the container builds by itself: a scope without the binding refuses', () => {
    expect(() => new Container().createScope().make(RequestGuard)).toThrow(/RequestGuard is made by the container binding/);
    expect(() => new RequestGuard()).toThrow(/RequestGuard is made by the container binding/);
  });

  it('is one per scope once bound, and a fresh one for the next scope', () => {
    const container = new Container();

    bindRequestGuard(container);
    const one = container.createScope();

    expect(one.make(RequestGuard)).toBe(one.make(RequestGuard));
    expect(container.createScope().make(RequestGuard)).not.toBe(one.make(RequestGuard));
  });
});

describe('a gate and a middleware without the binding', () => {
  it('refuse instead of passing with an empty stamp', async () => {
    const gate = new Gate({ user: async () => ({ id: 1 }) } as never, (Class) => new (Class as new () => never)());

    class Policy {
      view() {
        return true;
      }
    }
    await expect(gate.allows(Policy, 'view')).rejects.toThrow(/RequestGuard/);
    await expect(Promise.resolve(gate.abilities(Policy, ['view']))).rejects.toThrow(/RequestGuard/);
    // With a resolver that has it, the same gate answers.
    expect(
      await new Gate(
        { user: async () => ({ id: 1 }) } as never,
        withRequestGuard((Class) => new (Class as new () => never)()),
      ).allows(Policy, 'view'),
    ).toBe(true);
  });
});

describe('the guard of a request', () => {
  it("is nobody's until a middleware names one", () => {
    expect(newRequestGuard().name).toBeUndefined();
  });

  it("lets the app's session guard and token guard follow each other", () => {
    const request = newRequestGuard();

    request.claim('web', 'authenticate()');
    request.claim('api', "authenticate('api')");
    expect(request.name).toBe('api');
  });

  it.each([
    ['a package guard after the app', 'web', 'office'],
    ['the app after a package guard', 'office', 'web'],
    ['the token guard after a package guard', 'office', 'api'],
    ['a package guard after another', 'office', 'shop'],
  ])('refuses %s with A9, naming both guards', (_what, first, second) => {
    const request = newRequestGuard();

    request.claim(first, 'authenticate()');
    expect(() => request.claim(second, 'authenticate()')).toThrow(new RegExp(`A9.*'${second}'.*'${first}'`));
    expect(request.name, 'the first stays').toBe(first);
  });

  it('takes the same guard twice', () => {
    const request = newRequestGuard();

    request.claim('office', 'guest()');
    expect(() => request.claim('office', 'authenticate()')).not.toThrow();
  });

  it("makes the app's middleware refuse a package guard's route with A9, and takes the route for the app's when nobody has named one", () => {
    const owned = newRequestGuard();

    owned.claim('office', 'authenticate()');
    expect(() => owned.requireApp('twoFactor()')).toThrow(/A9.*twoFactor\(\).*'office'/);

    const open = newRequestGuard();

    open.requireApp('confirmedPassword()');
    expect(open.name).toBe('web');
    expect(
      () => open.claim('office', 'authenticate()'),
      "a package guard cannot join a route the app's middleware has used",
    ).toThrow(/A9/);

    const token = newRequestGuard();

    token.claim('api', "authenticate('api')");
    token.requireApp('verified()');
    expect(token.name).toBe('api');
  });

  it("makes a package guard's middleware refuse another guard's route, and a route that no guard has claimed, with A9", () => {
    const own = newRequestGuard();

    own.claim('office', 'authenticate()');
    own.authenticated('office');
    expect(() => own.requireGuard('office', 'confirmedPassword()')).not.toThrow();

    const app = newRequestGuard();

    app.claim('web', 'authenticate()');
    expect(() => app.requireGuard('office', 'confirmedPassword()')).toThrow(/A9.*'office'.*'web'/);

    const other = newRequestGuard();

    other.claim('shop', 'authenticate()');
    expect(() => other.requireGuard('office', 'confirmedPassword()')).toThrow(/A9.*'office'.*'shop'/);

    expect(() => newRequestGuard().requireGuard('office', 'confirmedPassword()')).toThrow(/A9.*authenticate\(\)/);
  });

  it("makes a package guard's confirmation refuse a route the router stamped for it before its authenticate() ran (A9)", () => {
    const request = newRequestGuard();

    request.stamp('office');
    expect(() => request.requireGuard('office', 'confirmedPassword()')).toThrow(/A9.*has not run/);
    request.authenticated('office');
    expect(() => request.requireGuard('office', 'confirmedPassword()')).not.toThrow();
    const other = newRequestGuard();

    other.stamp('office');
    other.authenticated('shop');
    expect(() => other.requireGuard('office', 'confirmedPassword()'), "another guard's authenticate() does not count").toThrow(
      /A9/,
    );
  });

  it("admits a policy of the route's guard only: the app's two guards are one circle, a package guard another", () => {
    for (const [stamp, policy, admitted] of [
      ['office', 'web', false],
      ['office', 'shop', false],
      ['office', 'office', true],
      ['web', 'office', false],
      ['api', 'office', false],
      ['web', 'web', true],
      ['api', 'web', true],
    ] as const) {
      const request = newRequestGuard();

      request.claim(stamp, 'authenticate()');
      expect(request.admit(policy), `${policy} on ${stamp}`).toBe(admitted);
    }
  });

  it('admits every policy on a route no middleware named, and then refuses a middleware of an incompatible guard (A9)', () => {
    const request = newRequestGuard();

    expect(request.admit('web')).toBe(true);
    expect(request.name, 'a decision does not stamp').toBeUndefined();
    expect(() => request.claim('office', 'authenticate()')).toThrow(/A9.*'office'.*policy of 'web'/);
    expect(() => request.claim('api', "authenticate('api')")).not.toThrow();
    const guest = newRequestGuard();

    guest.admit('web');
    expect(() => guest.claim('office', 'guest()')).toThrow(/A9/);
    expect(() => newRequestGuard().claim('office', 'guest()')).not.toThrow();
  });

  it("refuses the app's token for another user than a policy of the app judged, comparing ids as text", () => {
    expect(() => newRequestGuard().appTokenAuthenticated({ id: 1 })).not.toThrow();

    const same = newRequestGuard();

    same.appSessionJudged({ id: 1 });
    expect(() => same.appTokenAuthenticated({ id: '1' })).not.toThrow();
    expect(() => same.appTokenAuthenticated({ id: 2 })).toThrow(/A9.*token belongs to another user/);

    const two = newRequestGuard();

    two.appSessionJudged({ id: 1 });
    two.appSessionJudged({ id: 2 });
    expect(() => two.appTokenAuthenticated({ id: 1 })).toThrow(/A9/);
    expect(() => two.appTokenAuthenticated({ id: 2 })).toThrow(/A9/);
  });

  it('stamps once, and again as the same guard, but never as another', () => {
    const request = newRequestGuard();

    request.stamp('office');
    expect(() => request.stamp('office')).not.toThrow();
    expect(() => request.stamp('web')).toThrow(/A9/);
    expect(request.name).toBe('office');
  });
});

describe("the guard a route's middleware list names", () => {
  const naming = (guard: string, name: string) => {
    const Named = class {};

    Object.defineProperty(Named, 'name', { value: name });
    markNamingMiddleware(Named, () => guard);

    return Named;
  };

  it("is the first naming middleware's, by class identity: a look-alike by name or shape names nothing", () => {
    const office = naming('office', 'authenticate:office');
    const lookAlike = Object.defineProperty(class {}, 'name', { value: 'authenticate:office' });

    expect(routeGuardOf([lookAlike, class {}])).toBeUndefined();
    expect(routeGuardOf([class {}, office])).toEqual({ guard: 'office' });
  });

  it('takes web and api together and the same guard twice, and reports any other pair as a conflict naming both', () => {
    expect(routeGuardOf([naming('api', 'a'), naming('web', 'b')])).toEqual({ guard: 'api' });
    expect(routeGuardOf([naming('office', 'a'), naming('office', 'b')])).toEqual({ guard: 'office' });
    for (const pair of [
      ['web', 'office'],
      ['office', 'web'],
      ['api', 'office'],
      ['office', 'shop'],
    ] as const) {
      expect(routeGuardOf([naming(pair[0], 'first'), naming(pair[1], 'second')]), pair.join()).toEqual({
        conflict: `first acts for the guard '${pair[0]}' and second for '${pair[1]}': a route belongs to one guard.`,
      });
    }
  });

  it('is worked out once per list', () => {
    let reads = 0;
    const Named = class {};

    markNamingMiddleware(Named, () => (reads++, 'office'));
    const list = Object.freeze([Named]);

    routeGuardOf(list);
    routeGuardOf(list);
    expect(reads).toBe(1);
  });
});

describe('describing the route a request is served by', () => {
  it('has nothing before the router dispatched one', () => {
    expect(newRequestGuard().describeRoute()).toBeUndefined();
  });

  it('gives the methods, the pattern and the name of a named route', () => {
    const request = newRequestGuard();

    request.served({ methods: ['POST'], path: '/act/:action', routeName: 'act' });
    expect(request.describeRoute()).toBe('POST /act/:action (act)');
  });

  it('leaves the name out of an unnamed route and joins its methods', () => {
    const request = newRequestGuard();

    request.served({ methods: ['GET', 'HEAD'], path: '/x', routeName: undefined });
    expect(request.describeRoute()).toBe('GET|HEAD /x');
  });

  it('describes the registered route of a generated one', () => {
    const request = newRequestGuard();
    const registered = { methods: ['GET'], path: '/settings', routeName: 'settings' };

    request.served({ methods: ['GET'], path: '/en/settings', routeName: 'settings.en', generatedFrom: registered });
    expect(request.describeRoute()).toBe('GET /settings (settings)');
  });

  it('masks a token-like segment of the pattern', () => {
    const request = newRequestGuard();
    const token = 'ab'.repeat(20);

    request.served({ methods: ['POST'], path: `/hooks/${token}/run`, routeName: undefined });
    expect(request.describeRoute()).toBe(`POST /hooks/${REDACTED}/run`);
  });
});

describe("the session proofs of the app next to the app's token", () => {
  /** A promise and what resolves it. */
  const gated = () => {
    let open!: () => void;
    const passed = new Promise<void>((resolve) => (open = resolve));

    return { open, passed };
  };
  const ada = { id: 1 };
  const alan = { id: 2 };
  const A9 =
    /\[marmeon:A9\].*confirmedPassword\(\) let the browser session through, but that does not count for the user of the token/s;

  it('passes a token with no proof', async () => {
    await expect(newRequestGuard().tokenRead(undefined, ada)).resolves.toBeUndefined();
  });

  it('refuses a proof of another user, in both orders', async () => {
    const proofFirst = newRequestGuard();

    expect(await proofFirst.proofPassed(undefined, 'confirmedPassword()', () => ada)).toBe(true);
    await expect(proofFirst.tokenRead(undefined, alan)).rejects.toThrow(A9);

    const tokenFirst = newRequestGuard();

    await tokenFirst.tokenRead(undefined, alan);
    await expect(tokenFirst.proofPassed(undefined, 'confirmedPassword()', () => ada)).rejects.toThrow(A9);
  });

  it("compares the ids 1 and '1' as one user", async () => {
    const request = newRequestGuard();

    await request.proofPassed(undefined, 'confirmedPassword()', () => ({ id: '1' }));
    await request.tokenRead(undefined, ada);
    expect(await request.proofPassed(undefined, 'confirmedPassword()', () => ({ id: '1' }))).toBe(true);
  });

  it('compares a proof that passes while the token read waits for an earlier one', async () => {
    const request = newRequestGuard();
    const slow = gated();

    await request.proofPassed(undefined, 'twoFactor()', async () => {
      await slow.passed;

      return ada;
    });
    const read = request.tokenRead(undefined, ada);

    expect(await request.proofPassed(undefined, 'confirmedPassword()', () => alan)).toBe(true);
    slow.open();
    await expect(read).rejects.toThrow(A9);
  });

  it('compares a proof that passes after the token read, and keeps no note of one that is nobody’s', async () => {
    const request = newRequestGuard();
    let asked = 0;

    await request.tokenRead(undefined, ada);

    expect(
      await request.proofPassed(undefined, 'confirmedPassword()', () => {
        asked++;

        return undefined;
      }),
    ).toBe(false);
    // A second token finds no proof left to ask.
    await request.tokenRead(undefined, alan);
    expect(asked).toBe(1);
  });

  it('refuses a proof that is nobody’s when the token is read', async () => {
    const request = newRequestGuard();

    await request.proofPassed(undefined, 'confirmedPassword()', () => undefined);
    await expect(request.tokenRead(undefined, ada)).rejects.toThrow(A9);
  });

  it('refuses when one of two proofs is another user’s', async () => {
    const request = newRequestGuard();

    await request.proofPassed(undefined, 'twoFactor()', () => ada);
    await request.proofPassed(undefined, 'confirmedPassword()', () => alan);
    await expect(request.tokenRead(undefined, ada)).rejects.toThrow(A9);
  });

  it('compares every proof with each token', async () => {
    const request = newRequestGuard();

    await request.proofPassed(undefined, 'confirmedPassword()', () => ada);
    await request.tokenRead(undefined, ada);
    await expect(request.tokenRead(undefined, alan)).rejects.toThrow(A9);
  });

  it('compares a later proof with every token read before it', async () => {
    const request = newRequestGuard();

    await request.tokenRead(undefined, ada);
    await request.tokenRead(undefined, alan);
    await expect(request.proofPassed(undefined, 'confirmedPassword()', () => alan)).rejects.toThrow(A9);
    await expect(request.proofPassed(undefined, 'confirmedPassword()', () => ada)).rejects.toThrow(A9);
  });

  it('throws the failure of loading a proof’s user, so nothing passes', async () => {
    const request = newRequestGuard();

    await request.proofPassed(undefined, 'confirmedPassword()', async () => {
      throw new Error('The user store is down.');
    });
    await expect(request.tokenRead(undefined, ada)).rejects.toThrow('The user store is down.');
  });

  it('compares within one guard only', async () => {
    const request = newRequestGuard();

    await request.proofPassed('office', 'confirmedPassword()', () => ada);
    await request.tokenRead(undefined, alan);
    await request.tokenRead('desk', alan);
    await expect(request.tokenRead('office', alan)).rejects.toThrow(
      /\[marmeon:A9\].*confirmedPassword\(\) of the guard 'office' let the browser session through.*authenticateToken\(\) read/s,
    );
  });

  it('compares within one guard only, the token first too', async () => {
    const request = newRequestGuard();
    const unasked = () => {
      throw new Error('asked');
    };

    await request.tokenRead('desk', alan);
    await request.tokenRead(undefined, alan);
    expect(await request.proofPassed('office', 'confirmedPassword()', unasked)).toBe(true);

    const own = newRequestGuard();

    await own.tokenRead('desk', alan);
    await own.tokenRead('office', ada);
    expect(await own.proofPassed('office', 'confirmedPassword()', () => ada)).toBe(true);
  });

  it("compares a package guard's proof that passes while its token is being read", async () => {
    const waiting = newRequestGuard();
    const slow = gated();

    await waiting.proofPassed('office', 'twoFactor()', async () => {
      await slow.passed;

      return ada;
    });
    const read = waiting.tokenRead('office', ada);

    expect(await waiting.proofPassed('office', 'confirmedPassword()', () => alan)).toBe(true);
    slow.open();
    await expect(read).rejects.toThrow(/of the guard 'office'/);

    const after = newRequestGuard();

    await after.tokenRead('office', ada);
    await expect(after.proofPassed('office', 'confirmedPassword()', () => alan)).rejects.toThrow(/of the guard 'office'/);
  });
});

describe('the RequestGuard of a request', () => {
  it('is found by the request itself', () => {
    const guard = newRequestGuard();
    const request = new Request('http://localhost/x');

    noteRequestGuard(request, guard);

    expect(notedRequestGuard(request)).toBe(guard);
    expect(notedRequestGuard(new Request('http://localhost/x'))).toBeUndefined();
    expect(notedRequestGuard(undefined)).toBeUndefined();
  });
});

describe('the error of a missing middleware', () => {
  it('names the call, what it needs, the route and the middleware, with the code A13', () => {
    const error = missingMiddleware('auth.endSignIn()', 'a signed-in user', 'authenticate()', 'POST /x (y)');

    expect(error.message).toBe(
      '[marmeon:A13] auth.endSignIn() needs a signed-in user — put the route POST /x (y) behind authenticate().',
    );
    expect(errorCodeOf(error)).toBe('A13');
  });

  it('names no route when the call runs outside a request', () => {
    expect(missingMiddleware('auth.endSignIn()', 'a signed-in user', 'authenticate()', undefined).message).toBe(
      '[marmeon:A13] auth.endSignIn() needs a signed-in user — put the route behind authenticate().',
    );
  });
});

describe('the route of an Auth that cannot describe it', () => {
  it('is no route, so the refusal is still thrown', () => {
    expect(servedRouteOf({} as unknown as Auth)).toBeUndefined();
    expect(
      servedRouteOf({
        [SERVED_ROUTE]: () => {
          throw new Error('no route');
        },
      } as unknown as Auth),
    ).toBeUndefined();
  });
});
