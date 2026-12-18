import type { Authenticated } from '@marmeon/auth';
import { Controller, defineRequest, everyone, type ContextOf, type HttpContext } from '@marmeon/http';
import { Translator } from '@marmeon/i18n';
import { Storage, upload } from '@marmeon/storage';
import { rules as r } from '@marmeon/validation';

/**
 * A message to the support, with up to five screenshots: a list of files (`r.array(upload(…))`), each uploaded ahead on its own
 * and checked like a single file — PNG, JPEG or WebP by its bytes, at most 2 MB and 40 million pixels. Any signed-in, confirmed
 * account may write (the route's middleware); the upload targets come from this route, so a guest gets none.
 */
export const SendSupportMessageRequest = defineRequest({
  schema: r.object({
    message: r.string().trim().required().max(5000),
    screenshots: r
      .array(
        upload({ maxBytes: 2_000_000, mime: ['image/png', 'image/jpeg', 'image/webp'], dimensions: { maxPixels: 40_000_000 } }),
      )
      .max(5),
  }),
  authorize: everyone,
});

/**
 * Stores the screenshots on the private disk under the sender's id, where the support finds them; the page says how many arrived.
 * (The message itself would go to the support's inbox or ticket system — this example keeps only the files.)
 */
export class SendSupportMessageController extends Controller {
  static request = SendSupportMessageRequest;

  readonly #storage: Storage;
  readonly #translator: Translator;

  constructor(storage: Storage, translator: Translator) {
    super();
    this.#storage = storage;
    this.#translator = translator;
  }

  async handle(ctx: ContextOf<typeof SendSupportMessageRequest> & HttpContext<Authenticated>) {
    const disk = this.#storage.disk('local');
    // Each upload is used up once, in the list's order; a random name each, in the sender's directory.
    for (const screenshot of ctx.body.screenshots) await screenshot.store(disk, `support/user-${ctx.user.id}`);
    return this.redirect()
      .back()
      .flash('toast', {
        kind: 'success',
        message: this.#translator.get('support.sent', { count: ctx.body.screenshots.length }),
      });
  }
}
