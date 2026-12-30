import type { Translator } from '@marmeon/i18n';
import { mjml, type MailLayout, type Mailable } from '@marmeon/mail';

/** The mail of `ServiceAttentionNotification`, in the app's mail frame. */
export class ServiceAttentionMail implements Mailable {
  readonly #layout: MailLayout;
  readonly #address: string;
  readonly #service: string;
  readonly #t: Translator;

  constructor(layout: MailLayout, address: string, service: string, t: Translator) {
    this.#layout = layout;
    this.#address = address;
    this.#service = service;
    this.#t = t;
  }

  envelope() {
    return { to: this.#address, subject: this.#subject() };
  }

  content() {
    return this.#layout.frame({
      locale: this.#t.locale,
      preview: this.#subject(),
      body: mjml`<mj-text>${this.#t.get('status.notice.body', { service: this.#service })}</mj-text>`,
    });
  }

  #subject(): string {
    return this.#t.get('status.notice.subject', { service: this.#service });
  }
}
