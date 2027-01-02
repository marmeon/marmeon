import type { Container } from '@marmeon/core';
import { INTENDED_KEY, IntendedKey } from '@marmeon/http/internal';
import type { Router } from '@marmeon/router';
import { Session } from '@marmeon/session';
import { guardNames } from './guard-names.ts';
import { RequestGuard } from './guard-stamp.ts';
import { refererPage } from './referer-page.ts';
import { guardsThatActed } from './session-keys.ts';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Whether a turned-away `request` is a write, a form's or a JSON client's, that may change the page `session` remembers. No `Sec-Fetch-*`
 * is read: the client's own forms are a `fetch` like any other, and a request that cannot be told apart must not keep an old page. @internal
 */
export function writeMayChangeIntended(request: Request, session: Session): boolean {
  return WRITE_METHODS.has(request.method) && session.started && !session.readOnly;
}

/**
 * Drops the page `key` remembers when a signed-in account's JSON write is refused: the app may link to the confirmation next, and an
 * older wish (an abandoned GET, which a link on another site can plant) must not steer where that ends. It never remembers a page, not
 * with `returnToReferer` either: nobody is redirected, and a write that a page sends by itself must not choose the way back. Not for a
 * guest, who is still on the way to their page. @internal
 */
export function dropIntendedForJson(request: Request, session: Session, key: string): void {
  if (writeMayChangeIntended(request, session)) session.forget(key);
}

/** Whether the router answers `page` with the route `name`, however its path is spelled (`/%63onfirm`, an optional parameter). */
function isPageOf(router: Router, page: string, name: string): boolean {
  const path = page.split('?', 1)[0]!;

  try {
    decodeURI(path);
  } catch {
    // A path that cannot be decoded cannot be judged: it is not kept as the way back.
    return true;
  }

  const claim = router.claimedByUrl(path);

  return claim?.by === 'route' && claim.route.routeName === name;
}

/**
 * Lets a turned-away form decide the page `key` remembers: the page it was sent from with `returnToReferer`, else none. Ask
 * `expectsJson()` first; a request that is no form's, or a session that may not change, changes nothing. @internal
 */
export function rememberFormPage(
  request: Request,
  session: Session,
  router: Router,
  { key, answer, returnToReferer }: { readonly key: string; readonly answer: string; readonly returnToReferer: boolean },
): void {
  if (!writeMayChangeIntended(request, session)) return;
  const page = returnToReferer ? refererPage(request) : undefined;

  // An older wish (an abandoned GET, which a link on another site can plant) must not steer where this form's step ends. The page
  // that answers the refusal is no page to return to: a form sent from it would send the user back to it.
  if (page === undefined || isPageOf(router, page, answer)) session.forget(key);
  else session.put(key, page);
}

/** The key of `guard`'s wished page: the app's (`web`) or a package guard's. */
const keyOf = (guard: string): string => (guard === 'web' ? INTENDED_KEY : guardNames(guard).session.intended);

/**
 * Binds the session key `redirect().intended()` reads, once: whichever provider needs it first. It is the key of the guard that
 * completed a sign-in, a password confirmation or a second factor on this request, whatever middleware the route has; two guards
 * that did read none (the redirect takes its fallback). Where none did, it is the route's stamp's: on a package guard's route only
 * that guard's page is followed, on any other route only the app's. A getter, so it is read when the redirect is made. @internal
 */
export function bindIntendedKey(container: Container): void {
  if (container.has(IntendedKey)) return;
  container.scoped(IntendedKey, (c) => ({
    get key(): string | null {
      const acted = guardsThatActed(c.make(Session));

      if (acted.size > 1) return null;
      const [only] = acted;

      if (only !== undefined) return keyOf(only);
      const route = c.make(RequestGuard);

      return route.servesGuard('web') ? INTENDED_KEY : keyOf(route.name!);
    },
  }));
}
