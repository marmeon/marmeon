import { AuthConfig, PasswordBroker } from '@marmeon/auth';
import { Translators } from '@marmeon/i18n';
import { Mailer } from '@marmeon/mail';
import { Router } from '@marmeon/router';
import type { CommandInput } from 'marmeon';
import { AppConfig } from '../../../config/app.ts';
import { ResetPasswordMail } from '../mail/ResetPasswordMail.ts';

/**
 * `marmeon auth:send-reset-link <email>`: an operator mails someone a link to set a new password. A console is a trusted
 * caller, which is why it may say "no account" or "wait" (`PasswordBroker.createTokenForTrustedCaller()`); a request
 * never may (`SendPasswordResetLinkJob` keeps one answer). The command prints neither the token nor the link.
 */
export class SendPasswordResetLinkCommand {
  static command = 'auth:send-reset-link';
  static description = 'Mail an account a link to set a new password';
  static usage = '<email>';

  readonly #broker: PasswordBroker;
  readonly #mailer: Mailer;
  readonly #translators: Translators;
  readonly #router: Router;
  readonly #app: AppConfig;
  readonly #auth: AuthConfig;

  constructor(
    broker: PasswordBroker,
    mailer: Mailer,
    translators: Translators,
    router: Router,
    app: AppConfig,
    auth: AuthConfig,
  ) {
    this.#broker = broker;
    this.#mailer = mailer;
    this.#translators = translators;
    this.#router = router;
    this.#app = app;
    this.#auth = auth;
  }

  async handle({ args, output }: CommandInput): Promise<number> {
    if (args.length !== 1 || args[0]!.trim() === '') {
      output.error(`Usage: marmeon auth:send-reset-link ${SendPasswordResetLinkCommand.usage}`);

      return 1;
    }

    const email = args[0]!.trim().toLowerCase();
    const issued = await this.#broker.createTokenForTrustedCaller(email);

    if (!issued.ok) {
      output.error(
        issued.error.kind === 'not-found'
          ? `No account has the address ${email}.`
          : `A link went out to ${email} less than ${this.#auth.resetThrottleSeconds} seconds ago (AUTH_RESET_THROTTLE_SECONDS). Try again then.`,
      );

      return 1;
    }

    const { user, token } = issued.value;
    const url = new URL(this.#router.url('auth.password.reset', {}, { token, email }), this.#app.url);
    // The recipient's language; `for()` falls back to the app's default for an account without one.
    const t = this.#translators.for(user.locale);

    await this.#mailer.queue(new ResetPasswordMail(user, url.href, this.#auth.resetMinutes, t), { queue: 'mail' });
    output.success(`Sent a reset link to ${email}.`);

    return 0;
  }
}
