import { spawn } from 'node:child_process';
import {
  existsSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { withFileGuard, type FileGuardHold } from './file-guard.ts';

/** Operation → error code its next call throws (once): the file system refuses. */
const failing = vi.hoisted(() => new Map<string, string>());
/** Operation → what runs before its next calls (until the test removes it): another process acts between two steps. */
const before = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const wrapped = <Args extends unknown[], Result>(name: string, call: (...args: Args) => Promise<Result>) =>
    (async (...args: Args) => {
      await before.get(name)?.(...args);
      const code = failing.get(name);

      if (code) {
        failing.delete(name);
        throw Object.assign(new Error(`${code}: injected, ${name}`), { code });
      }

      return call(...args);
    }) as typeof call;

  return {
    ...fs,
    mkdir: wrapped('mkdir', fs.mkdir as never),
    rename: wrapped('rename', fs.rename),
    rm: wrapped('rm', fs.rm),
    lstat: wrapped('lstat', fs.lstat),
    utimes: wrapped('utimes', fs.utimes),
    unlink: wrapped('unlink', fs.unlink),
    link: wrapped('link', fs.link),
  } as typeof fs;
});

afterEach(() => {
  failing.clear();
  before.clear();
});

const PAST = () => new Date(Date.now() - 60_000);
/** The holder of `guard` looks as if it stood still for a minute: the guard and the folder inside it are old. */
const age = (guard: string) => {
  utimesSync(guard, PAST(), PAST());
  if (statSync(guard).isDirectory()) for (const name of readdirSync(guard)) utimesSync(join(guard, name), PAST(), PAST());
};
const WORKER = fileURLToPath(new URL('./__fixtures__/guard-worker.ts', import.meta.url));
const PACKAGE = fileURLToPath(new URL('..', import.meta.url));

/** Eight processes, `rounds` rounds of one guarded section each; `plant` leaves a guard behind before a round. */
async function race(rounds: number, staleMs: number, plant?: (file: string, round: number) => void) {
  const dir = tempDir('marmeon-guard-');

  try {
    const file = join(dir, 'session');
    const log = join(dir, 'log');

    writeFileSync(log, '');
    const workers = await Promise.all(
      Array.from({ length: 8 }, async () => {
        const child = spawn(process.execPath, ['--conditions=@marmeon/source', WORKER, file, log, String(staleMs)], {
          cwd: PACKAGE,
          stdio: ['pipe', 'pipe', 'inherit'],
        });
        const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();

        expect((await lines.next()).value).toBe('ready');

        return { child, next: () => lines.next() };
      }),
    );

    for (let round = 0; round < rounds; round++) {
      plant?.(file, round);
      const at = Date.now() + 40;

      for (const { child } of workers) child.stdin!.write(`go ${at}\n`);
      expect((await Promise.all(workers.map(({ next }) => next()))).map((line) => line.value)).toEqual(Array(8).fill('done'));
    }

    for (const { child } of workers) child.stdin!.end();
    // Every section changed the file once, none on a stale read.
    expect(readFileSync(file, 'utf8')).toBe(String(rounds * 8));
    // Entries and exits strictly alternate, each exit the last entry's process: nobody was inside at the same time.
    const entries = readFileSync(log, 'utf8').trim().split('\n');

    expect(entries).toHaveLength(rounds * 8 * 2);
    const overlaps = entries.filter((line, at) =>
      at % 2 === 0 ? !line.startsWith('+') : line !== `-${entries[at - 1]!.slice(1)}`,
    );

    expect(overlaps).toEqual([]);
    expect(readdirSync(dir).toSorted()).toEqual(['log', 'session']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('withFileGuard — one writer per file, across processes', () => {
  it('eight processes meet no guard, round after round: one at a time, never two inside at once', { timeout: 60_000 }, () =>
    race(10, 20_000),
  );

  it(
    'eight processes meet a stale guard, round after round (a file of an earlier version, a folder of this one): one at a time takes it over',
    { timeout: 60_000 },
    () =>
      race(20, 20_000, (file, round) => {
        // A guard a crashed process left behind: 60 s old, and stale for good against the 20 s `staleMs` of the workers.
        if (round % 2 === 0) writeFileSync(`${file}.guard`, '');
        else mkdirSync(join(`${file}.guard`, 'dead-holder'), { recursive: true });
        age(`${file}.guard`);
      }),
  );

  it('releases only its own folder: the old holder lets go after a takeover and the new one keeps the guard', async () => {
    const dir = tempDir('marmeon-guard-');
    const entered = Promise.withResolvers<void>();
    const taken = Promise.withResolvers<void>();
    const oldDone = Promise.withResolvers<void>();
    const newDone = Promise.withResolvers<void>();

    try {
      const file = join(dir, 'entry');
      const old = withFileGuard(file, async () => {
        entered.resolve();
        await oldDone.promise;
      });

      await entered.promise;
      age(`${file}.guard`);
      const fresh = withFileGuard(file, async () => {
        taken.resolve();
        await newDone.promise;
      });

      await taken.promise;
      const token = readdirSync(`${file}.guard`);

      oldDone.resolve();
      await old;
      expect(readdirSync(`${file}.guard`)).toEqual(token);
      newDone.resolve();
      await fresh;
    } finally {
      oldDone.resolve();
      newDone.resolve();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says when the file stays busy', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');

      writeFileSync(`${file}.guard`, 'another process');
      await expect(
        withFileGuard(file, async () => 1, { staleMs: 60_000, timeoutMs: 50, busy: (seconds) => `busy for ${seconds} s` }),
      ).rejects.toThrow('busy for 0.05 s');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets the calls of one process in as they came: a queue, not a race for the guard', async () => {
    const dir = tempDir('marmeon-guard-');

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
    const dir = tempDir('marmeon-guard-');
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
    const dir = tempDir('marmeon-guard-');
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
    const dir = tempDir('marmeon-guard-');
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
    const dir = tempDir('marmeon-guard-');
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
      const dir = tempDir('marmeon-guard-');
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

  it.each(['mkdir', 'rename'])(
    'leaves no guard and no half-built folder behind when %s fails, and never runs the work',
    async (name) => {
      const dir = tempDir('marmeon-guard-');

      try {
        const file = join(dir, 'entry');
        const work = vi.fn(async () => 1);

        failing.set(name, 'ENOSPC');
        await expect(withFileGuard(file, work)).rejects.toMatchObject({ code: 'ENOSPC' });
        expect(work).not.toHaveBeenCalled();
        expect(readdirSync(dir)).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  describe('a holder whose guard was taken over cannot change the file', () => {
    /**
     * `first` holds the guard and stands still after its read; `second` then takes the guard over (it looks a minute old) and
     * runs. Returns what each ran and saw.
     */
    async function standStill(
      dir: string,
      first: (hold: FileGuardHold, seen: string, run: number) => Promise<unknown>,
      second: (hold: FileGuardHold) => Promise<unknown>,
    ) {
      const file = join(dir, 'entry');
      const read = () => (existsSync(file) ? readFileSync(file, 'utf8') : '');
      const arrived = Promise.withResolvers<void>();
      const go = Promise.withResolvers<void>();
      const seen: string[] = [];
      const slow = withFileGuard(file, async (hold) => {
        const text = read();

        seen.push(text);
        if (seen.length === 1) {
          arrived.resolve();
          await go.promise;
        }

        return first(hold, text, seen.length);
      });

      await arrived.promise;
      age(`${file}.guard`);
      await withFileGuard(file, second);
      go.resolve();
      const result = await slow;

      return { file, seen, result };
    }

    it('runs its work again on the state the taker left, and loses no update', async () => {
      const dir = tempDir('marmeon-guard-');

      try {
        const { file, seen } = await standStill(
          dir,
          (hold, text) => hold.replace(`${text}A`),
          (hold) => hold.replace('B'),
        );

        expect(seen).toEqual(['', 'B']);
        expect(readFileSync(file, 'utf8')).toBe('BA');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('create(): is refused after a takeover, and says false when the taker made the file', async () => {
      const dir = tempDir('marmeon-guard-');

      try {
        const { file, seen, result } = await standStill(
          dir,
          (hold) => hold.create('A'),
          (hold) => hold.replace('B'),
        );

        expect(seen).toEqual(['', 'B']);
        expect(result).toBe(false);
        expect(readFileSync(file, 'utf8')).toBe('B');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('remove(): is refused after a takeover too, and removes what the taker left', async () => {
      const dir = tempDir('marmeon-guard-');

      try {
        const { file, seen, result } = await standStill(
          dir,
          (hold) => hold.remove(),
          (hold) => hold.replace('B'),
        );

        expect(seen).toEqual(['', 'B']);
        expect(result).toBe(true);
        expect(existsSync(file)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('gives up with the busy error when it loses again and again', async () => {
      const dir = tempDir('marmeon-guard-');

      try {
        const file = join(dir, 'entry');
        let runs = 0;

        await expect(
          withFileGuard(
            file,
            async (hold) => {
              runs++;
              // Another holder takes the guard over before every change.
              age(`${file}.guard`);
              await withFileGuard(file, async () => undefined);
              await hold.replace('never');
            },
            { timeoutMs: 100, busy: (seconds) => `busy for ${seconds} s` },
          ),
        ).rejects.toThrow('busy for 0.1 s');
        expect(runs).toBeGreaterThan(1);
        expect(existsSync(file)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('what a holder changes', () => {
    it('create() says false while the file exists, and remove() says false while it does not', async () => {
      const dir = tempDir('marmeon-guard-');

      try {
        const file = join(dir, 'entry');

        expect(await withFileGuard(file, (hold) => hold.remove())).toBe(false);
        expect(await withFileGuard(file, (hold) => hold.create('one'))).toBe(true);
        expect(await withFileGuard(file, (hold) => hold.create('two'))).toBe(false);
        expect(readFileSync(file, 'utf8')).toBe('one');
        expect(await withFileGuard(file, (hold) => hold.remove())).toBe(true);
        expect(existsSync(file)).toBe(false);
        expect(readdirSync(dir)).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('replace() sets the modification time it is given', async () => {
      const dir = tempDir('marmeon-guard-');

      try {
        const file = join(dir, 'entry');
        const mtime = new Date('2020-01-02T03:04:05Z');

        await withFileGuard(file, (hold) => hold.replace('x', { mtime }));
        expect(statSync(file).mtimeMs).toBe(mtime.getTime());
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('changes the file once per section', async () => {
      const dir = tempDir('marmeon-guard-');

      try {
        const file = join(dir, 'entry');

        await expect(
          withFileGuard(file, async (hold) => {
            await hold.replace('a');
            await hold.replace('b');
          }),
        ).rejects.toThrow('changes its file once');
        expect(readFileSync(file, 'utf8')).toBe('a');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('a guard that is not a held folder of this version', () => {
    it('takes over a stale guard file of an earlier version, and waits for a fresh one', async () => {
      const dir = tempDir('marmeon-guard-');

      try {
        const file = join(dir, 'entry');

        writeFileSync(`${file}.guard`, 'an earlier version');
        await expect(withFileGuard(file, async () => 1, { timeoutMs: 30, busy: () => 'busy' })).rejects.toThrow('busy');
        age(`${file}.guard`);
        expect(await withFileGuard(file, async () => 'in')).toBe('in');
        expect(readdirSync(dir)).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('is not blocked by an empty guard folder', async () => {
      const dir = tempDir('marmeon-guard-');

      try {
        const file = join(dir, 'entry');

        mkdirSync(`${file}.guard`);
        expect(await withFileGuard(file, async () => 'in', { timeoutMs: 1_000 })).toBe('in');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe('taking a guard over', () => {
  /** A holder that stands still in its section until `release()`; resolves `entered` once inside. */
  const stuck = (file: string) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const done = withFileGuard(file, async (hold) => {
      entered.resolve();
      await release.promise;
      await hold.replace('stuck');
    });

    return { entered: entered.promise, release: release.resolve, done };
  };

  it('deletes only the holder it saw: a fresh holder that arrives meanwhile keeps its guard until the waiter has acted', async () => {
    const dir = tempDir('marmeon-guard-');
    const old = stuck(join(dir, 'entry'));
    const freshRelease = Promise.withResolvers<void>();
    const calls: Promise<unknown>[] = [old.done];

    try {
      const file = join(dir, 'entry');
      const guard = `${file}.guard`;

      await old.entered;
      age(guard);
      const [token] = readdirSync(guard);
      const hooked = Promise.withResolvers<void>();
      const acted = Promise.withResolvers<string[]>();
      let ran = 0;

      // The waiter has judged the holder stale and is about to delete its folder: that holder is gone and a fresh one, a real
      // call (another queue: the path is spelled differently), comes in.
      before.set('rm', async (path) => {
        if (path !== join(guard, token!)) return;
        before.delete('rm');
        rmSync(path, { recursive: true });
        const entered = Promise.withResolvers<void>();

        calls.push(
          withFileGuard(`${dir}/./entry`, async (hold) => {
            ran++;
            entered.resolve();
            await freshRelease.promise;
            await hold.replace('fresh');
          }),
        );
        await entered.promise;
        hooked.resolve();
        // What the guard holds when the waiter acts next.
        before.set('rename', () => {
          before.delete('rename');
          acted.resolve(readdirSync(guard));
        });
      });
      const waiter = withFileGuard(file, async (hold) => hold.replace(`${readFileSync(file, 'utf8')}+waiter`));

      calls.push(waiter);
      expect(await Promise.race([hooked.promise.then(() => 'hooked'), sleep(3_000).then(() => 'never')])).toBe('hooked');
      const [fresh] = readdirSync(guard);
      const held = await Promise.race([acted.promise, sleep(3_000).then(() => 'never')]);

      expect(held).toEqual([fresh]);
      freshRelease.resolve();
      await waiter;
      expect(ran).toBe(1);
      expect(readFileSync(file, 'utf8')).toBe('fresh+waiter');
    } finally {
      before.clear();
      freshRelease.resolve();
      old.release();
      await Promise.allSettled(calls);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('takes an old guard file over by unlinking it, and leaves a fresh guard folder that took its place', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');
      const guard = `${file}.guard`;

      writeFileSync(guard, 'an earlier version');
      age(guard);
      before.set('unlink', () => {
        before.delete('unlink');
        rmSync(guard);
        mkdirSync(join(guard, 'fresh-holder'), { recursive: true });
      });
      await expect(withFileGuard(file, async () => 1, { timeoutMs: 60, busy: () => 'busy' })).rejects.toThrow('busy');
      expect(readdirSync(guard)).toEqual(['fresh-holder']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not judge what it does not know: a guard with two folders or a file in it counts as held', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');
      const guard = `${file}.guard`;

      mkdirSync(join(guard, 'one'), { recursive: true });
      mkdirSync(join(guard, 'two'));
      age(guard);
      await expect(withFileGuard(file, async () => 1, { timeoutMs: 40, busy: () => 'busy' })).rejects.toThrow('busy');
      rmSync(guard, { recursive: true });
      mkdirSync(guard);
      writeFileSync(join(guard, 'not-a-folder'), '');
      age(guard);
      await expect(withFileGuard(file, async () => 1, { timeoutMs: 40, busy: () => 'busy' })).rejects.toThrow('busy');
      expect(readdirSync(guard)).toEqual(['not-a-folder']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives the guard a fresh age when it arrives after a long wait: nobody takes it over at once', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');
      const guard = `${file}.guard`;

      writeFileSync(guard, 'another process');
      let attempt = 0;

      // The time of its latest try to put the folder in place (the last one is the one that works).
      before.set('rename', (from) => {
        if (String(from).endsWith('.new')) attempt = Date.now();
      });
      const waiting = withFileGuard(
        file,
        async () => [statSync(guard).mtimeMs, statSync(join(guard, readdirSync(guard)[0]!)).mtimeMs] as const,
        { staleMs: 60_000, timeoutMs: 60_000 },
      );

      // The folder was built well before this wait ends; the guard must carry the time it arrived.
      await new Promise((resolve) => setTimeout(resolve, 150));
      rmSync(guard);
      const [guardTime, holderTime] = await waiting;

      expect(guardTime).toBeGreaterThanOrEqual(attempt - 100);
      expect(holderTime).toBeGreaterThanOrEqual(attempt - 100);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds its folder again when it is swept before it is put in place, and leaves nothing', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');
      let swept = 0;

      before.set('utimes', (path) => {
        if (swept++ === 0) rmSync(String(path), { recursive: true, force: true });
      });
      expect(await withFileGuard(file, async () => 'in')).toBe('in');
      expect(swept).toBeGreaterThan(1);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the hold of a section', () => {
  it("throws, and does not rerun, when a finished section's hold is used in another section", async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      let saved!: FileGuardHold;

      await withFileGuard(join(dir, 'one'), async (hold) => void (saved = hold));
      const work = vi.fn(async () => saved.replace('late'));

      await expect(withFileGuard(join(dir, 'two'), work)).rejects.toThrow('taken over');
      expect(work).toHaveBeenCalledTimes(1);
      expect(existsSync(join(dir, 'two'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps throwing "taken over" for every call after the first, and changes nothing', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');
      const messages: string[] = [];
      let run = 0;

      await withFileGuard(file, async (hold) => {
        if (++run > 1) return;
        rmSync(`${file}.guard`, { recursive: true });
        for (const call of [() => hold.replace('a'), () => hold.create('b'), () => hold.remove()])
          await call().catch((error: Error) => messages.push(error.message));
        // A taken-over section runs again once it passes on the error of its first change.
        await hold.replace('c');
      });
      expect(run).toBe(2);
      expect(messages).toEqual(Array(3).fill('The guard was taken over.'));
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['replace', 'create'] as const)(
    "passes the error of %s() on as it is when the file's own folder is missing, not as a takeover",
    async (method) => {
      const dir = tempDir('marmeon-guard-');

      try {
        const file = join(dir, 'entry');
        const work = vi.fn(async (hold: FileGuardHold) => {
          failing.set(method === 'replace' ? 'rename' : 'link', 'ENOENT');

          return method === 'replace' ? hold.replace('x') : hold.create('x');
        });

        await expect(withFileGuard(file, work)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(work).toHaveBeenCalledTimes(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  const CHANGES = [
    ['replace', 'rename', (hold: FileGuardHold) => hold.replace('x')],
    ['create', 'link', (hold: FileGuardHold) => hold.create('x')],
    ['remove', 'rename', (hold: FileGuardHold) => hold.remove()],
  ] as const;

  it.each(CHANGES)(
    'runs its work again, without a raw error, when %s() fails with EINVAL as the takeover deletes its folder',
    async (_method, operation, change) => {
      const dir = tempDir('marmeon-guard-');

      try {
        const file = join(dir, 'entry');
        let runs = 0;

        writeFileSync(file, 'old');
        await withFileGuard(file, async (hold) => {
          if (++runs === 1) {
            before.set(operation, () => {
              before.delete(operation);
              rmSync(`${file}.guard`, { recursive: true, force: true });
            });
            failing.set(operation, 'EINVAL');
          }

          await change(hold);
        });
        expect(runs).toBe(2);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each(CHANGES)(
    'passes the error of %s() on as it is when it fails with EINVAL and the own folder is there',
    async (_method, operation, change) => {
      const dir = tempDir('marmeon-guard-');

      try {
        const file = join(dir, 'entry');
        const work = vi.fn(async (hold: FileGuardHold) => {
          failing.set(operation, 'EINVAL');

          return change(hold);
        });

        writeFileSync(file, 'old');
        await expect(withFileGuard(file, work)).rejects.toMatchObject({ code: 'EINVAL' });
        expect(work).toHaveBeenCalledTimes(1);
        expect(readFileSync(file, 'utf8')).toBe('old');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('runs its work again, without a raw error, when a process of an earlier version puts a guard file where its folder was (ENOTDIR)', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');
      const guard = `${file}.guard`;
      let runs = 0;

      await withFileGuard(file, async (hold) => {
        if (++runs === 1) {
          rmSync(guard, { recursive: true });
          writeFileSync(guard, 'earlier version');
          age(guard);
        }

        await hold.replace('x');
      });
      expect(runs).toBe(2);
      expect(readFileSync(file, 'utf8')).toBe('x');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['EACCES', 0],
    ['EIO', 0],
    ['EACCES', 1],
    ['EACCES', 2],
  ])(
    'throws, and changes nothing, when the state of its folder cannot be read after a failed change (%s, change %i)',
    async (code, index) => {
      const dir = tempDir('marmeon-guard-');

      try {
        const file = join(dir, 'entry');
        const [, operation, change] = CHANGES[index]!;
        const work = vi.fn(async (hold: FileGuardHold) => {
          before.set(operation, () => {
            before.delete(operation);
            rmSync(`${file}.guard`, { recursive: true, force: true });
            failing.set('lstat', code);
          });

          return change(hold);
        });

        writeFileSync(file, 'old');
        await expect(withFileGuard(file, work)).rejects.toThrow();
        expect(work).toHaveBeenCalledTimes(1);
        expect(readFileSync(file, 'utf8')).toBe('old');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('create(): throws, and does not say false, when the file exists and the state of its folder cannot be read', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');

      writeFileSync(file, 'old');
      await expect(
        withFileGuard(file, async (hold) => {
          failing.set('link', 'EEXIST');
          before.set('link', () => {
            before.delete('link');
            failing.set('lstat', 'EIO');
          });

          return hold.create('x');
        }),
      ).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws a mkdir ENOENT that comes twice in a row, and does not retry until the timeout', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');

      failing.set('mkdir', 'ENOENT');
      before.set('mkdir', () => {
        if (!failing.has('mkdir')) failing.set('mkdir', 'ENOENT');
      });
      await expect(withFileGuard(file, async () => 'in', { timeoutMs: 5_000 })).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gets the guard when the folder it is building is swept while it is made (mkdir ENOENT)', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');

      failing.set('mkdir', 'ENOENT');
      expect(await withFileGuard(file, async () => 'in')).toBe('in');
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets one change through when two are made at once, and refuses the other', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');
      const results = await withFileGuard(file, (hold) => Promise.allSettled([hold.replace('a'), hold.replace('b')]));

      expect(results.map((result) => result.status).toSorted()).toEqual(['fulfilled', 'rejected']);
      expect(readFileSync(file, 'utf8')).toBe('a');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a guard that cannot be taken over', () => {
  const busy = { timeoutMs: 200, busy: () => 'busy' };
  const attempts = { unlink: 0, rm: 0 };

  afterEach(() => {
    attempts.unlink = 0;
    attempts.rm = 0;
  });
  const refuse = (name: 'unlink') =>
    before.set(name, () => {
      attempts[name]++;
      throw Object.assign(new Error(`EPERM: injected, ${name}`), { code: 'EPERM' });
    });

  it('does not follow a link at the guard: the link goes, and what it points to stays', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'store', 'entry');
      const victim = join(dir, 'victim');

      mkdirSync(join(dir, 'store'));
      mkdirSync(join(victim, 'old-folder'), { recursive: true });
      writeFileSync(join(victim, 'old-folder', 'precious'), 'keep');
      utimesSync(join(victim, 'old-folder'), PAST(), PAST());
      symlinkSync(victim, `${file}.guard`);
      lutimesSync(`${file}.guard`, PAST(), PAST());
      const outcome = await withFileGuard(file, async () => 'in', { timeoutMs: 500 }).catch(() => 'rejected');

      expect(readFileSync(join(victim, 'old-folder', 'precious'), 'utf8')).toBe('keep');
      expect(outcome).toBe('in');
      expect(existsSync(`${file}.guard`)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not follow a link that takes the guard's place after its folder was read", async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'store', 'entry');
      const guard = `${file}.guard`;
      const victim = join(dir, 'victim');

      mkdirSync(join(dir, 'store'));
      mkdirSync(join(guard, 'old'), { recursive: true });
      age(guard);
      mkdirSync(join(victim, 'old'), { recursive: true });
      writeFileSync(join(victim, 'old', 'precious'), 'keep');
      utimesSync(join(victim, 'old'), PAST(), PAST());
      let seenHolder = false;

      // Between reading the guard and deleting the holder's folder, a link to another folder takes the guard's place.
      before.set('lstat', (path) => {
        if (path === join(guard, 'old')) seenHolder = true;
        else if (path === guard && seenHolder) {
          seenHolder = false;
          rmSync(guard, { recursive: true });
          symlinkSync(victim, guard);
          lutimesSync(guard, PAST(), PAST());
        }
      });
      const outcome = await withFileGuard(file, async () => 'in', { timeoutMs: 500 }).catch(() => 'rejected');

      expect(readFileSync(join(victim, 'old', 'precious'), 'utf8')).toBe('keep');
      expect(outcome).toBe('in');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says busy, and does not spin, when an old guard file cannot be removed (EPERM)', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');

      writeFileSync(`${file}.guard`, 'an earlier version');
      age(`${file}.guard`);
      refuse('unlink');
      await expect(withFileGuard(file, async () => 1, busy)).rejects.toThrow('busy');
      expect(attempts.unlink).toBeLessThan(400); // it paused between the tries
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says busy, and does not spin, for a link that cannot be unlinked either', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');

      mkdirSync(join(dir, 'empty'));
      symlinkSync(join(dir, 'empty'), `${file}.guard`);
      lutimesSync(`${file}.guard`, PAST(), PAST());
      refuse('unlink');
      await expect(withFileGuard(file, async () => 1, busy)).rejects.toThrow('busy');
      expect(attempts.unlink).toBeLessThan(400);
      expect(readdirSync(join(dir, 'empty'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('looks again after a pause when the old holder is still writing into its folder (ENOTEMPTY), and gets the guard', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');
      const guard = `${file}.guard`;

      mkdirSync(join(guard, 'dead'), { recursive: true });
      age(guard);
      before.set('rm', (path) => {
        if (path !== join(guard, 'dead')) return;
        before.delete('rm');
        throw Object.assign(new Error('ENOTEMPTY: injected, rm'), { code: 'ENOTEMPTY' });
      });
      expect(await withFileGuard(file, async () => 'in', { timeoutMs: 5_000 })).toBe('in');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says busy, and does not spin, when the folder of an old holder cannot be emptied (ENOTEMPTY)', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');
      const guard = `${file}.guard`;

      mkdirSync(join(guard, 'dead'), { recursive: true });
      age(guard);
      before.set('rm', (path) => {
        if (path !== join(guard, 'dead')) return;
        attempts.rm++;
        throw Object.assign(new Error('ENOTEMPTY: injected, rm'), { code: 'ENOTEMPTY' });
      });
      await expect(withFileGuard(file, async () => 1, busy)).rejects.toThrow('busy');
      expect(attempts.rm).toBeLessThan(400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a fresh holder alone when only the guard is old: the age of the holder decides', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');
      const guard = `${file}.guard`;

      mkdirSync(join(guard, 't'), { recursive: true });
      utimesSync(guard, PAST(), PAST());
      await expect(withFileGuard(file, async () => 1, { timeoutMs: 40, busy: () => 'busy' })).rejects.toThrow('busy');
      expect(existsSync(join(guard, 't'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs its work again, without a raw error, when its temporary file is gone while its folder is half deleted', async () => {
    const dir = tempDir('marmeon-guard-');

    try {
      const file = join(dir, 'entry');
      let runs = 0;

      before.set('rename', (from) => {
        if (!String(from).startsWith(`${file}.guard/`)) return;
        before.delete('rename');
        rmSync(String(from));
      });
      await withFileGuard(file, async (hold) => {
        runs++;
        await hold.replace('x');
      });
      expect(runs).toBe(2);
      expect(readFileSync(file, 'utf8')).toBe('x');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
