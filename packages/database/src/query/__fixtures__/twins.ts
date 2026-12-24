/** The same read through Kysely and through the builder, on the same seeded rows, against rows written out. */
import type { Kysely } from 'kysely';
import { expect, it } from 'vitest';
import type { TestDriver } from '../../__fixtures__/databases.ts';
import type { Decimal, Generated, JsonColumn, Secret, Timestamp } from '../../index.ts';
import type { Reads } from '../types.ts';

export interface TwinTables {
  twin_users: {
    id: Generated<number>;
    name: string;
    email: string | null;
    age: number | null;
    active: boolean | null;
    price: Decimal | null;
    wide: Decimal | null;
    whole: Decimal | null;
    big: number | null;
    ratio: number | null;
    seen_at: Timestamp | null;
    born_on: string | null;
    ref: string | null;
    raw: Uint8Array | null;
    data: JsonColumn;
    token: Secret<string | null>;
    deleted_at: Timestamp | null;
  };
  twin_posts: { id: Generated<number>; user_id: number | null; title: string; views: number };
}

export interface Twin {
  kysely(db: Kysely<any>): Promise<unknown[]>;
  builder(db: Reads<TwinTables>): Promise<unknown[]>;
  rows: readonly unknown[];
  /** What Kysely gives instead on this driver, on purpose: its rows, or a part of its error. */
  differs?: Partial<Record<TestDriver, readonly unknown[] | string>>;
}

/** `Buffer` on the servers, `Uint8Array` on SQLite. */
const plain = (rows: readonly unknown[]) =>
  rows.map((row) =>
    Object.fromEntries(
      Object.entries(row as object).map(([key, value]) => [key, value instanceof Uint8Array ? Uint8Array.from(value) : value]),
    ),
  );

export function twinsOn(driver: TestDriver, kysely: () => Kysely<any>, builder: () => Reads<TwinTables>) {
  return (name: string, { kysely: theirs, builder: ours, rows, differs }: Twin): void => {
    it(name, async () => {
      const expected = differs?.[driver];

      expect(plain(await ours(builder()))).toEqual(plain(rows));
      if (expected === undefined) return void expect(plain(await theirs(kysely()))).toEqual(plain(rows));
      if (typeof expected === 'string') return void (await expect(theirs(kysely())).rejects.toThrow(expected));
      // Keeps the list of differences honest.
      expect(plain(expected)).not.toEqual(plain(rows));
      expect(plain(await theirs(kysely()))).toEqual(plain(expected));
    });
  };
}
