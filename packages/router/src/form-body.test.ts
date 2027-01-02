import { describe, expect, it, vi } from 'vitest';
import { formBodyFields, formBodyText } from './form-body.ts';
import { usedHeap } from './test-helpers/used-heap.ts';

/** A seeded generator (mulberry32): the same bodies in every run. */
function random(seed: number): () => number {
  let state = seed;

  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);

    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);

    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// Twice what splits a body and what splits a field, so they come up more often.
const parts = [
  ...['&', '&', '=', '=', '?', '+', '%', '%26', '%3D', '%3d', '%3F', '%zz', '%C3%A4', '%FF', '%ED%A0%BD'],
  ...['%00', 'a', 'b', '[', ']', 'ä', '😀', ' ', '#', ';'],
  // A BOM, a lone surrogate, NUL and two characters that hold the byte of `=` and of `&`.
  ...[0xfeff, 0xd83d, 0, 0x13d, 0x126].map((code) => String.fromCharCode(code)),
];

describe('formBodyFields()', () => {
  it('gives the fields URLSearchParams gives, whatever the body holds', () => {
    const next = random(1);
    const differing: string[] = [];

    for (let body = 0; body < 20_000; body++) {
      const length = Math.floor(next() * 13);
      const text = Array.from({ length }, () => parts[Math.floor(next() * parts.length)]).join('');

      if (JSON.stringify([...formBodyFields(text)]) !== JSON.stringify([...new URLSearchParams(text)])) differing.push(text);
    }

    expect(differing).toEqual([]);
  });

  it.each([
    { name: 'fields without =', text: 'a&'.repeat(10_000) },
    { name: 'empty fields', text: '&'.repeat(20_000) },
    { name: 'short fields before a long one', text: `${'a&'.repeat(100)}${'b'.repeat(20_000)}` },
    { name: 'short fields after a long one', text: `${'b'.repeat(20_000)}&${'a&'.repeat(10_000)}` },
    { name: 'an empty field before a long one', text: `&${'b'.repeat(20_000)}` },
  ])('hands the parser one field at a time ($name)', ({ text }) => {
    const native = [...new URLSearchParams(text)];
    const fields = text.split('&').filter((field) => field !== '').length;
    const handed: string[] = [];

    vi.stubGlobal(
      'URLSearchParams',
      class extends URLSearchParams {
        constructor(field: string) {
          handed.push(field);
          super(field);
        }
      },
    );

    try {
      expect([...formBodyFields(text)]).toEqual(native);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(handed.filter((field) => field.includes('&')).length).toBe(0);
    expect(handed.length).toBe(fields);
  });

  it.each<[string, [string, string][]]>([
    ['', []],
    ['?', []],
    ['??', [['?', '']]],
    ['?a', [['a', '']]],
    ['??a', [['?a', '']]],
    ['?&a', [['a', '']]],
    ['&?', [['?', '']]],
    ['?&?', [['?', '']]],
    ['&', []],
    [
      'a&&b',
      [
        ['a', ''],
        ['b', ''],
      ],
    ],
    ['a&', [['a', '']]],
    ['=', [['', '']]],
    [
      '=&a',
      [
        ['', ''],
        ['a', ''],
      ],
    ],
    [
      'a=b=c&d',
      [
        ['a', 'b=c'],
        ['d', ''],
      ],
    ],
  ])('reads a leading question mark and empty fields as URLSearchParams does (%j)', (text, expected) => {
    expect([...formBodyFields(text)]).toEqual(expected);
    expect([...new URLSearchParams(text)]).toEqual(expected);
  });
});

// What splits and escapes a body, then bytes that are no UTF-8 on their own.
const byteParts = [
  ...['+', '+', '&', '&', '=', '=', '?', '%', '%2B', '%2b', '%26', 'a', 'B', '2', ',', ' ', 'ä', '😀', '\uFEFF'].map((part) => [
    ...new TextEncoder().encode(part),
  ]),
  ...[[0xc3], [0xf0, 0x9f], [0xa4], [0x80], [0xff]],
];

describe('formBodyText()', () => {
  it('gives the fields URLSearchParams gives for the decoded bytes, and leaves the bytes as they are', () => {
    const next = random(2);
    const differing: string[] = [];
    const changed: string[] = [];

    for (let body = 0; body < 20_000; body++) {
      const length = Math.floor(next() * 13);
      const bytes = new Uint8Array(Array.from({ length }, () => byteParts[Math.floor(next() * byteParts.length)]!).flat());
      const given = bytes.join();
      const expected = JSON.stringify([...new URLSearchParams(new TextDecoder().decode(bytes))]);

      if (JSON.stringify([...formBodyFields(formBodyText(bytes))]) !== expected) differing.push(given);
      if (bytes.join() !== given) changed.push(given);
    }

    expect(differing).toEqual([]);
    expect(changed).toEqual([]);
  });

  it('keeps a value of many `+` in about the room of its text', () => {
    const bytes = new TextEncoder().encode(`a=${'+'.repeat(1024 ** 2)}`);
    const before = usedHeap();
    const fields = [...formBodyFields(formBodyText(bytes))];
    const kept = usedHeap() - before;

    expect(fields[0]![1]).toHaveLength(1024 ** 2);
    expect(kept).toBeLessThan(8 * 1024 * 1024);
  });
});
