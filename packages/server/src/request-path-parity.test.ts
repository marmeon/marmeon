import { decodeParam, requestPath } from '@marmeon/router/internal';
import { getPath, tryDecodeURIComponent } from 'hono/utils/url';
import { describe, expect, it } from 'vitest';

const PATHS = [
  '/',
  '',
  '/users/7',
  '/users/7/',
  '//users/7',
  '/users//7',
  '/USERS/7',
  '/users/7?x=1',
  '/users/7?a=%2F',
  '/users/7#f',
  '/users/7;x',
  '/users/a%2Fb',
  '/users/a%2fb',
  '/users/%25',
  '/users/%2525',
  '/users/%25E2',
  '/users/%',
  '/users/%zz',
  '/users/%2',
  '/users/a%20b',
  '/users/a+b',
  '/users/%3F',
  '/users/%23',
  '/users/%5C',
  '/users/a%00b',
  '/a/./b',
  '/a/../b',
  '/a/%2E%2E/b',
  '/a/%2e/b',
  '/sitemap%2Exml',
  '/%2E%2E',
  '/a\\b',
  '/a%5Cb',
  '/a%\\b',
  '/%\\%41',
  '/caf%C3%A9',
  '/café',
  '/%E2%82%AC',
  '/%FF',
  '/%E2%82',
  '/%C0%AF',
  '/_marmeon/live',
  '/%5Fmarmeon/live',
  '/%5fmarmeon/live',
  '/_MARMEON/live',
  '/_marmeon//live',
  '/_marmeon',
  '/_marmeonx',
  '/de-AT/about',
  '/assets/%2e%2e/x',
  '/assets/x.js',
  '/docs/a%2Fb',
  '/archive/2026}',
  '/%2%41',
  '/%%34%31',
  '/%2%25',
  '/a%20%/b',
  '/%E2%82%AC/%E2%82',
  '/%zz%41',
  '/%\t%41',
  '/%%5C',
  '/?%',
  '/%#%41',
];

/** Every combination of a few pieces that trip the decoding: a bare `%`, an escape, a reserved one, invalid UTF-8, a backslash. */
const pieces = ['%', '%2', '%41', '%25', '%2F', '%FF', '%E2%82', '%AC', '\\', 'a', '/', '%5C', '%0A', '%zz'];
const combinations = pieces.flatMap((a) => pieces.flatMap((b) => pieces.map((c) => `/${a}${b}${c}`)));

/** Pins the path and parameter reading to the reference implementation it must equal. */
describe("requestPath() equals Hono's getPath", () => {
  it.each([...PATHS, ...combinations])('%j as a path and as an absolute URL', (path) => {
    expect(requestPath(path)).toBe(getPath({ url: path } as Request));
    // An absolute URL has to carry a path; one without is outside the contract and left out.
    if (path === '') return;
    expect(requestPath(`http://localhost${path}`)).toBe(getPath({ url: `http://localhost${path}` } as Request));
  });
});

describe("decodeParam() equals Hono's tryDecodeURIComponent", () => {
  const values = [
    '',
    'a+b',
    '%',
    '%zz',
    '%25',
    '%2525',
    '%2F',
    'a%20b',
    '%FF',
    '%E2%82',
    '%E2%82%AC',
    'a%20b%FFc%20d',
    '%C0%AF',
    ...combinations,
  ];

  it.each(values)('%j', (value) => {
    expect(decodeParam(value)).toBe(tryDecodeURIComponent(value));
  });
});
