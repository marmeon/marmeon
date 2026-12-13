import { defineRequest, type ContextOf } from '@marmeon/http';
import { rules as r } from '@marmeon/validation';
import { LabGate } from './ValidationLabController.ts';
import { LabController } from './ShowLabPageController.ts';

const email = r.string().trim().lowercase().required().email().max(255);

/** The contact form: an address and a message. */
export const ContactLabRequest = defineRequest({
  schema: r.object({ email, message: r.string().trim().required().max(500) }),
  authorize: (_ctx, resolve) => resolve(LabGate).open(),
});

/** The newsletter form: an address, the same field the contact form has. */
export const NewsletterLabRequest = defineRequest({
  schema: r.object({ email }),
  authorize: (_ctx, resolve) => resolve(LabGate).open(),
});

/** Two forms with the same field on one page — a rejected one shows its errors only in itself (`_form`). */
export class ShowFormsOnOnePageLabController extends LabController {
  handle() {
    this.enabled();
    return this.view('lab/FormsOnOnePage', {});
  }
}

/** Takes the contact form — valid means nothing more here, nothing is saved. Reading the body is what names the form. */
export class StoreContactLabController extends LabController {
  static request = ContactLabRequest;

  handle(ctx: ContextOf<typeof ContactLabRequest>) {
    this.enabled();
    return this.redirect('/lab/forms-on-one-page').flash('toast', {
      kind: 'success',
      message: `Message from ${ctx.body.email} — nothing was saved.`,
    });
  }
}

/** Takes the newsletter form — valid means nothing more here, nothing is saved. */
export class StoreNewsletterLabController extends LabController {
  static request = NewsletterLabRequest;

  handle(ctx: ContextOf<typeof NewsletterLabRequest>) {
    this.enabled();
    return this.redirect('/lab/forms-on-one-page').flash('toast', {
      kind: 'success',
      message: `Subscribed ${ctx.body.email} — nothing was saved.`,
    });
  }
}
