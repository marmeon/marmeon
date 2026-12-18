import type { Container } from '@marmeon/core';
import { withCode } from '@marmeon/core/internal';
import type { AuthUserId } from './user.ts';

/**
 * What a package that stores rows tied to a user's id (a linked provider account, say) must do when `AccountSessions.forget()` tidies up
 * after a deleted account. It runs in the caller's transaction, when there is one, after the guard's own deletes and before anything that
 * follows the commit; whatever it throws reaches the caller of `forget()`; inside a transaction the delete rolls back. Inside a
 * transaction it runs a second time after the commit, outside the transaction, for what a request wrote meanwhile and the first run could
 * not see; a failure of that run is logged. It must therefore be safe to run twice.
 *
 * @internal
 */
export type AccountForgottenHook = (input: { readonly userId: AuthUserId }) => Promise<void>;

const NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** The hooks claimed on a root container, by name, and whether the auth provider has booted (no claim after that). */
const registry = new WeakMap<object, { readonly hooks: Map<string, AccountForgottenHook>; sealed: boolean }>();

const entryOf = (root: object) => {
  let found = registry.get(root);

  if (found === undefined) {
    found = { hooks: new Map(), sealed: false };
    registry.set(root, found);
  }

  return found;
};

/**
 * Ends the claims on `root`, as the auth provider's boot does: a hook claimed afterwards throws.
 *
 * @internal
 */
export function sealAccountForgottenHooks(root: object): void {
  entryOf(root).sealed = true;
}

/**
 * Registers `hook` under `name` for the app's guard, once per name and root container and before the auth provider boots. `forget()` of
 * the app guard's accounts runs it in the caller's transaction. A name of another form, a second claim, a claim on a request's scope and
 * a claim after the boot throw (code A12).
 *
 * @internal
 */
export function onAccountForgotten(container: Container, name: string, hook: AccountForgottenHook): void {
  if (!NAME.test(name))
    throw new Error(
      withCode(
        'A12',
        `An account-forgotten hook name is lower case letters, digits and hyphens, starting with a letter, at most 32 long: got ${JSON.stringify(name)}.`,
      ),
    );
  if (container.isScope)
    throw new Error(
      withCode(
        'A12',
        `The account-forgotten hook "${name}" is claimed on a request's scope: claim it on the app's container, in a provider's register().`,
      ),
    );
  if (typeof hook !== 'function')
    throw new TypeError(withCode('A12', `The account-forgotten hook "${name}" must be a function.`));
  const entry = entryOf(container);

  if (entry.sealed)
    throw new Error(
      withCode(
        'A12',
        `The account-forgotten hook "${name}" is claimed after the auth provider booted: claim it in a provider's register().`,
      ),
    );
  if (entry.hooks.has(name)) throw new Error(withCode('A12', `The account-forgotten hook "${name}" is claimed already.`));
  entry.hooks.set(name, hook);
}

/**
 * The hooks of `root`, in the order they were claimed; none for a guard that has no root (a package guard).
 *
 * @internal
 */
export function accountForgottenHooks(root: object | undefined): readonly AccountForgottenHook[] {
  const entry = root === undefined ? undefined : registry.get(root);

  return entry === undefined ? [] : [...entry.hooks.values()];
}
