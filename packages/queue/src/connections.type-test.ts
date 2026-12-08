// `QueueConnections.limit()` takes one `Limit` and `{ connection }` — checked by `tsc` (pnpm build / typecheck), never run.
import { Limit } from '@marmeon/cache';
import type { QueueConnections } from './index.ts';

declare const connections: QueueConnections;

const chained: QueueConnections = connections.limit('mail', Limit.perMinute(10), { connection: 'redis' });
const plain: QueueConnections = connections.limit('mail', Limit.perMinute(10));

// @ts-expect-error — an object with the numbers of a limit is no `Limit` (it has no `by()`)
connections.limit('mail', { maxAttempts: 10, decaySeconds: 60, key: '' });
// @ts-expect-error — one limit, not a list
connections.limit('mail', [Limit.perMinute(10)]);
// @ts-expect-error — `conection` is no option
connections.limit('mail', Limit.perMinute(10), { conection: 'redis' });
const misspelled = { conection: 'redis' };

// @ts-expect-error — a variable with the misspelled option has nothing in common with the options either
connections.limit('mail', Limit.perMinute(10), misspelled);
// @ts-expect-error — the connection is a name
connections.limit('mail', Limit.perMinute(10), { connection: 5 });

export type Checked = [typeof chained, typeof plain];
