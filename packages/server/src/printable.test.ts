import { describe, expect, it } from 'vitest';
import { printable } from './printable.ts';

const throwing = (property: 'message' | 'stack') => {
  const error = new Error('x');

  Object.defineProperty(error, property, {
    get() {
      throw new Error('getter');
    },
  });

  return error;
};

describe('printable()', () => {
  it('prints a plain error as String() does, and with its stack on request', () => {
    const error = new Error('boom');

    expect(printable(error)).toBe('Error: boom');
    expect(printable(error, true)).toBe(error.stack);
    expect(printable('text')).toBe('text');
  });

  it('falls back to the message of an error without a stack, and prints a non-error as it is', () => {
    const error = new Error('m');

    error.stack = undefined;
    expect(printable(error, true)).toBe('m');
    expect(printable('x', true)).toBe('x');
  });

  it('falls back for a value that cannot be printed', () => {
    const noString = {
      toString: () => {
        throw new Error('no');
      },
    };

    expect(printable(Object.create(null))).toBe('Unprintable error');
    expect(printable(noString)).toBe('Unprintable error');
    expect(printable(throwing('message'))).toBe('Unprintable error');
    expect(printable(throwing('stack'), true)).toBe('Unprintable error');
    expect(printable(Object.create(null), true)).toBe('Unprintable error');
  });
});
