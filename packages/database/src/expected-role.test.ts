import { describe, expect, it } from 'vitest';
import { roleOnSqlite, roleProblem } from './expected-role.ts';

const expected = { connection: 'default', role: 'app_reader' };
const named = { connection: 'reporting', role: 'app_reader' };

describe('roleProblem', () => {
  it('finds none when the login and the current role are the expected one', () => {
    expect(roleProblem({ role: 'app_reader', login: 'app_reader' }, expected)).toBeUndefined();
  });

  it('names both roles and the variable when another role runs', () => {
    expect(roleProblem({ role: 'app', login: 'app' }, expected)).toBe(
      'Connection "default" runs as the role "app", but DB_QUERY_ROLE expects "app_reader". Is the variable with the address of that role (DB_URL) missing from the environment of this command?',
    );
    expect(roleProblem({ role: 'app', login: 'app' }, named)).toBe(
      'Connection "reporting" runs as the role "app", but its queryRole expects "app_reader". Is the variable with the address of that role missing from the environment of this command?',
    );
  });

  it('refuses the right role on another login, which only switched to it', () => {
    expect(roleProblem({ role: 'app_reader', login: 'app' }, expected)).toBe(
      'Connection "default" signed in as "app" and only switched to the role "app_reader", which a function can undo. DB_QUERY_ROLE expects the login itself to be "app_reader".',
    );
    expect(roleProblem({ role: 'app_reader', login: 'app' }, named)).toContain('its queryRole expects the login itself');
  });

  it('says that the login was right when the current role was switched away from it', () => {
    expect(roleProblem({ role: 'app', login: 'app_reader' }, expected)).toBe(
      'Connection "default" signed in as "app_reader" but runs as the role "app", which its URL or a setting of the role or the database switched to. DB_QUERY_ROLE expects "app_reader".',
    );
  });

  it('compares exactly, so another case is another role', () => {
    expect(roleProblem({ role: 'App_Reader', login: 'App_Reader' }, expected)).toContain(
      'runs as the role "App_Reader", but DB_QUERY_ROLE expects "app_reader"',
    );
    expect(roleProblem({ role: 'app_reader ', login: 'app_reader ' }, expected)).toBeDefined();
  });

  it.each([
    ['no row', undefined],
    ['a null row', null],
    ['an empty row', {}],
    ['no login', { role: 'app_reader' }],
    ['no role', { login: 'app_reader' }],
    ['values that are no strings', { role: ['app_reader'], login: ['app_reader'] }],
  ])('refuses %s', (_what, row) => {
    expect(roleProblem(row, expected)).toBe(
      'The role connection "default" runs as could not be read, but DB_QUERY_ROLE expects "app_reader".',
    );
  });

  it('keeps both names within the first 300 characters', () => {
    const [actual, wanted] = ['a'.repeat(63), 'b'.repeat(63)];
    const long = { connection: 'default', role: wanted };

    for (const row of [
      { role: actual, login: actual },
      { role: wanted, login: actual },
    ]) {
      const start = roleProblem(row, long)!.slice(0, 300);

      expect(start).toContain(actual);
      expect(start).toContain(wanted);
    }
  });
});

describe('roleOnSqlite', () => {
  it('says that SQLite has no roles, and which setting asks for one', () => {
    expect(roleOnSqlite(expected)).toBe(
      'Connection "default" is a SQLite database, which has no roles, but DB_QUERY_ROLE expects "app_reader". Point it at Postgres or remove the setting.',
    );
    expect(roleOnSqlite(named)).toContain('but its queryRole expects "app_reader"');
  });
});
