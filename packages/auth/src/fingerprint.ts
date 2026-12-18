import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { EncryptionConfig } from '@marmeon/encryption';
import { APP_GUARD_NAMES, type GuardNames } from './guard-names.ts';
import { idOf, type Credentials } from './user.ts';

/**
 * What a session (and a remember-me token) remembers of the account: an HMAC-SHA256 of its id and its session key, under a key that
 * `APP_KEY` derives (HKDF, context `auth-session`). Whoever reads the database or a leaked store cannot make one: the account's id and
 * key are not enough. A fingerprint is only made over a session key that exists, and an account without one matches none: a binding over
 * no key could not be told apart from one of a deleted account that had the same id. The first sign-in or reset link of such an account writes its key. A new session key — which every new password, reset, `updateSessionKey()` and
 * `AccountSessions` store — changes it, so every other session ends. The password hash is not part of it, so a rehash at sign-in ends
 * nothing. A fingerprint made under a key of `APP_PREVIOUS_KEYS` is still accepted. The same keys make the seal of a reset link (`resetSeal()`).
 */
export class SessionFingerprints {
  readonly #keys: readonly Uint8Array[];

  /** @internal Built by the container. */
  constructor(
    { key, previousKeys }: Pick<EncryptionConfig, 'key' | 'previousKeys'>,
    names: Pick<GuardNames, 'fingerprintContext'> = APP_GUARD_NAMES,
  ) {
    // The guard is in the HKDF context: the same id and session key under two guards never match.
    this.#keys = [key, ...previousKeys].map(
      (secret) => new Uint8Array(hkdfSync('sha256', secret, new Uint8Array(0), names.fingerprintContext, 32)),
    );
  }

  /** The fingerprint of `credentials` under the current key. Throws for an account without a session key: every caller writes one first. */
  of(credentials: Credentials): string {
    if (typeof credentials.sessionKey !== 'string') {
      throw new Error(
        "auth: a session is bound to the account's session key, and this account has none: write one with UserProvider.updateSessionKey(id, key, null) first.",
      );
    }

    return this.#make(this.#keys[0]!, credentials);
  }

  /** Whether `stored` is a fingerprint of `credentials` under the current key or a previous one — compared in constant time. */
  matches(stored: unknown, credentials: Credentials): boolean {
    if (typeof stored !== 'string' || typeof credentials.sessionKey !== 'string') return false;
    const given = Buffer.from(stored);
    let found = false;

    for (const key of this.#keys) {
      const expected = Buffer.from(this.#make(key, credentials));

      if (given.byteLength === expected.byteLength && timingSafeEqual(given, expected)) found = true;
    }

    return found;
  }

  /**
   * @internal Whether `a` and `b` are the same id with the same session key (none equals none) — compared in constant time. For the
   * check that the account did not change between two reads, not for a binding: it holds for two accounts without a key too.
   */
  sameState(a: Credentials, b: Credentials): boolean {
    const first = Buffer.from(this.#make(this.#keys[0]!, a));
    const second = Buffer.from(this.#make(this.#keys[0]!, b));

    return first.byteLength === second.byteLength && timingSafeEqual(first, second);
  }

  /**
   * @internal The seal of a reset link: an HMAC-SHA256 of the link's `value`, the account's id and its session key, under the current
   * key. It binds the link to the account it was issued for, not to the address. Throws for an account without a session key: every
   * caller writes one first.
   */
  resetSeal(value: string, credentials: Credentials): string {
    if (typeof credentials.sessionKey !== 'string') {
      throw new Error(
        "auth: a reset link is bound to the account's session key, and this account has none: write one with UserProvider.updateSessionKey(id, key, null) first.",
      );
    }

    return this.#sealWith(this.#keys[0]!, value, credentials);
  }

  /** @internal Whether `seal` is the reset seal of `value` and `credentials` under the current key or a previous one — compared in constant time over every key. */
  resetSealMatches(seal: string, value: string, credentials: Credentials): boolean {
    if (typeof credentials.sessionKey !== 'string') return false;
    const given = Buffer.from(seal);
    let found = false;

    for (const key of this.#keys) {
      const expected = Buffer.from(this.#sealWith(key, value, credentials));

      if (given.byteLength === expected.byteLength && timingSafeEqual(given, expected)) found = true;
    }

    return found;
  }

  #sealWith(key: Uint8Array, value: string, credentials: Credentials): string {
    // The prefix keeps a seal apart from a session fingerprint made under the same key.
    const parts = [value, String(idOf(credentials.user)), credentials.sessionKey];

    return createHmac('sha256', key)
      .update(`marmeon-auth-reset-v1:${JSON.stringify(parts)}`)
      .digest('base64url');
  }

  #make(key: Uint8Array, credentials: Credentials): string {
    const parts = [String(idOf(credentials.user)), credentials.sessionKey ?? null];

    return createHmac('sha256', key)
      .update(`marmeon-auth-session-v2:${JSON.stringify(parts)}`)
      .digest('base64url');
  }
}
