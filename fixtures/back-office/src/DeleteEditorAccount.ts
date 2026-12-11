import { err, ok, type Result } from '@marmeon/core';
import { Connections } from '@marmeon/database';
import { OfficeAccountSessions } from './guard.ts';

/** The tables this class writes: the editors, and the reset links, which are keyed by the address. */
interface Tables {
  office_users: { id: number; email: string };
  office_password_reset_tokens: { email: string };
}

/**
 * Deletes an editor's account: `end()` first, so the account is signed out and its reset link is forgotten even if the delete then fails, then the row
 * and the reset links of its address in one transaction. `missing` means the account is gone already (`docs/package-users.md#deleting-an-account-of-the-guard`).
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
    // Outside a transaction: `end()` throws inside one.
    if (!(await this.#sessions.end(id)).ok) return err({ kind: 'missing' });

    const db = () => this.#connections.get<Tables>();
    const deleted = await this.#connections.transaction(async () => {
      // `forUpdate()`: a change of the address that runs now waits for the commit, so the address read here is the one whose links go.
      const row = await db().selectFrom('office_users').select('email').where('id', '=', id).forUpdate().executeTakeFirst();

      if (row === undefined) return false;
      // A link is keyed by the address and opens whichever account holds it: it must not outlive the row, or the next editor invited under
      // the address could be taken over. `createToken()` is called with the trimmed lower-case form.
      const addresses = [...new Set([row.email, row.email.trim().toLowerCase()])];

      await db().deleteFrom('office_users').where('id', '=', id).execute(); // the sign-ins of the row go with it (`office_sign_ins.user_id` cascades)
      await db().deleteFrom('office_password_reset_tokens').where('email', 'in', addresses).execute();

      return true;
    });

    if (!deleted) return err({ kind: 'missing' });

    return ok();
  }
}
