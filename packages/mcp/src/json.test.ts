import { describe, expect, it } from 'vitest';
import { isJson, jsonCharacters } from './json.ts';

class Point {
  x = 1;
}

function nested(depth: number): unknown {
  let value: unknown = 'leaf';

  for (let level = 0; level < depth; level++) value = [value];

  return value;
}

describe('isJson', () => {
  const cycle: Record<string, unknown> = {};

  cycle.self = cycle;

  it.each([
    ['null', null],
    ['a string', 'text'],
    ['a boolean', false],
    ['a finite number', -1.5],
    ['an object of values', { a: [1, { b: null }], c: 'd' }],
    ['an object without a prototype', Object.assign(Object.create(null), { a: 1 })],
    ['nesting of 64 levels', nested(64)],
  ])('accepts %s', (_name, value) => {
    expect(isJson(value)).toBe(true);
  });

  it.each([
    ['undefined', undefined],
    ['a Date', new Date()],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['undefined in an object', { a: undefined }],
    ['undefined in an array', [undefined]],
    [
      'a hole in an array',
      (() => {
        const holes = [1, 2, 3];

        delete holes[1];

        return holes;
      })(),
    ],
    ['a class instance', new Point()],
    ['a function', () => 1],
    ['a symbol', Symbol('x')],
    ['a bigint', 1n],
    ['a symbol key', { [Symbol('k')]: 1 }],
    ['a getter', Object.defineProperty({}, 'a', { get: () => 1, enumerable: true })],
    ['a getter in an array', Object.defineProperty([1], 0, { get: () => 1, enumerable: true })],
    ['an extra property on an array', Object.assign([1], { extra: 1 })],
    ['a cycle', cycle],
    ['nesting of 65 levels', nested(65)],
  ])('refuses %s', (_name, value) => {
    expect(isJson(value)).toBe(false);
  });

  it('accepts one value twice, as long as it is no cycle', () => {
    const shared = { a: 1 };

    expect(isJson({ x: shared, y: shared })).toBe(true);
  });

  it('counts the depth limit it is given', () => {
    expect(isJson(nested(3), 3)).toBe(true);
    expect(isJson(nested(4), 3)).toBe(false);
  });
});

describe('isJson with undefined counted as absent', () => {
  it('takes an own property whose value is undefined, as JSON.stringify drops it', () => {
    expect(isJson({ a: 1, note: undefined, nested: { gone: undefined } }, 64, true)).toBe(true);
    expect(isJson([{ a: undefined }], 64, true)).toBe(true);
    expect(isJson({ a: undefined }, 64, false)).toBe(false);
  });

  it.each([
    ['undefined itself', undefined],
    ['undefined in an array', [undefined]],
    ['a class instance, even without a value', new Point()],
    ['a getter', Object.defineProperty({}, 'a', { get: () => undefined, enumerable: true })],
    ['a function', { a: () => 1 }],
    ['an array subclass', Object.setPrototypeOf([1], class Rows extends Array {}.prototype)],
  ])('still refuses %s', (_name, value) => {
    expect(isJson(value, 64, true)).toBe(false);
  });
});

describe('jsonCharacters', () => {
  it('counts the characters of the JSON text', () => {
    expect(jsonCharacters({ a: [1, 'b'] })).toBe('{"a":[1,"b"]}'.length);
  });
});
