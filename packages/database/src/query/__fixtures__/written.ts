/** A database with the tables that are written, and their types. */
import type { TestDriver } from '../../__fixtures__/databases.ts';
import { appOf, freshConnections } from '../../__fixtures__/databases.ts';
import type { Connections } from '../../connections.ts';
import type { Decimal, Generated, JsonColumn, Secret, Timestamp } from '../../index.ts';
import { Migrator } from '../../migrations/migrator.ts';
import { workspaceTempDir } from '../../../../../scripts/test/temp-dir.js';

export interface WrittenTables {
  written: {
    id: Generated<number>;
    name: string;
    note: Generated<string | null>;
    views: Generated<number>;
    prev: number | null;
    last: number | null;
    active: Generated<boolean | null>;
    price: Decimal | null;
    wide: Decimal | null;
    whole: Decimal | null;
    big: number | null;
    ratio: number | null;
    seen_at: Timestamp | null;
    made_at: Generated<Timestamp>;
    born_on: string | null;
    ref: string | null;
    raw: Uint8Array | null;
    data: JsonColumn | null;
    token: Secret<string | null>;
    share: Decimal | null;
  };
  written_kept: {
    id: Generated<number>;
    name: string;
    created_at: Generated<Timestamp | null>;
    updated_at: Generated<Timestamp | null>;
    deleted_at: Timestamp | null;
  };
  written_nodes: { id: Generated<number>; parent_id: number | null; label: string; total: number | null };
  written_links: { id: Generated<number>; written_id: number | null; label: string; seen: boolean | null };
  written_pairs: { id: Generated<number>; written_id: number; node_id: number; total: number | null; seen: boolean | null };
  written_marks: { id: Generated<number>; kept_id: number; label: string };
  written_alone: { id: Generated<number>; n: Generated<number> };
}

/** An app of the migrations in `folder`, on a database of its own. */
export async function migrated(
  driver: TestDriver,
  folder: string,
  use: string,
): Promise<{ connections: Connections; close: () => Promise<void> }> {
  const { connections, close } = await freshConnections(driver);
  const migrations = new URL(`./${folder}/`, import.meta.url);

  await new Migrator(appOf([{ name: folder, migrations }], workspaceTempDir(`marmeon-query-${use}-`)), connections).migrate();

  return { connections, close };
}

export const written = (driver: TestDriver, use: string): Promise<{ connections: Connections; close: () => Promise<void> }> =>
  migrated(driver, 'written', use);

export interface UpsertedTables {
  upserted: {
    id: Generated<number>;
    email: string;
    code: number | null;
    name: string | null;
    visits: Generated<number>;
    last: number | null;
    token: Secret<string | null>;
    spare: Secret<string | null>;
  };
  upserted_kept: {
    id: Generated<number>;
    email: string;
    n: Generated<number>;
    created_at: Generated<Timestamp | null>;
    updated_at: Generated<Timestamp | null>;
    deleted_at: Timestamp | null;
  };
  upserted_pairs: { id: Generated<number>; team: string; member: number; n: Generated<number> };
  upserted_keys: {
    id: Generated<number>;
    big: number | null;
    price: Decimal | null;
    seen_at: Timestamp | null;
    born_on: string | null;
    ref: string | null;
    active: boolean | null;
    word: string | null;
    secret: Secret<string | null>;
    n: Generated<number>;
    plain: number | null;
  };
}
