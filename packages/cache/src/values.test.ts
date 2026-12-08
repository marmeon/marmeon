import { errorCodeOf } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { decodeValue, encodeValue, refuseUndefined } from './values.ts';

/** `JSON.rawJSON` (Node 22+), which the TypeScript library of the repository does not know yet. */
const rawJSON = (JSON as unknown as { rawJSON?: (text: string) => object }).rawJSON;

describe('encodeValue', () => {
  it('gives the JSON text of a value', () => {
    expect(encodeValue({ a: 1, b: [true, null] }, 'k')).toBe('{"a":1,"b":[true,null]}');
    expect(encodeValue('text', 'k')).toBe('"text"');
    expect(encodeValue(Number.NaN, 'k')).toBe('null');
    expect(encodeValue(-0, 'k')).toBe('0');
    if (rawJSON !== undefined) {
      expect(encodeValue(rawJSON!('5.0'), 'k')).toBe('5');
      expect(encodeValue(rawJSON!('-0'), 'k')).toBe('0');
      expect(encodeValue({ n: rawJSON!('5.0') }, 'k')).toBe('{"n":5.0}');
    }

    expect(encodeValue(new Date(0), 'k')).toBe('"1970-01-01T00:00:00.000Z"');
    expect(decodeValue(encodeValue({ a: [1, 'x'] }, 'k'))).toEqual({ a: [1, 'x'] });
  });

  it('refuses a value JSON.stringify throws on, with S11 and the cause', () => {
    const loop: Record<string, unknown> = {};

    loop.self = loop;
    for (const value of [10n, loop]) {
      const error = (() => {
        try {
          encodeValue(value, 'k');
        } catch (caught) {
          return caught;
        }
      })();

      expect(error).toBeInstanceOf(TypeError);
      expect(errorCodeOf(error)).toBe('S11');
      expect((error as Error).cause).toBeInstanceOf(Error);
    }
  });

  it('refuses a value JSON.stringify answers undefined for, naming what it is', () => {
    expect(() => encodeValue(() => 1, 'k')).toThrow(/is a function/);
    expect(() => encodeValue(Symbol('s'), 'k')).toThrow(/is a symbol/);
    expect(() => encodeValue(undefined, 'k')).toThrow(/is undefined/);
    expect(() => encodeValue({ toJSON: () => undefined }, 'k')).toThrow(/toJSON\(\) returned nothing/);
    try {
      encodeValue(() => 1, 'k');
    } catch (error) {
      expect(errorCodeOf(error)).toBe('S11');
    }
  });

  it('names the key, cut at 200 code units, and never the value', () => {
    const secret = 'marker-secret-value';
    const message = (work: () => unknown): string => {
      try {
        work();
      } catch (error) {
        return (error as Error).message;
      }

      return '';
    };
    const thrown = message(() => encodeValue({ secret, big: 1n }, 'user:1'));

    expect(thrown).toContain('"user:1"');
    expect(thrown).not.toContain(secret);
    const toJson = message(() => encodeValue({ secret, toJSON: () => undefined }, 'user:1'));

    expect(toJson).not.toContain(secret);
    const long = message(() => encodeValue(() => 1, 'k'.repeat(300)));

    expect(long).toContain(`"${'k'.repeat(200)}…"`);
    expect(long).not.toContain('k'.repeat(201));
  });
});

describe('refuseUndefined', () => {
  it('throws S11 naming the key', () => {
    try {
      refuseUndefined('k', 'add');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(TypeError);
      expect(errorCodeOf(error)).toBe('S11');
      expect((error as Error).message).toContain('"k"');
    }
  });
});
