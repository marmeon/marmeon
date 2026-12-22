import { err, ok, type Result } from '@marmeon/core';
import { Connections } from '@marmeon/database';
import { OfficeAccountSessions } from './guard.ts';

/** The tables this class writes or locks: the editors, their sign-ins and passkeys. */
interface Tables {
  office_users: { id: number; email: string };
  office_sign_ins: { id: string; user_id: number };
  office_passkeys: { id: number; user_id: number };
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

      // On Postgres the delete's cascade locks these rows in storage order, the guard's stores in id order: locked in id order first, the two cannot deadlock.
      if (this.#connections.options().driver === 'pgsql') {
        await db().selectFrom('office_sign_ins').select('id').where('user_id', '=', id).orderBy('id').forUpdate().execute();
        await db().selectFrom('office_passkeys').select('id').where('user_id', '=', id).orderBy('id').forUpdate().execute();
      }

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
