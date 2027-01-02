import { describe, expect, it } from 'vitest';
import { errorOf, isThrown, messageOf, namedMessageOf, stackOf, thrownName } from './thrown-name.ts';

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

const boom = (): never => {
  throw new Error('secret');
};

const unreadable = () => Object.defineProperty(new RangeError(), 'message', { get: boom });

describe('messageOf', () => {
  it.each([
    { what: 'an error', thrown: new Error('said'), text: 'said' },
    { what: 'a string', thrown: 'said', text: 'said' },
    { what: 'null', thrown: null, text: 'null' },
    { what: 'an error without a message', thrown: Object.assign(new Error(), { message: undefined }), text: 'undefined' },
    { what: 'an object without a prototype', thrown: Object.create(null) as unknown, text: 'an error' },
    { what: 'an object whose toString() throws', thrown: { toString: boom }, text: 'an error' },
    { what: 'an error whose message getter throws', thrown: unreadable(), text: 'RangeError' },
  ])('gives a string for $what', ({ thrown, text }) => {
    expect(messageOf(thrown)).toBe(text);
  });
});

describe('namedMessageOf', () => {
  const revoked = () => {
    const { proxy, revoke } = Proxy.revocable({}, {});

    revoke();

    return proxy;
  };

  it.each([
    { what: 'an error', thrown: () => new Error('said'), text: 'Error: said' },
    { what: 'an assigned name', thrown: () => Object.assign(new Error('said'), { name: 'Custom' }), text: 'Custom: said' },
    { what: 'a string', thrown: () => 'said', text: 'said' },
    { what: 'null', thrown: () => null, text: 'null' },
    { what: 'an object without a prototype', thrown: () => Object.create(null) as unknown, text: 'an error' },
    { what: 'an error whose message getter throws', thrown: unreadable, text: 'RangeError' },
    {
      what: 'an error whose name getter throws',
      thrown: () => Object.defineProperty(new Error('said'), 'name', { get: boom }),
      text: 'Error',
    },
    { what: 'a message that is a Symbol', thrown: () => Object.assign(new Error(), { message: Symbol('said') }), text: 'Error' },
    { what: 'a revoked Proxy', thrown: revoked, text: 'an error' },
  ])('gives a string for $what', ({ thrown, text }) => {
    // The factory's value is not handed to `it.each` or `expect`: their printers would read it.
    expect(namedMessageOf(thrown())).toBe(text);
  });
});

describe('stackOf', () => {
  const withStack = (stack: unknown) => Object.assign(new RangeError('said'), { stack });

  it('gives exactly the stack of an ordinary error', () => {
    const error = new Error('said');

    expect(stackOf(error)).toBe(error.stack);
  });

  it.each([
    { what: 'a stack getter that throws', thrown: () => Object.defineProperty(new Error('said'), 'stack', { get: boom }) },
    { what: 'an undefined stack', thrown: () => withStack(undefined) },
    { what: 'a stack that is a number', thrown: () => withStack(5) },
    { what: 'a stack that is a symbol', thrown: () => withStack(Symbol('stack')) },
    { what: 'a string', thrown: () => 'said' },
  ])('gives the message for $what', ({ thrown }) => {
    expect(stackOf(thrown())).toBe('said');
  });

  it.each([
    { what: 'an object without a prototype', thrown: () => Object.create(null) as unknown, text: 'an error' },
    {
      what: 'a revoked proxy',
      thrown: () => {
        const { proxy, revoke } = Proxy.revocable({}, {});

        revoke();

        return proxy;
      },
      text: 'an error',
    },
    {
      what: 'an error whose stack and message getters throw',
      thrown: () => Object.defineProperties(new RangeError(), { stack: { get: boom }, message: { get: boom } }),
      text: 'RangeError',
    },
  ])('gives a string for $what', ({ thrown, text }) => {
    // The factory's value is not handed to `it.each` or `expect`: their printers would read it.
    expect(stackOf(thrown())).toBe(text);
  });
});

describe('errorOf', () => {
  it('gives an error itself, however unreadable', () => {
    const error = unreadable();

    expect(errorOf(error) === error).toBe(true);
  });

  it('wraps what is no error with its text', () => {
    expect(errorOf('said')).toMatchObject({ message: 'said' });
    expect(errorOf(Object.create(null))).toMatchObject({ message: 'an error' });
  });

  it('wraps a proxy whose traps throw', () => {
    const proxy = new Proxy({}, { getPrototypeOf: boom });

    expect(errorOf(proxy)).toBeInstanceOf(Error);
  });
});

describe('isThrown', () => {
  it('says what instanceof says', () => {
    expect(isThrown(new QuotaError('x'), RangeError)).toBe(true);
    expect(isThrown(new Error('x'), RangeError)).toBe(false);
    expect(isThrown('x', Error)).toBe(false);
  });

  it('says no for a value whose class cannot be asked', () => {
    const revoked = Proxy.revocable({}, {});

    revoked.revoke();
    expect(isThrown(revoked.proxy, Error)).toBe(false);
    expect(isThrown(new Proxy({}, { getPrototypeOf: boom }), Error)).toBe(false);
  });
});
