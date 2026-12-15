import { describe, expect, it } from 'vitest';
import { decodeParam, requestPath } from './internal.ts';

describe('requestPath()', () => {
  it.each<[string, string]>([
    ['/', '/'],
    ['', ''],
    ['/users/7', '/users/7'],
    ['/users/7/', '/users/7/'],
    ['//users/7', '//users/7'],
    ['/users//7', '/users//7'],
    ['/USERS/7', '/USERS/7'],
    ['/users/7;x', '/users/7;x'],
    ['/a/./b', '/a/./b'],
    ['/a\\b', '/a\\b'],
  ])('keeps %j without an escape as it is (%j)', (url, expected) => {
    expect(requestPath(url)).toBe(expected);
    expect(requestPath(`http://localhost${url}`)).toBe(expected === '' ? '' : expected);
  });

  it('cuts the query and the fragment off', () => {
    expect(requestPath('/users/7?x=1')).toBe('/users/7');
    expect(requestPath('/users/7?a=%2F')).toBe('/users/7');
    expect(requestPath('/users/7#f')).toBe('/users/7');
    expect(requestPath('/users/a%20b?q=%zz#h')).toBe('/users/a b');
    expect(requestPath('http://localhost/users/7?x=/y')).toBe('/users/7');
  });

  it('starts at the first slash after the host', () => {
    expect(requestPath('https://example.com:8443/a/b')).toBe('/a/b');
    expect(requestPath('http://localhost')).toBe('');
  });

  it.each<[string, string]>([
    ['/users/a%20b', '/users/a b'],
    ['/users/a+b', '/users/a+b'],
    ['/caf%C3%A9', '/café'],
    ['/%E2%82%AC', '/€'],
    ['/a/%2E%2E/b', '/a/../b'],
    ['/a/%2e/b', '/a/./b'],
    ['/sitemap%2Exml', '/sitemap.xml'],
    ['/%5Fmarmeon/live', '/_marmeon/live'],
    ['/a%5Cb', '/a\\b'],
    ['/users/a%00b', '/users/a\u0000b'],
  ])('decodes %j once to %j', (url, expected) => {
    expect(requestPath(url)).toBe(expected);
  });

  it('leaves the reserved escapes as written', () => {
    expect(requestPath('/users/a%2Fb')).toBe('/users/a%2Fb');
    expect(requestPath('/users/a%2fb')).toBe('/users/a%2fb');
    expect(requestPath('/users/%3F')).toBe('/users/%3F');
    expect(requestPath('/users/%23')).toBe('/users/%23');
  });

  it('keeps %25 as written, so a decoded % never starts a second escape', () => {
    expect(requestPath('/users/%25')).toBe('/users/%25');
    expect(requestPath('/users/%2525')).toBe('/users/%2525');
    expect(requestPath('/users/%25E2')).toBe('/users/%25E2');
    expect(requestPath('/a%252Fb')).toBe('/a%252Fb');
  });

  it('keeps a sequence that does not decode and decodes the rest', () => {
    expect(requestPath('/%FF')).toBe('/%FF');
    expect(requestPath('/%E2%82')).toBe('/%E2%82');
    expect(requestPath('/%C0%AF')).toBe('/%C0%AF');
    expect(requestPath('/a%20b/%FF/c%20d')).toBe('/a b/%FF/c d');
    expect(requestPath('/%E2%82%AC/%E2%82')).toBe('/€/%E2%82');
  });

  it('keeps a % without two hex digits', () => {
    expect(requestPath('/users/%')).toBe('/users/%');
    expect(requestPath('/users/%zz')).toBe('/users/%zz');
    expect(requestPath('/users/%2')).toBe('/users/%2');
    expect(requestPath('/a%20%/b')).toBe('/a %/b');
  });

  it('reads every bare % as a literal one when the decoded path would read as an escape', () => {
    // `%2%41` would decode to `%2A`, which a URL parser reads as an escape of its own; `%%34%31` likewise gives `%41`.
    expect(requestPath('/%2%41')).toBe('/%252A');
    expect(requestPath('/%%34%31')).toBe('/%2541');
  });

  it('counts a backslash, a tab and a line break as characters the URL parser rewrites when it re-reads the path', () => {
    // The re-read path is checked with these characters percent-encoded first; cases where only the backslash (or the tab) decides it.
    expect(requestPath('/%\\')).toBe('/%\\');
    expect(requestPath('/%2%5C')).toBe('/%2\\');
    expect(requestPath('/%%5C')).toBe('/%\\');
    expect(requestPath('/%\\%41')).toBe('/%\\A');
    expect(requestPath('/%\t%41')).toBe('/%\tA');
  });
});

describe('decodeParam()', () => {
  it('returns a value without % as it is', () => {
    expect(decodeParam('a+b')).toBe('a+b');
    expect(decodeParam('')).toBe('');
  });

  it('decodes every escape, the reserved ones and %25 too', () => {
    expect(decodeParam('a%20b')).toBe('a b');
    expect(decodeParam('a%2Fb')).toBe('a/b');
    expect(decodeParam('%25')).toBe('%');
    expect(decodeParam('%2525')).toBe('%25');
    expect(decodeParam('caf%C3%A9')).toBe('café');
  });

  it('keeps what does not decode and decodes the rest', () => {
    expect(decodeParam('%')).toBe('%');
    expect(decodeParam('%zz')).toBe('%zz');
    expect(decodeParam('%FF')).toBe('%FF');
    expect(decodeParam('%E2%82')).toBe('%E2%82');
    expect(decodeParam('a%20b%FFc%20d')).toBe('a b%FFc d');
  });
});
