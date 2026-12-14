import { Controller, type HttpContext } from '@marmeon/http';
import { RequestLocale, Translator } from '@marmeon/i18n';
import type { Talk } from '../TalkCatalog.ts';

/**
 * `GET /talks/:talk`: the welcome in the talk's language (the route's `afterAuthorize` set it), else the visitor's; `visitorLocale`
 * is the visitor's own language, which the talk's does not replace.
 */
export class ShowTalkController extends Controller {
  readonly #translator: Translator;
  readonly #requestLocale: RequestLocale;

  constructor(translator: Translator, requestLocale: RequestLocale) {
    super();
    this.#translator = translator;
    this.#requestLocale = requestLocale;
  }

  handle(ctx: HttpContext<{}, { talk: Talk }>) {
    return {
      locale: this.#translator.locale,
      visitorLocale: this.#requestLocale.negotiated,
      welcome: this.#translator.get('app.talk.welcome', { title: ctx.params.talk.title }),
    };
  }
}
