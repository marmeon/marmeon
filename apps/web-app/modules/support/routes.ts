import { authenticate, verified } from '@marmeon/auth';
import { throttle } from '@marmeon/cache';
import { defineRoutes, everyone } from '@marmeon/http';
import { SendSupportMessageController } from './controllers/SendSupportMessageController.ts';
import { ShowContactController } from './controllers/ShowContactController.ts';

export default defineRoutes((Route) => {
  // The help module's fallback answers every path below `/:locale/help`, and its module loads first. A route registered here still
  // wins for its own path: the server registers fallbacks after every other route, whatever order the modules load in.
  Route.localized().authorize(everyone).get('/help/contact', ShowContactController).name('support.contact');
  // The message with its screenshots: for confirmed accounts only. This route hands out the upload target of each screenshot too,
  // so its limit counts those as well. The page is open to everyone, so no visit remembers it: with `returnToReferer`, somebody whose
  // sign-in ended while writing comes back to it.
  Route.localized()
    .middleware(authenticate({ returnToReferer: true }))
    .middleware(verified())
    .middleware(throttle('support'))
    .post('/help/contact', SendSupportMessageController)
    .name('support.contact.send');
});
