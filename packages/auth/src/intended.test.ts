import { defineRoutes, everyone, Router } from '@marmeon/router';
import type { Session } from '@marmeon/session';
import { describe, expect, it, vi } from 'vitest';
import { rememberFormPage } from './intended.ts';

const router = new Router().load(
  { group: 'web' },
  defineRoutes((Route) => {
    const open = Route.authorize(everyone);

    open.get('/@me/confirm', () => 'confirm').name('answer');
    open.get('/:a/:b', () => 'page');
  }),
);

const load = (register: (open: Parameters<Parameters<typeof defineRoutes>[0]>[0]) => void) =>
  new Router().load(
    { group: 'web' },
    defineRoutes((Route) => register(Route.authorize(everyone) as never)),
  );

/** A form refused after it was sent from `page`: what the session saw. */
function sentFrom(page: string, routes: Router = router) {
  const session = { started: true, readOnly: false, put: vi.fn(), forget: vi.fn() };
  const request = new Request(`http://localhost${page}`, { method: 'POST', headers: { referer: `http://localhost${page}` } });

  rememberFormPage(request, session as unknown as Session, routes, { key: 'wish', answer: 'answer', returnToReferer: true });

  return session;
}

describe('rememberFormPage()', () => {
  it('keeps no page for a form sent from the page that answers the refusal, whose path holds an @', () => {
    const session = sentFrom('/@me/confirm');

    expect(session.forget).toHaveBeenCalledWith('wish');
    expect(session.put).not.toHaveBeenCalled();
  });

  it('keeps the page of a form sent from another one', () => {
    const session = sentFrom('/other/page');

    expect(session.put).toHaveBeenCalledWith('wish', '/other/page');
    expect(session.forget).not.toHaveBeenCalled();
  });

  it('keeps no page for a form sent from a localized page without its prefix, whose path holds a %', () => {
    const routes = load((Route) => {
      Route.localized()
        .get('/:shop/confirm', () => 'confirm')
        .name('answer');
      Route.get('/:a/:b', () => 'page');
    });

    routes.bindUrlLocales({ supported: ['de', 'en'], unprefixed: 'de', preferred: async () => 'de' });

    expect(sentFrom('/100%25-off/confirm', routes).forget).toHaveBeenCalledWith('wish');
  });

  it('keeps no page for a form sent from a URL that only its written spelling leads to', () => {
    const routes = load((Route) => {
      Route.get('/:email{.+(?:@|%40).+}/confirm', () => 'confirm').name('answer');
      Route.get('/:a/:b', () => 'page');
    });

    expect(sentFrom('/max%40x.de/confirm', routes).forget).toHaveBeenCalledWith('wish');
  });

  it('keeps no page whose path does not decode', () => {
    const session = sentFrom('/100%-off/page');

    expect(session.forget).toHaveBeenCalledWith('wish');
    expect(session.put).not.toHaveBeenCalled();
  });
});
