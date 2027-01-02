import type { PasswordCheckError } from '@marmeon/auth';
import type { Translator } from '@marmeon/i18n';

/**
 * The text for a password that `Auth.checkPassword()` did not accept. When the account's cap holds the check up the text names the
 * wait and the way out: signing out and resetting the password starts the hourly and the daily part over. Signing in with the
 * password passes the hourly part only, so the text does not promise it.
 */
export function passwordCheckMessage(translator: Translator, error: PasswordCheckError): string {
  if (error.kind === 'invalid-password') return translator.get('auth.validation.password_incorrect');
  return translator.get(error.account ? 'auth.validation.throttled_account' : 'auth.validation.throttled', {
    seconds: error.retryAfterSeconds,
  });
}
