import { MailLayout } from '@marmeon/mail';
import type { Translator } from '@marmeon/i18n';
import { serviceSchema, type ServicePayload } from './service-schema.ts';
import { ServiceAttentionMail } from './ServiceAttentionMail.ts';

/** What the notification needs of a recipient; the kind of recipient is the app's. */
export interface StatusRecipient {
  readonly email: string;
}

/**
 * A service needs attention. The package only brings the class: the app lists it in a module's `notifications` and sends it to
 * recipients of its own kind.
 */
export class ServiceAttentionNotification {
  static readonly notification = 'status-board.attention';
  static readonly schema = serviceSchema;
  static readonly queue = { queue: 'mail' };
  static readonly inject = [MailLayout] as const;

  readonly #layout: MailLayout;

  constructor(layout: MailLayout) {
    this.#layout = layout;
  }

  via(_recipient: StatusRecipient) {
    return ['mail'] as const;
  }

  toMail(recipient: StatusRecipient, data: ServicePayload, t: Translator) {
    return new ServiceAttentionMail(this.#layout, recipient.email, data.service, t);
  }
}
