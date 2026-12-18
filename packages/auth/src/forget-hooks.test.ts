import { Container } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import {
  accountForgottenHooks,
  onAccountForgotten,
  sealAccountForgottenHooks,
  type AccountForgottenHook,
} from './forget-hooks.ts';

describe('claiming an account-forgotten hook', () => {
  const hook: AccountForgottenHook = async () => {};

  it('takes a name once per root container, before the boot, on the app container only', () => {
    const root = new Container();

    onAccountForgotten(root, 'oauth', hook);
    expect(() => onAccountForgotten(root, 'oauth', hook)).toThrow(/A12.*claimed already/);
    expect(() => onAccountForgotten(root, 'Bad Name', hook)).toThrow(/A12.*lower case/);
    expect(() => onAccountForgotten(root.createScope(), 'scoped', hook)).toThrow(/A12.*request's scope/);
    expect(() => onAccountForgotten(root, 'notfn', 'x' as never)).toThrow(/A12.*must be a function/);
    sealAccountForgottenHooks(root);
    expect(() => onAccountForgotten(root, 'late', hook)).toThrow(/A12.*after the auth provider booted/);
    // Another root is another claim.
    expect(() => onAccountForgotten(new Container(), 'oauth', hook)).not.toThrow();
  });

  it('lists the hooks of a root in the order claimed, and none for a guard without a root or an unknown root', () => {
    const root = new Container();
    const first: AccountForgottenHook = async () => {};
    const second: AccountForgottenHook = async () => {};

    onAccountForgotten(root, 'first', first);
    onAccountForgotten(root, 'second', second);
    expect(accountForgottenHooks(root)).toEqual([first, second]);
    expect(accountForgottenHooks(undefined)).toEqual([]);
    expect(accountForgottenHooks(new Container())).toEqual([]);
  });

  it('keeps its claims apart from the password reset hooks of the same container', async () => {
    const { onPasswordReset, passwordResetHooks } = await import('./reset-hooks.ts');
    const root = new Container();

    onAccountForgotten(root, 'oauth', hook);
    expect(passwordResetHooks(root)).toEqual([]);
    expect(() => onPasswordReset(root, 'oauth', async () => {})).not.toThrow();
  });
});
