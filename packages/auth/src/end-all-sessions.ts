import { shownFor } from '@marmeon/core/internal';
import { hostname, userInfo } from 'node:os';
import { CommandArgumentsError, environment, escapeControls, Logger, Redactor } from '@marmeon/core';
import type { CommandInput } from 'marmeon';
import { AccountSessions } from './account-sessions.ts';
import { GUARD_OPTION, OperatorGuards } from './operator-guard.ts';
import { logQuietly } from './quiet-log.ts';

/**
 * `marmeon auth:end-all-sessions --force [--guard=web] [--keep-api-tokens] [--keep-reset-tokens]`: signs every account out of every browser and
 * device at once, remember-me cookies included, for the moment after a leak. It also revokes every API token of the app and deletes every
 * password-reset token, since a thief may hold either; the `--keep-…` options leave them. Passkeys, second factors, passwords and
 * addresses are not touched, and the output says so. `--guard=web` is the app's own; a package guard has no such command and is refused, and the tokens of a guard defined with `accessTokens: true` are not revoked (the output names those guards). `--force` in every environment, since it cannot be undone. Through
 * `AccountSessions.endEveryone()`, see `docs/authentication.md#ending-every-session-of-every-account`.
 */
export class EndAllSessionsCommand {
  static command = 'auth:end-all-sessions';
  static description = 'End every session and remember-me cookie of every account (after a leak)';
  static usage = '--force [--guard=web] [--keep-api-tokens] [--keep-reset-tokens]';
  static options = {
    force: { type: 'boolean' },
    'keep-api-tokens': { type: 'boolean' },
    'keep-reset-tokens': { type: 'boolean' },
    // Declared only to answer with the new default instead of an unknown-option error.
    'api-tokens': { type: 'boolean' },
    'reset-tokens': { type: 'boolean' },
    ...GUARD_OPTION,
  } as const;

  static inject = [AccountSessions, Logger, Redactor, OperatorGuards];

  readonly #accounts: AccountSessions;
  readonly #logger: Logger | undefined;

  readonly #redactor: Redactor;
  readonly #guards: OperatorGuards;

  constructor(accounts: AccountSessions, logger: Logger, redactor: Redactor, guards: OperatorGuards) {
    this.#guards = guards;
    this.#accounts = accounts;
    this.#logger = logger;
    this.#redactor = redactor;
  }

  async handle({ args, options, output }: CommandInput): Promise<number> {
    // A stray argument is most likely a mistyped `auth:end-sessions <identifier>`, which must not end every account's sessions.
    if (args.length > 0) {
      throw new CommandArgumentsError(
        `auth:end-all-sessions takes no arguments (got "${args.join(' ')}"). To sign out one account, use auth:end-sessions <identifier> --force.`,
      );
    }

    // Refused before anything runs: this command ends the app's accounts, and a guard named next to it must not be answered with them.
    const target = this.#guards.resolve(options.guard);

    if (!target.ok) {
      output.error(target.error.message);

      return 1;
    }

    if (target.value.name !== undefined) {
      output.error(
        `auth:end-all-sessions ends the sessions of the app's accounts and is not available for the guard '${target.value.name}'. To sign out one account of the guard, use auth:end-sessions <identifier> --guard=${target.value.name} --force. Nothing was ended.`,
      );

      return 1;
    }

    for (const old of ['api-tokens', 'reset-tokens']) {
      if (options[old] === true) {
        throw new CommandArgumentsError(
          `--${old} no longer exists: the command revokes API tokens and deletes password-reset tokens by default. Pass --keep-${old} to leave them. Nothing was ended.`,
        );
      }
    }

    output.line(`Environment: ${environment.describe()}`);
    if (options.force !== true) {
      output.error(
        'This signs every account out of every browser and device at once: every session, every remember-me cookie and every sign-in. ' +
          'It also revokes every API token of the app and deletes every password-reset token (--keep-api-tokens and --keep-reset-tokens leave them). ' +
          'Passkeys, second factors, passwords and e-mail addresses are not touched. Be sure you mean it, then pass --force.',
      );

      return 1;
    }

    const accessTokens = options['keep-api-tokens'] !== true;
    const resetTokens = options['keep-reset-tokens'] !== true;
    let ended;

    try {
      ended = await this.#accounts.endEveryone({ accessTokens, resetTokens });
    } catch (error) {
      // The message says which steps finished and whether to run it again or fix the user provider first; it quotes the cause, which may hold a secret.
      const shown = shownFor(error) ?? error;

      output.error(escapeControls(this.#redactor.text(shown instanceof Error ? shown.message : String(shown))));

      return 1;
    }

    // `endEveryone()` has logged the counts; this adds who asked for it.
    logQuietly(this.#logger, 'info', "Ended every session of every account at the operator's request", {
      ...operator(),
      ...ended,
    });
    const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
    const kept = [...(accessTokens ? [] : ['API tokens']), ...(resetTokens ? [] : ['password-reset tokens'])];

    output.success(
      `Ended every session of ${count(ended.accounts, 'account')}: ${count(ended.signIns, 'sign-in')} deleted (remember-me tokens with them)` +
        `${resetTokens ? `, ${count(ended.resetTokens, 'password-reset token')} deleted` : ''}${accessTokens ? `, ${count(ended.accessTokens, 'API token')} of the app revoked` : ''}. ` +
        'Sessions of every driver end at their next request (environment: ' +
        environment.describe() +
        ').',
    );
    if (kept.length > 0) output.line(`Kept as asked: ${kept.join(' and ')}.`);
    // Exact: the guards whose tables include one for tokens. Their tokens stay valid, and only the guard's own store can revoke them.
    const guardTokens = this.#guards
      .tokenGuards()
      .map(
        (name) =>
          `the API tokens of the guard '${name}' (revoke them in code with make(<the guard>.AccessTokens).revokeEveryone())`,
      );

    output.line(
      'Not touched: passkeys, second factors (TOTP, recovery codes), passwords, e-mail addresses (pending changes too) and accounts of other user providers' +
        `${guardTokens.length > 0 ? `, and ${guardTokens.join(', ')}` : ''}. A thief may have added a passkey or a second factor ` +
        'to an account: check PasskeyRegistered, TwoFactorEnabled, RecoveryCodesGenerated and e-mail changes since the leak, and run auth:reset-two-factor for suspect accounts.',
    );

    return 0;
  }
}

/** Who runs the command; a system without a user database (a container with an unnamed uid) has none to name. */
function operator(): { operator: string | undefined; host: string } {
  let name: string | undefined;

  try {
    name = userInfo().username;
  } catch {
    name = undefined;
  }

  return { operator: name, host: hostname() };
}
