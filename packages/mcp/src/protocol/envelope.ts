import {
  ALL_VERSIONS,
  HEADER_METHOD,
  HEADER_NAME,
  HEADER_PROTOCOL_VERSION,
  HEADER_MISMATCH,
  INVALID_PARAMS,
  INVALID_REQUEST,
  LEGACY_ENABLED,
  LEGACY_VERSIONS,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  METHOD_NOT_FOUND,
  MODERN_METHODS,
  MODERN_VERSIONS,
  UNSUPPORTED_PROTOCOL_VERSION,
} from './constants.ts';
import { decodeHeaderValue } from './headers.ts';
import { quoted, rpcError, type RpcFailure, type RpcId } from './errors.ts';

export type Classified =
  | { readonly kind: 'notification' }
  | { readonly kind: 'modern'; readonly id: RpcId; readonly method: string; readonly params: Record<string, unknown> }
  | {
      readonly kind: 'legacy';
      readonly id: RpcId;
      readonly method: string;
      readonly params: Record<string, unknown>;
      readonly version: string;
    }
  | ({ readonly kind: 'reject' } & RpcFailure);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function reject(failure: RpcFailure): Classified {
  return { kind: 'reject', ...failure };
}

function unsupported(id: RpcId, requested: unknown, supported: readonly string[] = MODERN_VERSIONS, note = ''): Classified {
  return reject(
    rpcError(
      id,
      UNSUPPORTED_PROTOCOL_VERSION,
      `Unsupported protocol version${requested === undefined ? '' : ` ${quoted(requested)}`}. Supported: ${supported.join(', ')}.${note}`,
      requested === undefined ? { supported: [...supported] } : { supported: [...supported], requested },
    ),
  );
}

/**
 * The agreement of `Mcp-Method` and `Mcp-Name` with the body, for both eras. A modern request must send them; a legacy one may leave
 * them out, but one it sends must agree, so a header cannot name one call while the body makes another. Repetition counts as a
 * disagreement.
 */
function headerDisagreement(
  headers: Headers,
  id: RpcId,
  method: string,
  params: Record<string, unknown>,
  repeated: (name: string) => boolean,
  rawHeaders: readonly string[] | undefined,
  required: boolean,
): Classified | undefined {
  const sentMethod = headers.get(HEADER_METHOD);

  if (sentMethod !== null ? sentMethod !== method : required) {
    return reject(rpcError(id, HEADER_MISMATCH, `The ${HEADER_METHOD} header must equal the method (${quoted(method)}).`));
  }

  if (method !== 'tools/call' && method !== 'resources/read') return undefined;

  const named = method === 'tools/call' ? params.name : params.uri;
  const sentName = headers.get(HEADER_NAME);

  if (sentName === null && !required) return undefined;

  const repeatedName = repeated(HEADER_NAME) || (rawHeaders === undefined && sentName?.includes(',') === true);

  if (repeatedName || typeof named !== 'string' || decodeHeaderValue(sentName) !== named) {
    return reject(
      rpcError(
        id,
        HEADER_MISMATCH,
        `The ${HEADER_NAME} header must be sent once and equal the name or URI in params${typeof named === 'string' ? ` (${quoted(named)})` : ''}.`,
      ),
    );
  }

  return undefined;
}

/**
 * Judges one request's headers and parsed body: a notification, a call to dispatch (modern, or legacy when `options.legacy` is on), or
 * the exact error and HTTP status to answer. Nothing here runs a handler or touches the registry. `Headers` joins a repeated header into
 * one value, so the caller passes Node's flat `rawHeaders` list (name, value, name, value, …) and `classify` counts the names itself,
 * case-insensitively; a repeated `MCP-Protocol-Version`, `Mcp-Method` or `Mcp-Name` is refused. Without raw headers (`undefined`) a
 * comma in `Mcp-Name` counts as a repetition; a comma in `MCP-Protocol-Version` or `Mcp-Method` is refused either way, as neither value
 * can contain one.
 */
export function classify(
  headers: Headers,
  body: unknown,
  rawHeaders: readonly string[] | undefined,
  options: { readonly legacy?: boolean } = {},
): Classified {
  const legacyEnabled = options.legacy ?? LEGACY_ENABLED;
  const counts = new Map<string, number>();

  for (let index = 0; rawHeaders !== undefined && index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!.toLowerCase();

    counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  const repeated = (name: string) => (counts.get(name) ?? 0) > 1;

  if (!isRecord(body)) return reject(rpcError(undefined, INVALID_REQUEST, 'The body must be one JSON-RPC message, not a batch.'));

  if (body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
    return reject(rpcError(undefined, INVALID_REQUEST, 'The body is not a JSON-RPC 2.0 request.'));
  }

  const hasId = 'id' in body && body.id !== undefined;
  const rawId = body.id;

  if (hasId && typeof rawId !== 'string' && !Number.isSafeInteger(rawId)) {
    return reject(rpcError(undefined, INVALID_REQUEST, 'The id must be a string or an integer.'));
  }

  if (!hasId) return { kind: 'notification' };

  const id = rawId as RpcId;
  const method = body.method;

  if (body.params !== undefined && !isRecord(body.params)) {
    return reject(rpcError(id, INVALID_PARAMS, 'The params must be an object.'));
  }

  for (const name of [HEADER_PROTOCOL_VERSION, HEADER_METHOD]) {
    if (repeated(name) || headers.get(name)?.includes(','))
      return reject(rpcError(id, HEADER_MISMATCH, `The ${name} header must be sent once.`));
  }

  const params = (body.params ?? {}) as Record<string, unknown>;
  const meta = params._meta;
  const metaVersion = isRecord(meta) ? meta[META_PROTOCOL_VERSION] : undefined;
  const headerVersion = headers.get(HEADER_PROTOCOL_VERSION);

  if (metaVersion === undefined) {
    const initializeVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
    const requested = headerVersion ?? initializeVersion;

    if (legacyEnabled && (method === 'initialize' || (headerVersion !== null && LEGACY_VERSIONS.includes(headerVersion)))) {
      const version =
        [headerVersion, initializeVersion].find((v) => v != null && LEGACY_VERSIONS.includes(v)) ?? LEGACY_VERSIONS[0]!;

      return (
        headerDisagreement(headers, id, method, params, repeated, rawHeaders, false) ?? {
          kind: 'legacy',
          id,
          method,
          params,
          version,
        }
      );
    }

    // A request without `_meta` may come from either era: with legacy on, the answer names the versions of both.
    return unsupported(
      id,
      requested === undefined ? undefined : requested.slice(0, 200),
      legacyEnabled ? ALL_VERSIONS : MODERN_VERSIONS,
    );
  }

  if (typeof metaVersion !== 'string') {
    return reject(rpcError(id, INVALID_PARAMS, 'The protocol version in _meta must be a string.'));
  }

  if (headerVersion !== metaVersion) {
    return reject(
      rpcError(
        id,
        HEADER_MISMATCH,
        `The ${HEADER_PROTOCOL_VERSION} header must equal the protocol version in _meta (${quoted(metaVersion)}).`,
      ),
    );
  }

  if (!MODERN_VERSIONS.includes(metaVersion)) {
    // The 2025 revisions send no `_meta` version; `supported` stays the list of the era that does.
    const note =
      legacyEnabled && LEGACY_VERSIONS.includes(metaVersion)
        ? ' The 2025 revisions are sent without a protocol version in _meta.'
        : '';

    return unsupported(id, metaVersion.slice(0, 200), MODERN_VERSIONS, note);
  }

  if (!isRecord((meta as Record<string, unknown>)[META_CLIENT_CAPABILITIES])) {
    return reject(rpcError(id, INVALID_PARAMS, 'The client capabilities are missing from _meta.'));
  }

  const disagreement = headerDisagreement(headers, id, method, params, repeated, rawHeaders, true);

  if (disagreement !== undefined) return disagreement;

  if (!MODERN_METHODS.includes(method)) return reject(rpcError(id, METHOD_NOT_FOUND, `Unknown method: ${quoted(method)}.`));

  return { kind: 'modern', id, method, params };
}
