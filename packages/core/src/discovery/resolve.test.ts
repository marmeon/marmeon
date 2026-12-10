import { describe, expect, it } from 'vitest';
import { lenientPackageJsonText, packageJsonText } from './resolve.ts';

const BOM = [0xef, 0xbb, 0xbf];
const bytes = (...parts: (number[] | string)[]) =>
  Buffer.concat(parts.map((part) => (typeof part === 'string' ? Buffer.from(part) : Buffer.from(part))));

describe('packageJsonText', () => {
  it('drops one leading byte order mark and keeps a second, which JSON.parse refuses', () => {
    expect(JSON.parse(packageJsonText(bytes(BOM, '{"name":"x"}')))).toEqual({ name: 'x' });
    expect(() => JSON.parse(packageJsonText(bytes(BOM, BOM, '{"name":"x"}')))).toThrow(SyntaxError);
  });

  it('reads text without a byte order mark as it is', () => {
    expect(packageJsonText(bytes('{"name":"é"}'))).toBe('{"name":"é"}');
  });

  it.each([
    ['a raw 0xFF', [0xff]],
    ['an encoded surrogate', [0xed, 0xa0, 0x80]],
    ['a truncated three-byte sequence', [0xe2, 0x82]],
  ])('throws a SyntaxError for %s', (_name, invalid) => {
    const text = () => packageJsonText(bytes('{"description":"', invalid, '"}'));

    expect(text).toThrow(SyntaxError);
    expect(text).toThrow('The package.json is not valid UTF-8.');
  });
});

describe('lenientPackageJsonText', () => {
  it('turns a byte that is not UTF-8 into U+FFFD and leaves the structure', () => {
    const text = lenientPackageJsonText(bytes('{"description":"', [0xff], '","workspaces":[]}'));

    expect(text).toBe('{"description":"\uFFFD","workspaces":[]}');
    expect(JSON.parse(text)).toEqual({ description: '\uFFFD', workspaces: [] });
  });

  it('drops one leading byte order mark and keeps a second, which JSON.parse refuses', () => {
    expect(JSON.parse(lenientPackageJsonText(bytes(BOM, '{"name":"x"}')))).toEqual({ name: 'x' });
    expect(() => JSON.parse(lenientPackageJsonText(bytes(BOM, BOM, '{"name":"x"}')))).toThrow(SyntaxError);
  });
});
