import type { AuthConfig } from './config.ts';

/** The issuer a guard passes to the authenticator app: its own, else `APP_NAME`; `undefined` when neither is set or the one used is blank. */
export function twoFactorIssuer(config: Pick<AuthConfig, 'twoFactorIssuer' | 'appName'>): string | undefined {
  const issuer = config.twoFactorIssuer ?? config.appName;

  return issuer === undefined || issuer.trim() === '' ? undefined : issuer;
}
