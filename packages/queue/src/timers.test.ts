import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Clock } from '@marmeon/core';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { app, gate, ProbeDriver, setup } from './__fixtures__/concurrency.ts';
import { bounded, longTimeout, MAX_TIMER_MS, pause, sleep, timerSpan } from './timers.ts';

let armed: MockInstance<typeof setTimeout>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  armed = vi.spyOn(globalThis, 'setTimeout');
});

afterEach(() => {
  armed.mockRestore();
  gate.reset();
  vi.useRealTimers();
});

/** The delay of every timer armed since the test began. */
const delays = (): number[] => armed.mock.calls.map((call) => Number(call[1]));

describe('timerSpan', () => {
  it('adds the parts first and holds the sum to the longest timer, so two parts below the limit cannot overflow it', () => {
    expect(timerSpan(2 ** 30, 2 ** 30)).toBe(MAX_TIMER_MS);
    expect(timerSpan(1500, 500)).toBe(2000);
    expect(timerSpan(-5)).toBe(0);
    expect(timerSpan(MAX_TIMER_MS * 4)).toBe(MAX_TIMER_MS);
  });

  it('throws on a part that is not a finite number instead of giving a timer that fires at once', () => {
    expect(() => timerSpan(Number.NaN)).toThrow(TypeError);
    expect(() => timerSpan(1000, Number.POSITIVE_INFINITY)).toThrow(TypeError);
  });
});

describe('sleep', () => {
  it('arms pieces of at most the longest timer, stays pending past it and resolves at its time', async () => {
    let done = false;

    void sleep(MAX_TIMER_MS + 5000).then(() => (done = true));
    expect(Math.max(...delays()), 'no delay above what a Node timer holds').toBeLessThanOrEqual(MAX_TIMER_MS);
    vi.advanceTimersByTime(MAX_TIMER_MS);
    await Promise.resolve();
    expect(done, 'a span beyond the Node limit is not cut to a millisecond').toBe(false);
    expect(Math.max(...delays())).toBeLessThanOrEqual(MAX_TIMER_MS);
    vi.advanceTimersByTime(5000);
    await Promise.resolve();
    expect(done).toBe(true);
    expect(armed.mock.calls.length, 'two pieces for a span just above the limit').toBeLessThanOrEqual(3);
  });

  it('ends at once on abort and leaves no timer behind; an aborted signal never arms one', async () => {
    const stop = new AbortController();
    const slept = sleep(MAX_TIMER_MS * 2, stop.signal);

    expect(vi.getTimerCount()).toBe(1);
    stop.abort();
    await slept;
    expect(vi.getTimerCount()).toBe(0);
    await sleep(1000, stop.signal);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('bounded', () => {
  it('waits for a span beyond the longest timer in pieces instead of giving up after a millisecond, and ends early with the promise', async () => {
    let done = false;

    void bounded(new Promise<void>(() => {}), MAX_TIMER_MS * 2).then(() => (done = true));
    expect(Math.max(...delays()), 'no delay above what a Node timer holds').toBeLessThanOrEqual(MAX_TIMER_MS);
    vi.advanceTimersByTime(1);
    await Promise.resolve();
    expect(done).toBe(false);
    vi.advanceTimersByTime(MAX_TIMER_MS);
    await Promise.resolve();
    expect(done, 'half of the span is not enough').toBe(false);
    vi.advanceTimersByTime(MAX_TIMER_MS);
    await Promise.resolve();
    expect(done).toBe(true);
    expect(Math.max(...delays())).toBeLessThanOrEqual(MAX_TIMER_MS);
    expect(armed.mock.calls.length, 'about two pieces for twice the limit').toBeLessThanOrEqual(4);

    const early = Promise.withResolvers<void>();
    const ended = bounded(early.promise, MAX_TIMER_MS * 2);

    early.resolve();
    await ended;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('longTimeout', () => {
  it('never runs its function inside the call that arms it', () => {
    const fn = vi.fn();

    longTimeout(fn, 0);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledOnce();
  });

  it('throws on NaN before it arms anything, in pause, sleep and bounded too — on the call, never as a rejected promise', () => {
    const fn = vi.fn();

    expect(() => longTimeout(fn, Number.NaN)).toThrow(TypeError);
    expect(() => pause(Number.NaN, new AbortController().signal)).toThrow(TypeError);
    expect(() => sleep(Number.NaN)).toThrow(TypeError);
    expect(() => bounded(new Promise<void>(() => {}), Number.NaN)).toThrow(TypeError);
    expect(vi.getTimerCount()).toBe(0);
    expect(armed).not.toHaveBeenCalled();
  });

  it('never fires for Infinity, and arms one piece at a time', () => {
    const fn = vi.fn();
    const timer = longTimeout(fn, Number.POSITIVE_INFINITY);

    expect(
      Math.max(...delays()),
      'checked before time moves: a full-span timer would fire at once under fake time',
    ).toBeLessThanOrEqual(MAX_TIMER_MS);
    for (let piece = 0; piece < 3; piece++) vi.advanceTimersByTime(MAX_TIMER_MS);
    expect(fn).not.toHaveBeenCalled();
    expect(Math.max(...delays())).toBeLessThanOrEqual(MAX_TIMER_MS);
    expect(armed.mock.calls.length, 'one arm per piece').toBeLessThanOrEqual(5);
    expect(vi.getTimerCount()).toBe(1);
    timer.clear();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a worker with a span beyond the longest timer', () => {
  it('naps for --sleep in one piece instead of polling the driver every millisecond', async () => {
    await using application = await app();
    const driver = new ProbeDriver({ clock: application.container.make(Clock) });
    const { worker } = setup(application, driver);
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], sleep: 3_000_000, signal: stop.signal });

    await driver.claimed(1);
    await vi.waitFor(() => expect(delays(), 'the nap is armed as one piece of the longest timer').toContain(MAX_TIMER_MS));
    for (let step = 0; step < 10; step++) await vi.advanceTimersByTimeAsync(1000);
    expect(driver.calls, 'one claim, then the nap').toBe(1);
    expect(Math.max(...delays())).toBeLessThanOrEqual(MAX_TIMER_MS);
    stop.abort();
    expect(await run).toMatchObject({ reason: 'stopped' });
  });

  it('waits for a claim in flight at a stop for a stopTimeout of 30 days instead of giving up after a millisecond', async () => {
    await using application = await app();
    const driver = new ProbeDriver({ clock: application.container.make(Clock) });

    driver.holdOn = 1;
    const { worker } = setup(application, driver);
    const stop = new AbortController();
    let ended = false;
    const run = worker.run({ queues: ['default'], stopTimeout: { days: 30 }, signal: stop.signal }).then((result) => {
      ended = true;

      return result;
    });

    await driver.claimed(1);
    stop.abort();
    await vi.waitFor(() => expect(delays()).toContain(MAX_TIMER_MS));
    for (let step = 0; step < 10; step++) await vi.advanceTimersByTimeAsync(1000);
    expect(ended, 'the stop waits for the claim: its time is 30 days').toBe(false);
    expect(Math.max(...delays())).toBeLessThanOrEqual(MAX_TIMER_MS);
    driver.hold.resolve();
    expect(await run).toMatchObject({ reason: 'stopped' });
  });
});

describe('the timers of the package', () => {
  it('are armed only in timers.ts: a raw setTimeout, setInterval or node:timers anywhere else can overflow', () => {
    const root = import.meta.dirname;
    const files = (readdirSync(root, { recursive: true, encoding: 'utf8' }) as string[])
      .filter(
        (file) =>
          file.endsWith('.ts') &&
          !file.endsWith('.test.ts') &&
          !file.endsWith('.type-test.ts') &&
          !file.split('/').includes('__fixtures__') &&
          file !== 'timers.ts',
      )
      .sort();

    expect(files.length, 'the scan finds the sources').toBeGreaterThan(10);
    const raw =
      /\b(?:setTimeout|setInterval)\s*\(|AbortSignal\.timeout\s*\(|node:timers|timers\/promises|from\s+['"]timers['"]|(?:require|import)\(\s*['"]timers['"]/;
    const forms = [
      'setTimeout(done, ms);',
      'globalThis.setInterval (tick, 1000);',
      'const signal = AbortSignal.timeout(ms);',
      "import { setTimeout as wait } from 'node:timers/promises';",
      "import { setTimeout as wait } from 'timers';",
      "const { setTimeout: wait } = require('timers');",
      "const { setTimeout: wait } = await import('timers');",
    ];

    expect(
      forms.filter((form) => !raw.test(form)),
      'the scan recognises every raw form',
    ).toEqual([]);
    const hits: string[] = [];

    for (const file of files) {
      readFileSync(join(root, file), 'utf8')
        .split('\n')
        .forEach((line, index) => {
          const code = line.trimStart();

          if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) return;
          if (raw.test(line)) hits.push(`${relative(root, join(root, file))}:${index + 1}: ${code.trim()}`);
        });
    }

    expect(
      hits,
      'use longTimeout, pause, sleep or bounded from timers.ts: setTimeout, setInterval, AbortSignal.timeout and the timers module (node:timers, timers/promises, timers) overflow past 2^31-1 ms and fire after 1 ms',
    ).toEqual([]);
  });
});
