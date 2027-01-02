import { REDACTED, type Application, type LogContextSources, type Redactor } from '@marmeon/core';
import {
  channels,
  type DbQueryMessage,
  type Ended,
  type HttpRequestMessage,
  type MessageBase,
  type TracingMessages,
  type TracingName,
} from '@marmeon/core/diagnostics';
import { messageOf, originalOf, thrownName } from '@marmeon/core/internal';
import type { Attributes, Context, Link, Span, SpanKind } from '@opentelemetry/api';
import type { OtelApi } from './api.ts';

/** What the instrumentation needs besides the API. */
export interface InstrumentOptions {
  /** The app's redactor: every attribute that may hold a secret goes through it — the same one as the error page's. */
  readonly redactor: Redactor;
  /** The app's log context sources — `trace_id` and `span_id` are added to each log entry written inside a span. */
  readonly logContext?: LogContextSources;
  /** Request headers recorded as `http.request.header.<name>` (lower case), their values redacted. */
  readonly requestHeaders?: readonly string[];
  /** The tracer's name (default `@marmeon/otel`). */
  readonly tracerName?: string;
  /**
   * Continue the trace of an incoming request's `traceparent` (and take its baggage) — `MARMEON_OTEL_TRUST_TRACEPARENT=true`. Off by
   * default: anyone can send the header, so every request starts a trace of its own and the caller's context is only a **link**
   * of its server span — findable, but its trace id and its sampling decision are not taken. Turn it on only where the edge in
   * front of the app (a gateway, an ingress) sets or strips the header itself, or for an internal service whose callers are your
   * own. A trusted proxy is no such edge by itself: it usually passes the client's header on unchanged.
   */
  readonly trustTraceparent?: boolean;
  /**
   * `url.query` with its values — `MARMEON_OTEL_RECORD_QUERY_VALUES=true`, masked as text by the redactor. Off by default: a span records
   * only the keys (`q=&page=`; a part without `=` as `[redacted]`), since a query carries e-mail addresses, search terms or a token
   * under a harmless name.
   */
  readonly recordQueryValues?: boolean;
  /**
   * The app's environment (`APP_ENV`): `deployment.environment.name` on every span the framework starts. The resource is the
   * SDK's — the app's `bootstrap/telemetry.ts` — so the framework says it per span; `OTEL_RESOURCE_ATTRIBUTES` puts it on the resource.
   */
  readonly environment?: string;
}

const KNOWN_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'CONNECT', 'OPTIONS', 'TRACE', 'PATCH']);
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const OPERATION =
  /^\s*(?:\(\s*)?(select|insert|update|delete|with|create|drop|alter|truncate|begin|commit|rollback|savepoint|release|pragma|explain)\b/i;
const TARGET = /\b(?:from|into|update|table(?: if (?:not )?exists)?)\s+(?:"([^"]+)"|`([^`]+)`|([\w.]+))/gi;
const DB_SYSTEMS: Readonly<Record<string, string>> = { sqlite: 'sqlite', pgsql: 'postgresql', mysql: 'mysql' };
const MESSAGING_SYSTEM = 'marmeon';

/** How one channel's operation becomes a span: what is known at its start, and what its end adds. */
interface SpanOf<M> {
  start(message: M): {
    readonly name: string;
    readonly kind: SpanKind;
    readonly attributes: Attributes;
    /** Default: the active context. */
    readonly parent?: Context | undefined;
    readonly links?: Link[] | undefined;
  };
  /** Runs once the span has started, before the operation's work. */
  started?(span: Span, message: M): void;
  end?(span: Span, message: M): void;
}

/** The W3C `traceparent` of a span's context (`00-<trace id>-<span id>-<flags>`). */
export function traceparentOf(span: Span): string {
  const { traceId, spanId, traceFlags } = span.spanContext();

  return `00-${traceId}-${spanId}-${(traceFlags & 0xff).toString(16).padStart(2, '0')}`;
}

/**
 * Turns `app`'s channels into spans, following OpenTelemetry's semantic conventions — `{method} {route}` server
 * spans with `http.route` and `http.response.status_code`, `db.query.text` without parameters, messaging spans for jobs —
 * and puts each operation's work into its span's context (`channels.around`), so what happens inside (queries, dispatches,
 * log lines, the app's own spans) is its child. Returns `off`, which also ends the spans still in flight, as
 * `marmeon.unfinished`.
 */
export function instrument(app: Application, api: OtelApi, options: InstrumentOptions): () => void {
  const { redactor, recordQueryValues = false } = options;
  const tracer = api.trace.getTracer(options.tracerName ?? '@marmeon/otel');
  const requestHeaders = (options.requestHeaders ?? []).map((name) => name.toLowerCase()).filter(Boolean);
  /** The span of each operation in flight, by its message: one whose end never comes goes with its message. */
  const spans = new WeakMap<object, { readonly span: Span; readonly ref: WeakRef<Span> }>();
  /** The same spans, for `off` — weakly, so a hanging operation is not kept. */
  const open = new Set<WeakRef<Span>>();
  /** Drops the ref of a collected span, so an operation that never settles leaves none behind. */
  const collected = new FinalizationRegistry<WeakRef<Span>>((ref) => void open.delete(ref));
  /** Spans whose `error.type` an exception set already. */
  const typed = new WeakSet<Span>();
  const offs: (() => void)[] = [];

  const deployment: Attributes = options.environment === undefined ? {} : { 'deployment.environment.name': options.environment };
  /**
   * Failed without an exception (`job.fail()`), or before it is recorded: the error status, and `error.type` as the conventions
   * say when none is known.
   */
  const failedWithoutError = (span: Span) => {
    span.setAttribute('error.type', OTHER_ERROR);
    span.setStatus({ code: api.SpanStatusCode.ERROR });
  };
  const failed = (span: Span, error: unknown) => {
    // Marked first: an error that cannot be read must not leave a span that looks like a success.
    failedWithoutError(span);
    span.recordException(exceptionOf(error, redactor));
    span.setAttribute('error.type', errorType(error));
    typed.add(span);
    span.setStatus({
      code: api.SpanStatusCode.ERROR,
      message: redactor.text(messageOf(error)),
    });
  };
  /**
   * Where a request from outside starts: the caller's trace when it is trusted (`trustTraceparent`); otherwise a new root — the
   * caller's valid `traceparent` a link only (its sampled flag decides nothing here), its baggage dropped.
   */
  const incoming = (headers: Headers): { parent: Context; links: Link[] | undefined } => {
    if (options.trustTraceparent)
      return { parent: api.propagation.extract(api.context.active(), headers, HEADER_GETTER), links: undefined };
    const caller = api.trace.getSpanContext(api.propagation.extract(api.ROOT_CONTEXT, headers, HEADER_GETTER));

    return {
      parent: api.trace.deleteSpan(api.context.active()),
      links: caller && api.isSpanContextValid(caller) ? [{ context: caller }] : undefined,
    };
  };

  /** A span per operation on channel `name`: started before its work, active while it runs, ended after it. `db.query` has its own path. */
  function traced<N extends Exclude<TracingName, 'db.query'>>(name: N, operation: SpanOf<TracingMessages[N]>): void;
  function traced(name: Exclude<TracingName, 'db.query'>, operation: SpanOf<MessageBase & Ended>): void {
    offs.push(
      channels.subscribe(app, name, {
        start: (message: MessageBase & Ended) => {
          const { name: spanName, kind, attributes, parent = api.context.active(), links } = operation.start(message);
          const span = tracer.startSpan(
            spanName,
            {
              kind,
              startTime: message.startedAt,
              attributes: clean({ ...deployment, ...attributes }),
              ...(links ? { links } : {}),
            },
            parent,
          );

          const ref = new WeakRef(span);

          spans.set(message, { span, ref });
          open.add(ref);
          collected.register(span, ref);
          operation.started?.(span, message);
        },
        end: (message: MessageBase & Ended) => {
          const entry = spans.get(message);

          if (!entry) return;
          const { span, ref } = entry;

          spans.delete(message);
          open.delete(ref);

          try {
            operation.end?.(span, message);
          } finally {
            try {
              if (message.error !== undefined && !typed.has(span)) failed(span, message.error);
            } finally {
              span.end();
            }
          }
        },
      }),
      channels.around(app, name, (message, run) => {
        const span = spans.get(message)?.span;

        if (span) api.context.with(api.trace.setSpan(api.context.active(), span), run);
        else run();
      }),
    );
  }

  // ---- http.request: a server span per request; an in-process one (an island, a layer's base) is an internal child ----
  traced('http.request', {
    start: (request) => {
      const url = parseUrl(request.url);
      const { parent, links } = request.inProcess
        ? { parent: api.context.active(), links: undefined }
        : incoming(request.headers);
      const method = KNOWN_METHODS.has(request.method) ? request.method : '_OTHER';

      return {
        name: method === '_OTHER' ? 'HTTP' : method,
        kind: request.inProcess ? api.SpanKind.INTERNAL : api.SpanKind.SERVER,
        attributes: {
          'http.request.method': method,
          'http.request.method_original': method === '_OTHER' ? request.method : undefined,
          'url.scheme': url?.protocol.replace(/:$/, ''),
          'server.address': url?.hostname,
          'server.port': url?.port ? Number(url.port) : undefined,
          'user_agent.original': nonEmpty(request.headers.get('user-agent'), (value) => redactor.text(value)),
          'marmeon.request.id': request.requestId,
          'marmeon.region': request.region,
          ...capturedHeaders(request, requestHeaders, redactor),
        },
        parent,
        links,
      };
    },
    end: (span, request) => {
      const url = parseUrl(request.url);
      const status = request.status ?? 500;
      const method = KNOWN_METHODS.has(request.method) ? request.method : 'HTTP';

      // A server's 4xx is the client's mistake: the span stays unset (semantic conventions). Only a 5xx is an error.
      if (status >= 500) {
        if (!typed.has(span)) span.setAttribute('error.type', String(status));
        span.setStatus({ code: api.SpanStatusCode.ERROR });
      }

      if (request.routePath !== undefined) span.updateName(`${method} ${request.routePath}`);
      span.setAttributes(
        clean({
          'http.route': request.routePath,
          'http.response.status_code': status,
          'url.path': redactedPath(request.path, request.routePath, redactor),
          'url.query':
            url && url.search.length > 1
              ? recordQueryValues
                ? redactor.queryText(url.search.slice(1))
                : redactor.text(queryKeys(url.search))
              : undefined,
          'marmeon.route.name': request.route,
          'marmeon.controller': request.controller,
        }),
      );
    },
  });

  // ---- exception: the error a request ended in, on the request's span (a 5xx only) ----
  offs.push(
    channels.subscribe(app, 'exception', (exception) => {
      if (exception.status < 500) return;
      const span = api.trace.getSpan(api.context.active());

      if (!span?.isRecording()) return;
      span.recordException(exceptionOf(exception.error, redactor));
      span.setAttribute('error.type', errorType(exception.error));
      typed.add(span);
    }),
  );

  // ---- db.query: a client span, published once the statement ran — the request's or job's span is its parent ----
  offs.push(
    channels.subscribe(app, 'db.query', {
      end: (query: DbQueryMessage) => {
        const parent = api.context.active();
        // A statement outside of every traced operation (a health check, a CLI command) would be a trace of its own: none.
        const outer = api.trace.getSpan(parent);

        if (!outer || !api.isSpanContextValid(outer.spanContext())) return;
        const operation = OPERATION.exec(query.sql)?.[1]?.toUpperCase();
        const table = collectionOf(query.sql);
        const system = DB_SYSTEMS[query.driver] ?? query.driver;
        const span = tracer.startSpan(
          operation ? `${operation}${table && operation !== 'WITH' ? ` ${table}` : ''}` : system,
          {
            kind: api.SpanKind.CLIENT,
            startTime: query.startedAt,
            attributes: clean({
              ...deployment,
              'db.system.name': system,
              // The statement only — its parameters never: Kysely binds every value, so the text holds placeholders.
              'db.query.text': redactor.text(query.sql),
              'db.operation.name': operation,
              'db.collection.name': table,
              'marmeon.db.connection': query.connection,
            }),
          },
          parent,
        );

        try {
          if (query.error !== undefined) failed(span, query.error);
        } finally {
          span.end(query.startedAt + query.durationMs);
        }
      },
    }),
  );

  // ---- queue.dispatch: a producer span; its context goes with the job ----
  traced('queue.dispatch', {
    start: (dispatch) => ({
      name: dispatch.jobs.length === 1 ? `send ${dispatch.jobs[0]}` : dispatch.queue === '' ? 'send' : `send ${dispatch.queue}`,
      kind: api.SpanKind.PRODUCER,
      attributes: {
        'messaging.system': MESSAGING_SYSTEM,
        'messaging.operation.type': 'send',
        'messaging.operation.name': dispatch.kind,
        'messaging.destination.name': dispatch.queue === '' ? undefined : dispatch.queue,
        'messaging.batch.message_count': dispatch.jobs.length > 1 ? dispatch.jobs.length : undefined,
        'marmeon.queue.connection': dispatch.connection,
        'marmeon.queue.jobs': [...dispatch.jobs],
        'marmeon.queue.delay': dispatch.delaySeconds > 0 ? dispatch.delaySeconds : undefined,
      },
    }),
    started: (span, dispatch) => {
      if (api.isSpanContextValid(span.spanContext())) dispatch.traceparent = traceparentOf(span);
    },
    end: (span, dispatch) => {
      if (dispatch.jobs.length === 1 && dispatch.jobIds.length === 1)
        span.setAttribute('messaging.message.id', dispatch.jobIds[0]!);
      if (dispatch.batchId !== undefined) span.setAttribute('marmeon.queue.batch', dispatch.batchId);
    },
  });

  // ---- queue.job: a consumer span in the trace of whoever dispatched it — a request's, a task's, another job's ----
  traced('queue.job', {
    start: (job) => ({
      name: `process ${job.job}`,
      kind: api.SpanKind.CONSUMER,
      attributes: {
        'messaging.system': MESSAGING_SYSTEM,
        'messaging.operation.type': 'process',
        'messaging.destination.name': job.queue,
        'messaging.message.id': job.jobId,
        'marmeon.job': job.job,
        'marmeon.job.attempt': job.attempt,
        'marmeon.queue.connection': job.connection,
        'marmeon.request.origin_id': job.originRequestId,
      },
      parent: job.traceparent === undefined ? undefined : remoteContext(api, job.traceparent),
    }),
    end: (span, job) => {
      if (job.outcome !== undefined) span.setAttribute('marmeon.job.outcome', job.outcome);
      if (job.outcome === 'failed' && job.error === undefined) failedWithoutError(span);
    },
  });

  // ---- the other operations: internal (mail: client) spans ----
  traced('schedule.task', {
    start: (task) => {
      // Not masked again: as text, `auth:prune-tokens` reads like a secret.
      const name = task.displayName ?? redactor.text(task.task);

      return {
        name: `schedule ${name}`,
        kind: api.SpanKind.INTERNAL,
        attributes: { 'marmeon.schedule.task': name, 'marmeon.schedule.reason': task.reason },
      };
    },
    end: (span, task) => {
      span.setAttributes(clean({ 'marmeon.schedule.outcome': task.outcome, 'marmeon.schedule.skipped': task.skipped }));
      if (task.outcome === 'failed' && task.error === undefined) failedWithoutError(span);
    },
  });
  // Mails: which mailable, how; recipients only counted — addresses and subjects are personal data.
  traced('mail.send', {
    start: (mail) => ({
      name: `mail ${mail.mailable}`,
      kind: api.SpanKind.CLIENT,
      attributes: { 'marmeon.mail.mailable': mail.mailable, 'marmeon.mail.mode': mail.mode },
    }),
    end: (span, mail) => {
      if (mail.to !== undefined) span.setAttribute('marmeon.mail.recipients', mail.to.length);
    },
  });
  traced('notification.send', {
    start: (notification) => ({
      name: `notify ${notification.notification}`,
      kind: api.SpanKind.INTERNAL,
      attributes: {
        'marmeon.notification': notification.notification,
        'marmeon.notification.queued': notification.queued,
        'marmeon.notification.recipient_type': notification.recipient.type,
      },
    }),
    end: (span, notification) => {
      span.setAttributes(
        clean({
          'marmeon.notification.channels': notification.channels ? [...notification.channels] : undefined,
          'marmeon.notification.outcome': notification.outcome,
        }),
      );
    },
  });
  traced('live.refresh', {
    start: (refresh) => ({
      name: 'live refresh',
      kind: api.SpanKind.PRODUCER,
      attributes: { 'marmeon.live.channel': refresh.channel, 'marmeon.live.only': refresh.only ? [...refresh.only] : undefined },
    }),
  });
  traced('render.ssr', {
    start: (render) => ({
      name: `render ${render.component}`,
      kind: api.SpanKind.INTERNAL,
      attributes: { 'marmeon.view': render.component, 'marmeon.ssr.complete': render.complete },
    }),
    end: (span, render) => {
      if (render.streamed !== undefined) span.setAttribute('marmeon.ssr.streamed', render.streamed);
    },
  });

  // ---- the log: each entry written inside a span carries its ids ----
  if (options.logContext) {
    offs.push(
      options.logContext.add(() => {
        const span = api.trace.getSpan(api.context.active());

        if (!span) return undefined;
        const context = span.spanContext();

        if (!api.isSpanContextValid(context)) return undefined;

        return {
          trace_id: context.traceId,
          span_id: context.spanId,
          trace_flags: (context.traceFlags & 0xff).toString(16).padStart(2, '0'),
        };
      }),
    );
  }

  return () => {
    for (const off of offs.splice(0)) off();

    // Work the app did not wait for (a job given back at the stop timeout): its end is not heard any more, and a span that never
    // ends is never exported. How it went is not known, so no outcome is made up.
    for (const ref of open) {
      const span = ref.deref();

      try {
        span?.setAttribute('marmeon.unfinished', true);
        span?.end();
      } catch {
        process.emitWarning(
          'A span that was open when the app shut down could not be ended: it is lost.',
          'MarmeonDiagnosticsWarning',
        );
      }
    }

    open.clear();
  };
}

const HEADER_GETTER = {
  keys: (headers: Headers) => [...headers.keys()],
  get: (headers: Headers, key: string) => headers.get(key) ?? undefined,
};

/** The context of a dispatch, from the `traceparent` stored with the job — a remote parent. */
function remoteContext(api: OtelApi, traceparent: string): Context | undefined {
  const match = TRACEPARENT.exec(traceparent);

  if (!match) return undefined;
  const spanContext = { traceId: match[1]!, spanId: match[2]!, traceFlags: Number.parseInt(match[3]!, 16), isRemote: true };

  if (!api.isSpanContextValid(spanContext)) return undefined;

  return api.trace.setSpanContext(api.ROOT_CONTEXT, spanContext);
}

/**
 * A query string's keys without their values, in order and as sent: `?q=ada&page=2&ada@example.com` → `q=&page=&[redacted]`. A part
 * without `=` may be a flag or a value (an address, a token) — no telling which, so it is never written as it is.
 */
function queryKeys(search: string): string {
  return search
    .replace(/^\?/, '')
    .split('&')
    .filter((part) => part !== '')
    .map((part) => (part.includes('=') ? `${part.slice(0, part.indexOf('='))}=` : REDACTED))
    .join('&');
}

/** The one table a statement names (`from`, `into`, `update`) — none when it names several (a subquery): the name would guess. */
function collectionOf(sql: string): string | undefined {
  const tables = new Set<string>();

  for (const match of sql.matchAll(TARGET)) {
    const name = match[1] ?? match[2] ?? match[3];

    if (name !== undefined && name !== '(' && !/^select$/i.test(name)) tables.add(name);
  }

  return tables.size === 1 ? [...tables][0] : undefined;
}

function parseUrl(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

/**
 * The path as requested, with the values of sensitive route parameters (`/reset/:token`) replaced — names the redactor
 * knows; the rest of the path through the redactor's text rules.
 */
export function redactedPath(path: string, pattern: string | undefined, redactor: Redactor): string {
  return redactor.path(path, pattern);
}

function capturedHeaders(request: HttpRequestMessage, names: readonly string[], redactor: Redactor): Attributes {
  if (names.length === 0) return {};
  const shown = redactor.headers(
    names.flatMap((name) => (request.headers.has(name) ? [[name, request.headers.get(name)!] as const] : [])),
    { referer: request.refererRoutePath },
  );

  return Object.fromEntries(Object.entries(shown).map(([name, value]) => [`http.request.header.${name}`, [value]]));
}

function nonEmpty(value: string | null | undefined, map: (value: string) => string): string | undefined {
  return value === null || value === undefined || value === '' ? undefined : map(value);
}

/** The attributes without `undefined` values (OpenTelemetry drops them, but warns). */
function clean(attributes: Attributes): Attributes {
  const out: Attributes = {};

  for (const [key, value] of Object.entries(attributes)) if (value !== undefined) out[key] = value;

  return out;
}

/** `error.type` of a failure without an exception — the semantic conventions' value for a type that is not known. */
const OTHER_ERROR = '_OTHER';

/** `error.type`: the error's class name (or its code), for anything thrown. */
function errorType(error: unknown): string {
  const original = originalOf(error);

  // A stand-in without the values: the class of what was thrown, never its `code` or `name`, which can hold them.
  if (original !== undefined) return original instanceof Error ? thrownName(original) : typeof original;

  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;

    return error.constructor?.name && error.constructor !== Error
      ? error.constructor.name
      : typeof code === 'string'
        ? code
        : error.name;
  }

  return typeof error;
}

/** The exception event of a span — its message and stack redacted like a log entry's. */
function exceptionOf(error: unknown, redactor: Redactor): { name: string; message: string; stack?: string } {
  if (error instanceof Error)
    return {
      name: errorType(error),
      message: redactor.text(messageOf(error)),
      ...(typeof error.stack === 'string' && error.stack ? { stack: redactor.text(error.stack) } : {}),
    };

  return { name: typeof error, message: redactor.text(messageOf(error)) };
}
