import type { LogContext, Logger } from '@marmeon/core';

/** A logger that keeps what it is told, for a test to read. */
export class RecordingLogger implements Logger {
  readonly lines: { level: string; message: string; context?: LogContext }[] = [];
  debug(message: string, context?: LogContext) {
    this.lines.push({ level: 'debug', message, ...(context === undefined ? {} : { context }) });
  }

  info(message: string, context?: LogContext) {
    this.lines.push({ level: 'info', message, ...(context === undefined ? {} : { context }) });
  }

  warn(message: string, context?: LogContext) {
    this.lines.push({ level: 'warn', message, ...(context === undefined ? {} : { context }) });
  }

  error(message: string, context?: LogContext) {
    this.lines.push({ level: 'error', message, ...(context === undefined ? {} : { context }) });
  }

  child(): Logger {
    return this;
  }
}
