import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { abandonedRuns, leftovers, start } from './temp-hygiene.ts';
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
