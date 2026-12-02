import { Controller } from '@marmeon/http';
import { ComparePages } from '../ComparePages.ts';
import { COMPARE_PATH } from '../comparisons.ts';
import { DESCRIPTIONS } from '../descriptions.ts';

/** `/compare`: the overview of the comparison pages, in the order of the registry. */
export class ShowComparisonsController extends Controller {
  readonly #pages: ComparePages;

  constructor(pages: ComparePages) {
    super();
    this.#pages = pages;
  }

  handle() {
    const comparisons = this.#pages.all().map(({ name, kind, summary, path }) => ({ name, kind, summary, path }));
    return this.view('site/Comparisons', { description: DESCRIPTIONS.compare, path: COMPARE_PATH, comparisons });
  }
}
