import {
  HEADER_MISMATCH,
  INVALID_PARAMS,
  INVALID_REQUEST,
  METHOD_NOT_FOUND,
  PARSE_ERROR,
  UNSUPPORTED_PROTOCOL_VERSION,
} from './constants.ts';

export type RpcId = string | number;

export interface RpcErrorBody {
  readonly jsonrpc: '2.0';
  readonly id?: RpcId;
  readonly error: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export interface RpcFailure {
  readonly status: number;
  readonly body: RpcErrorBody;
}

const LADDER_STATUS: ReadonlyMap<number, number> = new Map([
  [PARSE_ERROR, 400],
  [INVALID_REQUEST, 400],
  [HEADER_MISMATCH, 400],
  [UNSUPPORTED_PROTOCOL_VERSION, 400],
  [INVALID_PARAMS, 400],
  [METHOD_NOT_FOUND, 404],
]);

/**
 * A JSON-RPC error and the HTTP status it travels with. The checks before dispatch answer 400 (404 for an unknown method); an error a
 * method returns (`inBand`) answers 200 with the JSON-RPC error in the body. `id` is left out when the request had none.
 */
export function rpcError(
  id: RpcId | undefined,
  code: number,
  message: string,
  data?: unknown,
  options: { readonly inBand?: boolean } = {},
): RpcFailure {
  const status = options.inBand ? 200 : (LADDER_STATUS.get(code) ?? 400);

  return {
    status,
    body: {
      jsonrpc: '2.0',
      ...(id === undefined ? {} : { id }),
      error: { code, message, ...(data === undefined ? {} : { data }) },
    },
  };
}

/** A client's value for a message: JSON-escaped and cut to 200 characters, so it cannot break the sentence around it. */
export function quoted(value: unknown): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  const json = JSON.stringify(text);

  return json.length > 200 ? `${json.slice(0, 199)}…` : json;
}
