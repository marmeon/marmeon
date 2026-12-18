import type { GuardNames } from './guard-names.ts';
import type { AuthUserId } from './user.ts';

/** The counter of an account's passkey confirmations (`Passkeys.confirm()`); here so that the main entry can clear it without reaching the passkeys subpath. */
export const confirmKey = (userId: AuthUserId, names: Pick<GuardNames, 'limiterKey'>): string =>
  names.limiterKey(`passkey-confirm:${userId}`);
