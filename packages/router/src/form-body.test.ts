import { describe, expect, it, vi } from 'vitest';
import { formBodyFields } from './form-body.ts';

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
