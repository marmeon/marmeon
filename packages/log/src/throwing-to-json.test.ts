import { Writable } from 'node:stream';
import { ConsoleLogger, createApplication, LogContextSources, type Logger } from '@marmeon/core';
import { runWithRequest } from '@marmeon/core/internal';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createPinoLogger } from './index.ts';

// Node has it; TypeScript's library does not declare it yet.
const { rawJSON } = JSON as unknown as { rawJSON(text: string): unknown };

const bad = {
  toJSON: (): never => {
    throw new Error('secret=s3cr3t');
  },
};

/** What each of the two loggers wrote for `write`: its one line and the data on it. */
function written(
  write: (logger: Logger) => void,
  app?: Awaited<ReturnType<typeof createApplication>>,
): { line: string; data: Record<string, unknown> }[] {
  const raw: string[] = [];
  const destination = new Writable({
    write(chunk, _encoding, done) {
      raw.push(String(chunk));
      done();
    },
  });

  write(createPinoLogger({ level: 'info', format: 'json' }, { destination, app }));
  const printed: string[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...line: unknown[]) => void printed.push(line.join(' ')));

  onTestFinished(() => spy.mockRestore());
  write(new ConsoleLogger({}, app));
  spy.mockRestore();
  expect(raw).toHaveLength(1);
  expect(printed).toHaveLength(1);

  return [raw[0]!, printed[0]!].map((line) => ({ line, data: JSON.parse(line.slice(line.indexOf('{'))) }));
}

describe('a value whose toJSON throws, in both loggers', () => {
  it('costs the entry that value alone', () => {
    const lines = written((logger) => logger.error('charge refused', { userId: 7, service: { query: bad } }));

    for (const { line, data } of lines) {
      expect(data, line).toMatchObject({ userId: 7, service: { query: '[unserializable]' } });
      expect(line).not.toContain('s3cr3t');
    }
  });

  it('leaves an error with such a field its type, message and stack', () => {
    const error = Object.assign(new RangeError('refused'), { service: bad });

    for (const { line, data } of written((logger) => logger.error('charge refused', { error }))) {
      expect(data.error, line).toMatchObject({
        type: 'RangeError',
        message: 'refused',
        stack: expect.stringContaining('RangeError: refused'),
        service: '[unserializable]',
      });
      expect(line).not.toContain('s3cr3t');
    }
  });

  it('keeps the other bindings of a child', () => {
    const lines = written((logger) => logger.child({ service: bad, channel: 'billing' }).error('charge refused'));

    for (const { line, data } of lines) {
      expect(data, line).toMatchObject({ service: '[unserializable]', channel: 'billing' });
      expect(line).not.toContain('s3cr3t');
    }
  });

  it('writes nothing for a function that toJSON returns, nested and in a list', () => {
    const inner = Object.assign(() => undefined, { toJSON: () => ({ password: 'hunter2' }) });
    const outer = { toJSON: () => inner };

    for (const { line, data } of written((logger) =>
      logger.error('charge refused', { n: { a: outer, kept: 1 }, list: [outer] }),
    )) {
      expect(data, line).toMatchObject({ n: { kept: 1 }, list: [null] });
      expect(line).not.toContain('hunter2');
    }
  });

  it('writes raw JSON as its text, and masks a string in it like any string', () => {
    const id = () => rawJSON('12345678901234567890');
    const target = () => rawJSON(JSON.stringify('postgres://app:pw@db/shop'));
    const lines = written((logger) =>
      logger.error('charge refused', { id: { toJSON: id }, direct: id(), target: { toJSON: target }, url: target() }),
    );

    for (const { line, data } of lines) {
      expect(line).toContain('"id":12345678901234567890,"direct":12345678901234567890');
      expect(data, line).toMatchObject({ target: 'postgres://app:***@db/shop', url: 'postgres://app:***@db/shop' });
    }
  });

  it('writes a boxed primitive as its primitive, a string by the rules for strings', () => {
    const url = 'postgres://app:pw@db/shop';
    const lines = written((logger) =>
      logger.error('charge refused', {
        text: { toJSON: () => Object('abc') },
        count: { toJSON: () => Object(5) },
        flag: Object(true),
        big: { toJSON: () => Object(5n) },
        target: Object(url),
      }),
    );

    for (const { line, data } of lines) {
      expect(data, line).toMatchObject({ text: 'abc', count: 5, flag: true, target: 'postgres://app:***@db/shop' });
      // The console logger writes a bigint as a string of its digits, pino as a number.
      expect(line).toMatch(/"big":"?5"?,/);
    }
  });

  it('runs the toJSON of a value once for a line', () => {
    const toJSON = vi.fn(() => ({ id: 1 }));
    // Returns itself: neither the redaction nor the serializer of a logger may run it again on the copy.
    const self = vi.fn(function (this: object) {
      return this;
    });

    for (const { line, data } of written((logger) =>
      logger.error('charge refused', { user: { toJSON }, order: { id: 2, toJSON: self } }),
    ))
      expect(data, line).toMatchObject({ user: { id: 1 }, order: { id: 2 } });
    // One line of each of the two loggers.
    expect(toJSON).toHaveBeenCalledTimes(2);
    expect(self).toHaveBeenCalledTimes(2);
  });
});

describe('a value that refers to itself many times, in both loggers', () => {
  it('leaves the request, the bindings, the message and the head of the error on a bounded line', async () => {
    const all: Record<string, unknown>[] = [];

    for (let id = 0; id < 100; id++) all.push({ id, near: all });
    // More than one limit holds, in the bindings and in a source: each part of the line has a limit of its own.
    const large = () => Array<number>(30_000).fill(0);
    const app = await createApplication({ root: import.meta.dirname, discover: false }, { env: {} });

    app.container.make(LogContextSources).add(() => ({ spans: large() }));
    const lines = written(
      (logger) =>
        runWithRequest({ requestId: 'req-1' }, () =>
          logger
            .child({ channel: 'billing', history: large() })
            .error('charge refused', { graph: all, error: new RangeError('refused'), userId: 7 }),
        ),
      app,
    );

    for (const { line, data } of lines) {
      expect(line.length).toBeLessThan(4 * 1024 * 1024);
      expect(line).toContain('charge refused');
      expect(data).toMatchObject({
        requestId: 'req-1',
        channel: 'billing',
        userId: 7,
        history: expect.any(Array),
        spans: expect.any(Array),
        error: { type: 'RangeError', message: 'refused', stack: expect.stringContaining('RangeError: refused') },
      });
      expect(line).toContain('[…]');
    }
  });
});
