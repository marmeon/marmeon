import { describe, expect, it } from 'vitest';
import { retryAfterSeconds } from './retry-after.ts';

describe('retryAfterSeconds', () => {
  const now = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');

  it('reads delta seconds, rounds decimals up and clamps to 1 to 3600', () => {
    const read = (value: string) => retryAfterSeconds(value, now);

    expect([read('12'), read('1.2'), read('0.2'), read('2.01'), read('0')]).toEqual([12, 2, 1, 3, 1]);
    expect([read('3600'), read('3601'), read('999999'), read('99999999999999999999999')]).toEqual([3600, 3600, 3600, 3600]);
    expect(read('  7 ')).toBe(7);
  });

  it('reads an HTTP date minus now, clamped to 1 to 3600', () => {
    expect(retryAfterSeconds('Wed, 21 Oct 2026 07:28:30 GMT', now)).toBe(30);
    expect(retryAfterSeconds('Wed, 21 Oct 2026 07:00:00 GMT', now)).toBe(1);
    expect(retryAfterSeconds('Thu, 22 Oct 2026 07:28:00 GMT', now)).toBe(3600);
  });

  it('is undefined for a header that is absent, or neither seconds nor an HTTP date', () => {
    for (const value of [
      null,
      '',
      'soon',
      '-5',
      '1e3',
      '1,2',
      '7.',
      '.5',
      'Thu 7',
      '7 days',
      '12 seconds',
      '2026-11-18T12:00:30Z',
      'Wed, 18 Nov 2026 12:00:30 PST',
    ]) {
      expect(retryAfterSeconds(value, now), String(value)).toBeUndefined();
    }
  });

  it('is undefined for a text shaped like an HTTP date that no date can be read from', () => {
    expect(retryAfterSeconds('Xyz, 99 Foo 2026 99:99:99 GMT', now)).toBeUndefined();
  });
});
