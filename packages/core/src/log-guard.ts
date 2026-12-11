import { ConsoleLogger, type LogContext, type Logger } from './logger.ts';

/**
 * Runs a log call whose failure must not cost the caller the work after it (a reporter's report, a job's `failed()` and
 * `JobFailed`). A `Logger` returns nothing and does not throw, but a sink that does either (a throwing `error()`, an
 * `async error()` that rejects) is tolerated: a throw is swallowed and a returned promise is consumed, so its rejection is handled.
 * Returns `false` when `write` threw, so the line may or may not have been written; `true` otherwise (a returned promise
 * counts as taken: its rejection is handled and it may have written the line).
 */
export function guardedLog(write: () => unknown): boolean {
  try {
    Promise.resolve(write()).catch(() => undefined);

    return true;
  } catch {
    // A sink that throws is skipped.
    return false;
  }
}

/**
 * Writes a warning an operator must not miss through `logger`, and through the console logger (stderr) when `logger.warn`
 * throws or returns a promise that rejects: a sink that is not connected yet fails before it writes. A sink that wrote the
 * line and then fails gets it twice, which is better than none. Never throws and leaves no unhandled rejection. For fixed
 * texts without secrets: the console logger does not redact the message.
 */
export function guardedWarn(logger: Pick<Logger, 'warn'>, message: string, context?: LogContext): void {
  const onConsole = () => void guardedLog(() => new ConsoleLogger().warn(message, context));

  try {
    // `Promise.resolve` adopts a thenable and takes any other value as done.
    Promise.resolve(logger.warn(message, context)).catch(onConsole);
  } catch {
    onConsole();
  }
}
