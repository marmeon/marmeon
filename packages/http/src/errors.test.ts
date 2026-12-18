import { defineRoutes, HttpError, Router, ValidationError } from '@marmeon/router';
import { claimResponse } from '@marmeon/router/internal';
import { describe, expect, it } from 'vitest';
import { DefaultExceptionHandler } from './errors.ts';
import { RedirectResult } from './redirect.ts';
import type { ViewResult } from './view.ts';

const handler = new DefaultExceptionHandler();
const router = new Router().load(defineRoutes(() => {}));
const options = { debug: false };
const flasher = {
  flashData: () => {},
  pull: () => undefined,
  queueFlash: () => {},
  queueSentBack: () => {},
  takeFlash: () => [],
  hasFlash: () => false,
  flashed: () => undefined,
};

function request(headers: Record<string, string> = {}): Request {
  return new Request('http://app.test/users', { method: 'POST', headers });
}

/** The `Vary` names an answer lists, lower-cased. */
function varyOf(headers: Headers | Readonly<Record<string, string>> | undefined): string[] {
  const value =
    headers instanceof Headers
      ? headers.get('vary')
      : Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'vary')?.[1];

  return (value ?? '')
    .toLowerCase()
    .split(/\s*,\s*/)
    .filter(Boolean);
}

describe('DefaultExceptionHandler Vary', () => {
  it('names Accept and x-marmeon on the error page', () => {
    const result = handler.render(new HttpError(404), request({ accept: 'text/html' }), options) as ViewResult;

    expect(varyOf(result.headers)).toEqual(['accept', 'x-marmeon']);
  });

  it('names Accept and x-marmeon on the JSON answer', () => {
    const response = handler.render(new HttpError(404), request({ accept: 'application/json' }), options) as Response;

    expect(response.status).toBe(404);
    expect(varyOf(response.headers)).toEqual(['accept', 'x-marmeon']);
  });

  it('names what expectsJson reads on the 422', () => {
    const response = handler.render(
      new ValidationError({ name: ['Required'] }),
      request({ accept: 'application/json' }),
      options,
    ) as Response;

    expect(response.status).toBe(422);
    expect(varyOf(response.headers)).toEqual(['accept', 'x-requested-with']);
  });

  it('names what expectsJson reads on the redirect back', () => {
    const result = handler.render(new ValidationError({ name: ['Required'] }), request({ accept: 'text/html' }), options);

    expect(result).toBeInstanceOf(RedirectResult);
    const response = (result as RedirectResult).toResponse(request({ accept: 'text/html' }), {
      routes: router,
      flasher: flasher,
    });

    expect(varyOf(response.headers)).toEqual(['accept', 'x-requested-with']);
  });

  it("keeps the error's own Vary, appends the rest and adds no duplicates", () => {
    const own = handler.render(new HttpError(503, 'Down', { Vary: 'Origin' }), request(), options) as Response;

    expect(varyOf(own.headers)).toEqual(['origin', 'accept', 'x-marmeon']);

    const listed = handler.render(
      new HttpError(503, 'Down', { vary: 'ACCEPT, Origin' }),
      request({ accept: 'text/html' }),
      options,
    ) as ViewResult;

    expect(varyOf(listed.headers)).toEqual(['accept', 'origin', 'x-marmeon']);
  });

  it('leaves Vary: * alone', () => {
    const response = handler.render(new HttpError(503, 'Down', { Vary: '*' }), request(), options) as Response;

    expect(response.headers.get('vary')).toBe('*');
  });
});

describe('DefaultExceptionHandler back to the form', () => {
  const sendBack = (error: ValidationError, headers: Record<string, string>, translator?: never) => {
    headers = { 'sec-fetch-site': 'same-origin', ...headers };
    const result = handler.render(error, request({ accept: 'text/html', ...headers }), { debug: false, translator });

    expect(result).toBeInstanceOf(RedirectResult);

    return (result as RedirectResult)
      .toResponse(request({ accept: 'text/html', ...headers }), { routes: router, flasher })
      .headers.get('location');
  };

  it('goes to the page the _back field names, even with a Referer', () => {
    const error = new ValidationError({ title: ['Required'] }, { _back: '/notes/new' });

    expect(sendBack(error, {})).toBe('/notes/new');
    expect(sendBack(error, { referer: 'http://app.test/other' })).toBe('/notes/new');
  });

  it('falls back to the Referer when _back is another site', () => {
    const error = new ValidationError({ title: ['Required'] }, { _back: '//evil.example' });

    expect(sendBack(error, { referer: 'http://app.test/form' })).toBe('/form');
    expect(sendBack(error, {})).toBe('/');
  });

  it('keeps _back in the translated copy', () => {
    const translator = { text: (_key: string, _params: unknown, fallback?: string) => fallback ?? '', has: () => false } as never;
    const error = new ValidationError({ title: ['Required'] }, { _back: '/notes/new' });

    expect(sendBack(error, {}, translator)).toBe('/notes/new');
  });
});

/** Whether `response` belongs to one request: claimed for one owner, a second owner is refused (an untracked response goes to both). */
function belongsToOneRequest(response: Response): boolean {
  claimResponse(response, { first: true });

  try {
    claimResponse(response, { second: true });

    return false;
  } catch {
    return true;
  }
}

describe('DefaultExceptionHandler without a body', () => {
  it('answers 204, 205 and 304 as the response of one request, so a kept one is not handed on with its headers', () => {
    for (const status of [204, 205, 304]) {
      const response = handler.render(new HttpError(status, undefined, { etag: '"alice"' }), request({}), options) as Response;

      expect([status, belongsToOneRequest(response)]).toEqual([status, true]);
    }
  });

  for (const status of [204, 205, 304]) {
    for (const [kind, accept] of [
      ['page', 'text/html'],
      ['JSON', 'application/json'],
    ] as const) {
      it(`answers abort(${status}) as a ${kind} request with that status, no body and the error's headers`, async () => {
        const response = handler.render(
          new HttpError(status, undefined, { etag: '"x"' }),
          request({ accept }),
          options,
        ) as Response;

        expect(response).toBeInstanceOf(Response);
        expect(response.status).toBe(status);
        expect(await response.text()).toBe('');
        expect(response.headers.get('etag')).toBe('"x"');
        expect(varyOf(response.headers)).toEqual(['accept', 'x-marmeon']);
      });
    }
  }
});
