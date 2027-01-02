import { Controller } from '@marmeon/http';
import { Router } from '@marmeon/router';
import { TARGETS } from '../targets.ts';

/**
 * The panel's way to the confirmation page and back to the page that holds the panel: `confirmedPassword()` on the route does both, so
 * this runs only when the confirmation window is open already.
 */
export class ConfirmWithPasswordController extends Controller {
  readonly #router: Router;

  constructor(router: Router) {
    super();
    this.#router = router;
  }

  handle() {
    return this.back(this.#router.url(TARGETS.home));
  }
}
