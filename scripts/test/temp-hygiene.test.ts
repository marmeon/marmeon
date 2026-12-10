import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { abandonedRuns, leftovers, mayRemove, start } from './temp-hygiene.ts';
import { tempDir } from './temp-dir.js';

describe("the test run's temporary directory", () => {
  it('names every marmeon-* entry a test left — but not the run-scoped bundle workspace', () => {
    const entries = [
      'marmeon-env-x9laHo',
      'marmeon-schedule-GdChsL',
      'marmeon-bundle-7f694eea9c2f',
      'marmeon-test-6ns6v3-1.sqlite.backup',
      'vite-cache',
    ];

    expect(leftovers(entries)).toEqual(['marmeon-env-x9laHo', 'marmeon-schedule-GdChsL', 'marmeon-test-6ns6v3-1.sqlite.backup']);
  });

  it('names a worker database in the run’s directory: it belongs in the app’s storage/framework/testing', () => {
    expect(leftovers(['marmeon-test-x-1.sqlite', 'marmeon-test-x-1.sqlite-wal'])).toEqual([
      'marmeon-test-x-1.sqlite',
      'marmeon-test-x-1.sqlite-wal',
    ]);
  });

  it('runs this test in a directory of its own (TMPDIR), named after the run’s process, inside which every entry is the run’s', async () => {
    const { tmpdir } = await import('node:os');

    expect(tmpdir()).toMatch(/marmeon-run-\d+-[^/]+\/?$/);
  });

  it('removes the directory of a run that was killed before its teardown — once its process is gone, never a running one', () => {
    const running = new Set([101]);
    const entries = ['marmeon-run-101-AbCdEf', 'marmeon-run-202-GhIjKl', 'marmeon-run-XyZ', 'marmeon-bench', 'marmeon-env-202-x'];

    expect(abandonedRuns(entries, (pid) => running.has(pid))).toEqual(['marmeon-run-202-GhIjKl']);
  });

  it('gives the run a second directory in the checkout (.tmp), named after the process, for the roots that need the workspace', () => {
    expect(process.env.MARMEON_WORKSPACE_TMPDIR).toMatch(/\/\.tmp\/marmeon-run-\d+-[^/]+$/);
    expect(abandonedRuns(['marmeon-run-303-x'], () => false)).toEqual(['marmeon-run-303-x']);
  });

  it('reports what a test left in the workspace directory as .tmp/<name>, and removes it', () => {
    const base = tempDir('marmeon-hygiene-');
    const workspaceBase = join(base, '.tmp');
    const outer = { tmp: process.env.TMPDIR, workspace: process.env.MARMEON_WORKSPACE_TMPDIR };
    const teardown = start(base, workspaceBase);
    const run = process.env.MARMEON_WORKSPACE_TMPDIR!;

    try {
      expect(run.startsWith(`${workspaceBase}/`)).toBe(true);
      writeFileSync(join(run, 'marmeon-x'), '');
      expect(() => teardown()).toThrow(/\.tmp\/marmeon-x/);
      expect(existsSync(run)).toBe(false);
      expect(readdirSync(workspaceBase)).toEqual([]);
    } finally {
      if (outer.tmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = outer.tmp;
      process.env.MARMEON_WORKSPACE_TMPDIR = outer.workspace;
    }
  });

  describe('an abandoned entry that is not ours to remove', () => {
    /** Runs `start` over `base` and its teardown (which must not throw), restores the outer environment, and returns what `start` warned. */
    function startIn(base: string, workspaceBase: string): string[] {
      const outer = { tmp: process.env.TMPDIR, workspace: process.env.MARMEON_WORKSPACE_TMPDIR };
      const warnings: string[] = [];
      const teardown = start(base, workspaceBase, (line) => warnings.push(line));

      try {
        expect(() => teardown()).not.toThrow();
      } finally {
        if (outer.tmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = outer.tmp;
        process.env.MARMEON_WORKSPACE_TMPDIR = outer.workspace;
      }

      return warnings;
    }

    const gonePid = () => spawnSync(process.execPath, ['-e', '']).pid;

    it('leaves a link named like an abandoned run, and what it points to', () => {
      const base = tempDir('marmeon-hygiene-');
      const target = tempDir('marmeon-hygiene-target-');
      const link = join(base, `marmeon-run-${gonePid()}-x`);

      writeFileSync(join(target, 'keep'), '');
      symlinkSync(target, link);
      expect(startIn(base, join(base, '.tmp'))).toEqual([]);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(existsSync(join(target, 'keep'))).toBe(true);
    });

    it('leaves a file named like an abandoned run', () => {
      const base = tempDir('marmeon-hygiene-');
      const file = join(base, `marmeon-run-${gonePid()}-x`);

      writeFileSync(file, '');
      expect(startIn(base, join(base, '.tmp'))).toEqual([]);
      expect(existsSync(file)).toBe(true);
    });

    it('decides: a foreign owner says no, an own directory yes, a link no, a missing uid checks the kind only', () => {
      const dir = { isDirectory: () => true, uid: 1000 };
      const link = { isDirectory: () => false, uid: 1000 };

      expect(mayRemove(dir, 1001)).toBe(false);
      expect(mayRemove(dir, 1000)).toBe(true);
      expect(mayRemove(link, 1000)).toBe(false);
      expect(mayRemove(dir, undefined)).toBe(true);
      expect(mayRemove(link, undefined)).toBe(false);
    });

    it.skipIf(typeof process.getuid !== 'function')(
      'leaves an own-looking directory whose owner is someone else, without a warning',
      () => {
        const base = tempDir('marmeon-hygiene-');
        const dir = join(base, `marmeon-run-${gonePid()}-x`);

        mkdirSync(dir);
        const spy = vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1);
        let warnings: string[];

        try {
          warnings = startIn(base, join(base, '.tmp'));
        } finally {
          spy.mockRestore();
        }

        expect(warnings).toEqual([]);
        expect(existsSync(dir)).toBe(true);
      },
    );

    it('removes an own abandoned directory in the workspace base, and leaves a link of that pattern there', () => {
      const base = tempDir('marmeon-hygiene-');
      const workspaceBase = join(base, '.tmp');
      const target = tempDir('marmeon-hygiene-target-');
      const pid = gonePid();

      mkdirSync(join(workspaceBase, `marmeon-run-${pid}-a`), { recursive: true });
      symlinkSync(target, join(workspaceBase, `marmeon-run-${pid}-b`));
      expect(startIn(base, workspaceBase)).toEqual([]);
      expect(existsSync(join(workspaceBase, `marmeon-run-${pid}-a`))).toBe(false);
      expect(lstatSync(join(workspaceBase, `marmeon-run-${pid}-b`)).isSymbolicLink()).toBe(true);
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'warns with the path, and does not throw, when an own abandoned directory cannot be removed',
      () => {
        const base = tempDir('marmeon-hygiene-');
        const stuck = join(base, `marmeon-run-${gonePid()}-x`);

        const inner = join(stuck, 'inner');

        mkdirSync(inner, { recursive: true });
        writeFileSync(join(inner, 'file'), '');
        chmodSync(inner, 0o500);

        try {
          const warnings = startIn(base, join(base, '.tmp'));

          // The code is the platform's (EACCES, ENOTEMPTY …); the rest of the line is fixed.
          const prefix = `temp-hygiene: could not remove ${stuck}: `;

          expect(warnings).toHaveLength(1);
          expect(warnings[0]?.startsWith(prefix)).toBe(true);
          expect(warnings[0]?.slice(prefix.length)).toMatch(/^E[A-Z]+$/);
        } finally {
          chmodSync(inner, 0o700);
        }

        expect(existsSync(stuck)).toBe(true);
      },
    );
  });

  describe('a pid the system cannot vouch for', () => {
    /** Runs `fn` with `process.kill` replaced by a function that throws `thrown`. */
    function withKillThrowing<T>(thrown: unknown, fn: () => T): T {
      const spy = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw thrown;
      });

      try {
        return fn();
      } finally {
        spy.mockRestore();
      }
    }

    const errno = (code: string) => Object.assign(new Error(code), { code });

    it('keeps a directory whose pid is beyond 2^31 - 1, even when the system reports no such process', () => {
      expect(withKillThrowing(errno('ESRCH'), () => abandonedRuns(['marmeon-run-2147483648-x']))).toEqual([]);
    });

    it('keeps a directory whose pid is longer than ten digits, whatever the check says', () => {
      expect(abandonedRuns(['marmeon-run-12345678901-x'], () => false)).toEqual([]);
    });

    it('keeps a directory whose pid is beyond what process.kill accepts, with process.kill not mocked', () => {
      expect(abandonedRuns(['marmeon-run-2147483648-x', 'marmeon-run-12345678901-x'])).toEqual([]);
    });

    it.each([
      ['EINVAL', errno('EINVAL')],
      ['EPERM', errno('EPERM')],
      ['an error without a code', new Error('no code')],
      ['a thrown undefined', undefined],
    ])('keeps the directory when asking for the process fails with %s', (_name, thrown) => {
      expect(withKillThrowing(thrown, () => abandonedRuns(['marmeon-run-424242-x']))).toEqual([]);
    });

    it('names the directory only when the system says there is no such process (ESRCH)', () => {
      expect(withKillThrowing(errno('ESRCH'), () => abandonedRuns(['marmeon-run-424242-x']))).toEqual(['marmeon-run-424242-x']);
    });

    it('keeps a directory whose pid is not in canonical form, even when no such process exists', () => {
      const entries = ['marmeon-run-0424242-x', 'marmeon-run-00-x', 'marmeon-run-0-x'];

      expect(withKillThrowing(errno('ESRCH'), () => abandonedRuns(entries))).toEqual([]);
    });

    it('start removes the directory of a process that is gone, with the real process.kill, and keeps one of a running process', () => {
      const base = tempDir('marmeon-hygiene-');
      const workspaceBase = join(base, '.tmp');
      const outer = { tmp: process.env.TMPDIR, workspace: process.env.MARMEON_WORKSPACE_TMPDIR };
      const child = spawnSync(process.execPath, ['-e', '']);
      const gone = `marmeon-run-${child.pid}-x`;
      const running = `marmeon-run-${process.pid}-x`;

      mkdirSync(join(base, gone));
      mkdirSync(join(base, running));
      const teardown = start(base, workspaceBase);

      try {
        expect(existsSync(join(base, gone))).toBe(false);
        expect(existsSync(join(base, running))).toBe(true);
        expect(() => teardown()).not.toThrow();
      } finally {
        if (outer.tmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = outer.tmp;
        process.env.MARMEON_WORKSPACE_TMPDIR = outer.workspace;
      }
    });

    it('start leaves a directory with an invalid pid in the base and in the workspace base alone', () => {
      const base = tempDir('marmeon-hygiene-');
      const workspaceBase = join(base, '.tmp');
      const outer = { tmp: process.env.TMPDIR, workspace: process.env.MARMEON_WORKSPACE_TMPDIR };

      mkdirSync(join(base, 'marmeon-run-2147483648-x'));
      mkdirSync(join(workspaceBase, 'marmeon-run-2147483648-x'), { recursive: true });
      const teardown = start(base, workspaceBase);

      try {
        expect(existsSync(join(base, 'marmeon-run-2147483648-x'))).toBe(true);
        expect(existsSync(join(workspaceBase, 'marmeon-run-2147483648-x'))).toBe(true);
        expect(() => teardown()).not.toThrow();
      } finally {
        if (outer.tmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = outer.tmp;
        process.env.MARMEON_WORKSPACE_TMPDIR = outer.workspace;
      }
    });
  });
});
