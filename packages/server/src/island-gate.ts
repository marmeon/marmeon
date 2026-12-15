import { isPrefetch, regionOf } from '@marmeon/http';
import type { RouteDefinition } from '@marmeon/router';
import { isIslandAction } from '@marmeon/router/internal';
import { toRegionResponse } from './render.ts';

/** Why a request for an island reached no island: the text a debugging app reads (JSON `message`, or an island's failure). */
export function islandRefusalMessage(method: string, path: string, route: RouteDefinition | undefined): string {
  return route === undefined
    ? `${method} ${path} is no route: an island's request is refused before any middleware runs (docs/deferred-props.md#the-islands-route).`
    : `${method} ${path} is no island: no controller class of it calls this.island(…) — a closure is never an island's route; keep the call in the controller class (docs/deferred-props.md#the-islands-route).`;
}

/**
 * The answer to an island request (`x-marmeon-region: island`) for a route that is no island — a page, a JSON endpoint, a
 * closure, a path no route answers: a `404` marked as the island's `exception`. Undefined for any other request, and for a
 * route whose controller is marked as one that answers with `island()` (see docs/deferred-props.md#the-islands-route).
 *
 * It runs in the route's handler before `handle()`, so no middleware (the global ones included) and no controller sees the
 * request: whoever steers an island's `href` cannot run another route with the visitor's cookies. A route whose mark is missing
 * is refused too, in every mode. In production the answer equals the one for an unknown path and says nothing more; with
 * `debug` the `message` names cause and remedy.
 */
export async function refuseIslandRequest(
  request: Request,
  route: RouteDefinition | undefined,
  debug: boolean,
  render: (message: string | undefined) => Response | Promise<Response>,
): Promise<Response | undefined> {
  if (regionOf(request) !== 'island') return undefined;
  if (route !== undefined && isIslandAction(route.action)) return undefined;
  // The exception handler's own answer to a 404, as for an unknown path: in production no request tells the two apart.
  const message = debug ? islandRefusalMessage(namedMethod(request), new URL(request.url).pathname, route) : undefined;

  return toRegionResponse(await render(message));
}

/** The method a debug message names: a HEAD answers with the headers of its GET, length included, so its message names GET too. */
function namedMethod(request: Request): string {
  return request.method === 'HEAD' ? 'GET' : request.method;
}

/**
 * The 404 for a visit, link, prefetch or direct request to an island's route (a marked controller): the island is loaded by
 * `<Island route>` on a page, never opened itself. Undefined for an island request and for a route that is no island.
 *
 * The kernel answers it as it does an unknown path: through the global middleware (headers, CSP of the error document), but
 * before the route's and its group's middleware and before the controller, so a guest is not sent to the login first and no
 * session or "intended URL" is written. `message` is for a debugging app only.
 */
export function islandOpenedByItself(
  request: Request,
  route: RouteDefinition,
  debug: boolean,
): { readonly message: string | undefined } | undefined {
  if (!isIslandAction(route.action) || (regionOf(request) === 'island' && !isPrefetch(request))) return undefined;
  const path = new URL(request.url).pathname;

  return {
    message: debug
      ? `${namedMethod(request)} ${path} is an island: it is loaded by <Island route> on a page (x-marmeon-region: island), never visited, linked, prefetched or opened by itself — it is a 404 before its middleware runs (docs/deferred-props.md#the-islands-route).`
      : undefined,
  };
}
