import { isLocalPath } from '@marmeon/http';
import { describe, expect, it } from 'vitest';
import { refererPage } from './referer-page.ts';

const REQUEST_URL = 'https://app.example/sessions/1/end';

function from(headers: Record<string, string>): string | undefined {
  return refererPage(new Request(REQUEST_URL, { method: 'POST', headers }));
}

describe('refererPage()', () => {
  it.each([
    ['https://app.example/sessions?page=2', '/sessions?page=2'],
    ['https://app.example/sessions?page=2#top', '/sessions?page=2'],
    ['https://user:secret@app.example/sessions', '/sessions'],
    ['https://app.example/süß', '/s%C3%BC%C3%9F'],
  ])('keeps the path and query of the same-origin page %s', (referer, page) => {
    expect(from({ referer })).toBe(page);
  });

  it.each(['https://app.example//evil.example/x', 'https://app.example/\\evil.example'])(
    'collapses %s to a path that passes isLocalPath',
    (referer) => {
      const page = from({ referer })!;

      expect(page).toMatch(/^\/(?![/\\])/);
      expect(isLocalPath(page)).toBe(true);
    },
  );

  it.each([
    ['empty', ''],
    ['not a url', 'not a url'],
    ['relative', '/sessions'],
    ['protocol-relative', '//evil.example/x'],
    ['another host', 'https://evil.example/x'],
    ['another scheme', 'http://app.example/x'],
    ['another port', 'https://app.example:8443/x'],
    ['a subdomain', 'https://sub.app.example/x'],
    ['a data URL', 'data:text/html,x'],
    ['about:blank', 'about:blank'],
    ['a path over 2048 characters', `https://app.example/${'a'.repeat(2048)}`],
  ])('returns nothing for a Referer that is %s', (_name, referer) => {
    expect(from({ referer })).toBeUndefined();
  });

  it('returns nothing without a Referer', () => {
    expect(from({})).toBeUndefined();
  });

  it.each(['cross-site', 'same-site', 'none'])('returns nothing when Sec-Fetch-Site is %s', (site) => {
    expect(from({ referer: 'https://app.example/sessions', 'sec-fetch-site': site })).toBeUndefined();
  });

  it.each([['same-origin'], [undefined]])('returns the page when Sec-Fetch-Site is %s', (site) => {
    expect(from({ referer: 'https://app.example/sessions', ...(site ? { 'sec-fetch-site': site } : {}) })).toBe('/sessions');
  });
});
