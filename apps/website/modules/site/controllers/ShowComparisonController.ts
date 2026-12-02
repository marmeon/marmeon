import { Controller, type HttpContext, type SitemapEntries } from '@marmeon/http';
import { ComparePages, type ComparisonPage } from '../ComparePages.ts';

/** `/compare/:comparison`: one comparison page (`content/compare/<slug>.md`) with links to the others. */
export class ShowComparisonController extends Controller {
  readonly #pages: ComparePages;

  constructor(pages: ComparePages) {
    super();
    this.#pages = pages;
  }

  sitemap(): SitemapEntries<{ comparison: string }> {
    return this.#pages.all().map((page) => ({ params: { comparison: page.slug } }));
  }

  /** `comparison` is bound by the route (ComparisonBinding): an unknown slug never gets here — it is a 404. */
  handle(ctx: HttpContext<{}, { comparison: ComparisonPage }>) {
    const { title, name, body, description, path, asOf, slug } = ctx.params.comparison;
    const others = this.#pages.all().filter((page) => page.slug !== slug).map((page) => ({ name: page.name, path: page.path }));
    return this.view('site/Comparison', { title, name, body, description, path, asOf, others });
  }
}
