import type { Resolver } from '@marmeon/core';
import { METHOD_NOT_FOUND } from '../protocol/constants.ts';
import { quoted, rpcError } from '../protocol/errors.ts';
import type { McpRegistry, ServerSettings } from '../define-server.ts';
import type { JsonObject } from '../json.ts';
import type { RpcFailure, RpcId } from '../protocol/errors.ts';
import type { McpCall, McpCaller } from '../tools.ts';

/** What a method of the dispatch table works with: the settings and registration of the server, who calls, and the request's `params`. */
export interface MethodInput {
  readonly settings: ServerSettings;
  readonly registry: McpRegistry;
  readonly resolver: Resolver;
  readonly caller: McpCaller<unknown>;
  readonly call: McpCall<unknown>;
  readonly id: RpcId;
  /** Whether a 2025-era client asked: only the code of "resource not found" differs between the eras. */
  readonly legacy: boolean;
  readonly params: Readonly<Record<string, unknown>>;
}

/**
 * A method's answer: the `result` object, or the error and its HTTP status. For a 2026-07-28 request the endpoint adds `resultType` and
 * the server info; a 2025 call gets the plain result, and its errors always travel with status 200.
 */
export type MethodOutcome =
  | { readonly ok: true; readonly result: JsonObject }
  | { readonly ok: false; readonly failure: RpcFailure };

export type Method = (input: MethodInput) => Promise<MethodOutcome> | MethodOutcome;

export const answered = (result: JsonObject): MethodOutcome => ({ ok: true, result });

export const refused = (failure: RpcFailure): MethodOutcome => ({ ok: false, failure });

/** A method of the table that has no code yet: answered as an unknown method (404 in the 2026-07-28 era, 200 in the 2025 one). */
export const notYet =
  (method: string): Method =>
  ({ id }) =>
    refused(rpcError(id, METHOD_NOT_FOUND, `Unknown method: ${quoted(method)}.`));
