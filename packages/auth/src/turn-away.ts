import { TURNED_AWAY_HEADER } from '@marmeon/http/protocol';
import { ownResponse } from '@marmeon/router';

/**
 * The redirect of a middleware that turns `request` away to `location`: 302 for a GET or HEAD, 303 for any other method, as
 * `redirect()` of a controller answers. A `fetch` follows a 302 of a PUT, PATCH or DELETE with the same method and body: the form, a
 * password in it, would be sent again, to a page without a route for that method. A write whose client asks gets the redirect
 * marked (`x-marmeon-turned-away`). @internal
 */
export function turnAway(request: Request, location: string, headers: Readonly<Record<string, string>> = {}): Response {
  const status = request.method === 'GET' || request.method === 'HEAD' ? 302 : 303;

  // The page that follows a 303 looks like the page after a save: without the mark the client reports a success.
  const mark: Record<string, string> =
    status === 303 && request.headers.get(TURNED_AWAY_HEADER) === '1' ? { [TURNED_AWAY_HEADER]: '1' } : {};

  return ownResponse(new Response(null, { status, headers: { location, ...mark, ...headers } }));
}
