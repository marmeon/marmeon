import { err, ok, type Result } from '@marmeon/core';
import { Connections } from '@marmeon/database';
import { OfficeAccountSessions } from './guard.ts';

/** The table this class writes: the editors. */
interface Tables {
  office_users: { id: number; email: string };
}

/**
 * Deletes an editor's account: the row, then `forget()` for what hangs on it (sign-ins, reset links of the address, API tokens), in one transaction, so they
 * go together or not at all. `missing` means the account is gone already (`docs/package-users.md#deleting-an-account-of-the-guard`).
 */
export class DeleteEditorAccount {
  static readonly inject = [OfficeAccountSessions, Connections] as const;

  readonly #sessions: OfficeAccountSessions;
  readonly #connections: Connections;

  constructor(sessions: OfficeAccountSessions, connections: Connections) {
    this.#sessions = sessions;
    this.#connections = connections;
  }

  async delete(id: number): Promise<Result<void, { readonly kind: 'missing' }>> {
    const db = () => this.#connections.get<Tables>();

    return this.#connections.transaction(async () => {
      // `forUpdate()`: a change of the address that runs now waits for the commit, so the address read here is the one whose links go.
      const row = await db()
        .selectFrom('office_users')
        .select(['id', 'email'])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();

      if (row === undefined) return err({ kind: 'missing' } as const);

      await db().deleteFrom('office_users').where('id', '=', id).execute();

      // After the delete and inside the transaction: the row and what hangs on it commit together or roll back together.
      const forgotten = await this.#sessions.forget(row);

      // `exists` means the provider found the editor just deleted: it reads outside this transaction. Throwing rolls the delete back.
      if (!forgotten.ok)
        throw new Error("The guard's user provider still finds the deleted editor: it must read inside the transaction.");

      return ok();
    });
  }
}
