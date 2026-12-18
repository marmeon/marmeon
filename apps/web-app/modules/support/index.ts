import { defineModule } from '@marmeon/core';
import routes from './routes.ts';
import { SupportServiceProvider } from './SupportServiceProvider.ts';

/**
 * The contact page of the help (`/en/help/contact`): a route of its own under the help's fallback, which loads before this module. Open to
 * everyone; a confirmed account can send a message with screenshots from it.
 */
export default defineModule({
  name: 'support',
  providers: [SupportServiceProvider],
  routes,
});
