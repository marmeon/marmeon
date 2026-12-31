import type { Application } from './application.ts';
import type { Duration } from './clock.ts';
import { channels, messageBase } from './channels.ts';
import type { InferOutput, StandardSchemaV1 } from './config/standard-schema.ts';
import type { Resolver } from './container.ts';
import { token } from './token.ts';

/**
 * Any class whose instances are events. The class itself is the event's identity.
 *
 * Give every event class its own ECMAScript private field — `readonly #event = true;`.
 * TypeScript types classes structurally, so without it `UserLoggedIn { user }` and
 * `UserLoggedOut { user }` are the *same type*, and `listen()` could not tell a listener
 * for one from a listener for the other. A `#private` field makes the class nominal.
 * (At runtime the dispatcher always matches by class; this is about the compile-time check.)
 */
export type EventClass<TEvent extends object = object> = abstract new (...args: any[]) => TEvent;

/**
 * A listener instance. `handle` is a property on purpose: the listener's method is
 * then checked contravariantly, so a listener for another event is a compile error.
 */
export interface Listener<TEvent> {
  readonly handle: (event: TEvent) => void | Promise<void>;
}

/** A listener class (built from the container, so it gets constructor injection) or a closure. */
export type ListenerLike<TEvent> = (new (...args: any[]) => Listener<TEvent>) | ((event: TEvent) => void | Promise<void>);

/**
 * Where and how a queued listener runs — its class's `static queue`. Its job is dispatched like any other: inside a
 * transaction it exists only once the transaction commits. See docs/events.md#queued-listeners.
 */
export interface QueuedListenerOptions {
  /** The queue (default: the connection's default queue). */
  readonly queue?: string;
  /** The queue connection (default: `QUEUE_DRIVER`). */
  readonly connection?: string;
  /** Run no earlier than this — seconds, or a duration, from 0 to 2147483647 seconds (about 68 years); anything else stops the start (Q4). The `sync` queue connection runs the listener without the delay and logs a warning, once per event and listener. */
  readonly delay?: Duration;
  /** Attempts in all (default 1: no retry). */
  readonly tries?: number;
  /** Time before the next attempt — seconds, or a duration; one value, or one per retry (the last repeats). */
  readonly backoff?: Duration | readonly Duration[];
}

/**
 * The static side of an event that queued listeners can listen to: a stable name (`static event`) and the schema of what is
 * queued of it — the event's own fields, as JSON (IDs, not records). See docs/events.md#queued-listeners.
 */
export interface QueueableEvent {
  /** The event's stable name — what the queue stores, never the class name: `'auth.registered'`. */
  readonly event: string;
  /**
   * What is queued of the event: checked against the event object itself, stored as JSON and read through the schema again
   * before the listener runs. It must not change the event. See docs/events.md#a-payload-the-schema-changes.
   */
  readonly schema: StandardSchemaV1;
}

/** What a queued listener's `handle()` gets: the output of the event's `static schema` — `handle(payload: EventPayload<typeof Registered>)`. */
export type EventPayload<E extends QueueableEvent> = InferOutput<E['schema']>;

/**
 * A queued listener class: `static queue`, `static listener` — its stable name, like `'user.send-welcome-mail'`, the one a
 * queued job carries (never the class name, which a rename or a minifier changes) — and `handle(payload)`, built through the
 * container where it runs (a worker).
 */
export type QueuedListenerClass<P = any> = { readonly queue: QueuedListenerOptions; readonly listener: string } & (new (
  ...args: any[]
) => { readonly handle: (payload: P) => void | Promise<void> });

/** The input type of a Standard Schema. */
type SchemaInput<S> = S extends StandardSchemaV1 ? NonNullable<S['~standard']['types']>['input'] : never;

/** Whether `T` survives `JSON.stringify` → `JSON.parse` unchanged (optional properties may be left out). */
export type IsJson<T> = 0 extends 1 & T ? true : false extends JsonMember<T> ? false : true;
/** Per member of a union (distributive): `{ id: number } | null` is JSON, `string | Date` is not. */
type JsonMember<T> = T extends string | number | boolean | null
  ? true
  : T extends readonly (infer E)[]
    ? IsJson<E>
    : T extends Date | RegExp | Map<any, any> | Set<any> | ((...args: any[]) => any) | bigint | symbol | undefined
      ? false
      : T extends object
        ? false extends { [K in keyof T]-?: IsJson<Exclude<T[K], undefined>> }[keyof T]
          ? false
          : true
        : false;

type HandleParameter<L> = L extends new (...args: any[]) => { readonly handle: (payload: infer P) => unknown } ? P : never;

/** What `listen(event, listener)` checks — a failed check is a type whose name says what is wrong (message-as-type). */
type ListenerFor<E extends EventClass, L> = L extends { readonly queue: unknown }
  ? QueuedListenerFor<E, L>
  : ListenerLike<InstanceType<E>>;

type QueuedListenerFor<E extends EventClass, L> = L extends { readonly queue: { readonly afterCommit: unknown } }
  ? { readonly queue: { readonly afterCommit: 'afterCommit is always on: queued listeners join the transaction — remove it' } }
  : E extends QueueableEvent
    ? IsJson<EventPayload<E>> extends false
      ? {
          readonly 'The static schema of a queued event describes JSON (strings, numbers, booleans, null, arrays, plain objects) — queue IDs, not records, Dates or Maps': EventPayload<E>;
        }
      : InstanceType<E> extends SchemaInput<E['schema']>
        ? EventPayload<E> extends HandleParameter<L>
          ? { readonly queue: QueuedListenerOptions; readonly listener: string }
          : {
              readonly 'handle() of a queued listener gets the event payload (its static schema), not the event: type it as EventPayload<typeof YourEvent>': EventPayload<E>;
            }
        : {
            readonly 'The static schema of a queued event reads the event object itself — the event class lacks a field the schema wants': SchemaInput<
              E['schema']
            >;
          }
    : {
        readonly queue: 'A queued listener (static queue) needs an event that can be queued — give the event class static event = "module.what-happened" and static schema. Job events (JobQueued …) never can: listen to them without static queue.';
      };

export interface ListenerBinding {
  readonly event: EventClass;
  readonly listener: ListenerLike<any> | QueuedListenerClass;
}

/**
 * Declares that `listener` handles `event` — for a module's `listeners` list:
 *
 * ```ts
 * defineModule({ name: 'user-profile', listeners: [listen(UserLoggedIn, RecordLastLogin)] });
 * ```
 *
 * A listener class with `static queue` is **queued**: the dispatch queues it as a job (`marmeon.listener`, needs
 * @marmeon/queue) and a worker runs it — with the event's payload (`EventPayload<typeof E>`, its `static schema`),
 * not the event object. Such an event needs `static event` and `static schema`.
 */
export function listen<E extends EventClass, L>(event: E, listener: L & ListenerFor<E, NoInfer<L>>): ListenerBinding {
  return { event, listener: listener as ListenerBinding['listener'] };
}

/** Which listeners handle which events. One per application. */
export class EventRegistry {
  readonly #listeners = new Map<EventClass, ListenerBinding['listener'][]>();

  listen<E extends EventClass, L>(event: E, listener: L & ListenerFor<E, NoInfer<L>>): this {
    const list = this.#listeners.get(event) ?? [];

    list.push(listener as ListenerBinding['listener']);
    this.#listeners.set(event, list);

    return this;
  }

  add(bindings: readonly ListenerBinding[]): this {
    for (const { event, listener } of bindings) this.listen(event, listener as never);

    return this;
  }

  /** @internal Listeners of the event's class and of every class it extends, most specific first. */
  listenersFor(event: object): ListenerBinding['listener'][] {
    return this.bindingsFor(event).map((binding) => binding.listener);
  }

  /** @internal Like {@link listenersFor}, with the class each listener was registered for. */
  bindingsFor(event: object): ListenerBinding[] {
    const found: ListenerBinding[] = [];

    for (let proto = Object.getPrototypeOf(event); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
      for (const listener of this.#listeners.get(proto.constructor) ?? []) found.push({ event: proto.constructor, listener });
    }

    return found;
  }

  /** Every registration, in order. */
  all(): ListenerBinding[] {
    return [...this.#listeners].flatMap(([event, listeners]) => listeners.map((listener) => ({ event, listener })));
  }
}

/**
 * @internal Bound by @marmeon/queue. Queues a queued listener. The dispatcher hands it the event, the class the
 * listener was registered for and the listener.
 */
export interface ListenerQueue {
  queue(event: object, registeredFor: EventClass, listener: QueuedListenerClass): Promise<void>;
}
/** @internal Bound by @marmeon/queue. */
export const ListenerQueue = token<ListenerQueue>('ListenerQueue');

/** Whether a listener is queued: a class with `static queue`. */
export function isQueuedListener(listener: unknown): listener is QueuedListenerClass {
  return (
    typeof listener === 'function' &&
    typeof (listener as { queue?: unknown }).queue === 'object' &&
    (listener as { queue?: unknown }).queue !== null
  );
}

/** The message when a queued listener exists but nothing can queue it. */
export function missingListenerQueue(listener: { readonly name: string }): string {
  return `${listener.name} is a queued listener (static queue), but this app has no queue — install and register @marmeon/queue (add it to the app: marmeon add queue; if the app does not boot yet: pnpm add -E @marmeon/queue@<version of your app>), or remove static queue to run it at the dispatch.`;
}

/** Sees every dispatched event first — and decides whether its listeners run (an `EventFake` in tests). */
export interface EventObserver {
  /** Called once per dispatch, before any listener; `false`: no listener runs. */
  observe(event: object): boolean;
}

export interface EventDispatcherOptions {
  /** Queues queued listeners — the app's {@link ListenerQueue}, if it has one. */
  readonly queue?: () => ListenerQueue | undefined;
  readonly observer?: EventObserver;
  /** The app its dispatches are reported for on the `marmeon:event` channel — the devtools record them there. */
  readonly app?: Application;
}

const dispatches = channels.event('event');

/** An event's name for the channel: its `static event`, else its class name. */
function eventName(event: object): string {
  const name = (event.constructor as { event?: unknown } | undefined)?.event;

  return typeof name === 'string' ? name : (event.constructor?.name ?? 'Object');
}

function listenerName(listener: ListenerBinding['listener']): string {
  return listener.name || '(anonymous)';
}

/**
 * Dispatches events: listeners run in registration order, each awaited; a queued listener is queued at its place, part of
 * the transaction around the dispatch. An error stops the dispatch and reaches the caller. Bound to the container that asked
 * for it, so in a request the listeners may use scoped services. See docs/events.md#dispatching-events.
 */
export class EventDispatcher {
  readonly #registry: EventRegistry;
  readonly #resolver: Resolver;
  readonly #options: EventDispatcherOptions;

  /** @internal Built by the container. */
  constructor(registry: EventRegistry, resolver: Resolver, options: EventDispatcherOptions = {}) {
    this.#registry = registry;
    this.#resolver = resolver;
    this.#options = options;
  }

  async dispatch<TEvent extends object>(event: TEvent): Promise<void> {
    const bindings = this.#registry.bindingsFor(event);
    // Seen before a test's fake decides (it may hold the listeners back): what was dispatched is what happened. Built only
    // while something listens — the observer slot stays the test's (EventFake), the channel is for everyone else.
    const { app } = this.#options;

    if (app && dispatches.hasSubscribers)
      dispatches.publish({
        ...messageBase(app),
        event,
        name: eventName(event),
        listeners: bindings.map(({ listener }) => listenerName(listener)),
      });
    if (this.#options.observer && !this.#options.observer.observe(event)) return;
    for (const { event: registeredFor, listener } of bindings) {
      if (isQueuedListener(listener)) {
        const queue = this.#options.queue?.();

        if (!queue) throw new Error(missingListenerQueue(listener));
        await queue.queue(event, registeredFor, listener);
      } else if (isListenerClass(listener)) await this.#resolver.make(listener).handle(event);
      else await (listener as (event: TEvent) => unknown)(event);
    }
  }
}

function isListenerClass(listener: ListenerBinding['listener']): listener is new (...args: any[]) => Listener<any> {
  return typeof listener.prototype?.handle === 'function';
}
