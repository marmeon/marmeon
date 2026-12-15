import { describe, expect, it } from 'vitest';
import { decodeHeaderValue } from './headers.ts';

const b64 = (bytes: Uint8Array | string) => Buffer.from(bytes).toString('base64');

describe('decodeHeaderValue', () => {
  it.each([
    ['printable ASCII', 'tools/call', 'tools/call'],
    ['a sentinel-encoded value', `=?base64?${b64('Zoë')}?=`, 'Zoë'],
    ['a sentinel-encoded empty value', '=?base64??=', ''],
    ['an unfinished sentinel as plain text', '=?base64?abcd', '=?base64?abcd'],
    ['empty sentinel markers glued together as plain text', '=?base64?=', '=?base64?='],
    ['uppercase markers as plain text, not decoded', `=?BASE64?${b64('a')}?=`, '=?BASE64?YQ==?='],
  ])('accepts %s', (_name, value, expected) => {
    expect(decodeHeaderValue(value)).toBe(expected);
  });

  it.each([
    ['a missing header', null],
    ['a leading space', ' a'],
    ['a trailing space', 'a '],
    ['non-ASCII text without the sentinel', 'Zoë'],
    ['a control character', 'a\tb'],
    ['bad base64 characters', '=?base64?a$b=?='],
    ['a length that is no multiple of four', '=?base64?abc?='],
    ['non-canonical padding bits', '=?base64?YR==?='],
    ['invalid UTF-8', `=?base64?${b64(new Uint8Array([0xc3, 0x28]))}?=`],
    ['a decoded carriage return', `=?base64?${b64('a\rb')}?=`],
    ['a decoded NUL', `=?base64?${b64('a\0b')}?=`],
    ['a decoded tab', `=?base64?${b64('a\tb')}?=`],
    ['a decoded DEL', `=?base64?${b64('a\x7fb')}?=`],
    ['a decoded NEL', `=?base64?${b64('a\u0085b')}?=`],
    ['a decoded line feed', `=?base64?${b64('a\nb')}?=`],
  ])('refuses %s', (_name, value) => {
    expect(decodeHeaderValue(value)).toBeUndefined();
  });
});
