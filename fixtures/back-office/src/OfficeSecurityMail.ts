import { Translators, type Translator } from '@marmeon/i18n';
import { MailLayout, type Mailable, type MailPreviewContext } from '@marmeon/mail';
import { toMjml } from '@marmeon/react/mail';
import { OfficeSecurityBody } from './mail/OfficeSecurityBody.tsx';

/** What happened to an editor's sign-ins or second factors. */
export type OfficeSecurityNotice =
  | { readonly kind: 'signedIn'; readonly at: string }
  | { readonly kind: 'twoFactorEnabled' }
  | { readonly kind: 'twoFactorDisabled' }
  | { readonly kind: 'authenticatorRemoved' }
  | { readonly kind: 'twoFactorDisabledByOperator' }
  | { readonly kind: 'twoFactorDisabledByReset' }
  | { readonly kind: 'passkeyAdded' };

/**
 * To the editor's own address, the one in `office_users`, when a sign-in happens or a second factor changes: if it was not them, they learn about it.
 * Invariant: the editor's name, which whoever invited them chose, goes through a React view, which escapes it; no value of a request reaches the text
 * except the time of the sign-in, which the server wrote.
 */
export class OfficeSecurityMail implements Mailable {
  readonly #editor: { readonly name: string; readonly email: string };
  readonly #notice: OfficeSecurityNotice;
  readonly #t: Translator;
  readonly #layout: MailLayout;

  constructor(
    editor: { readonly name: string; readonly email: string },
    notice: OfficeSecurityNotice,
    t: Translator,
    layout: MailLayout,
  ) {
    this.#editor = editor;
    this.#notice = notice;
    this.#t = t;
    this.#layout = layout;
  }

  static preview({ make, locale }: MailPreviewContext): OfficeSecurityMail {
    return new OfficeSecurityMail(
      { name: 'Ada Lovelace', email: 'ada@example.com' },
      { kind: 'twoFactorEnabled' },
      make(Translators).for(locale),
      make(MailLayout),
    );
  }

  envelope() {
    return {
      to: { address: this.#editor.email, name: this.#editor.name },
      subject: this.#t.get(`office.mail.${this.#notice.kind}.subject`),
    };
  }

  content() {
    return this.#layout.frame({
      locale: this.#t.locale,
      preview: this.#t.get(`office.mail.${this.#notice.kind}.subject`),
      body: toMjml(OfficeSecurityBody, { t: this.#t, name: this.#editor.name, notice: this.#notice }),
    });
  }
}
