import { Translators } from '@marmeon/i18n';
import type { MailFrame, MailLayout } from '@marmeon/mail';
import { embedMjml, toMjml } from '@marmeon/react/mail';
import { Layout } from './Layout.tsx';

/**
 * The app's frame for mails whose body comes from a package: the same `Layout` as the app's own mails, with the body where `children` go
 * (`docs/mail.md#mails-of-a-package`).
 */
export class AppMailLayout implements MailLayout {
  readonly #translators: Translators;

  constructor(translators: Translators) {
    this.#translators = translators;
  }

  readonly frame = ({ locale, preview, body }: MailFrame) =>
    toMjml(Layout, { t: this.#translators.for(locale), preview, children: embedMjml(body) });
}
