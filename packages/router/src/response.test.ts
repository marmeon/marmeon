import { describe, expect, it } from 'vitest';
import { contentDisposition } from './index.ts';
import { knownLength, sizedJson, sizedResponse } from './response.ts';

describe('contentDisposition()', () => {
  it('names a download in an ASCII form and a UTF-8 form, and lets no character leave the parameter', () => {
    expect(contentDisposition('attachment', 'report.csv')).toBe(`attachment; filename="report.csv"; filename*=UTF-8''report.csv`);
    const value = contentDisposition('inline', 'a"b\r\nX-Evil: 1/ü.csv');

    expect(value).not.toMatch(/[\r\n]/);
    expect(/filename="([^"]*)"/.exec(value)![1]).toBe('a_b__X-Evil: 1__.csv');
  });

  it('does not throw on a lone surrogate', () => {
    expect(contentDisposition('attachment', 'a\uD800.csv')).toContain("filename*=UTF-8''a%EF%BF%BD.csv");
  });
});

describe('sizedResponse()', () => {
  const text = `a${String.fromCharCode(0xd800)}\u00e9`;

  it('knows the bytes its body sends, a lone surrogate and a multi-byte character included', async () => {
    const bytes = (await new Response(text).arrayBuffer()).byteLength;
    const response = sizedResponse(text);

    expect(knownLength(response)).toBe(bytes);
    expect((await response.arrayBuffer()).byteLength).toBe(bytes);
  });

  it('keeps its length for a response made of the same body', () => {
    const response = sizedResponse('x');

    expect(knownLength(new Response(response.body, response))).toBe(1);
  });

  it('has no length once the body was cloned, read, locked or replaced, or was never sized', async () => {
    const cloned = sizedResponse('x');

    cloned.clone();
    expect(knownLength(cloned)).toBeUndefined();
    const read = sizedResponse('x');

    await read.text();
    expect(knownLength(read)).toBeUndefined();
    const locked = sizedResponse('x');

    locked.body!.getReader();
    expect(knownLength(locked)).toBeUndefined();
    const original = sizedResponse('x');

    expect(knownLength(new Response('other', original))).toBeUndefined();
    expect(knownLength(new Response('x'))).toBeUndefined();
    expect(knownLength(new Response(null))).toBeUndefined();
  });
});

describe('sizedJson()', () => {
  it('throws as Response.json does for a value without a JSON form', () => {
    expect(() => Response.json(undefined)).toThrow(TypeError);
    expect(() => sizedJson(undefined)).toThrow(TypeError);
  });

  it('keeps a content type it is given and otherwise sends the headers Response.json sends', () => {
    expect(sizedJson({ a: 1 }, { headers: { 'content-type': 'application/vnd.x+json' } }).headers.get('content-type')).toBe(
      'application/vnd.x+json',
    );
    expect([...sizedJson({ a: 1 }).headers]).toEqual([...Response.json({ a: 1 }).headers]);
    expect(knownLength(sizedJson({ a: '\u00e9' }))).toBe(Buffer.byteLength('{"a":"\u00e9"}'));
  });
});
