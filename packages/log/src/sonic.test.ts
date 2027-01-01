import fs, { openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { openSonic } from './sonic.ts';

describe('openSonic — on the sonic-boom pino loads', () => {
  const eagain = () => Object.assign(new Error('EAGAIN'), { code: 'EAGAIN' });

  /**
   * An asynchronous stream on a file. `fs.write` gives `answers` in turn: `EAGAIN`, the bytes it takes, or nothing (the write stays under
   * way). Timers do not run: `timers` holds their callbacks.
   */
  function open(answers: readonly ('EAGAIN' | 'under way' | number)[]) {
    const file = join(tempDir('marmeon-log-'), 'out');
    const sonic = openSonic({ fd: openSync(file, 'w'), sync: false });
    const left = [...answers];
    const timers: (() => void)[] = [];

    vi.spyOn(fs, 'write').mockImplementation(((fd: number, chunk: string | Buffer, ...rest: unknown[]) => {
      const done = rest.at(-1) as (error: Error | null, written?: number) => void;
      const answer = left.shift();

      if (answer === undefined) throw new Error('a write the test does not expect');
      if (answer === 'EAGAIN') done(eagain());
      else if (answer !== 'under way') done(null, writeSync(fd, Buffer.from(chunk).subarray(0, answer)));
    }) as never);
    vi.stubGlobal('setTimeout', (run: () => void) => {
      timers.push(run);

      return { unref() {} };
    });
    onTestFinished(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      // Also closes the file and takes the stream off pino's exit hook.
      sonic.stream.destroy();
    });

    return { ...sonic, timers, left, text: () => readFileSync(file, 'utf8') };
  }

  it('gives the lines behind a write under way, not the line of that write', () => {
    const { stream, takeUnwritten, left } = open(['under way']);

    for (const line of ['a\n', 'b\n', 'c\n']) stream.write(line);

    expect(left).toEqual([]);
    expect(takeUnwritten()?.toString()).toBe('b\nc\n');
    expect((stream as unknown as { _len: number })._len).toBe(2);
    expect(takeUnwritten()?.toString()).toBe('');
  });

  it('gives what is left of a line that waits for its retry, and the lines behind it', () => {
    const { stream, takeUnwritten, timers, left, text } = open(['EAGAIN', 3, 'EAGAIN']);

    for (const line of ['first\n', 'b\n', 'c\n']) stream.write(line);
    expect(timers.length).toBeGreaterThan(0);
    for (const run of timers.splice(0)) run();

    expect(left).toEqual([]);
    expect(text()).toBe('fir');
    expect(takeUnwritten()?.toString()).toBe('st\nb\nc\n');
  });

  it('does not give a line whose retry is under way', () => {
    const { stream, takeUnwritten, timers, left } = open(['EAGAIN', 'under way']);

    for (const line of ['a\n', 'b\n']) stream.write(line);
    for (const run of timers.splice(0)) run();

    expect(left).toEqual([]);
    expect(takeUnwritten()?.toString()).toBe('b\n');
  });

  it('does not give the rest of a partly written line whose retry is under way', () => {
    const { stream, takeUnwritten, timers, left } = open(['EAGAIN', 3, 'EAGAIN', 'under way']);

    for (const line of ['first\n', 'b\n']) stream.write(line);
    for (const run of timers.splice(0)) run();
    for (const run of timers.splice(0)) run();

    expect(left).toEqual([]);
    expect(takeUnwritten()?.toString()).toBe('b\n');
  });

  it('writes again at once after a write that took no byte', () => {
    const { stream, takeUnwritten, left } = open([0, 'under way']);

    for (const line of ['a\n', 'b\n']) stream.write(line);

    expect(left).toEqual([]);
    expect(takeUnwritten()?.toString()).toBe('b\n');
  });

  it('gives a line that waits for its retry whichever timer fires before the retry', () => {
    const { stream, takeUnwritten, timers } = open(['EAGAIN']);

    for (const line of ['a\n', 'b\n']) stream.write(line);
    expect(timers.length).toBeGreaterThan(0);
    for (const run of timers.slice(0, -1)) run();

    expect(takeUnwritten()?.toString()).toBe('a\nb\n');
  });

  it('counts the bytes it holds in _len', () => {
    const { stream, takeUnwritten } = open(['EAGAIN']);
    const held = () => (stream as unknown as { _len: number })._len;

    for (const line of ['ä\n', 'b\n']) stream.write(line);
    expect(held()).toBe(5);
    takeUnwritten();
    expect(held()).toBe(0);
  });

  it.each(['_bufs', '_writingBuf', '_writing', '_len'])(
    'takes nothing from a sonic-boom whose %s has another type: undefined, and its bytes stay',
    (field) => {
      const { stream, takeUnwritten } = open(['under way']);
      const fields = stream as unknown as Record<string, unknown>;

      for (const line of ['a\n', 'b\n']) stream.write(line);
      Object.defineProperty(stream, field, { value: null, writable: true });

      expect(takeUnwritten()).toBeUndefined();
      expect({ _bufs: fields._bufs, _writingBuf: fields._writingBuf, _writing: fields._writing, _len: fields._len }).toEqual({
        _bufs: ['b\n'],
        _writingBuf: 'a\n',
        _writing: true,
        _len: 4,
        [field]: null,
      });
    },
  );

  it('discard() drops what the stream holds', () => {
    const { stream, takeUnwritten, discard } = open(['EAGAIN']);

    for (const line of ['a\n', 'b\n']) stream.write(line);
    discard();

    expect((stream as unknown as { _len: number })._len).toBe(0);
    expect(takeUnwritten()?.toString()).toBe('');
  });

  it('takes nothing when the start of a write cannot be observed', () => {
    const refused = vi.spyOn(Reflect, 'defineProperty').mockReturnValueOnce(false);

    onTestFinished(() => refused.mockRestore());
    const { takeUnwritten } = open([]);

    expect(takeUnwritten()).toBeUndefined();
  });

  it('discard() does not throw for fields that cannot be set', () => {
    const { stream, discard, takeUnwritten } = open([]);

    onTestFinished(() => void Reflect.deleteProperty(stream, '_bufs'));
    Object.defineProperty(stream, '_bufs', { configurable: true, get: () => [] });
    expect(takeUnwritten).toThrow(TypeError);
    expect(discard).not.toThrow();
  });
});
