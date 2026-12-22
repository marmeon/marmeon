import { UPLOAD_HEADER } from '@marmeon/http/protocol';
import { addVary, ownResponse, type RouteDefinition, type Router } from '@marmeon/router';

/**
 * The 404 for an upload's request (`x-marmeon-upload`) that no interceptor answers, such as in an app without
 * `@marmeon/storage`, or without the database or the encryption its uploads need. Undefined for any other request.
 *
 * Security invariant: the header makes a request read-only, so the route's own controller must never run for it — its session
 * writes would be dropped and its `block()` skipped, at the client's choice. The framework's routes are exempt: the one that
 * receives the bytes carries the header too. `message` is for a debugging app only.
 */
export function unansweredUpload(
  request: Request,
  route: RouteDefinition,
  router: Router,
  debug: boolean,
): { readonly message: string | undefined } | undefined {
  if (!request.headers.has(UPLOAD_HEADER) || router.isFrameworkRoute(route) || router.isIntercepted(request)) return undefined;

  return {
    message: debug
      ? `${request.method} ${new URL(request.url).pathname} is an upload's request (${UPLOAD_HEADER}), and nothing in this app answers uploads: add @marmeon/storage, with @marmeon/database and @marmeon/encryption (docs/storage.md#uploads).`
      : undefined,
  };
}

/** The answer to an upload's request: never cached (`no-store`), and it varies on the header that made it one. */
export function keepUploadAnswer(response: Response): Response {
  const headers = new Headers(response.headers);

  headers.set('cache-control', 'no-store');
  headers.set('vary', addVary({ vary: headers.get('vary') ?? '' }, [UPLOAD_HEADER]).vary);

  return ownResponse(new Response(response.body, { status: response.status, statusText: response.statusText, headers }));
}
