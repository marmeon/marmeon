import { existsSync, rmSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { tempDir, workspaceTempDir } from './temp-dir.js';

const fake = vi.hoisted(() => ({ skip: 0, finished: undefined as (() => void)[] | undefined }));

vi.mock('vitest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vitest')>();

  return {
    ...actual,
    onTestFinished: (callback: () => void) => {
      if (fake.finished) fake.finished.push(callback);
      else actual.onTestFinished(callback);
    },
  };
});

// Stands in for the silent Linux behaviour: `rmSync` returns without an error and leaves the directory.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();

  return {
    ...actual,
    rmSync: ((...args: Parameters<typeof actual.rmSync>) => {
      if (fake.skip > 0) {
        fake.skip--;

        return;
      }

      return actual.rmSync(...args);
    }) as typeof actual.rmSync,
  };
});

describe('tempDir', () => {
  it('removes its directory when rmSync initially leaves it behind', ({ onTestFinished }) => {
    // Completion hooks run in reverse registration order, so this observes the helper's cleanup.
    onTestFinished(() => {
      try {
        expect(fake.skip).toBe(0);
        expect(existsSync(made)).toBe(false);
      } finally {
        fake.skip = 0;
        rmSync(made, { recursive: true, force: true });
      }
    });
    const made = tempDir('marmeon-temp-dir-');

    expect(existsSync(made)).toBe(true);
    fake.skip = 2;
  });

  it('reports the directory that is still there after every attempt', () => {
    const finished: (() => void)[] = [];

    fake.finished = finished;
    let stuck: string | undefined;

    try {
      stuck = tempDir('marmeon-temp-dir-');
      expect(existsSync(stuck)).toBe(true);
      expect(finished).toHaveLength(1);
      fake.skip = 3;
      expect(finished[0]).toThrow(`tempDir: could not remove ${stuck}`);
      expect(fake.skip).toBe(0);
      expect(existsSync(stuck)).toBe(true);
    } finally {
      fake.finished = undefined;
      fake.skip = 0;
      if (stuck) rmSync(stuck, { recursive: true, force: true });
    }
  });
});

describe('workspaceTempDir', () => {
  it('makes a directory below MARMEON_WORKSPACE_TMPDIR, inside the checkout', () => {
    const dir = workspaceTempDir('marmeon-workspace-temp-');

    expect(dir.startsWith(`${process.env.MARMEON_WORKSPACE_TMPDIR}/`)).toBe(true);
    expect(existsSync(dir)).toBe(true);
  });

  it('refuses a prefix that the hygiene check would not see', () => {
    // @ts-expect-error the prefix starts with marmeon-
    expect(() => workspaceTempDir('other-')).toThrow(/marmeon-/);
  });

  it('throws without the variable', () => {
    const before = process.env.MARMEON_WORKSPACE_TMPDIR;

    delete process.env.MARMEON_WORKSPACE_TMPDIR;
    try {
      expect(() => workspaceTempDir('marmeon-workspace-temp-')).toThrow(/MARMEON_WORKSPACE_TMPDIR/);
    } finally {
      process.env.MARMEON_WORKSPACE_TMPDIR = before;
    }
  });
});
