import { Writable } from 'node:stream';
import { ConsoleLogger, createApplication, type Logger } from '@marmeon/core';
import { channels, type LogMessage } from '@marmeon/core/diagnostics';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createPinoLogger } from './index.ts';

const DETAIL = 'Failing row contains (1, null, row-marker-log).';

/** An error in the form of pg's, as far as the redaction tells it. */
const refusedRow = () =>
  Object.assign(new Error('null value in column "name" violates not-null constraint'), {
    severity: 'ERROR',
    code: '23502',
    detail: DETAIL,
    routine: 'ExecConstraints',
  });

describe('the row a Postgres error quotes, in a logger', () => {
  it('is masked by both loggers, in a call and in a child binding', () => {
    const raw: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, done) {
        raw.push(String(chunk));
        done();
      },
    });
    const console_ = vi.spyOn(console, 'error').mockImplementation((...line: unknown[]) => void raw.push(line.join(' ')));

    onTestFinished(() => console_.mockRestore());
    const loggers: Logger[] = [createPinoLogger({ level: 'info', format: 'json' }, { destination }), new ConsoleLogger()];

    for (const logger of loggers) {
      const from = raw.length;

      logger.error('Save failed', { error: refusedRow() });
      logger.child({ error: refusedRow() }).error('Save failed');
      const lines = raw.slice(from);

      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(line).toContain('"detail":"[redacted]"');
        expect(line).toContain('"code":"23502"');
        expect(line).not.toContain('row-marker-log');
      }
    }
  });

  it('stays readable on the error the log channel hands on', async () => {
    const app = await createApplication({ root: import.meta.dirname, discover: false }, { env: {} });
    const messages: LogMessage[] = [];
    const off = channels.subscribe(app, 'log', (message) => void messages.push(message));

    onTestFinished(off);
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const error = refusedRow();

    createPinoLogger({ level: 'info', format: 'json' }, { destination, app }).error('Save failed', { error });

    expect(JSON.parse(lines[0]!).error).toMatchObject({ code: '23502', detail: '[redacted]' });
    expect(messages).toHaveLength(1);
    expect(messages[0]!.context?.error).toBe(error);
    expect(error.detail).toBe(DETAIL);
  });
});
