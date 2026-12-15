import type { Container, Key } from '@marmeon/core';
import { Guard, GuardRegistry, type GuardDefinition } from './define-guard.ts';
import { isGuardSlot, slotBindings, slotTarget } from './guard-slot.ts';
import { AccessTokenStore } from './tokens.ts';
import { idOf, type AuthUser } from './user.ts';

/**
 * The guard `guard` stands for in `container`: the guard itself, or what a slot is bound to (`'web'` for the app's users).
 * Anything else, `undefined` included, a guard no provider registered and a slot nobody bound, throws: a test never signs in as another guard's user.
 */
export function targetOf(container: Container, guard: unknown): 'web' | Guard {
  if (isGuardSlot(guard)) {
    slotBindings(container);

    return slotTarget(guard, (key) => container.make(key as Key) as never);
  }

  if (!(guard instanceof Guard))
    throw new TypeError(
      "actingAs(): `guard` is a guard made by defineGuard() or a guard slot made by defineGuardSlot(); leave `guard` out for the app's own users.",
    );
  if (!container.has(GuardRegistry) || !container.make(GuardRegistry).all().includes(guard)) {
    throw new TypeError(
      `actingAs(): the guard '${guard.name}' is not registered in this app: its package's provider calls register() on it.`,
    );
  }

  return guard;
}

/**
 * A real API token for `user` with `abilities` — what `actingAs(user, { guard: 'api' })` sends as `Authorization: Bearer …`. With `guard`, a token
 * of that package guard, made by the guard's own store: only that guard's `authenticateToken()` takes it. Rejects with a `TypeError` for a guard that is
 * not one, one no provider registered, a slot (a token belongs to a guard, not to a name a package binds) and a guard defined without `accessTokens: true`.
 */
export async function authenticatedToken(
  container: Container,
  user: AuthUser | { readonly id: string | number },
  abilities: readonly string[] = ['*'],
  ...rest: [guard?: GuardDefinition<never>]
): Promise<string> {
  if (rest.length > 0) {
    const guard = rest[0];

    if (isGuardSlot(guard))
      throw new TypeError(
        'actingAs(): a token is made for a guard made by defineGuard(), not for a guard slot; pass the guard the slot is bound to.',
      );
    const target = targetOf(container, guard);

    // A slot is refused above and `targetOf` returns 'web' for a slot only, so the target is a guard here.
    if (target === 'web') throw new Error('unreachable: a guard that is not a slot never resolves to the app.');
    if (target.tables.accessTokens === undefined)
      throw new TypeError(
        `actingAs(): the guard '${target.name}' has no API tokens: define it with \`accessTokens: true\` (docs/authentication.md#api-tokens-of-a-guard).`,
      );
    const { plainText } = await container
      .createScope()
      .make(target.AccessTokens)
      .create(idOf(user) as never, 'test', { abilities, expiresIn: null });

    return plainText;
  }

  const { plainText } = await container
    .createScope()
    .make(AccessTokenStore)
    .create(idOf(user), 'test', { abilities, expiresIn: null });

  return plainText;
}
