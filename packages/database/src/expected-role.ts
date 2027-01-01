/** The role `db:query` must be signed in as on a connection, and which connection asks for it. */
export interface ExpectedRole {
  readonly connection: string;
  readonly role: string;
}

const setting = ({ connection }: ExpectedRole): string => (connection === 'default' ? 'DB_QUERY_ROLE' : 'its queryRole');

/**
 * Why `row` (`current_user` as `role`, `session_user` as `login`) does not prove the expected role, if it does not. Both are
 * compared exactly, and anything but two strings refuses. The facts come first in each message: a caller may cut it off.
 */
export function roleProblem(row: unknown, expected: ExpectedRole): string | undefined {
  const { role, login } = (row ?? {}) as { role?: unknown; login?: unknown };
  const { connection, role: wanted } = expected;

  if (typeof role !== 'string' || typeof login !== 'string')
    return `The role connection "${connection}" runs as could not be read, but ${setting(expected)} expects "${wanted}".`;

  if (role !== wanted) {
    if (login === wanted)
      return `Connection "${connection}" signed in as "${login}" but runs as the role "${role}", which its URL or a setting of the role or the database switched to. ${setting(expected)} expects "${wanted}".`;
    const variable = connection === 'default' ? ' (DB_URL)' : '';

    return `Connection "${connection}" runs as the role "${role}", but ${setting(expected)} expects "${wanted}". Is the variable with the address of that role${variable} missing from the environment of this command?`;
  }

  if (login !== wanted)
    return `Connection "${connection}" signed in as "${login}" and only switched to the role "${role}", which a function can undo. ${setting(expected)} expects the login itself to be "${wanted}".`;

  return undefined;
}

/** The refusal of a SQLite connection that has an expected role. */
export function roleOnSqlite(expected: ExpectedRole): string {
  return `Connection "${expected.connection}" is a SQLite database, which has no roles, but ${setting(expected)} expects "${expected.role}". Point it at Postgres or remove the setting.`;
}
