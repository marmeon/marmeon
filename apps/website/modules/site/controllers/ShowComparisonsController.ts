import { Controller } from '@marmeon/http';
import { ComparePages } from '../ComparePages.ts';
import { COMPARE_URL } from '../links.ts';
import { DESCRIPTIONS } from '../descriptions.ts';
import { FEATURES, GROUPS, MARMEON_FEATURES } from '../comparisons.ts';

/** `/compare`: the matrix rows in registry order, the cards under a heading per group in `GROUPS` order. No `note` and no `source` reach the props. */
export class ShowComparisonsController extends Controller {
  readonly #pages: ComparePages;

  constructor(pages: ComparePages) {
    super();
    this.#pages = pages;
  }

  handle() {
    const pages = this.#pages.all();
    const features = FEATURES.map(({ key, label }) => ({ key, label }));
    const marmeon = FEATURES.map(({ key }) => MARMEON_FEATURES[key]);
    const rows = pages.map((page) => ({
      label: page.label ?? page.name,
      path: page.path,
      statuses: FEATURES.map(({ key }) => page.features[key].status),
    }));
    const groups = GROUPS.map((title) => ({
      title,
      comparisons: pages
        .filter((page) => page.group === title)
        .map(({ name, kind, summary, path }) => ({ name, kind, summary, path })),
    })).filter((group) => group.comparisons.length > 0);
    return this.view('site/Comparisons', {
      description: DESCRIPTIONS.compare,
      path: COMPARE_URL,
      features,
      marmeon,
      rows,
      groups,
    });
  }
}
