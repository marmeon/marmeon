// What `defineConnection()` accepts — checked by `tsc` (pnpm build / typecheck), never run.
import { env } from '@marmeon/core';
import { defineConnection } from './config.ts';

defineConnection('reporting', { env: env({}), resolve: () => ({ driver: 'mysql', url: 'mysql://h/db' }) });
defineConnection('reporting', { env: env({}), resolve: () => ({ driver: 'mysql', host: 'h', database: 'db', username: 'app' }) });

defineConnection('reporting', {
  env: env({}),
  // @ts-expect-error — MariaDB is not a driver a connection definition can return
  resolve: () => ({ driver: 'mariadb', url: 'mysql://h/db' }),
});

defineConnection('reporting', { env: env({}), resolve: () => ({ driver: 'pgsql', url: 'postgres://h/db' }) });
