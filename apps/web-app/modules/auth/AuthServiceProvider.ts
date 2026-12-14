import { PasskeyStore } from '@marmeon/auth/passkeys';
import {
  Auth,
  combineFactors,
  DatabaseEmailChanges,
  EmailChangeStore,
  TwoFactorState,
  TwoFactorStore,
  UserProvider,
} from '@marmeon/auth';
import { Limit } from '@marmeon/cache';
import type { Application, Container, ServiceProvider } from '@marmeon/core';
import { LocalePreference } from '@marmeon/i18n';
import { MailLayout } from '@marmeon/mail';
import { QueueConnections } from '@marmeon/queue';
import { AppMailLayout } from './mail/AppMailLayout.ts';
import { UserRepository } from './UserRepository.ts';

// The limits of this module's routes (`throttle('auth.login')` …) are defined by @marmeon/auth. To change one, define the limiter of that
// name in a provider's boot(), with `app.container.make(RateLimiter).for('auth.login', …)`: yours replaces the default
// (docs/authentication.md#the-limits-of-the-auth-routes).
export class AuthServiceProvider implements ServiceProvider {
  register(container: Container): void {
    container.singleton(UserRepository);
    // Authentication finds users through the repository.
    container.bind(UserProvider, (c) => c.make(UserRepository));
    // Accounts may set up a second factor: the authenticator app and passkeys (their tables are in this module's migrations). Removing this
    // binding switches two-factor authentication off for every account.
    container.bind(TwoFactorState, (c) => combineFactors(c.make(TwoFactorStore), c.make(PasskeyStore)));
    // A change of address waits in the table `email_changes` (this module's migrations) until its link is used; `EmailChange` decides
    // the rest. Removing this binding switches the change of address off.
    container.singleton(EmailChangeStore, DatabaseEmailChanges);
    // The frame packages put their mail bodies in: the same layout as the mails of this app (docs/mail.md#mails-of-a-package).
    container.singleton(MailLayout, AppMailLayout);
    // The signed-in user's language — after the session's choice, before the browser's (SetLocale of @marmeon/i18n).
    container.scoped(LocalePreference, (c) => ({ preferredLocale: async () => (await c.make(Auth).user())?.locale }));
  }

  boot(app: Application): void {
    // The auth mails go to the `mail` queue, and the mail server behind it takes only so many: at most 600 of those jobs start in each fixed minute, all workers together
    // (docs/queues.md#limiting-a-queue) — with a cache the workers share (`CACHE_DRIVER=database` or `redis`; `file` counts per machine, `memory` per process).
    // The window is fixed: across its border nearly twice that many can start in a short time, so pick the number for the worst case.
    // The `sync` connection runs jobs where they are dispatched and has no queue to limit.
    const queues = app.container.make(QueueConnections);
    if (queues.options(queues.default).driver !== 'sync') queues.limit('mail', Limit.perMinute(600));
  }
}
