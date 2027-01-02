/**
 * The framework's observation points: TracingChannels `tracing:marmeon:<operation>:…` and the plain channels `marmeon:log`,
 * `marmeon:exception`, `marmeon:event` and `marmeon:browser.log` (docs/observability.md#the-channels). Every message names its app; nothing is built
 * without a subscriber; values are raw — whatever records or shows them redacts them first.
 */
import { channel as plainChannel, tracingChannel, type TracingChannel } from 'node:diagnostics_channel';
import { types } from 'node:util';
import type { Application } from './application.ts';
import { maskedFor, REDACTED } from './redact.ts';
import { currentJob, currentRequest, currentTask } from './request-context.ts';
import { shownFor } from './shown-errors.ts';
import { stackOf } from './thrown-name.ts';

/**
 * What every message carries.
 */
export interface MessageBase {
  /** The application the message is about — `channels.subscribe(app, …)` passes on only its own. */
  readonly app: Application;
  /** When it started (epoch ms, sub-millisecond: `performance.timeOrigin + performance.now()`). */
  readonly startedAt: number;
  /** The request it happened in (its `x-request-id`), if any. */
  readonly requestId?: string;
  /** The queued job it happened in (the job's id, stable over retries), if any. */
  readonly jobId?: string;
  /**
   * The scheduled task it happened in, if any: its real name. Show `currentTask()?.displayName` instead, and for a
   * `schedule.task` report its own `displayName`. See docs/scheduling.md#names.
   */
  readonly task?: string;
}

/**
 * What a traced operation knows once it ended — set before the `end` (and `error`) handlers run.
 */
export interface Ended {
  /** How long it took (ms). */
  durationMs?: number;
  /** Why it failed (set by Node's TracingChannel before `error`). */
  error?: unknown;
}

/**
 * `tracing:marmeon:http.request` — one request through the kernel, from the request id to the response's headers.
 */
export interface HttpRequestMessage extends MessageBase, Ended {
  readonly requestId: string;
  readonly method: string;
  /** The path as requested (no query string). */
  readonly path: string;
  /** The URL as requested, with its query string — raw: redact before recording or showing. */
  readonly url: string;
  /** The request's headers — raw (cookies, `authorization`): redact before recording or showing. */
  readonly headers: Headers;
  /**
   * The route pattern of the `Referer`, when it is a URL of this app that a route matches (`/invite/:code`) — set only while
   * something listens. Lets a subscriber mask the route's sensitive parameters in the header.
   */
  refererRoutePath?: string;
  /** `island` or `layer`: a region's request (`x-marmeon-region`). */
  readonly region?: string;
  /** Resolved in-process for another request — an island while its page renders, a layer's base for its deep link. */
  readonly inProcess: boolean;
  /** The matched route's name (`users.show`) — unnamed routes and unknown paths have none. */
  route?: string;
  /** The matched route's pattern (`/users/:user`) — OpenTelemetry's `http.route`. */
  routePath?: string;
  /** The action's class name (`ShowUserController`); none for a closure. */
  controller?: string;
  /** The response's status. */
  status?: number;
  /**
   * Where the response sends the browser — a redirect's `Location`, with a 409 the protocol's `x-marmeon-location` (a full
   * reload: a new build, or crossing the sign-in boundary), or with the 204 of a write a middleware turned away its
   * `x-marmeon-redirect` — raw: redact before recording.
   */
  location?: string;
  /** The route pattern of `location`, when it is a URL of this app that a route matches — as {@link refererRoutePath}. */
  locationRoutePath?: string;
  /** With a 409 and a location: why the browser reloads (`x-marmeon-reload`: `version`, `foreign`, `history`). */
  reload?: string;
  /** The page or island it answered with — set only while something listens (the devtools). */
  page?: PageSummary;
  /** The body, as the app read it (never read for this — unset when nothing read it) — raw: redact before recording. */
  input?: Readonly<Record<string, unknown>>;
}

/**
 * What a request answered with when it was a page (a view, a layer) or an island: its view, and how big each prop was.
 */
export interface PageSummary {
  /** The view (`users/Show`). */
  readonly component: string;
  /** Each prop sent and the bytes of its JSON — the shared ones included. */
  readonly props: Readonly<Record<string, number>>;
  /** A partial reload's props (`only`), if it named them. */
  readonly only?: readonly string[];
  /** A partial reload's left-out props (`except`). */
  readonly except?: readonly string[];
  /** The props deferred to later requests, by group. */
  readonly deferred?: Readonly<Record<string, readonly string[]>>;
  /** Sent props that are shared (`SharedData`), not the controller's own. */
  readonly shared?: readonly string[];
  /** `optional()` props left out — sent only when a partial reload names them. */
  readonly optional?: readonly string[];
  /** `page`, `layer` or `island`. */
  readonly kind: 'page' | 'layer' | 'island';
}

/**
 * `tracing:marmeon:db.query` — one statement, published once it finished (Kysely reports queries afterwards).
 */
export interface DbQueryMessage extends MessageBase, Ended {
  /** The connection's name (`default`). */
  readonly connection: string;
  /** The connection's driver: `sqlite` or `pgsql`. */
  readonly driver: string;
  readonly sql: string;
  /** As bound — raw. Redact before recording or showing; with `secret`, all of them. */
  readonly parameters: readonly unknown[];
  /**
   * The statement touches a table with secret columns (`.secret()` in its migration), or ran while the connection did not know all of
   * them (before its schema was loaded, or while a migration run of this process holds the lock) — its parameters may hold secrets.
   */
  readonly secret: boolean;
  durationMs: number;
}

/**
 * `tracing:marmeon:queue.dispatch` — one `dispatch()`, `bulk()`, `chain()`, `batch()` or `flow()` of the `Queue`.
 */
export interface QueueDispatchMessage extends MessageBase, Ended {
  readonly kind: 'dispatch' | 'bulk' | 'chain' | 'batch' | 'flow';
  /**
   * The jobs' names (`static job`), in order. A `batch()` lists its members, then its `then`, `catch` and `finally` jobs. A `flow()` lists its children, then the children of its nested flows,
   * then the parents of the nested flows (the deepest first), then its parent. The jobs that wait (`then`, `catch`, `finally`, parents) are released later by the driver and get no `queue.dispatch`
   * message of their own: like the later links of a chain, they show up on `queue.job` when they run.
   */
  readonly jobs: readonly string[];
  readonly connection: string;
  /** The queue the jobs go to — `''` for a `bulk()` across queues (each class's `static queue`), or for a connection without one; a chain's links share one. A `batch()` and a `flow()` report the queue of the jobs they queue at once (members, children), `''` when those differ. */
  readonly queue: string;
  /** Seconds before they may run, as asked (for a chain, the first job's); the `sync` connection ignores it. */
  readonly delaySeconds: number;
  /** A unique dispatch's key. */
  readonly unique?: string;
  /** Their ids, once queued — none when a unique job with the key was queued already. A `batch()` and a `flow()` give ids for the jobs they queue at once (members, children), in the order of `jobs`; the jobs that wait have none. */
  jobIds: string[];
  /** The id of the batch or flow, once it is created — only for `kind` `batch` and `flow`. */
  batchId?: string;
  /** Their payloads as given, in order — raw: shown only through the redactor, an encrypted one never. */
  readonly payloads?: readonly unknown[];
  /** Which of them are encrypted (`static encrypted`), in order. */
  readonly encrypted?: readonly boolean[];
  /**
   * The trace context to carry to the worker (W3C `traceparent`) — set by a tracer in its `start` handler
   * (`@marmeon/otel`); stored with each job and passed on in its `queue.job` message.
   */
  traceparent?: string;
}

/**
 * `tracing:marmeon:queue.job` — one attempt of a job (in a worker, the `sync` connection, or a test's `app.queue.work()`).
 */
export interface QueueJobMessage extends MessageBase, Ended {
  readonly job: string;
  /** This job's id. */
  readonly jobId: string;
  readonly queue: string;
  readonly connection: string;
  /** From 1. */
  readonly attempt: number;
  /** The request that dispatched it, if one did. */
  readonly originRequestId?: string;
  /** The trace context it was dispatched in, if a tracer gave one. */
  readonly traceparent?: string;
  /** Its payload, as the job gets it — raw: shown only through the redactor, an encrypted one never. */
  readonly payload?: unknown;
  /** The payload is encrypted (`static encrypted`, or queued encrypted): it is never shown. */
  readonly encrypted?: boolean;
  /** What the job asked for: `done`, or `discarded`/`released`/`failed` through its context; unset when it threw. */
  outcome?: 'done' | 'discarded' | 'released' | 'failed';
}

/**
 * `tracing:marmeon:schedule.task` — one run of a scheduled task.
 */
export interface ScheduleTaskMessage extends MessageBase, Ended {
  readonly task: string;
  /**
   * The task's name with its secrets masked: show this one, and do not pass it through the `Redactor` again. `task` is the
   * real name. The scheduler always sets `displayName`; for a report without one, show `Redactor.text(task)`. See
   * docs/scheduling.md#names.
   */
  readonly displayName?: string;
  /** The time it was due (epoch ms). */
  readonly dueAt: number;
  readonly reason: 'due' | 'catch-up' | 'test';
  outcome?: 'ran' | 'skipped' | 'failed';
  /** Why it was skipped: `filter`, `other-server`, `overlapping`, `job-waiting`. */
  skipped?: string;
}

/**
 * `tracing:marmeon:mail.send` — a mail sent now, queued (composed now, sent by a worker), or sent by that worker.
 */
export interface MailSendMessage extends MessageBase, Ended {
  /** The mailable's class name. */
  readonly mailable: string;
  /** `send`: `mailer.send()`; `queue`: `mailer.queue()`; `worker`: the queued mail handed to the transport. */
  readonly mode: 'send' | 'queue' | 'worker';
  /** The recipients' addresses, once composed. */
  to?: string[];
  subject?: string;
  /** The sender, copies and body, once composed — raw: links in them may carry tokens (redact before recording). */
  from?: string;
  cc?: string[];
  bcc?: string[];
  html?: string;
  text?: string;
  /** Attachments by name and size only. */
  attachments?: { readonly filename: string; readonly bytes: number; readonly contentType?: string }[];
}

/**
 * `tracing:marmeon:notification.send` — one notification for one recipient: queued (`send`) or delivered (`sendNow`, the worker).
 */
export interface NotificationSendMessage extends MessageBase, Ended {
  /** `static notification`. */
  readonly notification: string;
  /** The notification's id. */
  readonly id: string;
  readonly recipient: { readonly type: string; readonly id: string | number };
  readonly queued: boolean;
  /** The channels `via()` chose (deliveries only). */
  channels?: string[];
  outcome?: 'delivered' | 'gone' | 'delivered-before';
}

/**
 * `tracing:marmeon:live.refresh` — a live hint going out (after its commit).
 */
export interface LiveRefreshMessage extends MessageBase, Ended {
  readonly channel: string;
  /** The props it names; `null`: every prop each follower follows. */
  readonly only: readonly string[] | null;
}

/**
 * `tracing:marmeon:render.ssr` — server rendering of a page, until its shell (or, for a bot, the whole page) is ready.
 */
export interface SsrRenderMessage extends MessageBase, Ended {
  /** The page's view. */
  readonly component: string;
  /** Rendered completely before sending (crawlers), not streamed. */
  readonly complete: boolean;
  /** The document is streamed on (Suspense boundaries after the shell). */
  streamed?: boolean;
}

/**
 * `tracing:marmeon:command.run` — one `marmeon <command>` run in its own process (not a scheduled one: that is a task).
 */
export interface CommandRunMessage extends MessageBase, Ended {
  /** Its name: `migrate`, `db:seed`. */
  readonly command: string;
  /** Its arguments as given — raw (`--password=…`): redact before recording. */
  readonly args: readonly string[];
  /** What it exited with. */
  exitCode?: number;
}

/**
 * `marmeon:event` — an app event dispatched through the `EventDispatcher` (also one a test's `EventFake` holds back).
 */
export interface EventDispatchMessage extends MessageBase {
  /** The event object — raw: redact before recording. */
  readonly event: object;
  /** Its `static event` name, else its class name. */
  readonly name: string;
  /** The listeners registered for it, by name (a queued one is queued, not run here). */
  readonly listeners: readonly string[];
}

/**
 * `marmeon:log` — a log entry as written, at any level (the logger's level does not filter it).
 */
export interface LogMessage extends MessageBase {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly message: string;
  /**
   * The logger's bindings (`{ channel: 'http' }`) and the entry's own context over them: raw, under the names they were given
   * (a written line renames some, docs/logging.md#when-two-fields-share-a-name).
   */
  readonly context: Readonly<Record<string, unknown>>;
}

/**
 * `marmeon:exception` — an error a request ended in, on its way to the `ExceptionHandler`.
 */
export interface ExceptionMessage extends MessageBase {
  readonly error: unknown;
  /** What the client gets: an `HttpError`'s status, 422 for invalid input, else 500. */
  readonly status: number;
  readonly method: string;
  readonly path: string;
  /** The matched route's pattern (`/invite/:code`); none for an unknown path. Lets a subscriber mask the route's sensitive parameters in `path`. */
  readonly routePath?: string;
  /** The `Host` the request was for (`Host` header, else the URL's host). Absent: a subscriber treats the host as foreign. */
  readonly host?: string;
  /** The request's `Sec-Fetch-Site` (`same-origin`, `cross-site`, …), when the browser sent it. */
  readonly fetchSite?: string;
}

/**
 * `marmeon:browser.log` — something that went wrong in a browser page of the app, in development: a `console.error` or
 * `console.warn`, an uncaught error, an unhandled rejection. The dev server checks and limits what the page sends; the text is
 * still whatever a script on the page wrote — raw: treat it as data and redact before recording or showing.
 */
export interface BrowserLogMessage extends MessageBase {
  readonly kind: 'console' | 'error' | 'rejection';
  readonly level: 'error' | 'warn';
  /** At most 4 096 characters. */
  readonly message: string;
  /** At most 16 384 characters. */
  readonly stack?: string;
  /** Where an uncaught error was raised. */
  readonly source?: { readonly url: string; readonly line: number; readonly column: number };
  /** The page's path and query, as the page reported it. */
  readonly page: string;
  /** Reports the rate limit held back since the last one that came through. */
  readonly dropped?: number;
}

/**
 * The traced operations and their messages. Packages may add their own through declaration merging.
 */
export interface TracingMessages {
  'http.request': HttpRequestMessage;
  'db.query': DbQueryMessage;
  'queue.dispatch': QueueDispatchMessage;
  'queue.job': QueueJobMessage;
  'schedule.task': ScheduleTaskMessage;
  'mail.send': MailSendMessage;
  'notification.send': NotificationSendMessage;
  'live.refresh': LiveRefreshMessage;
  'render.ssr': SsrRenderMessage;
  'command.run': CommandRunMessage;
}

/**
 * The plain channels (one message, nothing traced) and their messages.
 */
export interface EventMessages {
  log: LogMessage;
  exception: ExceptionMessage;
  event: EventDispatchMessage;
  'browser.log': BrowserLogMessage;
}

export type TracingName = keyof TracingMessages & string;
export type EventName = keyof EventMessages & string;
export type ChannelName = TracingName | EventName;
/**
 * The message of a channel: `ChannelMessage<'db.query'>`.
 */
export type ChannelMessage<N extends ChannelName> = N extends TracingName
  ? TracingMessages[N]
  : N extends EventName
    ? EventMessages[N]
    : never;

/**
 * What a subscriber of a traced operation hears. An `async` handler is not awaited; its rejection is a process warning.
 */
export interface TracingHandlers<M> {
  /** Before the operation (for `db.query`: once it finished — Kysely reports queries afterwards). */
  start?(message: M): void;
  /** After it — succeeded, or failed with `message.error` — with `durationMs`. */
  end?(message: M): void;
  /** It failed (before `end`). */
  error?(message: M & { error: unknown }): void;
}

/**
 * Runs a traced operation's work in a context of the subscriber's — a tracer's active span — for {@link channels.around}.
 * Call `run` once and synchronously (`context.with(ctx, run)`); what it returns is the operation's, not the wrapper's. A late
 * or repeated `run` gives the same run. A wrapper that throws or rejects with an error of its own, or returns without having
 * called `run`, is a process warning; passing on the operation's error is not. The operation does not wait for an `async`
 * wrapper: return or await what you chain onto `run()`.
 */
export type Around<M> = (message: M, run: () => unknown) => void;

/** A plain channel, typed: what framework packages publish through. */
export interface EventChannel<M> {
  readonly hasSubscribers: boolean;
  publish(message: M): void;
}

const TRACING: readonly TracingName[] = [
  'http.request',
  'db.query',
  'queue.dispatch',
  'queue.job',
  'schedule.task',
  'mail.send',
  'notification.send',
  'live.refresh',
  'render.ssr',
  'command.run',
];
const EVENTS: readonly EventName[] = ['log', 'exception', 'event', 'browser.log'];

// Node's channels are process-wide by name; these are handles to them, created once (Node recommends top-level handles).
const tracings = new Map<string, TracingChannel<object>>(
  TRACING.map((name) => [name, tracingChannel<object>(`marmeon:${name}`)]),
);
const events = new Map<string, EventChannel<object>>(
  EVENTS.map((name) => [name, plainChannel(`marmeon:${name}`) as EventChannel<object>]),
);

/** Messages built for an app — tests prove that nothing is built without a subscriber. Kept on the app itself. */
const BUILT: unique symbol = Symbol.for('marmeon.diagnostics.built');

/** The wrappers of each traced channel ({@link channels.around}), per app — consulted only while the channel has subscribers. */
const arounds = new Map<object, Set<{ readonly app: Application; readonly around: Around<object> }>>();

/** Hears of the rejection of a promise, an observer's or the operation's. Never throws, and never calls a `then` of the promise's own. */
function onRejected(promise: Promise<unknown>, rejected: (error: unknown) => void): void {
  const own = Object.getOwnPropertyDescriptor(promise, 'constructor');
  let shadowed = false;

  // `then` builds its answer with the `constructor`: a subclass's would run again and start its work a second time.
  try {
    Object.defineProperty(promise, 'constructor', { value: Promise, configurable: true });
    shadowed = true;
  } catch {
    // Not extensible, or an own non-configurable one: it is used as it is.
  }

  try {
    Promise.prototype.then.call(promise, undefined, rejected);
  } catch {
    // Its `constructor` could not be shadowed and throws: a rejection stays unhandled, as Node reports it.
  } finally {
    if (shadowed) {
      if (own) Object.defineProperty(promise, 'constructor', own);
      else delete (promise as { constructor?: unknown }).constructor;
    }
  }
}

/**
 * Calls an observer with `message`; what it throws, or the promise it returns rejects with, goes to `failed`. Nothing is awaited.
 * Only a real promise counts: `then` would run a lazy thenable. @internal
 */
export function observe<M>(observer: (message: M) => void, message: M, failed: (error: unknown) => void): void {
  try {
    // Typed `void`, but an `async` observer returns a promise.
    const returned: unknown = observer(message);

    if (types.isPromise(returned)) onRejected(returned, failed);
  } catch (error) {
    failed(error);
  }
}

/**
 * What a warning shows of `error`, chosen as {@link trace} chooses it: what the current job says, else {@link shownFor}. Never
 * throws: when the queue's `shown` does, the error is left out, since the job may be an encrypted one. @internal
 */
export function shownInWarning(error: unknown): unknown {
  try {
    return currentJob()?.shown?.(error) ?? shownFor(error) ?? error;
  } catch {
    return REDACTED;
  }
}

/** A subscriber's error never reaches the operation it watches (Node would rethrow it as an uncaught exception). */
function guarded<M>(
  name: string,
  handler: ((message: M) => void) | undefined,
  app: Application,
): ((message: M) => void) | undefined {
  if (!handler) return undefined;
  const failed = (error: unknown) =>
    process.emitWarning(
      `A subscriber of marmeon:${name} failed: ${maskedFor(app, stackOf(shownInWarning(error)))}`,
      'MarmeonDiagnosticsWarning',
    );

  return (message) => {
    if ((message as { app?: unknown }).app !== app) return;
    observe(handler, message, failed);
  };
}

/**
 * What `channels.subscribe` takes for a channel: `{ start?, end?, error? }` for a traced one, one function for a plain one.
 */
export type ChannelHandlers<N extends ChannelName> = N extends TracingName
  ? TracingHandlers<TracingMessages[N]>
  : (message: ChannelMessage<N>) => void;

function subscribe<N extends ChannelName>(app: Application, name: N, handlers: ChannelHandlers<N>): () => void;
function subscribe(
  app: Application,
  name: ChannelName,
  handlers: TracingHandlers<object> | ((message: object) => void),
): () => void {
  const tracing = tracings.get(name);

  if (tracing) {
    if (typeof handlers !== 'object' || handlers === null)
      throw new TypeError(`channels.subscribe(app, '${name}', handlers): give { start?, end?, error? }.`);
    const subscribers: Partial<Record<'start' | 'asyncEnd' | 'error', (message: object) => void>> = {};
    const start = guarded(name, handlers.start?.bind(handlers), app);
    const end = guarded(name, handlers.end?.bind(handlers), app);
    const error = guarded(name, handlers.error?.bind(handlers) as ((message: object) => void) | undefined, app);

    if (start) subscribers.start = start;
    if (end) subscribers.asyncEnd = end;
    if (error) subscribers.error = error;
    tracing.subscribe(subscribers);
    let subscribed = true;

    return () => {
      if (!subscribed) return;
      subscribed = false;
      tracing.unsubscribe(subscribers);
    };
  }

  const event = events.get(name);

  if (!event) throw new TypeError(`There is no channel "${name}". Channels: ${[...TRACING, ...EVENTS].join(', ')}.`);
  if (typeof handlers !== 'function')
    throw new TypeError(`channels.subscribe(app, '${name}', handler): give a function — ${name} is a plain channel.`);
  const handler = guarded(name, handlers, app)!;
  const named = plainChannel(`marmeon:${name}`);

  named.subscribe(handler as (message: unknown) => void);
  let subscribed = true;

  return () => {
    if (!subscribed) return;
    subscribed = false;
    named.unsubscribe(handler as (message: unknown) => void);
  };
}

/** The framework's channels. */
export const channels = {
  /**
   * Listens to one channel, for one app's messages only. Returns `off` — call it when the subscriber stops (a provider's
   * `shutdown()`). A handler that throws is reported as a process warning; the operation goes on. An `async` handler is not
   * awaited, and its rejection is a warning too.
   *
   * ```ts
   * channels.subscribe(app, 'http.request', { end: (request) => … });   // traced: start / end / error
   * channels.subscribe(app, 'log', (entry) => …);                       // plain: one handler
   * ```
   */
  subscribe,

  /**
   * Runs the work of each traced operation of `app` on channel `name` inside `around` — so what the operation does (its
   * queries, jobs, log lines) runs in a context of the subscriber's (`@marmeon/otel`: the operation's span). A `start` handler
   * cannot do that, and Node's `bindStore` cannot carry OpenTelemetry's context: Node 26 enters a bound store with
   * `store.withScope()`, which only an `AsyncLocalStorage` has. `run` must be called once, synchronously; a late or repeated
   * call gives the same run. A wrapper that fails with an error of its own, or returns without having called it, is a process
   * warning, and the work runs once, with its own outcome. Passing on the work's error is no failure. The work does not wait
   * for an `async` wrapper: return or await what you chain onto `run()`. Not for `db.query`. Returns `off`.
   */
  around<N extends TracingName>(app: Application, name: N, around: Around<TracingMessages[N]>): () => void {
    const tracing = tracings.get(name);

    if (!tracing) throw new TypeError(`There is no traced channel "${name}". Traced: ${TRACING.join(', ')}.`);
    let set = arounds.get(tracing);

    if (!set) arounds.set(tracing, (set = new Set()));
    const entry = { app, around: around as Around<object> };

    set.add(entry);

    return () => {
      set.delete(entry);
    };
  },

  /**
   * The TracingChannel of a traced operation — where framework packages publish (`if (channel.hasSubscribers) …`), and
   * what a tracer binds its context store to (`channel.start.bindStore(…)`). A raw subscriber gets every app's messages:
   * compare `message.app` itself.
   */
  tracing<N extends TracingName>(name: N): TracingChannel<TracingMessages[N]> {
    const tracing = tracings.get(name);

    if (!tracing) throw new TypeError(`There is no traced channel "${name}". Traced: ${TRACING.join(', ')}.`);

    return tracing as unknown as TracingChannel<TracingMessages[N]>;
  },

  /** A plain channel (`log`, `exception`), typed. */
  event<N extends EventName>(name: N): EventChannel<EventMessages[N]> {
    const event = events.get(name);

    if (!event) throw new TypeError(`There is no plain channel "${name}". Plain: ${EVENTS.join(', ')}.`);

    return event as EventChannel<EventMessages[N]>;
  },

  /** How many messages were built for `app` so far — 0 while nobody subscribes. */
  built(app: Application): number {
    return (app as unknown as { [BUILT]?: number })[BUILT] ?? 0;
  },
};

/**
 * The fields every message starts with — `app`, `startedAt` and where it happens (request, job, task). Call it only
 * behind a `hasSubscribers` check: it counts as a message built.
 */
export function messageBase(app: Application): MessageBase {
  const counted = app as unknown as { [BUILT]?: number };

  counted[BUILT] = (counted[BUILT] ?? 0) + 1;
  const request = currentRequest();
  const job = currentJob();
  const task = currentTask();

  return {
    app,
    startedAt: performance.timeOrigin + performance.now(),
    ...(request ? { requestId: request.requestId } : {}),
    ...(job ? { jobId: job.jobId } : {}),
    ...(task ? { task: task.task } : {}),
  };
}

/**
 * Runs `fn` traced on `channel`: start → end → (error) → asyncStart → asyncEnd, with `durationMs` set before the
 * operation counts as ended, and `fn` inside the start channel's bound stores (a tracer's context). `finish` fills in what
 * the result says (a status, an outcome) before the `end` handlers run. `shown` gives what the message says of a failure (by
 * default what the current job says, else {@link shownFor}); the promise rejects with the error `fn` threw.
 */
export function trace<M extends MessageBase & Ended, T>(
  channel: TracingChannel<M>,
  message: M,
  fn: () => Promise<T>,
  finish?: (message: M, result: T) => void,
  shown?: (error: unknown) => unknown,
): Promise<T> {
  const started = performance.now();
  const job = currentJob();
  const show = shown ?? ((error: unknown) => (job?.shown ? job.shown(error) : (shownFor(error) ?? error)));
  let failure: { readonly error: unknown } | undefined;
  const traced = channel.tracePromise(async () => {
    try {
      const result = await within(channel, message, fn);

      finish?.(message, result);
      if (message.error !== undefined) message.error = show(message.error);

      return result;
    } catch (error) {
      // Node puts what is thrown here into the message, so the shown error is thrown and the original restored outside.
      failure = { error };
      throw show(error);
    } finally {
      message.durationMs = performance.now() - started;
    }
  }, message);

  return traced.catch((error: unknown) => {
    throw failure ? failure.error : error;
  });
}

function nameOf(channel: object): string | undefined {
  for (const [name, tracing] of tracings) if (tracing === channel) return name;

  return undefined;
}

function wrapperFailed(channel: object, error: unknown, app: Application): void {
  process.emitWarning(
    `A wrapper of marmeon:${String(nameOf(channel))} failed: ${maskedFor(app, stackOf(shownInWarning(error)))}`,
    'MarmeonDiagnosticsWarning',
  );
}

/** `fn`, inside the wrappers of `message.app` on `channel` ({@link channels.around}), in the order they were added. */
function within<M extends MessageBase, T>(channel: TracingChannel<M>, message: M, fn: () => Promise<T>): Promise<T> {
  const set = arounds.get(channel);

  if (!set || set.size === 0) return fn();
  let run = fn;

  for (const { app, around } of set) {
    if (app !== message.app) continue;
    const inner = run;

    run = () => {
      // The operation runs once: inside the wrapper if it calls `run` before it returns, else right after it returned or threw.
      let called = false;
      let threw = false;
      let started: Promise<T> | undefined;
      // The operation's own error, as far as it is known: a wrapper that passes it on has not failed.
      let own: { readonly error: unknown } | undefined;
      const once = (): Promise<T> | undefined => {
        if (called) return started;
        called = true;
        try {
          return (started = inner());
        } catch (error) {
          threw = true;
          own = { error };
          // For a later call: a throw there (from a timer) would end the process.
          started = Promise.reject(error);
          onRejected(started, () => {});
          throw error;
        }
      };
      let returned: unknown;

      try {
        returned = around(message, once);
      } catch (error) {
        if (!own || !Object.is(own.error, error)) wrapperFailed(channel, error, app);
      }

      if (!called) {
        process.emitWarning(
          `A wrapper of marmeon:${String(nameOf(channel))} did not run the operation; it ran without it.`,
          'MarmeonDiagnosticsWarning',
        );
        try {
          void once();
        } catch {
          // Kept in `own`, thrown below.
        }
      }

      if (types.isPromise(returned) && returned !== started) {
        // Before the wrapper's own rejection, so `own` is set when the wrapper passes the operation's error on.
        if (!threw && types.isPromise(started)) onRejected(started, (error) => void (own = { error }));
        onRejected(returned, (error) => {
          if (!own || !Object.is(own.error, error)) wrapperFailed(channel, error, app);
        });
      }

      if (threw) throw own!.error;

      return started!;
    };
  }

  return run();
}

/**
 * Publishes an operation that already ended (a query: Kysely reports it afterwards) as a traced one would have been:
 * start → end → (error) → asyncStart → asyncEnd.
 */
export function publishEnded<M extends MessageBase & Ended>(channel: TracingChannel<M>, message: M): void {
  channel.start.publish(message);
  channel.end.publish(message);
  if (message.error !== undefined) channel.error.publish(message);
  channel.asyncStart.publish(message);
  channel.asyncEnd.publish(message);
}
