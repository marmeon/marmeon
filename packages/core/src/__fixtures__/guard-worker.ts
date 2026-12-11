/**
 * One process of the file-guard race (file-guard.test.ts): `ready`, then per `go <ms>` line (from that moment) one guarded section on `<file>` — it notes
 * its entry and exit in `<log>` (a short wait between) and counts one up in `<file>` — then `done`.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { withFileGuard } from '../file-guard.ts';

const [file, log, stale] = process.argv.slice(2) as [string, string, string | undefined];
const staleMs = stale === undefined ? undefined : Number(stale);

process.stdout.write('ready\n');
for await (const line of createInterface({ input: process.stdin })) {
  // `go <ms>`: all processes start at that moment — together, as waiters meet a stale guard after a crash.
  const [word, at] = line.split(' ');

  if (word !== 'go') break;
  while (Date.now() < Number(at)) await sleep(Math.max(0, Math.min(5, Number(at) - Date.now())));
  await withFileGuard(
    file,
    async (hold) => {
      const count = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;

      appendFileSync(log, `+${process.pid}\n`);
      await sleep(15);
      appendFileSync(log, `-${process.pid}\n`);
      await hold.replace(String(count + 1));
    },
    { staleMs },
  );
  process.stdout.write('done\n');
}
