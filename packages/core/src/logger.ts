import type { Application } from './application.ts';
import { channels, messageBase } from './channels.ts';
import { REDACTED, Redactor } from './redact.ts';
import { currentLogContext, currentTask } from './request-context.ts';
import { token } from './token.ts';

export type LogContext = Readonly<Record<string, unknown>>;

/**
 * The logging contract. Packages depend on this, never on a logging library;
 * `@marmeon/log` binds a pino implementation, and without it the
 * {@link ConsoleLogger} fallback is used.
 *
 * `debug()`, `info()`, `warn()` and `error()` return nothing and must not throw for a failed write. A logger that writes
 * asynchronously catches its own failures: a rejected promise that nobody waits for is an unhandled rejection, which by default
 * ends the process (docs/logging.md#writing-log-entries).
 */
export interface Logger {
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, context?: LogContext): void;
  /** A logger that adds `bindings` to every entry, e.g. `{ channel: 'http' }`. */
  child(bindings: LogContext): Logger;
  /**
   * Whether an entry at `level` would go anywhere — written (the configured level lets it through) or seen on the `log` channel.
   * A caller asks before it builds an entry that costs something (the request line with its redacted path): with
   * `LOG_LEVEL=silent` nothing is built. Optional — a logger without it counts as enabled.
   */
  enabled?(level: 'debug' | 'info' | 'warn' | 'error'): boolean;
}
export const Logger = token<Logger>('Logger');

const entries = channels.event('log');

/**
 * The fields of a JSON log line that carry the framework's own values (docs/logging.md#the-fields-of-a-json-line). A key of a call's context with one of
 * these names is written as `context.<key>`, so logged data cannot forge a level, a request id or a trace. A call's `channel`
 * is renamed too on a logger bound with one. Bindings are the developer's own: only `level`, `time`, `msg` and `appEnv` are
 * renamed there.
 * @internal
 */
export const FRAMEWORK_LOG_FIELDS: ReadonlySet<string> = new Set([
  'level',
  'time',
  'msg',
  'appEnv',
  'requestId',
  'job',
  'jobId',
  'attempt',
  'task',
  'trace_id',
  'span_id',
  'trace_flags',
]);

/** The fields a logger writes itself: neither a binding nor a log context source may repeat them. */
const LOGGER_FIELDS: ReadonlySet<string> = new Set(['level', 'time', 'msg', 'appEnv']);

/** Whether `value` is `undefined`, a function or a symbol: it counts as not given, and hides no other value. */
function isAbsent(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

/** `fields` without the absent ones, a key that `reserved` names written as `context.<key>`. */
function renamed(fields: LogContext, reserved: (key: string) => boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(fields)) {
    if (isAbsent(value)) continue;
    const name = reserved(key) ? `context.${key}` : key;

    // A `context.<key>` the caller wrote itself stays: the value under the framework's name is dropped, never written as the field.
    if (name !== key && Object.hasOwn(fields, name) && !isAbsent(fields[name])) continue;
    out[name] = value;
  }

  return out;
}

/** The redacted `bindings` of one child logger as an entry carries them. A child's go over its parent's. @internal */
export function boundFields(bindings: LogContext): Record<string, unknown> {
  return renamed(bindings, (key) => LOGGER_FIELDS.has(key));
}

/**
 * The fields of one entry, each key once (docs/logging.md#when-two-fields-share-a-name): `bound` ({@link boundFields}), over them the
 * call's `context`. A key of `scope` (the request, job or task and the log context sources) is never the call's: it has the bound
 * value when the logger is bound with it, else the scope's. All three are redacted already: a name the app redacts (`msg`) is judged as written. @internal
 */
export function entryFields(bound: LogContext, context: LogContext, scope: LogContext): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    ...bound,
    ...renamed(context, (key) => FRAMEWORK_LOG_FIELDS.has(key) || (key === 'channel' && Object.hasOwn(bound, key))),
  };

  for (const [key, value] of Object.entries(boundFields(scope))) fields[key] = Object.hasOwn(bound, key) ? bound[key] : value;

  return fields;
}

/**
 * More fields for every log entry written now — beside the request's id or the job's name (`currentLogContext()`). One per
 * app; `@marmeon/otel` adds the active span's `trace_id` and `span_id`. A source runs for every entry: keep it cheap, and
 * return nothing when it has nothing to add.
 */
export class LogContextSources {
  readonly #sources = new Set<() => LogContext | undefined>();

  /** Adds a source; returns a function that removes it (a provider's `shutdown()`). */
  add(source: () => LogContext | undefined): () => void {
    this.#sources.add(source);

    return () => {
      this.#sources.delete(source);
    };
  }

  /** The fields each source adds now, one entry per source that adds any — for a reader that judges every part on its own. @internal */
  parts(): LogContext[] {
    const parts: LogContext[] = [];

    for (const source of this.#sources) {
      try {
        const fields = source();

        if (fields) parts.push(fields);
      } catch {
        // A source must never cost a log entry.
      }
    }

    return parts;
  }

  /** What the sources add now — `undefined` when none adds anything (the common case: no source at all). */
  current(): LogContext | undefined {
    if (this.#sources.size === 0) return undefined;
    let merged: Record<string, unknown> | undefined;

    for (const source of this.#sources) {
      let fields: LogContext | undefined;

      try {
        fields = source();
        if (fields) merged = { ...merged, ...fields };
      } catch {
        // A source must never cost a log entry (nor may a getter of what it returns).
      }
    }

    return merged;
  }
}

/** The log context sources of `app` (bound by `createApplication`), if any. */
export function logContextSourcesOf(app: Application | undefined): LogContextSources | undefined {
  return app?.container.has(LogContextSources) ? app.container.make(LogContextSources) : undefined;
}

/**
 * `line` with every control, format and line-separator character written out (`\n`, `\r`, `\u001b`), so a decoded newline in a
 * message cannot start a line of its own. Use it in an app's own logger that writes lines.
 */
function codePointOf(char: string): string {
  const code = char.codePointAt(0)!;

  return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, '0')}`;
}

export function escapeControls(line: string): string {
  return line.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) =>
    char === '\n' ? '\\n' : char === '\r' ? '\\r' : codePointOf(char),
  );
}

let everythingToStderr = false;

/**
 * Makes every {@link ConsoleLogger} line go to stderr, whatever its level: the CLI does it for a command that prints JSON,
 * whose stdout holds the document and nothing else.
 * @internal Only for the CLI; not part of the public API.
 */
export function sendConsoleLogsToStderr(enabled = true): void {
  everythingToStderr = enabled;
}

/** Whether {@link sendConsoleLogsToStderr} is on: a logging package writes to stderr (fd 2) instead of stdout then. @internal */
export function consoleLogsGoToStderr(): boolean {
  return everythingToStderr;
}

/**
 * An entry's data as JSON. A `bigint` (a driver's error field or cause) is written as its digits. The redactor cuts cycles
 * (error causes, depth) and runs the `toJSON` of a value itself, so what can still throw is code of the app's own in a value it
 * leaves as it is: a typed array with a field of its own whose `toJSON` throws.
 */
function serialize(data: Record<string, unknown>): string {
  return JSON.stringify(data, (_key, value: unknown) => (typeof value === 'bigint' ? String(value) : value));
}

/** Written in place of a part of an entry that could not be read. A constant, never the error: its message may quote the value that failed. @internal */
export const UNREADABLE_PART: Readonly<Record<string, unknown>> = Object.freeze({ context: '[unserializable]' });

/**
 * One part of an entry (the call's context, the request's or job's, one source's fields, a logger's bindings) redacted — or
 * `undefined` when reading it throws (a getter of the app's own). Every part is judged on its own, so a failing one costs only
 * itself. With `probe`, writing it as JSON must work too (a typed array with such a field, see `serialize`): for a logger
 * that serializes itself, where a failed write would otherwise cost the whole entry; pino replaces just the one value, so its
 * parts are not probed. @internal
 */
export function redactedLogPart(redactor: Redactor, part: LogContext, probe = false): Record<string, unknown> | undefined {
  try {
    const redacted = redactor.log(part);

    if (probe) serialize(redacted);

    return redacted;
  } catch {
    return undefined;
  }
}

/**
 * {@link currentLogContext} with the scheduled task's name as it may be shown: a command's default name holds its arguments,
 * and the redaction of a context does not look for secrets in a plain string. The scheduler's display name, else the name
 * masked as text. `currentTask()` keeps the real name.
 */
function maskedLogContext(redactor: Redactor): LogContext {
  const context = currentLogContext();

  if (typeof context.task !== 'string') return context;
  const displayName = currentTask()?.displayName;

  if (displayName !== undefined) return { ...context, task: displayName };

  try {
    return { ...context, task: redactor.text(context.task) };
  } catch {
    return { ...context, task: REDACTED };
  }
}

/** The request's, job's or task's context and the fields of each log context source of `app`, each part redacted on its own ({@link redactedLogPart}). @internal */
export function redactedFrameworkFields(
  redactor: Redactor,
  app: Application | undefined,
  probe = false,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(redactedLogPart(redactor, maskedLogContext(redactor), probe) ?? UNREADABLE_PART) };
  const sources = logContextSourcesOf(app);

  for (const part of sources?.parts() ?? []) {
    // An absent value of a source must not hide the request's id or an earlier source's value.
    for (const [key, value] of Object.entries(redactedLogPart(redactor, part, probe) ?? UNREADABLE_PART))
      if (!isAbsent(value)) out[key] = value;
  }

  return out;
}

/**
 * Minimal fallback: one line per entry on stderr/stdout, the request's id or the job's name, id and attempt included.
 * With an `app`, entries also go to the `log` channel while something listens, and are redacted by the app's
 * `Redactor` (the names its packages add count too).
 */
export class ConsoleLogger implements Logger {
  /** Its bindings over its parents', raw: what the `log` channel carries. */
  readonly #bindings: LogContext;
  /** The same, one part per logger: each is redacted, renamed and, when it cannot be read, replaced on its own. */
  #parts: readonly LogContext[];
  readonly #app: Application | undefined;
  readonly #redactor: Redactor;

  /** @internal Built by the container. */
  constructor(bindings: LogContext = {}, app?: Application) {
    this.#bindings = bindings;
    this.#parts = [bindings];
    this.#app = app;
    this.#redactor = app?.container.has(Redactor) ? app.container.make(Redactor) : new Redactor();
  }

  debug(message: string, context?: LogContext): void {
    this.#write('debug', message, context);
  }

  info(message: string, context?: LogContext): void {
    this.#write('info', message, context);
  }

  warn(message: string, context?: LogContext): void {
    this.#write('warn', message, context);
  }

  error(message: string, context?: LogContext): void {
    this.#write('error', message, context);
  }

  child(bindings: LogContext): Logger {
    // Read once, here: a getter of the app's own that throws must not fail every later log call of the child.
    let own: LogContext = UNREADABLE_PART;

    try {
      const read = { ...bindings };

      if (redactedLogPart(this.#redactor, read, true) !== undefined) own = read;
    } catch {
      // The constant stands in for them.
    }

    const child = new ConsoleLogger({ ...this.#bindings, ...own }, this.#app);

    child.#parts = [...this.#parts, own];

    return child;
  }

  #write(level: 'debug' | 'info' | 'warn' | 'error', message: string, context?: LogContext): void {
    // A getter of the app's own that throws must not turn a log call — often inside cleanup — into a failure.
    if (this.#app && entries.hasSubscribers) {
      try {
        entries.publish({ ...messageBase(this.#app), level, message, context: { ...this.#bindings, ...context } });
      } catch {
        // The entry is still written below.
      }
    }

    // Each part is judged on its own, so a failing one costs only itself and the framework's (the request's id, the task) stay on
    // the line. The call's context is redacted before its framework-named keys are renamed: a name the app redacts (`msg`) is
    // judged as written. Written once; only when that fails are the parts probed one by one.
    const part = (fields: LogContext, probe: boolean) => redactedLogPart(this.#redactor, fields, probe) ?? UNREADABLE_PART;
    const parts = (probe: boolean): Record<string, unknown> =>
      entryFields(
        Object.assign({}, ...this.#parts.map((bindings) => boundFields(part(bindings, probe)))),
        part(context ?? {}, probe),
        redactedFrameworkFields(this.#redactor, this.#app, probe),
      );
    let json: string;

    try {
      json = serialize(parts(false));
    } catch {
      try {
        json = serialize(parts(true));
      } catch {
        json = serialize({ ...UNREADABLE_PART });
      }
    }

    const line = escapeControls(`[${level}] ${message}${json === '{}' ? '' : ` ${json}`}`);

    (everythingToStderr || level === 'error' || level === 'warn' ? console.error : console.log)(line);
  }
}
