import { isLocalPath } from '@marmeon/http';
import { localLocation } from '@marmeon/router/internal';

const MAX_REFERER_PAGE_LENGTH = 2048;

/**
 * The path and query of the page of this site that sent `request` (its `Referer`), or `undefined` when it cannot be proven to be one.
 * A request header steers a later `Location`, so anything but the request's own scheme, host and port yields nothing.
 */
export function refererPage(request: Request): string | undefined {
  const site = request.headers.get('sec-fetch-site');

  if (site !== null && site !== 'same-origin') return undefined;
  const referer = request.headers.get('referer');

  if (referer === null || referer === '') return undefined;
  try {
    const from = new URL(referer);

    if (from.protocol !== 'http:' && from.protocol !== 'https:') return undefined;
    if (from.origin !== new URL(request.url).origin) return undefined;
    const page = localLocation(from.pathname, from.search);

    return isLocalPath(page) && page.length <= MAX_REFERER_PAGE_LENGTH ? page : undefined;
  } catch {
    return undefined;
  }
}
