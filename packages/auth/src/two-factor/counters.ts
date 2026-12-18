import type { GuardNames } from '../guard-names.ts';
import type { AuthUserId } from '../user.ts';

type Names = Pick<GuardNames, 'limiterKey'>;

/**
 * Code attempts allowed per account: five a minute, twenty an hour and fifty a day, all counted atomically before the code is
 * checked. Constants, not settings — loosening them is a code review, not a deploy switch. A six-digit code is guessable in
 * hours without them. A success clears only the minute counter, so that hour and day keep what guessing used up.
 */
export const TOTP_WINDOWS = [
  { name: 'minute', attempts: 5, seconds: 60 },
  { name: 'hour', attempts: 20, seconds: 3600 },
  { name: 'day', attempts: 50, seconds: 86_400 },
] as const;
/** Recovery codes have 80 bits and cannot be guessed: this counter only limits load, and exhausting the code budget does not close it. */
export const RECOVERY_WINDOW = { attempts: 10, seconds: 60 } as const;

// Per account only: a password reset, which whoever controls the mailbox can ask for, must not hand out fresh attempts.
export const codeKey = (window: (typeof TOTP_WINDOWS)[number]['name'], userId: AuthUserId, names: Names): string =>
  names.limiterKey(`two-factor-${window}:${userId}`);

export const recoveryKey = (userId: AuthUserId, names: Names): string => names.limiterKey(`two-factor-recovery:${userId}`);

/** Every counter of the second-factor checks that is keyed by the account's id. */
export const twoFactorCounterKeys = (userId: AuthUserId, names: Names): string[] => [
  ...TOTP_WINDOWS.map((window) => codeKey(window.name, userId, names)),
  recoveryKey(userId, names),
];
