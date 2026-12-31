import { describe, expect, it } from 'vitest';
import { thrownName } from './thrown-name.ts';

class QuotaError extends RangeError {}

describe('thrownName', () => {
  it('names the class of an error that quotes a value in its text', () => {
    const SECRET = 'payload-secret-77';

    expect(() => JSON.parse(SECRET)).toThrow(SECRET);
    try {
      JSON.parse(SECRET);
    } catch (error) {
      expect(thrownName(error)).toBe('SyntaxError');
    }
  });

  it('names a subclass by its own name', () => {
    expect(thrownName(new QuotaError('x'))).toBe('QuotaError');
  });

  it('names an anonymous subclass by its parent', () => {
    expect(thrownName(new (class extends TypeError {})('x'))).toBe('TypeError');
  });

  it.each([
    { what: 'an assigned name', error: () => Object.assign(new Error('x'), { name: 'secret' }) },
    { what: 'an own constructor object', error: () => Object.assign(new Error('x'), { constructor: { name: 'secret' } }) },
    { what: 'an own constructor function', error: () => Object.assign(new Error('x'), { constructor: function secret() {} }) },
    {
      what: 'a name getter that throws',
      error: () =>
        Object.defineProperty(new Error('x'), 'name', {
          get() {
            throw new Error('secret');
          },
        }),
    },
  ])('reads the class and not the error itself: $what', ({ error }) => {
    expect(thrownName(error())).toBe('Error');
  });

  it('passes to the parent where the name of a class is a getter that throws', () => {
    class Guarded extends TypeError {
      static override get name(): string {
        throw new Error('secret');
      }
    }

    expect(thrownName(new Guarded('x'))).toBe('TypeError');
  });

  it('passes to the parent where the name of a class is longer than 64 characters', () => {
    class Long extends TypeError {}

    Object.defineProperty(Long, 'name', { value: 'a'.repeat(65) });

    expect(thrownName(new Long('x'))).toBe('TypeError');
  });

  it('passes to the parent where the name of a class is no identifier', () => {
    class Spaced extends TypeError {}

    Object.defineProperty(Spaced, 'name', { value: 'secret 41' });

    expect(thrownName(new Spaced('x'))).toBe('TypeError');
  });

  it.each([
    { what: 'a string', thrown: () => 'secret' },
    { what: 'null', thrown: () => null },
    { what: 'undefined', thrown: () => undefined },
    { what: 'a plain object with a name', thrown: () => ({ name: 'secret' }) },
    {
      what: 'a Proxy whose getPrototypeOf throws',
      thrown: () =>
        new Proxy(
          {},
          {
            getPrototypeOf() {
              throw new Error('secret');
            },
          },
        ),
    },
  ])('says "an error" for $what', ({ thrown }) => {
    expect(thrownName(thrown())).toBe('an error');
  });
});
