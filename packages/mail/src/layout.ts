import { token } from '@marmeon/core';
import { Mjml, mjml } from './mjml.ts';

/** What a frame gets: a mail's body and what the frame around it says. See `docs/mail.md#mails-of-a-package`. */
export interface MailFrame {
  /** The recipient's language (`translator.locale`): `<mjml lang>` and the frame's own texts. */
  readonly locale: string;
  /** The line a mail client shows next to the subject. */
  readonly preview: string;
  /** The mail's content: MJML tags that go inside one `<mj-column>` (`mj-text`, `mj-button`, `mj-image`, …). */
  readonly body: Mjml;
}

/**
 * The app's frame for mails whose body comes from elsewhere, such as a package: a service or a notification of the package injects
 * it and passes it to the mail it builds, which returns `layout.frame({ locale, preview, body })` from `content()`. Without a binding of the app
 * the container holds a plain frame, which throws a `TypeError` for a body that is not an `Mjml`; a frame of the app decides for
 * itself. See `docs/mail.md#mails-of-a-package`.
 */
export interface MailLayout {
  readonly frame: (frame: MailFrame) => Mjml | Promise<Mjml>;
}

export const MailLayout = token<MailLayout>('MailLayout');

/** The frame of the `make:mail --template` stub: system fonts, no image or font of another host. */
export const plainMailLayout: MailLayout = {
  frame({ locale, preview, body }) {
    if (!(body instanceof Mjml)) {
      throw new TypeError('The body of a mail frame is an Mjml: build it with the mjml`…` template.');
    }

    return mjml`<mjml lang="${locale}">
  <mj-head>
    <mj-preview>${preview}</mj-preview>
    <mj-attributes>
      <mj-all font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif" />
      <mj-text font-size="15px" line-height="1.5" color="#1f2933" />
      <mj-button background-color="#1f2933" color="#ffffff" border-radius="6px" font-size="15px" />
    </mj-attributes>
  </mj-head>
  <mj-body background-color="#f4f5f7" width="560px">
    <mj-section background-color="#ffffff" padding="24px">
      <mj-column>${body}</mj-column>
    </mj-section>
  </mj-body>
</mjml>`;
  },
};
