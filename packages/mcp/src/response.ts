import { ownResponse } from '@marmeon/router';
/** An answer of the endpoint: JSON, never cached, and never a cookie or a session id. */
export function rpcResponse(status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });
}

/** The answer to a notification, or to a request the endpoint accepts without an answer's body. */
export function acceptedResponse(): Response {
  return ownResponse(new Response(null, { status: 202, headers: { 'cache-control': 'no-store' } }));
}
