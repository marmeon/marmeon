import type { Application, ModuleDefinition } from '@marmeon/core';
import { ValidationError, type ValidationContext } from '@marmeon/router';
import { rules as r } from '@marmeon/validation';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, freshConnections } from './__fixtures__/databases.ts';
import type { FixtureTables } from './__fixtures__/tables.ts';
import { failOnDuplicate, Migrator, Repository, uniqueViolationColumns, type Connections } from './index.ts';

class UserRepository extends Repository<'users', FixtureTables> {
  static table = 'users' as const;
}

const modules: ModuleDefinition[] = [{ name: 'auth', migrations: new URL('./__fixtures__/migrations/auth/', import.meta.url) }];

/** What the router hands a schema in a request (`libraryOptions.marmeon`): its resolve, its ctx, whether it is live. */
const inRequest = (users: UserRepository, ctx: object = {}, live = false) => ({
  libraryOptions: { marmeon: { resolve: () => users, ctx, live } as unknown as ValidationContext },
});

// The MySQL cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
describe.each(drivers)('the unique index is the truth — on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let users: UserRepository;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await new Migrator({ modules, root: '/' } as unknown as Application, connections).migrate();
    users = new UserRepository(connections);
  });
  afterAll(() => close());
  beforeEach(async () => {
    await connections.get<FixtureTables>().deleteFrom('users').execute();
  });

  it("failOnDuplicate: a conflict on the field's unique index is a 422 at the field — with the unique rule's message", async () => {
    const ada = await users.insert({ name: 'Ada', email: 'ada@example.com' });
    const alan = await users.insert({ name: 'Alan', email: 'alan@example.com' });
    const error = await failOnDuplicate('email', () => users.update(alan.id, { email: 'ada@example.com' }), {
      email: 'ada@example.com',
    }).catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).status).toBe(422);
    expect((error as ValidationError).errors).toEqual({ email: ['The email has already been taken.'] });
    expect((error as ValidationError).input).toEqual({ email: 'ada@example.com' });
    // A form field of another name than the column.
    const renamed = await failOnDuplicate({ email: 'address' }, () =>
      users.insert({ name: 'Ada 2', email: 'ada@example.com' }),
    ).catch((failure: unknown) => failure);

    expect((renamed as ValidationError).errors).toEqual({ address: ['The address has already been taken.'] });
    expect(await failOnDuplicate('email', () => users.update(ada.id, { name: 'Ada L.' }))).toMatchObject({ name: 'Ada L.' });
  });

  // Postgres and MySQL report the index by name, so only there are the columns read from the metadata's arrays; SQLite builds a fresh one.
  it('hands out its own copy of the columns: changing them changes nothing for the next call', async () => {
    const ada = await users.insert({ name: 'Ada', email: 'ada@example.com' });
    const columnsOf = async () => {
      const result = await users.tryInsert({ name: 'Ada 2', email: 'ada@example.com' });

      return result.ok ? undefined : (result.error.columns as string[]);
    };
    const given = (await columnsOf())!;

    expect(given).toEqual(['email']);
    given.push('id');
    given[0] = 'name';
    expect(await columnsOf()).toEqual(['email']);
    expect(await users.find(ada.id)).toMatchObject({ email: 'ada@example.com' });
  });

  it('a conflict on another index stays what it is (a bug, not the input): rethrown', async () => {
    await users.insert({ name: 'Ada', email: 'ada@example.com' });
    const error = await failOnDuplicate('name', () => users.insert({ name: 'Ada', email: 'ada@example.com' })).catch(
      (failure: unknown) => failure,
    );

    expect(error).not.toBeInstanceOf(ValidationError);
    expect(uniqueViolationColumns(error)).toContain('email');
  });

  it('in a transaction, the 422 rolls it back', async () => {
    await users.insert({ name: 'Ada', email: 'ada@example.com' });
    const error = await connections
      .transaction(async () => {
        await users.insert({ name: 'Grace', email: 'grace@example.com' });
        await failOnDuplicate('email', () => users.insert({ name: 'Ada 2', email: 'ada@example.com' }));
      })
      .catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(ValidationError);
    expect(await users.count()).toBe(1);
  });

  it('r.unique against the table: the friendly message first — soft-deleted rows count, the row being edited does not', async () => {
    const ada = await users.insert({ name: 'Ada', email: 'ada@example.com' });
    const gone = await users.insert({ name: 'Gone', email: 'gone@example.com' });

    await users.delete(gone.id);
    const form = r.object({
      email: r.email().unique(UserRepository, 'email', { ignore: (ctx: { user: { id: number } }) => ctx.user.id }),
    });
    const validate = (email: string, user = 0) => form['~standard'].validate({ email }, inRequest(users, { user: { id: user } }));

    expect(await validate('new@example.com')).toEqual({ value: { email: 'new@example.com' } });
    expect((await validate('ada@example.com')).issues?.map((issue) => issue.message)).toEqual([
      'The email has already been taken.',
    ]);
    expect((await validate('gone@example.com')).issues?.map((issue) => issue.message)).toEqual([
      'The email has already been taken.',
    ]);
    expect(await validate('ada@example.com', ada.id)).toEqual({ value: { email: 'ada@example.com' } });
  });

  it('r.exists: a row that is there (soft-deleted rows are not)', async () => {
    await users.insert({ name: 'Ada', email: 'ada@example.com' });
    const gone = await users.insert({ name: 'Gone', email: 'gone@example.com' });

    await users.delete(gone.id);
    const form = r.object({ email: r.email().exists(UserRepository, 'email') });

    expect(await form['~standard'].validate({ email: 'ada@example.com' }, inRequest(users))).toEqual({
      value: { email: 'ada@example.com' },
    });
    expect(
      (await form['~standard'].validate({ email: 'gone@example.com' }, inRequest(users))).issues?.map((issue) => issue.message),
    ).toEqual(['The selected email is invalid.']);
  });

  // MySQL compares a number with text as numbers: `'5abc' = 5` and `'05' = 5` are true there.
  it.runIf(driver === 'mysql')('r.exists on an integer column never passes on a loose match', async () => {
    const ada = await users.insert({ name: 'Ada', email: 'ada@example.com' });
    const form = r.object({ id: r.string().exists(UserRepository, 'id') });
    const check = async (id: unknown) =>
      (await form['~standard'].validate({ id }, inRequest(users))).issues?.map((issue) => issue.message);

    expect(await check(`${ada.id}abc`)).toEqual(['The selected id is invalid.']);
    expect(await check(`0${ada.id}`)).toEqual(['The selected id is invalid.']);
    expect(await check(` ${ada.id}`)).toEqual(['The selected id is invalid.']);
    expect(await check(`${ada.id}.0`)).toEqual(['The selected id is invalid.']);
    expect(await check('')).toEqual(['The selected id is invalid.']);
    expect(await check(String(ada.id))).toBeUndefined();
  });

  // The server's match is what the unique index refuses: unique counts every row it finds, and so passes nothing that MySQL would store as a duplicate.
  it.runIf(driver === 'mysql')('r.unique on an integer column counts every value the server matches as taken', async () => {
    const ada = await users.insert({ name: 'Ada', email: 'ada@example.com' });
    const form = r.object({ id: r.string().unique(UserRepository, 'id') });
    const check = async (id: unknown) =>
      (await form['~standard'].validate({ id }, inRequest(users))).issues?.map((issue) => issue.message);
    const taken = ['The id has already been taken.'];

    for (const loose of [String(ada.id), `0${ada.id}`, ` ${ada.id}`, `${ada.id}.0`, `${ada.id}abc`])
      expect(await check(loose), loose).toEqual(taken);
    expect(await check(`${ada.id + 1000}`)).toBeUndefined();
    await connections
      .get<FixtureTables>()
      .insertInto('users')
      .values({ id: -5, name: 'Minus', email: 'minus@example.com' } as never)
      .execute();
    expect(await check('-5')).toEqual(taken);
    expect(await check('-6')).toBeUndefined();
  });

  it.runIf(driver === 'mysql')(
    'r.exists is exact on text: a number is its canonical string, a case or a space is another value',
    async () => {
      await users.insert({ name: '7', email: 'ada@example.com' });
      const issues = async (rule: { '~standard': { validate: (value: unknown, options: never) => unknown } }, value: unknown) =>
        ((await rule['~standard'].validate(value, inRequest(users) as never)) as { issues?: unknown[] }).issues?.length ?? 0;
      const number = r.number().exists(UserRepository, 'name');

      expect(await issues(number, 7)).toBe(0);
      expect(await issues(number, 7.5)).toBe(1);
      expect(await issues(r.boolean().exists(UserRepository, 'name'), true)).toBe(1);
      const text = (column: 'name' | 'email') => r.string().exists(UserRepository, column);

      expect(await issues(text('name'), '7')).toBe(0);
      expect(await issues(text('name'), '07')).toBe(1);
      expect(await issues(text('email'), 'ada@example.com')).toBe(0);
      expect(await issues(text('email'), 'ADA@example.com')).toBe(1);
      expect(await issues(text('email'), 'ada@example.com ')).toBe(1);
    },
  );

  it.runIf(driver === 'mysql')('r.exists on text does not take the stored `07` for the number 7', async () => {
    await users.insert({ name: '07', email: 'ada@example.com' });
    const number = r.number().exists(UserRepository, 'name');

    expect(((await number['~standard'].validate(7, inRequest(users) as never)) as { issues?: unknown[] }).issues?.length).toBe(1);
  });

  it('unique with an ignore reads past every ignored row: a third holds the value', async () => {
    await users.insert({ name: 'Same', email: 'a@example.com', is_admin: true });
    await users.insert({ name: 'Same', email: 'b@example.com', is_admin: true });
    const form = r.object({ name: r.string().unique(UserRepository, 'name', { ignore: () => true, ignoreColumn: 'is_admin' }) });
    const validate = (name: string) => form['~standard'].validate({ name }, inRequest(users));

    expect(await validate('Same')).toEqual({ value: { name: 'Same' } });
    await users.insert({ name: 'Same', email: 'c@example.com', is_admin: false });
    expect((await validate('Same')).issues?.map((issue) => issue.message)).toEqual(['The name has already been taken.']);
  });

  it.runIf(driver === 'mysql')(
    "a qualified ignoreColumn and column name this table's columns; another table's column is refused",
    async () => {
      const ada = await users.insert({ name: 'Ada', email: 'ada@example.com' });
      const alan = await users.insert({ name: 'Alan', email: 'alan@example.com' });
      const own = (ignore: unknown) =>
        r.object({
          email: r.string().unique(UserRepository, 'users.email' as never, { ignore: () => ignore, ignoreColumn: 'users.id' }),
        });
      const check = async (rule: ReturnType<typeof own>, email: string) =>
        (await rule['~standard'].validate({ email }, inRequest(users))).issues?.map((issue) => issue.message);

      expect(await check(own(ada.id), 'ada@example.com')).toBeUndefined();
      expect(await check(own(alan.id), 'ada@example.com')).toEqual(['The email has already been taken.']);
      expect(await check(own(ada.id), 'alan@example.com')).toEqual(['The email has already been taken.']);
      const exists = r.object({ email: r.string().exists(UserRepository, 'users.email' as never) });

      expect(await check(exists as never, 'ada@example.com')).toBeUndefined();
      expect(await check(exists as never, 'nobody@example.com')).toEqual(['The selected email is invalid.']);
      const other = r.object({
        email: r.string().unique(UserRepository, 'email', { ignore: () => ada.id, ignoreColumn: 'teams.id' }),
      });

      await expect(other['~standard'].validate({ email: 'ada@example.com' }, inRequest(users))).rejects.toThrow(
        /names a column of another table than users/,
      );
      const otherColumn = r.object({ email: r.string().exists(UserRepository, 'teams.email' as never) });

      await expect(otherColumn['~standard'].validate({ email: 'ada@example.com' }, inRequest(users))).rejects.toThrow(
        /names a column of another table than users/,
      );
    },
  );

  it('the ignore id leaves out exactly the row being edited', async () => {
    const ada = await users.insert({ name: 'Ada', email: 'ada@example.com' });
    const alan = await users.insert({ name: 'Alan', email: 'alan@example.com' });
    const form = r.object({
      email: r.string().unique(UserRepository, 'email', { ignore: (ctx: { user: unknown }) => ctx.user }),
    });
    const check = async (email: string, user: unknown) =>
      (await form['~standard'].validate({ email }, inRequest(users, { user }))).issues?.map((issue) => issue.message);

    expect(await check('ada@example.com', ada.id)).toBeUndefined();
    expect(await check('ada@example.com', alan.id)).toEqual(['The email has already been taken.']);
    if (driver !== 'mysql') return;
    expect(await check('ada@example.com', String(ada.id))).toBeUndefined();
    // `5abc` is not row 5: it must not leave row 5 out.
    expect(await check('ada@example.com', `${ada.id}abc`)).toEqual(['The email has already been taken.']);
    expect(await check('ada@example.com', `0${ada.id}`)).toEqual(['The email has already been taken.']);
    expect(await check('ada@example.com', ` ${ada.id}`)).toEqual(['The email has already been taken.']);
  });
});
