import { hostname, userInfo } from 'node:os';
import { Container, environment, Logger as LoggerToken, Redactor, type Logger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import type { Connections } from '@marmeon/database';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { drivers, migratedConnections } from './__fixtures__/databases.ts';
import { AccountSessions } from './account-sessions.ts';
import { EndAllSessionsCommand } from './end-all-sessions.ts';
import { DatabasePasswordResetTokens, PASSWORD_RESET_TABLE } from './password-reset.ts';
import { DatabaseSignIns, SIGN_INS_TABLE } from './sign-ins.ts';
import { ACCESS_TOKEN_TABLE, DatabaseAccessTokens } from './tokens.ts';
import { AuthServiceProvider, type AuthUser } from './index.ts';
import { MemoryUsers } from './test-helpers/users.ts';
import { OperatorGuards } from './operator-guard.ts';
import { commandGuards, guardContext } from './test-helpers/guard-context.ts';

const ada: AuthUser = { id: 1, name: 'Ada', email: 'ada@example.com' };

class Users extends MemoryUsers<AuthUser> {
  constructor() {
    super();
    this.add(ada);
  }

  /** The session key of the one account. */
  get key(): string | null {
    return this.rows.get(ada.id)!.key;
  }
}

// Also runs on MySQL when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`).
describe.each(drivers)('auth:end-all-sessions on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections(driver));
  }, 120_000);
  afterAll(() => close(), 60_000);

  async function setup(info = vi.fn()) {
    const db = connections.get<any>();

    for (const table of [SIGN_INS_TABLE, PASSWORD_RESET_TABLE, ACCESS_TOKEN_TABLE]) await db.deleteFrom(table).execute();
    const clock = new TestClock();
    const users = new Users();
    const signIns = new DatabaseSignIns(connections, clock);
    const resets = new DatabasePasswordResetTokens(connections, clock);
    const access = new DatabaseAccessTokens(connections, { tokenPrefix: 'marmeon_' } as never, clock);

    await signIns.issueToken(1, await signIns.create({ userId: 1, userAgent: undefined }), {
      until: new Date(clock.now() + 3_600_000),
      fingerprint: 'fingerprint',
    });
    await resets.create('ada@example.com', 0);
    const token = await access.create(1, 'ci', { abilities: ['*'], expiresIn: null });
    const accounts = new AccountSessions(guardContext({ users, signIns, passwordResets: resets, accessTokens: access, clock }));
    const lines: string[] = [];
    const output = {
      line: (line: string) => lines.push(line),
      success: (line: string) => lines.push(line),
      error: (line: string) => lines.push(`✗ ${line}`),
    };
    const run = (
      options: Record<string, boolean>,
      target: Pick<AccountSessions, 'endEveryone'> = accounts,
      args: string[] = [],
    ) =>
      new EndAllSessionsCommand(
        target as AccountSessions,
        { info } as unknown as Logger,
        new Redactor().addKeys('marmeon_session'),
        commandGuards(guardContext()),
      ).handle({ args, options, output, root: '/', spawn: async () => 0 } as never);
    const rows = async (table: string) => (await db.selectFrom(table).selectAll().execute()).length as number;

    return { users, run, lines, rows, access, token, info, accounts };
  }

  it('exits 0 with its output when the log cannot be written', async () => {
    const down = vi.fn(() => {
      throw new Error('log sink down');
    });
    const { run, lines, rows } = await setup(down);

    expect(await run({ force: true })).toBe(0);
    expect(down).toHaveBeenCalled();
    expect(await rows(SIGN_INS_TABLE)).toBe(0);
    expect(lines.join('\n')).toContain('Ended every session of 1 account');
  });

  it('changes nothing without --force, and says what it would end', async () => {
    const { users, run, lines, rows } = await setup();

    expect(await run({})).toBe(1);
    expect(lines[0]).toBe(`Environment: ${environment.describe()}`);
    expect(lines[1]).toContain('pass --force');
    for (const word of ['remember-me', '--keep-api-tokens', '--keep-reset-tokens', 'Passkeys']) expect(lines[1]).toContain(word);
    expect(users.key).toBeNull();
    expect(await rows(SIGN_INS_TABLE)).toBe(1);
  });

  it('ends every session with --force, revokes the API and reset tokens, and says what it did not touch', async () => {
    const { users, run, lines, rows, access, token, info } = await setup();

    expect(await run({ force: true })).toBe(0);
    expect(users.key).toMatch(/^[\w-]{43}$/);
    expect(await rows(SIGN_INS_TABLE)).toBe(0);
    expect(await rows(PASSWORD_RESET_TABLE)).toBe(0);
    expect(await access.find(token.plainText)).toBeUndefined();
    expect(lines).toEqual([
      `Environment: ${environment.describe()}`,
      `Ended every session of 1 account: 1 sign-in deleted (remember-me tokens with them), 1 password-reset token deleted, 1 API token of the app revoked. Sessions of every driver end at their next request (environment: ${environment.describe()}).`,
      expect.stringMatching(
        /^Not touched: passkeys, second factors .*PasskeyRegistered, TwoFactorEnabled, RecoveryCodesGenerated.*auth:reset-two-factor/,
      ),
    ]);
    expect(info).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ operator: userInfo().username, host: hostname(), accounts: 1, signIns: 1 }),
    );
  });

  it("names each guard that keeps API tokens as not revoked, with the remedy, and not a guard without them; the app's count is unchanged", async () => {
    const lineFor = async (tokenGuards: string[]) => {
      const { accounts, access, token } = await setup();
      const lines: string[] = [];
      const output = {
        line: (l: string) => lines.push(l),
        success: (l: string) => lines.push(l),
        error: (l: string) => lines.push(`✗ ${l}`),
      };
      const guards = Object.assign(commandGuards(guardContext()), { tokenGuards: () => tokenGuards });

      await new EndAllSessionsCommand(accounts, { info() {} } as unknown as Logger, new Redactor(), guards).handle({
        args: [],
        options: { force: true },
        output,
        root: '/',
        spawn: async () => 0,
      } as never);
      expect(await access.find(token.plainText), "the app's token is revoked").toBeUndefined();

      return lines;
    };
    const without = await lineFor([]);

    expect(without[1]).toContain('1 API token of the app revoked');
    expect(without.at(-1)).not.toContain("guard '");
    const named = await lineFor(['office']);

    expect(named[1]).toContain('1 API token of the app revoked');
    expect(named.at(-1)).toContain(
      ", and the API tokens of the guard 'office' (revoke them in code with make(<the guard>.AccessTokens).revokeEveryone()). A thief may have added",
    );
    expect(named.at(-1)).not.toContain("guard 'desk'");
  });

  it('keeps the tokens it is told to keep, and names them', async () => {
    const { run, lines, rows, access, token } = await setup();

    expect(await run({ force: true, 'keep-api-tokens': true })).toBe(0);
    expect(await access.find(token.plainText), 'kept').toBeDefined();
    expect(await rows(PASSWORD_RESET_TABLE)).toBe(0);
    expect(lines[1]).toContain('1 password-reset token deleted');
    expect(lines[1]).not.toContain('API token');
    expect(lines[2]).toBe('Kept as asked: API tokens.');

    expect(await run({ force: true, 'keep-api-tokens': true, 'keep-reset-tokens': true })).toBe(0);
    expect(lines.at(-2)).toBe('Kept as asked: API tokens and password-reset tokens.');
  });

  it('refuses --api-tokens and --reset-tokens, which are the default now, and ends nothing', async () => {
    const { users, run, rows, access, token } = await setup();

    for (const [flag, kept] of [
      ['api-tokens', 'keep-api-tokens'],
      ['reset-tokens', 'keep-reset-tokens'],
    ] as const) {
      await expect(run({ force: true, [flag]: true })).rejects.toMatchObject({
        name: 'CommandArgumentsError',
        message: expect.stringContaining(`--${flag} no longer exists`),
      });
      await expect(run({ force: true, [flag]: true })).rejects.toThrow(`--${kept}`);
    }

    expect(users.key).toBeNull();
    expect(await rows(SIGN_INS_TABLE)).toBe(1);
    expect(await rows(PASSWORD_RESET_TABLE)).toBe(1);
    expect(await access.find(token.plainText)).toBeDefined();
  });

  it('takes no arguments: a mistyped per-account call changes nothing', async () => {
    const { users, run, lines, rows } = await setup();

    await expect(run({ force: true }, undefined, ['alice@example.com'])).rejects.toMatchObject({
      name: 'CommandArgumentsError',
      message:
        'auth:end-all-sessions takes no arguments (got "alice@example.com"). To sign out one account, use auth:end-sessions <identifier> --force.',
    });
    expect(lines).toEqual([]);
    expect(users.key).toBeNull();
    expect(await rows(SIGN_INS_TABLE)).toBe(1);
  });

  it('is built by the container with the redactor, through its static inject list', async () => {
    const { lines } = await setup();
    const container = new Container();

    container.instance(OperatorGuards, commandGuards(guardContext()));
    container.instance(AccountSessions, {
      endEveryone: async () => Promise.reject(new Error('refused: Cookie: a=1; marmeon_session=s3ss10nvalue')),
    } as unknown as AccountSessions);
    container.instance(LoggerToken, { info() {} } as unknown as Logger);
    container.instance(Redactor, new Redactor().addKeys('marmeon_session'));
    const output = { line: () => {}, success: () => {}, error: (line: string) => lines.push(line) };

    expect(
      await (container.make(EndAllSessionsCommand as never) as EndAllSessionsCommand).handle({
        args: [],
        options: { force: true },
        output,
        root: '/',
        spawn: async () => 0,
      } as never),
    ).toBe(1);
    expect(lines.join('\n')).not.toContain('s3ss10nvalue');
    expect(lines.join('\n')).toContain('[redacted]');
  });

  it('is registered by the auth provider', () => {
    expect(AuthServiceProvider.commands).toContain(EndAllSessionsCommand);
  });

  it('passes the --keep options through', async () => {
    const endEveryone = vi.fn(async () => ({ accounts: 0, resetTokens: 0, accessTokens: 0, signIns: 0 }));
    const { run } = await setup();

    await run({ force: true }, { endEveryone });
    await run({ force: true, 'keep-api-tokens': true }, { endEveryone });
    await run({ force: true, 'keep-reset-tokens': true }, { endEveryone });
    expect(endEveryone.mock.calls).toEqual([
      [{ accessTokens: true, resetTokens: true }],
      [{ accessTokens: false, resetTokens: true }],
      [{ accessTokens: true, resetTokens: false }],
    ]);
  });

  it('refuses before changing anything when an API-token store cannot revoke every token', async () => {
    const { users, run, lines, rows } = await setup();
    const signIns = new DatabaseSignIns(connections, new TestClock());
    const stubborn = new AccountSessions(
      guardContext({
        users: new Users(),
        signIns,
        passwordResets: { forgetEveryone: async () => 0 } as never,
        accessTokens: {} as never,
      }),
    );

    expect(await run({ force: true }, stubborn)).toBe(1);
    expect(lines[1]).toContain('[marmeon:A6]');
    expect(lines[1]).toContain('AccessTokenStore.revokeEveryone()');
    expect(lines[1]).toContain('--keep-api-tokens');
    expect(users.key).toBeNull();
    expect(await rows(SIGN_INS_TABLE)).toBe(1);
  });

  it('refuses before changing anything when the sign-in store cannot end every sign-in', async () => {
    const { users, run, lines, rows } = await setup();
    // A JavaScript store (or a cast) that left a method out: TypeScript refuses to compile it.
    const incomplete = new AccountSessions(guardContext({ users: new Users(), signIns: { endAll: async () => 0 } as never }));

    expect(await run({ force: true, 'keep-api-tokens': true, 'keep-reset-tokens': true }, incomplete)).toBe(1);
    expect(lines[1]).toContain('[marmeon:A6]');
    expect(lines[1]).toContain('SignInStore.endEveryone()');
    expect(users.key).toBeNull();
    expect(await rows(SIGN_INS_TABLE)).toBe(1);
  });

  it('prints the thrown state message and exits non-zero when it fails', async () => {
    const { run, lines } = await setup();
    const message =
      'AccountSessions.endEveryone() failed at "session keys" (nothing was changed yet; the keys are NOT rotated) — run it again.';
    const endEveryone = vi.fn(async () => {
      throw new Error(message);
    });

    expect(await run({ force: true }, { endEveryone })).toBe(1);
    expect(lines.at(-1)).toBe(`✗ ${message}`);
  });

  it('masks a secret the failure quotes, and writes it on one line without control characters', async () => {
    const { run, lines } = await setup();
    const endEveryone = async () => {
      throw new Error('failed: Cookie: a=1; marmeon_session=s3ss10nvalue\nFORGED\u001b]52;c;eA==\u0007');
    };

    expect(await run({ force: true }, { endEveryone })).toBe(1);
    const printed = lines.at(-1)!;

    expect(printed).not.toContain('s3ss10nvalue');
    expect(printed).toContain('[redacted]');
    expect([...printed].some((char) => char.charCodeAt(0) < 32)).toBe(false);
    expect(printed).toContain('\\n');
    expect(printed).toContain('\\u001b');
  });

  it('refuses before changing anything when the provider cannot write every key', async () => {
    const { run, lines, rows } = await setup();
    const signIns = new DatabaseSignIns(connections, new TestClock());
    const keyless = new AccountSessions(
      guardContext({ users: { ...new Users(), findById: async () => undefined } as never, signIns }),
    );

    // An object spread drops the prototype method, so the provider has no updateEverySessionKey().
    expect(await run({ force: true }, keyless)).toBe(1);
    expect(lines[1]).toContain('updateEverySessionKey');
    expect(await rows(SIGN_INS_TABLE)).toBe(1);
  });
});
