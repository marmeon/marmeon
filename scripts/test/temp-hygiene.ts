/**
 * Vitest global setup of the repository (`vitest.config.ts`): every run gets a temporary directory of its own — `TMPDIR` points
 * into it for the workers and every process a test starts — and at the end the run fails when a test left a `marmeon-*` entry in
 * it, with the list. Then the directory goes, whatever it holds. (Per run, not a count of `os.tmpdir()` before and after: other
 * processes write there at the same time.)
 *
 * A run killed before its teardown leaves `marmeon-run-<pid>-…`: the next run removes it once the system reports that process
 * gone (`ESRCH`); a name whose pid is not canonical or not valid stays.
 *
 * Kept until the end on purpose: only the bundle measurements' workspace (`marmeon-bundle-<checkout>`,
 * `packages/react/src/__fixtures__/bundle.ts`). The worker databases of `createTestApp` live in the app's `storage/`: a
 * `marmeon-test-*.sqlite` file here is a leftover. CONTRIBUTING.md, "The test suites against real services".
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A second directory per run inside the checkout (`<repo>/.tmp/marmeon-run-<pid>-…`, ignored by git), for the roots of tests whose
 * modules come from the repository: their real path has to lie in the repository's workspace (`workspaceTempDir` in `temp-dir.js`).
 * `MARMEON_WORKSPACE_TMPDIR` names it. It is checked and removed like the run's directory in `os.tmpdir()`.
 */
const WORKSPACE_TMP = join(import.meta.dirname, '..', '..', '.tmp');

/** What a run keeps until its end on purpose (see above). */
export const RUN_SCOPED = [/^marmeon-bundle-[0-9a-f]{12}$/];

/** The `marmeon-*` entries a run left in its directory, without the run-scoped ones. */
export function leftovers(entries: readonly string[]): string[] {
  return entries.filter((name) => name.startsWith('marmeon-') && !RUN_SCOPED.some((pattern) => pattern.test(name))).sort();
}

/**
 * Only the operating system's "no such process" (`ESRCH`) says a process is gone; a pid it cannot be asked about, or any other
 * error, counts as alive.
 */
function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1 || pid > 2 ** 31 - 1) return true;

  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== 'ESRCH';
  }
}

/**
 * The directories of runs that never reached their teardown (killed, crashed): named after their process, removed once the system
 * reports that process gone (`ESRCH`). A directory whose process still runs — another `pnpm test` right now — is left alone. So is
 * one whose name carries a pid that is not canonical (leading zero, more than ten digits), and, with the default check, one whose
 * pid the system cannot vouch for (beyond 2^31 − 1, the largest value `process.kill` accepts, or any answer but `ESRCH`).
 */
export function abandonedRuns(entries: readonly string[], isAlive = alive): string[] {
  return entries.filter((name) => {
    const pid = /^marmeon-run-([1-9]\d{0,9})-/.exec(name)?.[1];

    return pid !== undefined && !isAlive(Number(pid));
  });
}

/** Removes `run`; what it held that is not run-scoped is what a test left behind. */
function sweep(run: string): string[] {
  try {
    return leftovers(readdirSync(run));
  } finally {
    rmSync(run, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function setup(): () => void {
  return start(tmpdir(), WORKSPACE_TMP);
}

/** `setup` with the two directories the run's own go into (the tests of this file pass their own). */
export function start(base: string, workspaceBase: string): () => void {
  const before = process.env.TMPDIR;
  const beforeWorkspace = process.env.MARMEON_WORKSPACE_TMPDIR;

  for (const name of abandonedRuns(readdirSync(base))) rmSync(join(base, name), { recursive: true, force: true, maxRetries: 3 });
  if (existsSync(workspaceBase)) {
    for (const name of abandonedRuns(readdirSync(workspaceBase)))
      rmSync(join(workspaceBase, name), { recursive: true, force: true, maxRetries: 3 });
  }

  const run = mkdtempSync(join(base, `marmeon-run-${process.pid}-`));

  mkdirSync(workspaceBase, { recursive: true });
  const workspaceRun = mkdtempSync(join(workspaceBase, `marmeon-run-${process.pid}-`));

  process.env.TMPDIR = run;
  process.env.MARMEON_WORKSPACE_TMPDIR = workspaceRun;

  return () => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    if (beforeWorkspace === undefined) delete process.env.MARMEON_WORKSPACE_TMPDIR;
    else process.env.MARMEON_WORKSPACE_TMPDIR = beforeWorkspace;
    const left: string[] = [];

    try {
      left.push(...sweep(run));
    } finally {
      // The second sweep runs when the first throws. `workspaceBase` itself stays (another run may keep a directory in it); it is empty or ignored by git.
      left.push(...sweep(workspaceRun).map((name) => `.tmp/${name}`));
    }

    if (left.length > 0) {
      throw new Error(
        `The tests left ${left.length} temporary entr${left.length === 1 ? 'y' : 'ies'} behind (removed now, with the run's directory) — ` +
          'a test that makes one removes it (tempDir() or workspaceTempDir() from scripts/test/temp-dir.js, or rmSync in afterAll/finally):\n  ' +
          left.join('\n  '),
      );
    }
  };
}
