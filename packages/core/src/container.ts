import { withCode } from './error-codes.ts';
import { describeKey, type Concrete, type Constructor, type InjectCheck, type Key, type Resolve } from './token.ts';

/** The read side of the container, handed to factories. */
export interface Resolver {
  make<T>(key: Key<T>): T;
}

export type Factory<T> = (resolver: Resolver) => T;

type Lifetime = 'transient' | 'singleton' | 'scoped' | 'instance';

interface Binding {
  /** What it was bound under — a class or a token. */
  readonly key: Key;
  readonly lifetime: Lifetime;
  /** The container the binding was registered on; singletons are built and cached there. */
  readonly owner: Container;
  readonly create: (container: Container, path: readonly Key[]) => unknown;
  /** A frozen, empty object of its own: what `bindingMark` hands out in place of the binding. */
  readonly mark: object;
}

const UNRESOLVABLE = Symbol.for('marmeon.injection.unresolvable');
const WARNINGS = Symbol.for('marmeon.injection.warnings');

/** Why the container could not resolve something — for messages and the solutions of the error page. */
export type ContainerErrorReason = 'unbound' | 'scoped' | 'no-injection-list' | 'circular' | 'undefined-dependency';

export interface ContainerErrorDetails {
  readonly reason: ContainerErrorReason;
  /** The binding or class that failed (`Mailer`, `ShowUserController`). */
  readonly key: string;
  /** The chain that asked for it, outermost first (`ShowUserController → UserService`). */
  readonly path: readonly string[];
  /** For `no-injection-list`: why the injection transform could not derive the list, if it said. */
  readonly injection?: string;
  /** For `undefined-dependency`: `make()` or `unbind()` itself was given `undefined`, rather than a class's injection list holding it. */
  readonly madeUndefined?: boolean;
}

export class ContainerError extends Error {
  override name = 'ContainerError';
  /** Why it failed — unset for errors built by hand. */
  readonly reason: ContainerErrorReason | undefined;
  /** The binding or class that failed. */
  readonly key: string | undefined;
  /** Who asked for it, outermost first. */
  readonly path: readonly string[];
  /** For `no-injection-list`: the injection transform's reason. */
  readonly injection: string | undefined;
  /** For `undefined-dependency`: `make()` or `unbind()` was given `undefined` directly. */
  readonly madeUndefined: boolean;

  constructor(message: string, details?: ContainerErrorDetails) {
    super(message);
    this.reason = details?.reason;
    this.key = details?.key;
    this.path = details?.path ?? [];
    this.injection = details?.injection;
    this.madeUndefined = details?.madeUndefined ?? false;
  }

  /** `ShowUserController → UserService`, or undefined when it was asked for directly. */
  get neededBy(): string | undefined {
    return this.path.length > 0 ? this.path.join(' → ') : undefined;
  }
}

/**
 * A class the container built whose constructor has a defaulted or optional parameter of an injectable type: the
 * container never injects it — the default applies (or `undefined`). Reported once per class (`Container.onWarning`).
 */
export interface InjectionWarning {
  /** The class's name. */
  readonly className: string;
  /** What the injection transform found, with file, line and parameter. */
  readonly message: string;
}

/**
 * The service container. Resolves classes through their `static inject` list (written by hand, or generated from the
 * constructor types — docs/container.md#where-the-lists-come-from) and interfaces through same-named tokens.
 *
 * Lifetimes:
 * - `bind`      — a new instance on every resolution
 * - `singleton` — one instance, built in the root container
 * - `scoped`    — one instance per scope (per request); resolving it outside a scope is an error
 * - `instance`  — a prebuilt value
 */
export class Container implements Resolver {
  readonly #parent: Container | undefined;
  readonly #bindings = new Map<unknown, Binding>();
  readonly #instances = new Map<unknown, unknown>();
  /**
   * A scope's built `scoped` services, keyed by the binding that built them: binding the key again builds anew. Weak, so a
   * long-lived scope lets go of a service whose binding was replaced.
   */
  readonly #scoped = new WeakMap<Binding, unknown>();
  /** The keys `unbind()` removed and nothing has bound since: `make` refuses them, a class too, instead of autowiring it. */
  readonly #unbound = new Set<unknown>();
  /** On the root: the chain of the build running right now. A `make` a factory kept and calls later continues from it. */
  #active: readonly Key[] = [];
  /** Root only: the classes whose injection warnings were reported, and who hears about them. */
  readonly #warned = new Map<Concrete, InjectionWarning[]>();
  readonly #warningListeners = new Set<(warning: InjectionWarning) => void>();

  /** @internal Made by the application, `createScope()` and the command line. */
  constructor(parent?: Container) {
    this.#parent = parent;
  }

  /** A child container for one unit of work (typically a request). Scoped bindings live here. */
  createScope(): Container {
    return new Container(this);
  }

  /** @internal Read by the framework. */
  get isScope(): boolean {
    return this.#parent !== undefined;
  }

  /**
   * @internal Hears about the injection warnings of classes this container — or a scope of it — builds: a defaulted or
   * optional constructor parameter of an injectable type, which is never injected. Once per class; returns `off`.
   */
  onWarning(listener: (warning: InjectionWarning) => void): () => void {
    const root = this.#root();

    root.#warningListeners.add(listener);

    return () => root.#warningListeners.delete(listener);
  }

  /** @internal The injection warnings of every class built so far — what the development error page lists. */
  get warnings(): readonly InjectionWarning[] {
    return [...this.#root().#warned.values()].flat();
  }

  #root(): Container {
    let container: Container = this;

    while (container.#parent) container = container.#parent;

    return container;
  }

  // -- Registration ----------------------------------------------------------

  // One signature with a union instead of class/factory overloads: TypeScript only
  // reports the *last* overload's error, which hid why a factory was rejected.
  bind<T, C extends Concrete<NoInfer<T>>>(key: Key<T>, target: Factory<NoInfer<T>> | (C & InjectCheck<C>)): this;
  bind(key: Key, target: Concrete | Factory<unknown>): this {
    return this.#register(key, 'transient', target);
  }

  singleton<C extends Concrete>(concrete: C & InjectCheck<C>): this;
  singleton<T, C extends Concrete<NoInfer<T>>>(key: Key<T>, target: Factory<NoInfer<T>> | (C & InjectCheck<C>)): this;
  singleton(key: Key, target?: Concrete | Factory<unknown>): this {
    return this.#register(key, 'singleton', target ?? (key as Concrete));
  }

  scoped<C extends Concrete>(concrete: C & InjectCheck<C>): this;
  scoped<T, C extends Concrete<NoInfer<T>>>(key: Key<T>, target: Factory<NoInfer<T>> | (C & InjectCheck<C>)): this;
  scoped(key: Key, target?: Concrete | Factory<unknown>): this {
    return this.#register(key, 'scoped', target ?? (key as Concrete));
  }

  instance<T>(key: Key<T>, value: NoInfer<T>): this {
    const id = idOf(key);

    this.#instances.set(id, value);
    this.#unbound.delete(id);
    this.#bindings.set(id, { key, lifetime: 'instance', owner: this, create: () => value, mark: Object.freeze({}) });

    return this;
  }

  /**
   * Removes the binding of `key`: `make(key)` then throws, a class too, until the key is bound again. A service built before
   * keeps what it was given. On a scope, or given anything but a class or a token, it throws K17. See `docs/container.md#removing-a-binding`.
   */
  unbind(key: Key): this {
    if (key === undefined) throw undefinedKey([], 'unbind');
    if (typeof key !== 'function' && (typeof key !== 'object' || key === null || typeof key.key !== 'symbol')) {
      throw new TypeError(withCode('K17', `unbind() takes a class or a token, not ${key === null ? 'null' : typeof key}.`));
    }

    if (this.isScope) {
      throw new TypeError(
        withCode(
          'K17',
          `unbind() works on the application's container, not on a scope: [${describeKey(key)}] stays bound for every scope. In a test, unbind in createTestApp(…, { override }).`,
        ),
      );
    }

    const id = idOf(key);

    this.#bindings.delete(id);
    this.#instances.delete(id);
    this.#unbound.add(id);

    return this;
  }

  /** Whether `key` is bound here or in a parent. A class never bound can still be autowired by `make`; one removed with `unbind()` cannot. */
  has(key: Key): boolean {
    return this.#findBinding(idOf(key)) !== undefined;
  }

  /**
   * @internal What `make(key)` would use now, as an opaque mark: the same object until the key is bound again, `undefined`
   * when it is not bound or was unbound. Builds nothing.
   */
  bindingMark(key: Key): object | undefined {
    return this.#findBinding(idOf(key))?.mark;
  }

  /**
   * Every key bound here or in a parent — classes and tokens, the nearest binding first. For tooling that lists or
   * completes what the app has (`marmeon tinker`); resolving stays `make`.
   */
  keys(): Key[] {
    const keys = new Map<unknown, Key>();

    for (let container: Container | undefined = this; container; container = container.#parent) {
      for (const [id, binding] of container.#bindings) if (!keys.has(id)) keys.set(id, binding.key);
    }

    return [...keys.values()];
  }

  // -- Resolution ------------------------------------------------------------

  /**
   * One signature, not overloads: with overloads, a class failing the `static inject`
   * check would silently fall through to a looser overload. Accepts tokens, classes and
   * `Key<T>` values from generic code; the list check applies whenever K is a class.
   */
  make<K extends Key<any>>(key: K & (K extends Constructor ? InjectCheck<K> : unknown)): Resolve<K> {
    if (key === undefined) throw undefinedKey([]);

    return this.#resolve(key, []) as Resolve<K>;
  }

  #resolve(key: Key, path: readonly Key[], singletonOrigin?: readonly Key[]): unknown {
    const id = idOf(key);
    const binding = this.#findBinding(id);

    // What is already there — an instance, a built singleton, this scope's built service — is handed out as it is: no chain to
    // track, nothing to allocate (the request path resolves dozens of these per request). Only what is built below can be circular.
    if (binding?.lifetime === 'instance') return binding.owner.#instances.get(id);
    if (binding?.lifetime === 'singleton' && binding.owner.#instances.has(id)) return binding.owner.#instances.get(id);
    if (binding?.lifetime === 'scoped' && this.#scoped.has(binding)) return this.#scoped.get(binding);
    if (path.some((seen) => idOf(seen) === id)) {
      throw new ContainerError(withCode('K4', `Circular dependency: ${[...path, key].map(describeKey).join(' → ')}.`), {
        reason: 'circular',
        key: describeKey(key),
        path: path.map(describeKey),
      });
    }

    const chain = [...path, key];

    if (!binding) {
      const root = this.#root();

      if (root.#unbound.size > 0 && root.#unbound.has(id)) {
        throw new ContainerError(withCode('K1', `No binding for [${describeKey(key)}]${neededBy(path)}: unbind() removed it.`), {
          reason: 'unbound',
          key: describeKey(key),
          path: path.map(describeKey),
        });
      }

      if (typeof key === 'function') return this.#within(chain, () => this.#build(key as Concrete, chain));
      throw new ContainerError(
        withCode('K1', `No binding for [${describeKey(key)}]${neededBy(path)}. Bind it in a service provider.`),
        {
          reason: 'unbound',
          key: describeKey(key),
          path: path.map(describeKey),
        },
      );
    }

    switch (binding.lifetime) {
      case 'transient':
        return this.#within(chain, () => binding.create(this, chain));

      case 'singleton': {
        // Built in the owning (root) container, so it can never capture request-scoped state.
        const { owner } = binding;

        if (!owner.#instances.has(id))
          owner.#instances.set(
            id,
            this.#within(chain, () => binding.create(owner, chain)),
          );

        return owner.#instances.get(id);
      }

      case 'scoped': {
        if (!this.isScope) {
          throw new ContainerError(
            withCode(
              'K2',
              `[${describeKey(key)}] is scoped and can only be resolved inside a scope (e.g. a request)${neededBy(singletonOrigin ?? path)}.` +
                (singletonOrigin?.length || path.length ? ' A singleton must not depend on a scoped service.' : ''),
            ),
            { reason: 'scoped', key: describeKey(key), path: (singletonOrigin ?? path).map(describeKey) },
          );
        }

        if (!this.#scoped.has(binding))
          this.#scoped.set(
            binding,
            this.#within(chain, () => binding.create(this, chain)),
          );

        return this.#scoped.get(binding);
      }
    }
  }

  /** Runs a build with `chain` as the active chain of the root, and puts the earlier one back. */
  #within<T>(chain: readonly Key[], build: () => T): T {
    const root = this.#root();
    const before = root.#active;

    root.#active = chain;
    try {
      return build();
    } finally {
      root.#active = before;
    }
  }

  #build(concrete: Concrete, chain: readonly Key[]): unknown {
    const inject = (concrete as { inject?: readonly Key[] }).inject;

    if (inject === undefined && concrete.length > 0) {
      // The injection transform attaches the reason when it could not derive a list.
      const reason = (concrete as unknown as Record<symbol, string | undefined>)[UNRESOLVABLE];

      throw new ContainerError(
        withCode(
          'K3',
          `[${describeKey(concrete)}] needs ${concrete.length} constructor argument(s) but has no injection list` +
            `${neededBy(chain.slice(0, -1))}. ` +
            (reason ??
              'Lists are generated from the constructor types by the Marmeon loader (app code), ' +
                '"marmeon package:build" or "marmeon discover" (packages).'),
        ),
        {
          reason: 'no-injection-list',
          key: describeKey(concrete),
          path: chain.slice(0, -1).map(describeKey),
          ...(reason ? { injection: reason } : {}),
        },
      );
    }

    // Inherited with the constructor — unless the class has a list of its own (its own constructor, analyzed by itself).
    const warnings =
      Object.hasOwn(concrete, WARNINGS) || !Object.hasOwn(concrete, 'inject')
        ? (concrete as unknown as Record<symbol, readonly string[] | undefined>)[WARNINGS]
        : undefined;

    if (warnings) this.#warn(concrete, warnings);
    // An import cycle between modules leaves an entry of the list undefined while the class is defined. Found here, at build time,
    // so the hot path of resolving a built service pays nothing.
    const missing = inject?.indexOf(undefined as never) ?? -1;

    if (missing !== -1) {
      throw new ContainerError(
        withCode(
          'K16',
          `[${describeKey(concrete)}] parameter ${missing + 1} of its constructor is undefined${neededBy(chain.slice(0, -1))}: the class it needs was not ` +
            `defined yet when ${describeKey(concrete)} was. Usually two modules import each other; let one read what the other exposes instead.`,
        ),
        { reason: 'undefined-dependency', key: describeKey(concrete), path: chain.slice(0, -1).map(describeKey) },
      );
    }

    return new concrete(...(inject ?? []).map((dependency) => this.#resolve(dependency, chain)));
  }

  /** Reports a built class's injection warnings — once per class, on the root. */
  #warn(concrete: Concrete, messages: readonly string[]): void {
    const root = this.#root();

    if (root.#warned.has(concrete)) return;
    const warnings = messages.map((message) => ({ className: describeKey(concrete), message }));

    root.#warned.set(concrete, warnings);
    for (const warning of warnings) for (const listener of root.#warningListeners) listener(warning);
  }

  #register(key: Key, lifetime: Exclude<Lifetime, 'instance'>, target: Concrete | Factory<unknown>): this {
    const create = isClass(target)
      ? (container: Container, chain: readonly Key[]) => container.#build(target, chain)
      : (container: Container, chain: readonly Key[]) => {
          // True from the call of an async factory until its promise settles: its `make` still belongs to this build.
          let pending = false;
          // A factory may keep `make` and call it later (a dispatcher builds listeners at dispatch time). It then continues the
          // build running at that moment, if any, so a real cycle is still found and a service that needs the factory's own
          // key is none. A singleton's factory keeps its chain for the message of a scoped service it reaches late.
          const value = (target as Factory<unknown>)({
            make: (dependency) => {
              const active = container.#root().#active;
              const path = active.length > 0 || !pending ? active : chain;

              if (dependency === undefined) throw undefinedKey(path);

              return container.#resolve(
                dependency,
                path,
                lifetime === 'singleton' && path.length === 0 ? chain : undefined,
              ) as never;
            },
          });

          if (value instanceof Promise) {
            pending = true;
            // A separate branch: the caller still sees the rejection.
            value.then(
              () => void (pending = false),
              () => void (pending = false),
            );
          }

          return value;
        };

    const id = idOf(key);

    this.#instances.delete(id); // re-binding replaces a cached singleton
    this.#unbound.delete(id);
    this.#bindings.set(id, { key, lifetime, owner: this, create, mark: Object.freeze({}) });

    return this;
  }

  #findBinding(id: unknown): Binding | undefined {
    const parent = this.#parent;

    return this.#bindings.get(id) ?? (parent ? parent.#findBinding(id) : undefined);
  }
}

function idOf(key: Key): unknown {
  return typeof key === 'function' ? key : key.key;
}

/** `make(undefined)` or `unbind(undefined)`: the class passed in was not defined yet when it was imported — an import cycle. */
function undefinedKey(path: readonly Key[], method: 'make' | 'unbind' = 'make'): ContainerError {
  return new ContainerError(
    withCode(
      'K16',
      `${method}() was given undefined${neededBy(path)}: the class was not defined yet when it was imported. Usually two modules import each other; let one read what the other exposes instead.`,
    ),
    { reason: 'undefined-dependency', key: 'undefined', path: path.map(describeKey), madeUndefined: true },
  );
}

function neededBy(path: readonly Key[]): string {
  return path.length ? ` (needed by ${path.map(describeKey).join(' → ')})` : '';
}

/** Native classes stringify as `class …`; factories are arrow or plain functions. */
function isClass(target: Concrete | Factory<unknown>): target is Concrete {
  return /^class[\s{]/.test(Function.prototype.toString.call(target));
}
