import { showInstead } from '@marmeon/core/internal';
import { describe, expect, it } from 'vitest';
import { printable, printableMessage } from './printable.ts';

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

describe('an error the framework shows another way', () => {
  it('is printed that way', () => {
    const original = new Error('got payload-secret-77');

    showInstead(original, new Error('left out'));
    expect(printable(original)).toBe('Error: left out');
    expect(printable(original, true)).not.toContain('payload-secret-77');
    expect(printableMessage(original)).toBe('left out');
  });
});

describe('printableMessage()', () => {
  it('gives the message of an error and a thrown value as it prints', () => {
    expect(printableMessage(new Error('boom'))).toBe('boom');
    expect(printableMessage('a thrown string')).toBe('a thrown string');
    expect(printableMessage(42)).toBe('42');
  });

  it('falls back for a failure that cannot be read or printed', () => {
    const revoked = Proxy.revocable(new Error('x'), {});

    revoked.revoke();
    expect(printableMessage(throwing('message'))).toBe('Unprintable error');
    expect(printableMessage(Object.create(null))).toBe('Unprintable error');
    expect(printableMessage(revoked.proxy)).toBe('Unprintable error');
  });

  it('falls back for an error whose message prints as nothing', () => {
    const failure = new Error('x');

    Object.defineProperty(failure, 'message', { value: Object.create(null) });
    expect(printableMessage(failure)).toBe('Unprintable error');
  });
});
