import { getHeapStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { buildFields } from './form-data.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

/** The heap in use once the garbage is gone. */
const usedHeap = () => {
  gc();

  return getHeapStatistics().used_heap_size;
};

describe('buildFields: objects with numeric keys', () => {
  it('sets a field named like a member of every object as its own key', () => {
    const inherited = Object.getOwnPropertyDescriptor(Object.prototype, 'toString')!;

    // As an app that freezes `Object.prototype` has it: assigning the name on another object throws.
    Object.defineProperty(Object.prototype, 'toString', { ...inherited, writable: false });

    try {
      const input = buildFields([
        ['a[toString]', 'x'],
        ['b[7]', 'y'],
        ['b[toString]', 'z'],
      ]);

      expect(Object.entries(input.a as object)).toEqual([['toString', 'x']]);
      expect(Object.entries(input.b as object)).toEqual([
        ['7', 'y'],
        ['toString', 'z'],
      ]);
    } finally {
      Object.defineProperty(Object.prototype, 'toString', inherited);
    }
  });

  // Compared as JSON text, so the order of the keys counts.
  it.each<[string, [string, string][], string]>([
    ['one large index', [['a[1000]', 'x']], '{"a":{"1000":"x"}}'],
    [
      '`[]` after a key with a leading zero',
      [
        ['a[01000]', 'x'],
        ['a[]', 'y'],
      ],
      '{"a":{"1001":"y","01000":"x"}}',
    ],
    [
      'the largest array index, then another large one',
      [
        ['a[4294967294]', 'x'],
        ['a[5000]', 'y'],
        ['4294967294', 'z'],
        ['5000', 'w'],
      ],
      '{"5000":"w","4294967294":"z","a":{"5000":"y","4294967294":"x"}}',
    ],
    [
      'the indexes 0 to n-1 as an array',
      [
        ['a[1]', 'y'],
        ['a[0]', 'x'],
        ['a[]', 'z'],
      ],
      '{"a":["x","y","z"]}',
    ],
    [
      'numeric keys before names',
      [
        ['b', '1'],
        ['2000[c]', '2'],
        ['a[d]', '3'],
        ['a[7]', '4'],
        ['7', '5'],
      ],
      '{"7":"5","2000":{"c":"2"},"b":"1","a":{"7":"4","d":"3"}}',
    ],
  ])('keeps every field and its order: %s', (_name, entries, expected) => {
    expect(JSON.stringify(buildFields(entries))).toBe(expected);
  });

  it.each<[string, (row: number) => [string, string][]]>([
    ['one large index', () => [['a[][1000]', '']]],
    [
      '`[]` after a key with a leading zero',
      (row) => [
        [`a[${row}][01000]`, ''],
        [`a[${row}][]`, ''],
      ],
    ],
  ])('reserves no room for the indexes a group does not have: %s', (_name, fields) => {
    const entries = Array.from({ length: 2000 }, (_, row) => fields(row)).flat();
    let building = Infinity;

    // Runs on after the last entry, while the build still holds its nodes.
    function* sampled() {
      yield* entries;
      building = usedHeap() - before;
    }

    const before = usedHeap();
    // Two samples: the nodes while building and the result afterwards are separate objects, and either can hold the empty slots.
    const input = buildFields(sampled());
    const afterwards = usedHeap() - before;

    expect(input.a).toHaveLength(2000);
    expect(building).toBeLessThan(8 * 1024 * 1024);
    expect(afterwards).toBeLessThan(8 * 1024 * 1024);
  });
});
