import type { ModuleDefinition } from '@marmeon/core';
import { Repository, type Connection, type Generated, type Secret, type Timestamp } from '../index.ts';
import type { TestDriver } from './databases.ts';

/**
 * The tables of the fixture migrations `repository-reads` and `repository-reads-decimal`. Columns: integer, text, boolean, decimal, binary,
 * secret and timestamp. Keys: integer, UUID, decimal (one of them on a table with soft deletes) and a secret text.
 */
export interface CrewTables {
  crews: { id: Generated<number>; name: string; deleted_at: Timestamp | null };
  sailors: {
    id: Generated<number>;
    crew_id: number;
    name: string;
    aboard: Generated<boolean>;
    share: string | null;
    badge: Uint8Array | null;
    pin: Secret<string>;
    deleted_at: Timestamp | null;
  };
  ports: { id: Generated<string>; name: string };
  tariffs: { code: string; label: string };
  berths: { code: string; deleted_at: Timestamp | null };
  tolls: { id: Generated<number>; tariff_id: string; label: string };
  lockers: { token: Secret<string>; note: string };
}

export class Crews extends Repository<'crews', CrewTables> {
  static table = 'crews' as const;
}
export class Sailors extends Repository<'sailors', CrewTables> {
  static table = 'sailors' as const;
}
export class Ports extends Repository<'ports', CrewTables> {
  static table = 'ports' as const;
}
export class Tariffs extends Repository<'tariffs', CrewTables> {
  static table = 'tariffs' as const;
}
export class Berths extends Repository<'berths', CrewTables> {
  static table = 'berths' as const;
}
export class Tolls extends Repository<'tolls', CrewTables> {
  static table = 'tolls' as const;
}
export class Lockers extends Repository<'lockers', CrewTables> {
  static table = 'lockers' as const;
}

/** A repository whose methods take keys, columns and relations of any type: the generated types do not know the tables of this file. */
export type Loose = Record<string, (...args: any[]) => any>;

const migrations = (name: string) => new URL(`./migrations/${name}/`, import.meta.url);

/** The modules that create the tables. SQLite has no `tolls`: it cannot add a foreign key to a column that is there. */
export const crewModules = (driver: TestDriver): ModuleDefinition[] => [
  { name: 'crews', migrations: migrations('repository-reads') },
  ...(driver === 'sqlite' ? [] : [{ name: 'tolls', migrations: migrations('repository-reads-decimal') }]),
];

export const PORT = '01890a5d-ac96-774b-bcce-b302099a8057';

/** Two crews: Ada and Bo sail in the first, Cy in the second. */
export async function seedCrews(db: Connection<any>, driver: TestDriver): Promise<void> {
  await db
    .insertInto('crews')
    .values([
      { id: 1, name: 'north' },
      { id: 2, name: 'south' },
    ])
    .execute();
  await db
    .insertInto('sailors')
    .values([
      { id: 1, crew_id: 1, name: 'Ada', aboard: true, share: '12.50', badge: new Uint8Array([1, 2]), pin: 'pin-1' },
      { id: 2, crew_id: 1, name: 'Bo', aboard: false, share: null, badge: null, pin: 'pin-2' },
      { id: 3, crew_id: 2, name: 'Cy', aboard: false, share: '1.00', badge: null, pin: 'pin-3' },
    ])
    .execute();
  await db.insertInto('ports').values({ id: PORT, name: 'Kiel' }).execute();
  await db
    .insertInto('tariffs')
    .values([
      { code: '12.50', label: 'day' },
      { code: '7.25', label: 'night' },
    ])
    .execute();
  await db.insertInto('lockers').values({ token: 'tok-1', note: 'one' }).execute();
  if (driver !== 'sqlite') await db.insertInto('tolls').values({ id: 1, tariff_id: '12.50', label: 'bridge' }).execute();
}
