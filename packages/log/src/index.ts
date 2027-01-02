import {
  Application,
  defineConfig,
  env,
  environment,
  escapeControls,
  Logger,
  Redactor,
  type ConfigOf,
  type Container,
  type LogContext,
  type ServiceProvider,
} from '@marmeon/core';
import {
  boundFields,
  consoleLogsGoToStderr,
  entryFields,
  messageBase,
  objectFromEntries,
  redactedFrameworkFields,
  redactedLogPart,
  UNREADABLE_PART,
} from '@marmeon/core/internal';
import { channels } from '@marmeon/core/diagnostics';
import { createRequire } from 'node:module';
import { writeSync } from 'node:fs';
import { pino, type DestinationStream, type Logger as Pino } from 'pino';
import type pinoPretty from 'pino-pretty';
import { openSonic } from './sonic.ts';

export const LogConfig = defineConfig('log', {
  env: env({
    LOG_LEVEL: env.in(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
    /**
     * `pretty` for humans, `json` for log shippers. Defaults to pretty with `NODE_ENV=development` only — JSON everywhere else,
     * also without a `NODE_ENV`.
     */
    LOG_FORMAT: env.in(['pretty', 'json']).optional(),
    NODE_ENV: env.string().optional(),
    APP_ENV: env.string().optional(),
  }),
  resolve: (e) => ({
    level: e.LOG_LEVEL,
    format: e.LOG_FORMAT ?? (environment.isDevelopment(e) ? 'pretty' : 'json'),
    /** `APP_ENV` (`staging`, `production`, …; by default the one `NODE_ENV` goes with): the `appEnv` field of every JSON entry. */
    environment: environment.app(e),
  }),
});
export type LogConfig = ConfigOf<typeof LogConfig>;

/** What `createPinoLogger` needs: the level, the format — and the app's environment, written as `appEnv` into every entry. */
export interface LogOptions {
  readonly level: LogConfig['level'];
  readonly format: LogConfig['format'];
  readonly environment?: string | undefined;
}

const entries = channels.event('log');

/**
 * Adapts pino to the framework's Logger contract (`message, context` order). With an `app`, every entry also
 * goes to the `log` channel — at any level, before pino's level filter — while something listens; otherwise the
 * path is pino's alone. A subscriber of `log` must not log itself.
 */
class PinoLogger implements Logger {
  readonly #pino: Pino;
  readonly #app: Application | undefined;
  /** This logger's own bindings — with its parent's, only computed for a message on the channel. */
  readonly #bindings: LogContext | undefined;
  readonly #parent: PinoLogger | undefined;
  /** The app's `Redactor` (its packages add names to it), or one of the core's key list without an app. */
  readonly #redactor: Redactor;

  constructor(logger: Pino, app?: Application, bindings?: LogContext, parent?: PinoLogger) {
    this.#pino = logger;
    this.#app = app;
    this.#bindings = bindings;
    this.#parent = parent;
    this.#redactor = parent ? parent.#redactor : redactorOf(app);
  }

  debug(message: string, context?: LogContext): void {
    this.#pino.debug(context ?? {}, message);
    if (this.#app && entries.hasSubscribers) this.#publish('debug', message, context);
  }

  info(message: string, context?: LogContext): void {
    this.#pino.info(context ?? {}, message);
    if (this.#app && entries.hasSubscribers) this.#publish('info', message, context);
  }

  warn(message: string, context?: LogContext): void {
    this.#pino.warn(context ?? {}, message);
    if (this.#app && entries.hasSubscribers) this.#publish('warn', message, context);
  }

  error(message: string, context?: LogContext): void {
    this.#pino.error(context ?? {}, message);
    if (this.#app && entries.hasSubscribers) this.#publish('error', message, context);
  }

  /** Written at this level (pino's own check) — or listened to on the `log` channel, which sees every level. */
  enabled(level: 'debug' | 'info' | 'warn' | 'error'): boolean {
    return this.#pino.isLevelEnabled(level) || (this.#app !== undefined && entries.hasSubscribers);
  }

  child(bindings: LogContext): Logger {
    // Redacted, then frozen as JSON, then renamed: a name the app redacts (`msg`) is judged as written. pino itself is bound with
    // nothing: it would write a key again that the parent, the call or the request has too, and parsers take the last one.
    // A getter of the app's own that throws: the child is bound with a constant, never with the error.
    const logger = this.#pino.child({});
    const own = boundFields(asWritten(redactedLogPart(this.#redactor, bindings) ?? UNREADABLE_PART));

    bound.set(logger, { ...bound.get(this.#pino), ...own });

    return new PinoLogger(logger, this.#app, bindings, this);
  }

  #publish(level: 'debug' | 'info' | 'warn' | 'error', message: string, context: LogContext | undefined): void {
    try {
      entries.publish({ ...messageBase(this.#app!), level, message, context: { ...this.#allBindings(), ...context } });
    } catch {
      // A getter of the app's own that throws: the entry is written already.
    }
  }

  #allBindings(): LogContext {
    return this.#parent ? { ...this.#parent.#allBindings(), ...this.#bindings } : { ...this.#bindings };
  }
}

/** What each child logger is bound with, its parents' bindings included: redacted and renamed once, in `child()`. */
const bound = new WeakMap<object, LogContext>();

/** Node has it; TypeScript's library does not declare it yet. */
const { rawJSON } = JSON as unknown as { rawJSON(text: string): unknown };

/** JSON refuses a `bigint`; pino writes its digits, and so does a frozen binding. */
const bigintAsDigits = (_key: string, value: unknown): unknown => (typeof value === 'bigint' ? rawJSON(String(value)) : value);

/** An integer too large for a number back as the `bigint` it was, every digit kept. */
const digitsAsBigint = (_key: string, value: unknown, context?: { source?: string }): unknown =>
  typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? '')
    ? BigInt(context!.source!)
    : value;

/**
 * `bindings`, redacted already, as JSON writes them now: what the redactor leaves as it is (a buffer, a date) and changes later
 * does not change the entries of the child. A value JSON cannot write (a typed array with a field whose `toJSON` throws) is left
 * to pino, which replaces just that one.
 */
function asWritten(bindings: LogContext): LogContext {
  return Object.fromEntries(
    Object.entries(bindings).map(([key, value]) => {
      if (value === null || typeof value !== 'object') return [key, value];
      try {
        const json = JSON.stringify(value, bigintAsDigits) as string | undefined;

        return [key, json === undefined ? undefined : JSON.parse(json, digitsAsBigint)];
      } catch {
        return [key, value];
      }
    }),
  );
}

/** The app's `Redactor` — one per app, with the names its packages add (the session's cookie) — or the core's key list alone. */
function redactorOf(app: Application | undefined): Redactor {
  return app?.container.has(Redactor) ? app.container.make(Redactor) : new Redactor();
}

/**
 * pino-pretty, loaded when a logger is pretty — in development. JSON logs (production, tests, workers) never load
 * its 28 modules. Synchronous (`require`), because the logger is made synchronously.
 */
function pretty(): typeof pinoPretty {
  return createRequire(import.meta.url)('pino-pretty') as typeof pinoPretty;
}

/**
 * A log context for a terminal: the `message` and `stack` of errors (at any depth) with control characters written out, so
 * neither forges a line nor passes an escape sequence. A stack keeps the line breaks that start its own frames. Values
 * below the top level go through `JSON.stringify` in pino-pretty, which escapes them.
 */
function terminalSafe(value: unknown, key?: string): unknown {
  if (typeof value === 'string') {
    if (key === 'stack')
      return value
        .split('\n    at ')
        .map((piece) => escapeControls(piece))
        .join('\n    at ');

    return key === 'message' ? escapeControls(value) : value;
  }

  if (Array.isArray(value)) return value.map((item) => terminalSafe(item));
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return objectFromEntries(Object.entries(value).map(([name, entry]) => [name, terminalSafe(entry, name)]));
  }

  return value;
}

/**
 * The top level of an entry or of the root's bindings for a terminal: pino-pretty prints every top-level string (`name`,
 * `caller`, …) and every key as it is, line breaks included. Each is written out here, whatever its name; the rest is
 * `terminalSafe`. Two keys that are equal after escaping collapse into the one entered later.
 */
function terminalSafeEntry(object: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(object).map(([key, value]) => [
      escapeControls(key),
      typeof value === 'string' && key !== 'stack' ? escapeControls(value) : terminalSafe(value, key),
    ]),
  );
}

/**
 * The most bytes the asynchronous destination (the default: JSON on stdout) keeps while the descriptor does not take them (a pipe nobody reads);
 * a line beyond it is dropped, so a stalled reader costs a bounded amount of memory. 4 MiB is a few thousand lines of a server
 * that logs much, and small beside what a process holds anyway.
 */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

/**
 * What bounds the exit flush on a full pipe: it drops the rest once the pipe took no byte for `EXIT_STALL_MILLISECONDS`, and
 * after `MAX_EXIT_MILLISECONDS` in all (a reader that takes a small burst now and then must not hold the exit). One wait lasts
 * `EXIT_RETRY_MILLISECONDS`: a pipe of 64 KiB per 5 ms empties 4 MiB well inside the total, where a wait of 100 ms would cap
 * the flush near 3 MB. All of it bounds pipes only: a terminal that stops reading (Ctrl-S, a stalled ssh session) is a blocking
 * descriptor, whose `write` no Node API can limit.
 */
const EXIT_STALL_MILLISECONDS = 2_000;
const EXIT_RETRY_MILLISECONDS = 5;
const MAX_EXIT_MILLISECONDS = 5_000;

/**
 * This logger's own result for a flush that failed without an OS error (a sonic-boom of another shape, see `takeUnwritten`, or a
 * throw): it has no errno.
 */
const FLUSH_FAILED = 'flush failed';

/** Waits without the event loop, as sonic-boom does while a descriptor says `EAGAIN`. */
function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/**
 * `flushSync` of sonic-boom for the exit hook, whose own loop retries a write that fails with any code for ever (a process whose
 * stdout is gone, or whose reader never reads, would never end). Here `EAGAIN` and `EBUSY` (a full pipe), like a write of no byte,
 * are waited out in steps of `EXIT_RETRY_MILLISECONDS` until the pipe took no byte for `EXIT_STALL_MILLISECONDS` (a write that
 * takes bytes starts the clock again) or `MAX_EXIT_MILLISECONDS` have passed in all; any other error, or the last of those, is
 * returned and the rest is dropped. Each bound is also counted in waits, because an app may stand the clock still (fake timers
 * replace `performance`) while `sleepSync` really waits.
 */
function drainSync(unwritten: Buffer, fd: number): NodeJS.ErrnoException | undefined {
  let rest = unwritten;
  const deadline = performance.now() + MAX_EXIT_MILLISECONDS;
  let progressAt = performance.now();
  let stalledWaits = 0;
  let totalWaits = 0;

  while (rest.length > 0) {
    let failure: NodeJS.ErrnoException;

    try {
      const written = writeSync(fd, rest);

      if (written > 0) {
        rest = rest.subarray(written);
        progressAt = performance.now();
        stalledWaits = 0;
        continue;
      }

      failure = Object.assign(new Error('write took no byte'), { code: 'EAGAIN' });
    } catch (error) {
      failure = error as NodeJS.ErrnoException;
      if (failure.code !== 'EAGAIN' && failure.code !== 'EBUSY') return failure;
    }

    const now = performance.now();

    if (
      now - progressAt >= EXIT_STALL_MILLISECONDS ||
      now >= deadline ||
      stalledWaits >= EXIT_STALL_MILLISECONDS / EXIT_RETRY_MILLISECONDS ||
      totalWaits >= MAX_EXIT_MILLISECONDS / EXIT_RETRY_MILLISECONDS
    )
      return failure;
    stalledWaits += 1;
    totalWaits += 1;
    sleepSync(EXIT_RETRY_MILLISECONDS);
  }

  return undefined;
}

/**
 * A destination on `fd` that a failed write cannot turn into a thrown error, an uncaught `'error'` event or a process that never
 * ends. Any error but `EAGAIN` (`ENOSPC`, `EIO`, `EBADF`, `EPIPE`) ends the destination for good: it drops what it holds and
 * every line after, and retries nothing. A failed stdout (not a reader that left: `EPIPE`) is told once on stderr (dropped when
 * stderr is a full pipe); a failed stderr is not told anywhere, because stdout may hold a command's document.
 *
 * Asynchronous (`sync` false), as the default destination is: `EAGAIN` (a full pipe) is backpressure, sonic-boom keeps the data up
 * to `MAX_BUFFERED_BYTES` and `write` returns at once. Synchronous (`--json`, `marmeon mcp`, pretty), the buffer has no bound:
 * `write` returns once the line is written, and while the pipe is full it retries every 100 ms, so a reader that stops reading
 * blocks the process until sonic-boom's retry recursion overflows (a few thousand retries while one line is written); then the
 * destination stops as after a write error.
 * A pipe on fd 1 is non-blocking (pino reads `process.stdout.fd`, which makes libuv set `O_NONBLOCK`), which is why a full one says
 * `EAGAIN`; a terminal is blocking, and one that stops reading holds the process whatever the exit flush does.
 */
function failSafeDestination(fd: number, sync: boolean): DestinationStream {
  const sonic = openSonic({
    fd,
    sync,
    // Only the asynchronous destination buffers; a synchronous one (`--json`, `marmeon mcp`, pretty) is unbounded and waits for the
    // reader, and sonic-boom would drop a single larger entry.
    ...(sync ? {} : { maxLength: MAX_BUFFERED_BYTES }),
  });
  const { stream } = sonic;

  // The notice goes to fd 2 with a synchronous write. Reading `process.stderr.fd` opens fd 2 as a stream, and libuv sets
  // `O_NONBLOCK` on a pipe: a full one then answers `EAGAIN`, which the catch below drops, instead of blocking the process. A
  // terminal stays blocking (one that stops reading holds the process, the known limit), and Node makes stdio pipes blocking on
  // Windows.
  if (fd === 1) void process.stderr.fd;
  let dead = false;
  const fail = (error: NodeJS.ErrnoException | typeof FLUSH_FAILED): void => {
    if (dead) return;
    dead = true;
    sonic.discard();
    const code = error === FLUSH_FAILED ? undefined : error.code;
    // An error without an OS code (a RangeError from sonic-boom's retry recursion) is named by its own name.
    const named = code ?? (error === FLUSH_FAILED ? undefined : String(error.name || 'unknown error'));

    if (fd !== 1 || code === 'EPIPE') return;
    try {
      writeSync(
        2,
        `@marmeon/log: ${error === FLUSH_FAILED ? 'the exit flush to stdout failed' : `writing to stdout failed (${named})`}; log lines are dropped until the process restarts.\n`,
      );
    } catch {
      // stderr is gone too: nobody is left to tell.
    }
  };

  // pino's listener turns the destination off for EPIPE; every error also reaches this one.
  stream.on('error', fail);
  const write = stream.write.bind(stream);

  stream.write = (chunk: string): boolean => (dead ? true : write(chunk));
  stream.flushSync = (): void => {
    let error: NodeJS.ErrnoException | typeof FLUSH_FAILED | undefined;

    try {
      const unwritten = sonic.takeUnwritten();

      error = unwritten === undefined ? FLUSH_FAILED : drainSync(unwritten, fd);
    } catch {
      // Never a throw inside pino's exit hook, and never sonic-boom's own flush (it retries any error for ever).
      error = FLUSH_FAILED;
    }

    if (error) fail(error);
  };

  return stream;
}

/** Where `createPinoLogger` writes and whose entries it also publishes. */
export interface PinoLoggerOptions {
  /** The stream the entries go to; default: stdout (stderr while a command prints JSON), pretty-printed for `format: 'pretty'`. */
  destination?: NodeJS.WritableStream;
  /** Its entries also go to the `log` channel while something listens; its `Redactor` and log-context sources apply. */
  app?: Application;
}

/** A pino-backed `Logger`: JSON lines, or pretty-printed for `format: 'pretty'`. */
export function createPinoLogger(config: LogOptions, options: PinoLoggerOptions = {}): Logger {
  // An untyped caller of the positional form (`config, stream, app`) would otherwise get a logger without its stream or app.
  if (
    arguments.length > 2 ||
    options === null ||
    typeof options !== 'object' ||
    typeof (options as { write?: unknown }).write === 'function'
  ) {
    throw new TypeError('createPinoLogger(config, { destination, app }) takes the stream and the app in its options.');
  }

  const { destination, app } = options;
  // A command that prints JSON keeps stdout for its document: its log lines go to stderr (fd 2).
  const fd = consoleLogsGoToStderr() ? 2 : 1;
  const stream =
    destination ??
    (config.format === 'pretty'
      ? pretty()({ colorize: true, sync: true, ignore: 'pid,hostname,appEnv', destination: failSafeDestination(fd, true) })
      : failSafeDestination(fd, fd === 2));
  const redactor = redactorOf(app);
  const logger = pino(
    {
      level: config.level,
      // The app's environment on every entry (`APP_ENV`, informative) — a log shipper tells one deployment from another by it.
      base: config.environment === undefined ? undefined : { appEnv: config.environment },
      // Runs after the redaction in `mixin`: in pretty mode, only escapes what pino-pretty prints outside JSON.
      formatters: {
        log: (object) => (config.format === 'pretty' ? terminalSafeEntry(object) : object) as Record<string, unknown>,
        // The root's bindings, `base` (undefined without an environment); a child's are part of the entry `formatters.log` sees.
        bindings: (bindings) => (config.format === 'pretty' && bindings ? terminalSafeEntry(bindings) : bindings),
      },
      // A line break in a message must not start a line of its own in the terminal (pino-pretty prints it as it is): JSON
      // escapes it already.
      hooks: {
        logMethod(args, method) {
          if (config.format === 'pretty' && typeof args[1] === 'string') args[1] = escapeControls(args[1]);
          method.apply(this, args);
        },
      },
      // The redaction wrote `err` already, in the shape of pino's error serializer — which would take it for an object of its own.
      serializers: { err: (value: unknown) => value },
      // Every entry written while a request is handled carries its id; while a job runs, the job's name, id and attempt; and
      // what the app's log context sources add (the active span's ids).
      // pino is bound with nothing, and `mixin` returns the finished entry: `entryFields` merges the child's bindings, the call's
      // context and those fields, each key once, and logged data can replace neither them nor pino's own `level`, `time` and `msg`.
      // The app's Redactor: sensitive keys at any depth, an error under any key as type, message and stack, masked. Each part is
      // redacted before the rename: a name the app redacts (`msg`) is judged as written.
      // A getter of the app's own that throws must not make the log call throw: a constant replaces only the part it is in (never
      // the error, whose message may quote the value).
      mixin: (context, _level, instance) =>
        entryFields(
          bound.get(instance) ?? {},
          redactedLogPart(redactor, context as LogContext) ?? UNREADABLE_PART,
          redactedFrameworkFields(redactor, app),
        ),
      mixinMergeStrategy: (_context, fields) => fields,
    },
    stream as never,
  );

  return new PinoLogger(logger, app);
}

/** Found by `marmeon discover` through the "marmeon" field in package.json. */
export class LogServiceProvider implements ServiceProvider {
  static config = [LogConfig];

  register(container: Container): void {
    container.singleton(Logger, (c) => createPinoLogger(c.make(LogConfig), { app: c.make(Application) }));
  }
}
