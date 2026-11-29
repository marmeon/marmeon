// What `pause`, `resume` and `paused` of `QueueConnections` accept — checked by `tsc` (typecheck), never run.
import { QueueConnections } from './index.ts';

declare const queues: QueueConnections;

void queues.pause('mail');
void queues.pause(['mail', 'default'], { connection: 'redis' });
void queues.resume('mail', {});
void queues.paused();
void queues.paused({ connection: 'redis' });

// @ts-expect-error a queue name is a string, not a number
void queues.pause(5);
// @ts-expect-error the second argument is { connection }, not the connection's name
void queues.pause('mail', 'redis');
// @ts-expect-error a list of names holds strings
void queues.resume([1, 2]);
// @ts-expect-error { connection } takes the name, not a number
void queues.pause('mail', { connection: 5 });
// @ts-expect-error paused takes { connection }, not the name
void queues.paused('redis');
