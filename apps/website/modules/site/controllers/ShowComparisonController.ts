import { Controller, type HttpContext, type SitemapEntries } from '@marmeon/http';
import { ComparePages, type ComparisonPage } from '../ComparePages.ts';
import { FEATURES, MARMEON_FEATURES } from '../comparisons.ts';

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
    const { title, name, label, plural, sections, description, path, asOf, slug, features: claims } = ctx.params.comparison;
    const { lead, whatEachIs, atAGlance, differences, marmeonBetter, betterChoice, usingWith, movingFrom } = sections;
    const others = this.#pages
      .all()
      .filter((page) => page.slug !== slug)
      .map((page) => ({ name: page.name, path: page.path }));
    // Status and note only, copied one by one: a claim's source stays out of the props, and so out of the HTML.
    const features = FEATURES.map(({ key, label: featureLabel, docs }) => ({
      key,
      label: featureLabel,
      marmeon: { status: MARMEON_FEATURES[key], docs },
      other: { status: claims[key].status, note: claims[key].note },
    }));
    return this.view('site/Comparison', {
      title,
      name,
      label: label ?? name,
      features,
      plural: plural === true,
      lead,
      whatEachIs: { id: whatEachIs.id, marmeon: whatEachIs.marmeon, other: whatEachIs.other },
      atAGlance,
      differences: { id: differences.id, topics: differences.topics },
      marmeonBetter,
      betterChoice,
      usingWith,
      movingFrom,
      description,
      path,
      asOf,
      others,
    });
  }
}
