import { describe, expect, it } from 'vitest';
import { Container, ContainerError, token } from './index.ts';

interface Mailer {
  send(to: string): string;
}
const Mailer = token<Mailer>('Mailer');

interface Clock {
  now(): string;
}
const Clock = token<Clock>('Clock');

class FixedClock implements Clock {
  now() {
    return '09:00';
  }
}

class SmtpMailer implements Mailer {
  static inject = [Clock] as const;
  readonly #clock: Clock;
  constructor(clock: Clock) {
    this.#clock = clock;
  }

  send(to: string) {
    return `smtp → ${to} @ ${this.#clock.now()}`;
  }
}

class WelcomeService {
  static inject = [Mailer] as const;
  readonly mailer: Mailer;
  constructor(mailer: Mailer) {
    this.mailer = mailer;
  }
}

// Top-level on purpose: the injection transform (Vitest plugin) attaches why it cannot be injected.
class Money {
  constructor(_amount: number) {}
}

class Counter {
  static created = 0;
  readonly id = ++Counter.created;
}

describe('Container — bindings', () => {
  it('binds interfaces to implementations through tokens', () => {
    const container = new Container().bind(Clock, FixedClock).bind(Mailer, SmtpMailer);

    expect(container.make(WelcomeService).mailer.send('ada@example.com')).toBe('smtp → ada@example.com @ 09:00');
  });

  it('autowires unbound classes', () => {
    class NoDeps {}
    expect(new Container().make(NoDeps)).toBeInstanceOf(NoDeps);
  });

  it('builds transient bindings on every resolution', () => {
    const container = new Container().bind(Counter, Counter);

    expect(container.make(Counter)).not.toBe(container.make(Counter));
  });

  it('shares singletons', () => {
    const container = new Container().singleton(Counter);

    expect(container.make(Counter)).toBe(container.make(Counter));
  });

  it('resolves factories with access to the container', () => {
    const container = new Container().bind(Clock, FixedClock).singleton(Mailer, (c) => new SmtpMailer(c.make(Clock)));

    expect(container.make(Mailer).send('x')).toBe('smtp → x @ 09:00');
  });

  it('returns registered instances', () => {
    const clock = new FixedClock();

    expect(new Container().instance(Clock, clock).make(Clock)).toBe(clock);
  });

  it('replaces a cached singleton when re-bound', () => {
    const container = new Container().singleton(Clock, FixedClock);
    const first = container.make(Clock);

    container.singleton(Clock, FixedClock);
    expect(container.make(Clock)).not.toBe(first);
  });
});

describe('Container — scopes', () => {
  it('shares scoped instances within a scope, not across scopes', () => {
    const root = new Container().scoped(Counter);
    const a = root.createScope();
    const b = root.createScope();

    expect(a.make(Counter)).toBe(a.make(Counter));
    expect(a.make(Counter)).not.toBe(b.make(Counter));
  });

  it('refuses to resolve scoped bindings outside a scope', () => {
    const root = new Container().scoped(Counter);

    expect(() => root.make(Counter)).toThrow(/scoped and can only be resolved inside a scope/);
  });

  it('prevents singletons from capturing scoped services', () => {
    class RequestInfo {}
    class Cache {
      static inject = [RequestInfo] as const;
      constructor(_info: RequestInfo) {}
    }
    const root = new Container().scoped(RequestInfo).singleton(Cache);

    expect(() => root.createScope().make(Cache)).toThrow(/needed by Cache\)\. A singleton must not depend on a scoped service/);
  });

  it('sees scope-local instances, while the root does not', () => {
    const Request = token<{ url: string }>('Request');

    class Handler {
      static inject = [Request] as const;
      readonly url: string;
      constructor(request: { url: string }) {
        this.url = request.url;
      }
    }
    const root = new Container();
    const scope = root.createScope().instance(Request, { url: '/users/1' });

    expect(scope.make(Handler).url).toBe('/users/1');
    expect(() => root.make(Handler)).toThrow(/No binding for \[Request\] \(needed by Handler\)/);
  });

  it.each([
    ['scoped() again', (root: Container) => root.scoped(Counter)],
    ['unbind() and scoped()', (root: Container) => root.unbind(Counter).scoped(Counter)],
  ])('builds a scoped service anew in an open scope after the root binds it with %s', (_name, bindAgain) => {
    const root = new Container().scoped(Counter);
    const scope = root.createScope();
    const before = scope.make(Counter);

    bindAgain(root);

    const after = scope.make(Counter);

    expect(after).toBeInstanceOf(Counter);
    expect(after).not.toBe(before);
    expect(scope.make(Counter)).toBe(after);
  });

  it('builds a scoped service anew in an open scope after the root binds its key to another class', () => {
    const Service = token<object>('RebindScopedService');

    class First {}
    class Second {}
    const root = new Container().scoped(Service, First);
    const scope = root.createScope();

    expect(scope.make(Service)).toBeInstanceOf(First);

    root.scoped(Service, Second);

    expect(scope.make(Service)).toBeInstanceOf(Second);
  });

  it('keeps a scope its own scoped service when the root binds the key again, and renews the other scopes', () => {
    const root = new Container().scoped(Counter);
    const scope = root.createScope().scoped(Counter);
    const other = root.createScope();
    const own = scope.make(Counter);
    const inherited = other.make(Counter);

    root.scoped(Counter);

    expect(scope.make(Counter)).toBe(own);
    expect(other.make(Counter)).not.toBe(inherited);
  });

  it('builds a scoped service anew after the scope binds its own key again', () => {
    const scope = new Container().createScope().scoped(Counter);
    const before = scope.make(Counter);

    scope.scoped(Counter);

    expect(scope.make(Counter)).not.toBe(before);
  });

  it('builds singletons once, even when first requested from a scope', () => {
    const root = new Container().singleton(Counter);

    expect(root.createScope().make(Counter)).toBe(root.createScope().make(Counter));
  });

  it('lists the keys bound in it and its parents, each once (keys(), for tooling)', () => {
    const root = new Container().singleton(Mailer, SmtpMailer).instance(Clock, new FixedClock()).singleton(Counter);
    const scope = root.createScope().instance(Clock, { now: () => '10:00' });

    expect(root.keys()).toEqual([Mailer, Clock, Counter]);
    expect(scope.keys()).toEqual([Clock, Mailer, Counter]); // the scope's own binding first, the parent's Clock not twice
    expect(new Container().keys()).toEqual([]);
  });
});

describe('Container — errors', () => {
  it('names the dependency chain for missing bindings', () => {
    expect(() => new Container().bind(Clock, FixedClock).make(WelcomeService)).toThrow(
      'No binding for [Mailer] (needed by WelcomeService). Bind it in a service provider.',
    );
  });

  it('detects circular dependencies', () => {
    class A {
      static inject: unknown[] = [];
      constructor(_b: unknown) {}
    }
    class B {
      static inject = [A] as const;
      constructor(_a: A) {}
    }
    A.inject = [B];
    expect(() => new Container().make(A)).toThrow('Circular dependency: A → B → A.');
  });

  it('resolves with a fresh chain when a factory calls make after it returned', () => {
    class Hub {
      build: () => unknown;
      constructor(build: () => unknown) {
        this.build = build;
      }
    }
    class Listener {
      static inject = [Hub];
      constructor(_hub: Hub) {}
    }
    // The hub keeps `make` and builds the listener later, as a dispatcher does; the listener needs a hub of its own.
    const container = new Container().bind(Hub, (c) => new Hub(() => c.make(Listener)));
    const hub = container.make(Hub);

    expect(hub.build()).toBeInstanceOf(Listener);
  });

  it('reports a cycle that closes through a late make while another build runs', () => {
    class Hub {
      build: () => unknown;
      constructor(build: () => unknown) {
        this.build = build;
      }
    }
    class Self {
      static inject = [Hub] as const;
      constructor(hub: Hub) {
        hub.build();
      }
    }
    const container = new Container().bind(Hub, (c) => new Hub(() => c.make(Self)));

    expect(() => container.make(Self)).toThrow('Circular dependency: Self → Self.');
  });

  it('keeps an async factory in its chain until its promise settles', async () => {
    class Loop {}
    const container = new Container().bind(Loop, async (c) => {
      await Promise.resolve();

      return c.make(Loop);
    });

    await expect(container.make(Loop)).rejects.toThrow('Circular dependency: Loop → Loop.');
  });

  it('resolves two concurrent makes of an async factory', async () => {
    class Thing {}
    const container = new Container().bind(Thing, async () => {
      await Promise.resolve();

      return new Thing();
    });
    const [first, second] = await Promise.all([container.make(Thing), container.make(Thing)]);

    expect(first).toBeInstanceOf(Thing);
    expect(second).toBeInstanceOf(Thing);
  });

  it('starts a new chain for a make kept past the settled promise', async () => {
    class Again {}
    let kept: (() => unknown) | undefined;
    const container = new Container().bind(Again, async (c) => {
      kept = () => c.make(Again);
      await Promise.resolve();

      return 'built';
    });

    await container.make(Again);
    await expect(kept?.()).resolves.toBe('built');
  });

  it('keeps the singleton in the message of a scoped service a late make reaches', () => {
    class Request {}
    class Holder {
      get: () => unknown;
      constructor(get: () => unknown) {
        this.get = get;
      }
    }
    const container = new Container().scoped(Request).singleton(Holder, (c) => new Holder(() => c.make(Request)));

    expect(() => container.make(Holder).get()).toThrow('(needed by Holder). A singleton must not depend on a scoped service.');
  });

  it('still reports a cycle that closes while a factory runs', () => {
    class Loop {}
    const container = new Container().singleton(Loop, (c) => c.make(Loop));

    expect(() => container.make(Loop)).toThrow('Circular dependency: Loop → Loop.');
  });

  it('names the class and the parameter of a dependency that is undefined', () => {
    class Mailer {}
    class Notifier {}
    class Welcome {
      static inject = [Mailer, undefined, Notifier] as unknown as readonly [typeof Mailer, typeof Mailer, typeof Notifier];
      constructor(_mailer: Mailer, _second: Mailer, _notifier: Notifier) {}
    }
    class Page {
      static inject = [Welcome] as const;
      constructor(_welcome: Welcome) {}
    }
    const error = catching(() => new Container().make(Page));

    expect(error).toBeInstanceOf(ContainerError);
    expect(error).toMatchObject({ reason: 'undefined-dependency', key: 'Welcome', path: ['Page'] });
    expect((error as Error).message).toMatch(
      /^\[marmeon:K16\] \[Welcome\] parameter 2 of its constructor is undefined \(needed by Page\).*Usually two modules import each other/,
    );
    expect((error as Error).message).not.toContain("reading 'key'");
  });

  it('reports make(undefined), directly and from a factory', () => {
    const direct = catching(() => new Container().make(undefined as never));

    expect(direct).toMatchObject({ reason: 'undefined-dependency', path: [] });
    expect((direct as Error).message).toMatch(/^\[marmeon:K16\] make\(\) was given undefined:/);

    class Report {}
    const viaFactory = catching(() =>
      new Container().bind(Report, ({ make }) => make(undefined as never) as Report).make(Report),
    );

    expect(viaFactory).toMatchObject({ reason: 'undefined-dependency', path: ['Report'] });
    expect((viaFactory as Error).message).toContain('(needed by Report)');
  });

  it('names the dependency an import cycle between two modules left undefined', async () => {
    const { ShowUser } = await import('./__fixtures__/import-cycle/users.ts');
    const error = catching(() => new Container().make(ShowUser));

    expect(error).toMatchObject({ reason: 'undefined-dependency', key: 'Billing', path: ['ShowUser'] });
    expect((error as Error).message).toContain('[Billing] parameter 1');
    expect((error as Error).message).toContain('(needed by ShowUser)');
  });

  it('reports why the injection transform could not derive a list', () => {
    expect(() => new Container().make(Money)).toThrow(
      /\[Money\] needs 1 constructor argument\(s\) but has no injection list\. Cannot inject .*container\.test\.ts:\d+ — Money, parameter "_amount: number": only classes and tokens can be injected, not "number"/,
    );
  });

  it('explains classes that have constructor parameters but no injection list', () => {
    // Created at runtime, so the injection transform never sees it (like code outside the loader's reach).
    const Needy = new Function('return class Needy { constructor(clock) {} }')() as new (clock: Clock) => object;

    expect(() => new Container().make(Needy)).toThrow(ContainerError);
    expect(() => new Container().make(Needy)).toThrow(/\[Needy\] needs 1 constructor argument\(s\) but has no injection list/);
  });
});

describe('Container — what its errors say about themselves', () => {
  it('names the reason, the key and who asked for it', () => {
    const unbound = catching(() => new Container().bind(Clock, FixedClock).make(WelcomeService));

    expect(unbound).toMatchObject({ reason: 'unbound', key: 'Mailer', path: ['WelcomeService'], neededBy: 'WelcomeService' });

    class Scoped {}
    const scoped = catching(() => new Container().scoped(Scoped).make(Scoped));

    expect(scoped).toMatchObject({ reason: 'scoped', key: 'Scoped', path: [], neededBy: undefined });

    const listless = catching(() => new Container().make(Money));

    expect(listless).toMatchObject({ reason: 'no-injection-list', key: 'Money' });
    expect(listless.injection).toMatch(/only classes and tokens can be injected, not "number"/);

    class A {
      static inject: unknown[] = [];
      constructor(_b: unknown) {}
    }
    class B {
      static inject = [A] as const;
      constructor(_a: A) {}
    }
    A.inject = [B];
    expect(catching(() => new Container().make(A))).toMatchObject({ reason: 'circular', key: 'A', path: ['A', 'B'] });
  });
});

// A defaulted parameter is never injected — the transform marks the class, the container says so.
class WallClock {
  now() {
    return 'wall';
  }
}
class FakeWallClock extends WallClock {
  override now() {
    return 'fake';
  }
}
class Reminder {
  readonly clock: WallClock;
  constructor(clock: WallClock = new WallClock()) {
    this.clock = clock;
  }
}

describe('Container — injection warnings', () => {
  it('builds the class with its default, and reports the warning once per class — no error', () => {
    const container = new Container().instance(WallClock, new FakeWallClock());
    const heard: string[] = [];
    const off = container.onWarning((warning) => heard.push(`${warning.className}: ${warning.message}`));

    // The default wins over the binding: what the warning is about.
    expect(container.make(Reminder).clock.now()).toBe('wall');
    container.createScope().make(Reminder);
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatch(
      /^Reminder: Reminder \(.*container\.test\.ts:\d+\): the parameter "clock: WallClock = new WallClock\(\)" is defaulted, so the container never injects WallClock/,
    );
    expect(container.warnings.map((warning) => warning.className)).toEqual(['Reminder']);

    off();
    expect(new Container().make(WallClock)).toBeInstanceOf(WallClock); // no warning for a class without one
  });
});

function catching(fn: () => unknown): ContainerError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ContainerError) return error;
    throw error;
  }

  throw new Error('expected a ContainerError');
}

// ---------------------------------------------------------------------------
// Type-level guarantees — checked by `tsc`, not at runtime.
// ---------------------------------------------------------------------------

// Never called: the calls below would throw at runtime, only their types matter.
export function typeLevelTests(): void {
  const container = new Container();

  class NotAMailer {
    post() {}
  }
  // @ts-expect-error — NotAMailer does not implement Mailer.
  container.bind(Mailer, NotAMailer);

  // @ts-expect-error — the factory returns a Clock, not a Mailer.
  container.bind(Mailer, () => new FixedClock());

  class MissingDependency {
    static inject = [] as const;
    constructor(_clock: Clock) {}
  }
  // @ts-expect-error — `inject` forgot the Clock.
  container.singleton(MissingDependency);

  class Logger {
    log(_m: string) {}
  }
  class FileLogger extends Logger {
    path = '/tmp/app.log';
  }
  class SwappedRelated {
    static inject = [FileLogger, Logger] as const;
    constructor(_logger: Logger, _file: FileLogger) {}
  }
  // @ts-expect-error — swapped *related* dependencies are caught too (tuple check, not bivariant).
  container.make(SwappedRelated);

  // @ts-expect-error — resolving a Clock token never yields a Mailer.
  const wrong: Mailer = container.make(Clock);

  void wrong;

  // A token cannot bind itself — it needs an implementation:
  // @ts-expect-error — no concrete given for an interface token.
  container.singleton(Clock);
}

describe('Container — bindingMark', () => {
  class Service {}

  it('is the same object on two calls', () => {
    const container = new Container().singleton(Service);

    expect(container.bindingMark(Service)).toBeDefined();
    expect(container.bindingMark(Service)).toBe(container.bindingMark(Service));
  });

  it.each([
    ['bind', (container: Container) => container.bind(Service, Service)],
    ['singleton', (container: Container) => container.singleton(Service)],
    ['scoped', (container: Container) => container.scoped(Service)],
    ['instance', (container: Container) => container.instance(Service, new Service())],
  ])('is another object after %s of the key', (_name, rebind) => {
    const container = new Container().singleton(Service);
    const before = container.bindingMark(Service);

    rebind(container);
    expect(container.bindingMark(Service)).toBeDefined();
    expect(container.bindingMark(Service)).not.toBe(before);
  });

  it('is undefined for a key that is not bound, an autowirable class too', () => {
    expect(new Container().bindingMark(Service)).toBeUndefined();
  });

  it('is the mark of the parent binding on a scope, and changes with a binding of the scope', () => {
    const root = new Container().singleton(Service);
    const scope = root.createScope();

    expect(scope.bindingMark(Service)).toBe(root.bindingMark(Service));
    scope.instance(Service, new Service());
    expect(scope.bindingMark(Service)).not.toBe(root.bindingMark(Service));
  });

  it('is a frozen object that has nothing of the binding', () => {
    const mark = new Container().singleton(Service).bindingMark(Service)!;

    expect(Object.isFrozen(mark)).toBe(true);
    expect(Reflect.ownKeys(mark)).toEqual([]);
  });

  it('builds nothing', () => {
    let calls = 0;
    const container = new Container().singleton(Service, () => {
      calls++;

      return new Service();
    });

    container.bindingMark(Service);
    expect(calls).toBe(0);
  });
});

describe('Container — unbind', () => {
  class Gateway {
    readonly id = Math.random();
  }

  class Checkout {
    static inject = [Gateway] as const;
    readonly gateway: Gateway;
    constructor(gateway: Gateway) {
      this.gateway = gateway;
    }
  }

  const unbound = (key: string, neededBy = '') =>
    new RegExp(`^\\[marmeon:K1\\] No binding for \\[${key}\\]${neededBy}: unbind\\(\\) removed it\\.$`);

  function refused(container: Container, key: Parameters<Container['make']>[0], message: RegExp): void {
    let caught: unknown;

    try {
      container.make(key);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ContainerError);
    expect((caught as ContainerError).reason).toBe('unbound');
    expect((caught as ContainerError).message).toMatch(message);
  }

  it.each([
    ['a singleton that was built', (c: Container) => c.singleton(Mailer, SmtpMailer).bind(Clock, FixedClock).make(Mailer)],
    ['an instance', (c: Container) => c.instance(Mailer, { send: () => 'own' })],
    ['a transient binding', (c: Container) => c.bind(Mailer, () => ({ send: () => 'own' }))],
  ])('removes %s: has() is false, keys() lacks it and make() throws K1', (_name, bindIt) => {
    const container = new Container();

    bindIt(container);
    expect(container.has(Mailer)).toBe(true);
    expect(container.unbind(Mailer)).toBe(container);
    expect(container.has(Mailer)).toBe(false);
    expect(container.keys()).not.toContain(Mailer);
    refused(container, Mailer, unbound('Mailer'));
  });

  it('leaves a singleton built before with the instance it was given', () => {
    const container = new Container().singleton(Gateway).singleton(Checkout);
    const checkout = container.make(Checkout);

    container.unbind(Gateway);
    expect(container.make(Checkout)).toBe(checkout);
    expect(container.make(Checkout).gateway).toBe(checkout.gateway);
  });

  it('refuses a class that was bound, instead of autowiring it', () => {
    const container = new Container().singleton(Gateway);

    container.make(Gateway);
    container.unbind(Gateway);
    refused(container, Gateway, unbound('Gateway'));
  });

  it('refuses a class that was never bound, instead of autowiring a fresh one', () => {
    const container = new Container();

    container.unbind(Gateway);
    expect(container.has(Gateway)).toBe(false);
    refused(container, Gateway, unbound('Gateway'));
  });

  it('names the class that needs the removed one', () => {
    const container = new Container().unbind(Gateway);

    refused(container, Checkout, unbound('Gateway', ' \\(needed by Checkout\\)'));
  });

  it('is idempotent', () => {
    const container = new Container().unbind(Mailer).unbind(Mailer);

    expect(container.has(Mailer)).toBe(false);
    refused(container, Mailer, unbound('Mailer'));
  });

  it.each([
    ['bind', (c: Container) => c.bind(Gateway, Gateway)],
    ['singleton', (c: Container) => c.singleton(Gateway)],
    ['scoped', (c: Container) => c.scoped(Gateway)],
    ['instance', (c: Container) => c.instance(Gateway, new Gateway())],
  ])('resolves a class again after a new %s, and a second unbind refuses it again', (_name, bindAgain) => {
    const container = new Container().unbind(Gateway);

    bindAgain(container);
    expect(container.has(Gateway)).toBe(true);
    expect(container.createScope().make(Gateway)).toBeInstanceOf(Gateway);
    container.unbind(Gateway);
    expect(container.has(Gateway)).toBe(false);
    refused(container, Gateway, unbound('Gateway'));
  });

  it.each([
    ['bind', (c: Container) => c.bind(Mailer, () => ({ send: () => 'again' }))],
    ['singleton', (c: Container) => c.singleton(Mailer, () => ({ send: () => 'again' }))],
    ['scoped', (c: Container) => c.scoped(Mailer, () => ({ send: () => 'again' }))],
    ['instance', (c: Container) => c.instance(Mailer, { send: () => 'again' })],
  ])('resolves a token again after a new %s', (_name, bindAgain) => {
    const container = new Container().unbind(Mailer);

    bindAgain(container);
    expect(container.createScope().make(Mailer).send('x')).toBe('again');
  });

  it('lets a scope bind the removed key itself, and leaves the root without it', () => {
    const root = new Container().instance(Mailer, { send: () => 'root' });
    const scope = root.createScope();

    root.unbind(Mailer);
    scope.instance(Mailer, { send: () => 'scope' });
    expect(scope.make(Mailer).send('x')).toBe('scope');
    expect(root.has(Mailer)).toBe(false);
    refused(root, Mailer, unbound('Mailer'));
  });

  it('refuses undefined like make() does: K16', () => {
    expect(() => new Container().unbind(undefined as never)).toThrow(/^\[marmeon:K16\] unbind\(\) was given undefined/);
  });

  it.each([
    ['a string', 'Mailer', 'string'],
    ['null', null, 'null'],
    ['a number', 1, 'number'],
    ['a plain object', {}, 'object'],
    ['an object with a string key', { key: 'Mailer', name: 'Mailer' }, 'object'],
  ])('refuses %s, which is neither a class nor a token', (_name, key, word) => {
    const container = new Container();

    expect(() => container.unbind(key as never)).toThrow(TypeError);
    expect(() => container.unbind(key as never)).toThrow(
      new RegExp(`^\\[marmeon:K17\\] unbind\\(\\) takes a class or a token, not ${word}\\.$`),
    );
  });

  it('does not let a refused key make every other invalid key look removed', () => {
    const container = new Container();

    expect(() => container.unbind('Mailer' as never)).toThrow(TypeError);
    expect(() => container.make('Other' as never)).toThrow(
      '[marmeon:K1] No binding for [undefined]. Bind it in a service provider.',
    );
  });

  it('refuses a scope: K17, and nothing changes', () => {
    const root = new Container().singleton(Gateway);
    const scope = root.createScope();

    expect(() => scope.unbind(Gateway)).toThrow(TypeError);
    expect(() => scope.unbind(Gateway)).toThrow(
      /^\[marmeon:K17\] unbind\(\) works on the application's container, not on a scope: \[Gateway\]/,
    );
    expect(scope.has(Gateway)).toBe(true);
    expect(root.has(Gateway)).toBe(true);
    expect(scope.make(Gateway)).toBe(root.make(Gateway));
  });

  it('refuses a scope also for a key the scope bound itself', () => {
    const scope = new Container().createScope().instance(Mailer, { send: () => 'own' });

    expect(() => scope.unbind(Mailer)).toThrow(/^\[marmeon:K17\]/);
    expect(scope.has(Mailer)).toBe(true);
  });

  it('does not hand out to a scope made before what the scope had built', () => {
    const root = new Container().scoped(Gateway);
    const scope = root.createScope();
    const before = scope.make(Gateway);

    expect(scope.make(Gateway)).toBe(before);
    root.unbind(Gateway);
    refused(scope, Gateway, unbound('Gateway'));
  });

  it('has no binding mark after it, and another one after the key is bound again', () => {
    const container = new Container().singleton(Gateway);
    const before = container.bindingMark(Gateway);

    container.unbind(Gateway);
    expect(container.bindingMark(Gateway)).toBeUndefined();
    container.singleton(Gateway);
    expect(container.bindingMark(Gateway)).toBeDefined();
    expect(container.bindingMark(Gateway)).not.toBe(before);
  });
});
