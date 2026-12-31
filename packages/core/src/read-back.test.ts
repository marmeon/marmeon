import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { sameValue, trialRead } from './read-back.ts';

class Money {
  readonly #cents: number;
  constructor(cents: number) {
    this.#cents = cents;
  }

  get cents(): number {
    return this.#cents;
  }
}

class Day extends Date {}

describe('reading a value back', () => {
  it('sameValue tells apart what JSON or a deep comparison would not', () => {
    expect(sameValue(new Money(1), new Money(2))).toBe(false);
    expect(sameValue(new Day(0), new Date(0))).toBe(false);
    // oxlint-disable-next-line no-sparse-arrays -- the hole is the case under test
    expect(sameValue([1, , 3], [1, undefined, 3])).toBe(false);
    expect(sameValue({ a: 1, [Symbol('b')]: 2 }, { a: 1 })).toBe(false);
    expect(sameValue(Temporal.Duration.from({ milliseconds: 90_000 }), Temporal.Duration.from({ seconds: 90 }))).toBe(false);
  });

  it('sameValue takes a missing member as undefined, and equal dates, URLs and Temporal values as the same', () => {
    expect(sameValue({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(sameValue([new Date(5)], [new Date(5)])).toBe(true);
    expect(sameValue(new URL('https://example.com/a'), new URL('https://example.com/a'))).toBe(true);
    expect(sameValue(Temporal.Instant.fromEpochMilliseconds(5), Temporal.Instant.fromEpochMilliseconds(5))).toBe(true);
    expect(sameValue(Temporal.Duration.from({ seconds: 90 }), Temporal.Duration.from({ seconds: 90 }))).toBe(true);
  });

  it('trialRead leaves the JSON it is given unchanged, and gives the issues, and undefined for a schema that throws', async () => {
    const appending = v.pipe(
      v.object({ lines: v.array(v.string()) }),
      v.transform((data) => {
        data.lines.push('end');

        return data;
      }),
    );
    const json = { lines: ['a'] };

    expect(await trialRead(appending, json)).toHaveProperty('value', { lines: ['a', 'end'] });
    expect(json).toEqual({ lines: ['a'] });
    const rejected = await trialRead(v.object({ id: v.number() }), { id: 'x' });

    expect(rejected?.issues).toHaveLength(1);
    const throwing = v.pipe(
      v.string(),
      v.transform((): string => {
        throw new Error('quoted value');
      }),
    );

    expect(await trialRead(throwing, 'x')).toBeUndefined();
  });

  it('trialRead gives undefined for a promise in the value that rejects, and the value of one that resolves', async () => {
    const answering = (value: () => Promise<string>) =>
      v.pipe(
        v.string(),
        v.transform(() => value()),
      );

    expect(
      await trialRead(
        answering(() => Promise.reject(new Error('quoted value'))),
        'x',
      ),
    ).toBeUndefined();
    expect(
      await trialRead(
        answering(() => Promise.resolve('read')),
        'x',
      ),
    ).toEqual({ value: 'read' });
  });
});
