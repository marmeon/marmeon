import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { open } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { withFileGuard } from './file-guard.ts';

const WORKER = fileURLToPath(new URL('./__fixtures__/guard-worker.ts', import.meta.url));
const PACKAGE = fileURLToPath(new URL('..', import.meta.url));

describe('withFileGuard — one writer per file, across processes', () => {
  it(
    'eight processes meet a stale guard, round after round: one at a time takes it over — never two inside at once',
    { timeout: 60_000 },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'marmeon-guard-'));

      try {
        const file = join(dir, 'session');
        const log = join(dir, 'log');

        writeFileSync(log, '');
        const workers = await Promise.all(
          Array.from({ length: 8 }, async () => {
            const child = spawn(process.execPath, ['--conditions=@marmeon/source', WORKER, file, log], {
              cwd: PACKAGE,
              stdio: ['pipe', 'pipe', 'inherit'],
            });
            const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();

            expect((await lines.next()).value).toBe('ready');

            return { child, next: () => lines.next() };
          }),
        );

        for (let round = 0; round < 20; round++) {
          // A guard a crashed process left behind: older than the 2 s after which it counts as stale.
          writeFileSync(`${file}.guard`, '');
          const past = new Date(Date.now() - 60_000);

          utimesSync(`${file}.guard`, past, past);
          const at = Date.now() + 40;

          for (const { child } of workers) child.stdin!.write(`go ${at}\n`);
          expect((await Promise.all(workers.map(({ next }) => next()))).map((line) => line.value)).toEqual(Array(8).fill('done'));
        }

        for (const { child } of workers) child.stdin!.end();
        // Entries and exits strictly alternate, each exit the last entry's process: nobody was inside at the same time.
        const entries = readFileSync(log, 'utf8').trim().split('\n');

        expect(entries).toHaveLength(20 * 8 * 2);
        const overlaps = entries.filter((line, at) =>
          at % 2 === 0 ? !line.startsWith('+') : line !== `-${entries[at - 1]!.slice(1)}`,
        );

        expect(overlaps).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('releases only its own guard and says when the file stays busy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'marmeon-guard-'));

    try {
      const file = join(dir, 'entry');

      // Taken over while it worked (it was slower than staleMs): its release leaves the new holder's guard alone.
      await withFileGuard(file, async () => {
        rmSync(`${file}.guard`);
        writeFileSync(`${file}.guard`, 'another holder');
      });
      expect(readFileSync(`${file}.guard`, 'utf8')).toBe('another holder');
      rmSync(`${file}.guard`);
      // A new holder that got the same inode (filesystems reuse them at once): overwritten in place, still not ours.
      await withFileGuard(file, async () => {
        writeFileSync(`${file}.guard`, 'same inode');
      });
      expect(readFileSync(`${file}.guard`, 'utf8')).toBe('same inode');
      await expect(
        withFileGuard(file, async () => 1, { timeoutMs: 50, busy: (seconds) => `busy for ${seconds} s` }),
      ).rejects.toThrow('busy for 0.05 s');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets the calls of one process in as they came: a queue, not a race for the guard', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'marmeon-guard-'));

    try {
      const file = join(dir, 'entry');
      const order: number[] = [];

      // Another process holds the guard while all eight calls start.
      writeFileSync(`${file}.guard`, 'another process');
      const calls = Array.from({ length: 8 }, (_, i) =>
        withFileGuard(file, async () => void order.push(i), { staleMs: 60_000, timeoutMs: 60_000 }),
      );

      rmSync(`${file}.guard`);
      await Promise.all(calls);
      expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not let a holder that never returns block the calls behind it for ever: its stale guard is taken over', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'marmeon-guard-'));
    let free!: () => void;

    try {
      const file = join(dir, 'entry');
      const stuck = new Promise<void>((resolve) => (free = resolve));
      const entered = Promise.withResolvers<void>();
      const first = withFileGuard(
        file,
        async () => {
          entered.resolve();
          await stuck;
        },
        { staleMs: 50 },
      );

      await entered.promise;
      expect(await withFileGuard(file, async () => 'next', { staleMs: 50 })).toBe('next');
      free();
      await first;
    } finally {
      free?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives up in the queue when its time is up, and leaves the place to the next', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'marmeon-guard-'));
    const calls: Promise<unknown>[] = [];

    try {
      const file = join(dir, 'entry');
      const options = { staleMs: 60_000, busy: (seconds: number) => `busy for ${seconds} s` };

      writeFileSync(`${file}.guard`, 'another process');
      const given = [
        withFileGuard(file, async () => 1, { ...options, timeoutMs: 20 }),
        withFileGuard(file, async () => 2, { ...options, timeoutMs: 20 }),
      ].map((call) =>
        call.then(
          () => 'entered',
          (error: Error) => error.message,
        ),
      );
      const patient = withFileGuard(file, async () => 'in', { ...options, timeoutMs: 60_000 });

      calls.push(patient);
      // The first two give up in turn (one at the guard, one in the queue behind it); the third moves up and gets in once it is free.
      expect(await Promise.all(given)).toEqual(['busy for 0.02 s', 'busy for 0.02 s']);
      rmSync(`${file}.guard`);
      expect(await patient).toBe('in');
    } finally {
      rmSync(`${join(dir, 'entry')}.guard`, { force: true });
      await Promise.allSettled(calls);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts the time spent in the queue towards timeoutMs: the next at the guard has only what is left', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'marmeon-guard-'));
    const real = performance.now.bind(performance);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calls: Promise<unknown>[] = [];
    let skew = 0;
    let armed = false;
    // The clock the guard reads: shifted by `skew`, and — once armed — the first look at it lets the holder go (the waiter's
    // look at the clock is how it decides to wait on or give up).
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => {
      if (armed) release.resolve();

      return real() + skew;
    });

    try {
      const file = join(dir, 'entry');

      writeFileSync(`${file}.guard`, 'another process');
      const holder = withFileGuard(
        file,
        () => {
          entered.resolve();

          return release.promise;
        },
        { staleMs: 60_000, timeoutMs: 60_000 },
      );
      // Queued behind `holder`, and it may wait 100 ms in all.
      const waiter = withFileGuard(file, async () => 'in', { staleMs: 60_000, timeoutMs: 100, busy: () => 'busy' });

      calls.push(holder, waiter);
      // The queue took 150 ms on the clock before `holder` got the guard and `waiter` its turn to poll: nothing is left, so it says
      // busy at its first look. A clock that began at its own polling would see nothing pass, and get in once `holder` let go.
      skew = 150;
      rmSync(`${file}.guard`);
      await entered.promise;
      armed = true;
      await expect(waiter).rejects.toThrow('busy');
    } finally {
      clock.mockRestore();
      release.resolve();
      await Promise.allSettled(calls);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('waits in the queue without a timer for a timeoutMs a timer cannot hold — it does not give up at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'marmeon-guard-'));
    const calls: Promise<unknown>[] = [];

    try {
      const file = join(dir, 'entry');
      const settled = vi.fn();

      writeFileSync(`${file}.guard`, 'another process');
      calls.push(withFileGuard(file, async () => 1, { staleMs: 60_000, timeoutMs: 60_000 }));
      // Above 2**31-1 ms a timer fires after 1 ms: the call behind would say busy at once.
      for (const timeoutMs of [2 ** 31, Infinity]) {
        const call = withFileGuard(file, async () => 2, { staleMs: 60_000, timeoutMs });

        void call.then(settled, settled);
        calls.push(call);
      }

      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(settled).not.toHaveBeenCalled();
      rmSync(`${file}.guard`);
      expect((await Promise.all(calls)).slice(1)).toEqual([2, 2]);
    } finally {
      rmSync(`${join(dir, 'entry')}.guard`, { force: true });
      await Promise.allSettled(calls);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Only the call at the front may poll. A second poller shows itself: another process's guard is older than its staleMs, so it
  // takes it over at once — the calls that must not poll have the short staleMs, the ones that may have a long one.
  describe('only the call at the front polls for the guard', () => {
    const setup = () => {
      const dir = mkdtempSync(join(tmpdir(), 'marmeon-guard-'));
      const file = join(dir, 'entry');
      const order: string[] = [];
      const old = new Date(Date.now() - 10_000);
      const run = (name: string, staleMs: number, timeoutMs = 60_000) =>
        withFileGuard(file, async () => void order.push(name), { staleMs, timeoutMs, busy: () => `${name}: busy` }).catch(
          (error: Error) => void order.push(error.message),
        );

      writeFileSync(`${file}.guard`, 'another process');
      utimesSync(`${file}.guard`, old, old);

      return { dir, file, order, run };
    };
    const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

    it('a call in the middle gives up: the one behind it waits for the one in front, it does not poll', async () => {
      const { dir, file, order, run } = setup();
      const calls: Promise<unknown>[] = [];

      try {
        calls.push(run('front', 60_000, 1), run('second', 60_000), run('middle', 60_000, 1), run('last', 1_000));
        await Promise.all([calls[0], calls[2]]);
        await pause();
        expect(order.toSorted()).toEqual(['front: busy', 'middle: busy']); // `last` has not taken the old guard over
        rmSync(`${file}.guard`);
        await Promise.all(calls);
        expect(order.slice(2)).toEqual(['second', 'last']);
      } finally {
        rmSync(`${file}.guard`, { force: true });
        await Promise.allSettled(calls);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('the last in the queue gives up: a call coming after it still waits for the one in front', async () => {
      const { dir, file, order, run } = setup();
      const calls: Promise<unknown>[] = [];

      try {
        calls.push(run('front', 60_000), run('tail', 60_000, 5));
        await calls[1];
        calls.push(run('late', 1_000));
        await pause();
        expect(order).toEqual(['tail: busy']); // `late` has not taken the old guard over past `front`
        rmSync(`${file}.guard`);
        await Promise.all(calls);
        expect(order.slice(1)).toEqual(['front', 'late']);
      } finally {
        rmSync(`${file}.guard`, { force: true });
        await Promise.allSettled(calls);
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('leaves no guard behind when writing its token fails, and never runs the work', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'marmeon-guard-'));
    const probe = await open(join(dir, 'probe'), 'w');
    const writeFile = vi
      .spyOn(Object.getPrototypeOf(probe), 'writeFile')
      .mockRejectedValueOnce(Object.assign(new Error('no space'), { code: 'ENOSPC' }));

    await probe.close();
    try {
      const file = join(dir, 'entry');
      const work = vi.fn(async () => 1);

      await expect(withFileGuard(file, work)).rejects.toMatchObject({ code: 'ENOSPC' });
      expect(work).not.toHaveBeenCalled();
      expect(existsSync(`${file}.guard`)).toBe(false);
    } finally {
      writeFile.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
