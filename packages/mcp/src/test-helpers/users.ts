/** An account of {@link MemoryUsers}: the user and the session key next to it. */
interface Account<U> {
  readonly user: U;
  readonly sessionKey: string;
}

/**
 * Accounts in memory for the guards of a test: the token middleware reads the user of a token by `findById()`, nothing else is asked.
 * The other methods of a `UserProvider` are not used here and refuse.
 */
export class MemoryUsers<U extends { readonly id: number }> {
  readonly rows = new Map<number, Account<U>>();

  add(user: U): U {
    this.rows.set(user.id, { user, sessionKey: `key-${user.id}` });

    return user;
  }

  async findById(id: number) {
    const row = this.rows.get(id);

    return row && { user: row.user, passwordHash: null, sessionKey: row.sessionKey };
  }

  async findForSignIn(): Promise<never> {
    throw new Error('MemoryUsers does not sign anybody in.');
  }

  async updatePasswordHash(): Promise<never> {
    throw new Error('MemoryUsers does not store passwords.');
  }

  async updateSessionKey(): Promise<never> {
    throw new Error('MemoryUsers does not store session keys.');
  }

  async updateEverySessionKey(): Promise<never> {
    throw new Error('MemoryUsers does not store session keys.');
  }
}
