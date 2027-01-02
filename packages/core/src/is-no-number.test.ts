import { describe, expect, it } from 'vitest';
import { isNoNumber } from './is-no-number.ts';

describe('isNoNumber()', () => {
  it.each([
    ['NaN', Number.NaN],
    ['undefined', undefined],
    ['an object', {}],
    ['a symbol', Symbol('limit')],
    ['an object without a prototype', Object.create(null) as unknown],
  ])('is true for %s', (_name, value) => {
    expect(isNoNumber(value)).toBe(true);
  });

  it.each([0, '', null, '5', Number.POSITIVE_INFINITY, 5n])('is false for %s', (value) => {
    expect(isNoNumber(value)).toBe(false);
  });
});
