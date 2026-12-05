import { withCode } from '@marmeon/core/internal';
import type { ConnectionOptions } from './config.ts';
import { UnsupportedDriverError } from './supported-driver.ts';

/**
 * Keeps the door to MySQL shut for an app: `DatabaseServiceProvider` calls it for every connection before the connections are built,
 * whichever way the options came (a definition built by hand, an override of the default). A `Connections` built directly takes MySQL.
 */
export function refuseUnselectableMysql(name: string, options: ConnectionOptions): void {
  if (options.driver === 'mysql') throw new UnsupportedDriverError(withCode('D29', `The connection "${name}" names the driver "mysql"; use sqlite or pgsql.`));
}
