import { describe, expect, it } from 'vitest';
import { objectFromEntries } from './object-from-entries.ts';
import { usedHeap } from './test-helpers/used-heap.ts';

describe('objectFromEntries', () => {
  it.each([
    ['one numeric key', ['1000']],
    ['the last index alone', ['4294967294']],
    ['the last index with another', ['4294967294', '5000']],
    ['keys that are no index', ['01', '4294967295']],
    ['a numeric key after a name', ['b', '1000', 'a', '7', '-1']],
    ['no numeric key', ['b', 'a']],
    ['an own __proto__', ['__proto__', '3', 'x']],
    ['no key', []],
  ])('builds what Object.fromEntries builds: %s', (_name, keys) => {
    const entries = keys.map((key, index): [string, unknown] => [key, { index }]);
    const object = objectFromEntries(entries);
    const expected = Object.fromEntries(entries);

    expect(Reflect.ownKeys(object)).toEqual(Reflect.ownKeys(expected));
    expect(Object.getOwnPropertyDescriptors(object)).toEqual(Object.getOwnPropertyDescriptors(expected));
    expect(Object.getPrototypeOf(object)).toBe(Object.prototype);
  });

  it('reserves no room for the indexes an object does not have', () => {
    const before = usedHeap();
    const objects = Array.from({ length: 2000 }, () => objectFromEntries([['1000', 0]]));

    expect(usedHeap() - before).toBeLessThan(4 * 1024 * 1024);
    expect(objects).toHaveLength(2000);
  });

  it('looks at every key for an index, not only the first', () => {
    const before = usedHeap();
    const objects = Array.from({ length: 2000 }, () =>
      objectFromEntries([
        ['a', 0],
        ['1000', 0],
      ]),
    );

    expect(usedHeap() - before).toBeLessThan(4 * 1024 * 1024);
    expect(objects).toHaveLength(2000);
  });
});
