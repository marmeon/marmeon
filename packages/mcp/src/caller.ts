import { tokenCan, type AccessTokenId } from '@marmeon/auth';
import type { Resolver } from '@marmeon/core';
import type { McpCall, McpCaller } from './tools.ts';

/** What the endpoint reads of the token on the request: the app's token or a guard's. */
export interface RequestToken {
  readonly id: AccessTokenId;
  readonly name: string;
  readonly abilities: readonly string[];
}

/** Who calls: the token's user and the token's scopes, copied so a handler cannot change what the next check sees. */
export function callerOf(guard: string, user: unknown, token: RequestToken): McpCaller<unknown> {
  const abilities = Object.freeze([...token.abilities]);

  return Object.freeze({
    guard,
    user,
    token: Object.freeze({ id: token.id, name: token.name, abilities }),
    can: (scope: string) => tokenCan({ abilities }, scope),
  });
}

/** What a handler gets besides its input; `make` resolves from the request's own scope. */
export function callOf(caller: McpCaller<unknown>, signal: AbortSignal, resolver: Resolver): McpCall<unknown> {
  return Object.freeze({ caller, signal, make: <T>(key: Parameters<Resolver['make']>[0]) => resolver.make(key) as T });
}
