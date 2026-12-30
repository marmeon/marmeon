import { ServiceAttentionNotification } from '@fixtures/status-board';
import { defineModule } from '@marmeon/core';
import { DashboardConfig } from './config.ts';
import routes from './routes.ts';
import { StatusAccessServiceProvider } from './StatusAccessServiceProvider.ts';

// Public API of the module — the members table asks who the administrators are.
export { DashboardConfig } from './config.ts';

/** The dashboard (`/dashboard`): a page of islands — each panel a route of its own. */
export default defineModule({
  name: 'dashboard',
  config: [DashboardConfig],
  // Who may open the status board package's area.
  providers: [StatusAccessServiceProvider],
  // The status board package's notification: a package's provider does not list notifications, the app does.
  notifications: [ServiceAttentionNotification],
  routes,
});
