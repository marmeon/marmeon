// Type guarantees of `credentialWriter()` — checked by `tsc` (typecheck), never run.
import type { Connection, ModuleDatabase, ModuleTables, Transaction } from '@marmeon/database';
import { databaseOf, Repository, type Database, type QueryRoot } from '@marmeon/database/query';
import { expectTypeOf } from 'vitest';
import { credentialWriter, type CredentialWriter } from './credential-writer.ts';
import type { PasswordHash } from './hashing.ts';
import type { AuthUser } from './user.ts';

interface NumberedUser {
  readonly id: number;
}
interface NamedUser {
  readonly id: string;
}

export async function credentialWriterTypes(db: Connection<any>, hash: PasswordHash) {
  const numbered = credentialWriter<NumberedUser>(db, { table: 'office_users' });

  expectTypeOf(numbered).toEqualTypeOf<CredentialWriter<NumberedUser>>();
  await numbered.updatePasswordHash(1, hash);
  await numbered.updateSessionKey(1, 'k'.repeat(32), null);
  // @ts-expect-error the id of a `NumberedUser` is a number
  await numbered.updatePasswordHash('1', hash);
  // @ts-expect-error the id of a `NumberedUser` is a number
  await numbered.updateSessionKey('1', 'k'.repeat(32), null);

  const named = credentialWriter<NamedUser>(db, { table: 'named_users' });

  await named.updatePasswordHash('a', hash);
  // @ts-expect-error the id of a `NamedUser` is a string
  await named.updatePasswordHash(1, hash);
  expectTypeOf((await named.updateEverySessionKey('k'.repeat(32))).sampleId).toEqualTypeOf<string | undefined>();

  // Without a type argument it is the app's user, on its table or one of yours.
  credentialWriter(db);
  credentialWriter(db, { table: 'accounts' });
  expectTypeOf(credentialWriter(db, { table: 'accounts' })).toEqualTypeOf<CredentialWriter<AuthUser>>();
  // @ts-expect-error a named user type needs its own table: the default one is the app's
  credentialWriter<NumberedUser>(db);
  // @ts-expect-error a named user type needs its own table: the default one is the app's
  credentialWriter<NumberedUser>(db, {});
  // @ts-expect-error a user needs an `id`
  credentialWriter<{ readonly name: string }>(db, { table: 'office_users' });
  expectTypeOf(credentialWriter(db)).toEqualTypeOf<CredentialWriter<AuthUser>>();
  expectTypeOf<CredentialWriter>().toEqualTypeOf<CredentialWriter<AuthUser>>();
}

/** A `trx` is a handle too, also before the app's `Tables` has a table. */
export function credentialWriterOnTransaction(trx: Transaction<{}>) {
  credentialWriter(trx);
  credentialWriter<NumberedUser>(trx, { table: 'office_users' });
}

class Users extends Repository<'users', { users: { id: number; password: string } }> {
  static table = 'users' as const;
  credentials(): CredentialWriter {
    return credentialWriter(this.db);
  }
}

/** The `Database` of the query builder is one too, the app's and the `this.db` of a repository. */
export function credentialWriterOnBuilder(db: Database, users: Users) {
  expectTypeOf(credentialWriter(db)).toEqualTypeOf<CredentialWriter<AuthUser>>();
  expectTypeOf(users.credentials()).toEqualTypeOf<CredentialWriter<AuthUser>>();
  credentialWriter<NumberedUser>(db, { table: 'office_users' });
  // @ts-expect-error a query is no connection
  credentialWriter(users.query());
}

interface Company {
  users: { id: number; password: string };
  notes: { id: number; body: string };
}
type Owners = { users: 'auth'; notes: 'notes' };
type NotesView = ModuleTables<Company, Owners, { users: true }, 'notes'>;

class Notes extends Repository<'notes', NotesView> {
  static table = 'notes' as const;
  // The table of another module: the boundary of the view is not checked here.
  credentials(): CredentialWriter {
    return credentialWriter(this.db);
  }
}

/** A module's view: the query builder's database is taken whatever it writes, the other builder's module database is none. */
export function credentialWriterOfModule(
  notes: Notes,
  builder: QueryRoot<NotesView, { notes: Company['notes'] }>,
  kysely: ModuleDatabase<Company, Owners, { users: true }, 'notes'>,
) {
  notes.credentials();
  credentialWriter(builder);
  // @ts-expect-error a module's database of the other builder gives no connection
  credentialWriter(kysely);
  // @ts-expect-error nor does one of this builder: it sends no whole statement
  credentialWriter(databaseOf(kysely));
}
