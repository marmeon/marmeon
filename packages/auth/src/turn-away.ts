import { ownResponse } from '@marmeon/router';

/**
 * The redirect of a middleware that turns `request` away to `location`: 302 for a GET or HEAD, 303 for any other method, as
 * `redirect()` of a controller answers. A `fetch` follows a 302 of a PUT, PATCH or DELETE with the same method and body: the form, a
 * password in it, would be sent again, to a page without a route for that method. @internal
 */
export function turnAway(request: Request, location: string, headers: Readonly<Record<string, string>> = {}): Response {
  const status = request.method === 'GET' || request.method === 'HEAD' ? 302 : 303;

  return ownResponse(new Response(null, { status, headers: { location, ...headers } }));
}
