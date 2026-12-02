import { Controller, type HttpContext, type SitemapEntries } from '@marmeon/http';
import { ComparePages, type ComparisonPage } from '../ComparePages.ts';

/** `/compare/:comparison`: one comparison page (`content/compare/<slug>.md`) cut into its sections, with links to the others. Its sources are listed in the file and never reach the view. */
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
    const { title, name, label, plural, sections, description, path, asOf, slug } = ctx.params.comparison;
    const { lead, whatEachIs, atAGlance, differences, betterChoice, movingFrom } = sections;
    const others = this.#pages.all().filter((page) => page.slug !== slug).map((page) => ({ name: page.name, path: page.path }));
    return this.view('site/Comparison', { title, name, label: label ?? name, plural: plural === true, lead, whatEachIs: { id: whatEachIs.id, marmeon: whatEachIs.marmeon, other: whatEachIs.other }, atAGlance, differences: { id: differences.id, topics: differences.topics }, betterChoice, movingFrom, description, path, asOf, others });
  }
}
