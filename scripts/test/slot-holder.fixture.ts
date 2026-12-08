// A process that holds one test slot, for the tests of slots.ts: `node slot-holder.fixture.ts <port>`. It prints `ready` and exits
// by itself after 60 seconds, so a test that fails to kill it leaves nothing behind.
import { slotListener } from './slots.ts';

const port = Number(process.argv[2]);
const holder = await slotListener({ marmeon: 1, pid: process.pid, checkout: 'fixture', command: 'fixture', since: Date.now() })(
  port,
);

if (holder === undefined) {
  process.stderr.write('port taken\n');
  process.exit(2);
}

process.stdout.write('ready\n');
setTimeout(() => process.exit(0), 60_000);
