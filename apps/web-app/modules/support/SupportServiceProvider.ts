import { clientKey, Limit, RateLimiter } from '@marmeon/cache';
import type { Application, ServiceProvider } from '@marmeon/core';

export class SupportServiceProvider implements ServiceProvider {
  boot(app: Application): void {
    // A message to the support stores its screenshots: per account 12 requests a minute and 120 a day. Each screenshot's upload
    // target is a request to the same route, so a message with five screenshots costs six.
    app.container.make(RateLimiter).for('support', (ctx) => {
      const id = (ctx.user as { id?: unknown } | undefined)?.id;
      const key = typeof id === 'number' || typeof id === 'string' ? `user:${id}` : clientKey(ctx.ip);
      return [Limit.perMinute(12).by(key), Limit.perDay(120).by(key)];
    });
  }
}
