import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync, type Stats } from 'node:fs';
import { join, parse } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { distrust, findLockfile, trustedTop, trustedWay } from './trusted-folders.ts';

// `stat` and `lstat` report another user for the folders in `owners` and throws the value in `failures`; everything else is the real file system.
const owners = vi.hoisted(() => new Map<string, number>());
const failures = vi.hoisted(() => new Map<string, unknown>());

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();

  const faked =
    (read: unknown) =>
    (path: string, ...rest: unknown[]) => {
      if (failures.has(String(path))) throw failures.get(String(path));
      const stat = (read as (...args: unknown[]) => Stats)(path, ...rest);
      const uid = owners.get(String(path));

      return uid === undefined ? stat : Object.create(stat, { uid: { value: uid } });
    };

  return {
    ...actual,
    statSync: faked(actual.statSync) as typeof actual.statSync,
    lstatSync: faked(actual.lstatSync) as typeof actual.lstatSync,
  };
});

const CORE = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock'] as const;
const WITH_DENO = [...CORE, 'deno.lock'] as const;

/** `top` (0755) → `open` (0777) → `mid` (0755) → `app`; the folders are real paths, the open one is closed again after the test. */
function layout(): { top: string; open: string; mid: string; app: string } {
  const top = realpathSync.native(tempDir('marmeon-trusted-'));
  const open = join(top, 'open');
  const mid = join(open, 'mid');
  const app = join(mid, 'app');

  mkdirSync(app, { recursive: true });
  chmodSync(top, 0o755);
  chmodSync(mid, 0o755);
  chmodSync(open, 0o777);
  onTestFinished(() => chmodSync(open, 0o755));

  return { top, open, mid, app };
}

describe.skipIf(process.platform === 'win32')('trustedTop', () => {
  it('ends the way up below the first folder that everyone can write to', () => {
    const { mid, app } = layout();

    expect(trustedTop(app)).toBe(mid);
  });

  it('always accepts the app folder, also when its parent or it itself is writable by everyone', () => {
    const { mid, app } = layout();

    chmodSync(mid, 0o777);
    onTestFinished(() => chmodSync(mid, 0o755));
    expect(trustedTop(app)).toBe(app);
    chmodSync(app, 0o777);
    onTestFinished(() => chmodSync(app, 0o755));
    expect(trustedTop(app)).toBe(app);
  });
});

describe.skipIf(process.platform === 'win32')('findLockfile', () => {
  it('finds the nearest of two lockfiles within the bound', () => {
    const { mid, app } = layout();

    writeFileSync(join(mid, 'pnpm-lock.yaml'), '');
    writeFileSync(join(app, 'yarn.lock'), '');
    expect(findLockfile(app, CORE)).toBe(join(app, 'yarn.lock'));
  });

  it('finds a lockfile in the folder at the bound', () => {
    const { mid, app } = layout();

    writeFileSync(join(mid, 'pnpm-lock.yaml'), '');
    expect(findLockfile(app, CORE)).toBe(join(mid, 'pnpm-lock.yaml'));
  });

  it('finds no lockfile behind the folder that everyone can write to, nor in it', () => {
    const { top, open, app } = layout();

    writeFileSync(join(top, 'pnpm-lock.yaml'), '');
    expect(findLockfile(app, CORE)).toBeUndefined();
    writeFileSync(join(open, 'pnpm-lock.yaml'), '');
    expect(findLockfile(app, CORE)).toBeUndefined();
  });

  it('knows only the names the caller gives', () => {
    const { mid, app } = layout();

    writeFileSync(join(mid, 'deno.lock'), '');
    expect(findLockfile(app, CORE)).toBeUndefined();
    expect(findLockfile(app, WITH_DENO)).toBe(join(mid, 'deno.lock'));
  });

  it('finds nothing in an app whose parent everyone can write to, when the app holds no lockfile', () => {
    const { mid, app } = layout();

    chmodSync(mid, 0o777);
    onTestFinished(() => chmodSync(mid, 0o755));
    writeFileSync(join(mid, 'pnpm-lock.yaml'), '');
    expect(findLockfile(app, CORE)).toBeUndefined();
  });
});

const unavailable = process.platform === 'win32' || process.getuid?.() === 0;

describe('distrust', () => {
  it.skipIf(unavailable)('says nothing against a folder of the process user that only the owner may write', () => {
    const dir = realpathSync(tempDir('marmeon-trusted-'));

    chmodSync(dir, 0o755);
    expect(distrust(dir)).toBeUndefined();
  });

  it.skipIf(unavailable)('names a folder that everyone can write to as open', () => {
    const dir = realpathSync(tempDir('marmeon-trusted-'));

    chmodSync(dir, 0o777);
    onTestFinished(() => chmodSync(dir, 0o755));
    expect(distrust(dir)).toEqual({ kind: 'open' });
  });

  it.skipIf(unavailable)('marks a folder that everyone can write to as sticky when it carries the sticky bit', () => {
    const dir = realpathSync(tempDir('marmeon-trusted-'));

    onTestFinished(() => chmodSync(dir, 0o755));
    chmodSync(dir, 0o1777);
    expect(distrust(dir)).toStrictEqual({ kind: 'open', sticky: true });
    chmodSync(dir, 0o777);
    expect(distrust(dir)).toStrictEqual({ kind: 'open' });
    chmodSync(dir, 0o1755);
    expect(distrust(dir)).toBeUndefined();
  });

  it.skipIf(unavailable)('marks a sticky folder only when its owner is trusted', () => {
    const dir = realpathSync(tempDir('marmeon-trusted-'));
    const me = process.getuid!();
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(me + 1);

    onTestFinished(() => spy.mockRestore());
    onTestFinished(() => chmodSync(dir, 0o755));
    chmodSync(dir, 0o1777);
    expect(distrust(dir)).toStrictEqual({ kind: 'open' });
    expect(distrust(dir, me)).toStrictEqual({ kind: 'open', sticky: true });
    // Root owns `/tmp`.
    onTestFinished(() => void owners.delete(dir));
    owners.set(dir, 0);
    expect(distrust(dir)).toStrictEqual({ kind: 'open', sticky: true });
    owners.delete(dir);
    // Without a user of the process there is nothing to compare the owner with.
    spy.mockReturnValue(undefined as unknown as number);
    expect(distrust(dir, me)).toStrictEqual({ kind: 'open' });
  });

  it.skipIf(unavailable)('names a folder of another user as owned by that user, unless it is the owner of the app', () => {
    const dir = realpathSync(tempDir('marmeon-trusted-'));
    const me = process.getuid!();
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(me + 1);

    onTestFinished(() => spy.mockRestore());
    expect(distrust(dir)).toEqual({ kind: 'owner', uid: me });
    expect(distrust(dir, me)).toBeUndefined();
  });

  it.skipIf(unavailable)('names a link to a trusted folder as unreadable with ENOTDIR, whoever owns the link', () => {
    const top = realpathSync(tempDir('marmeon-trusted-'));
    const target = join(top, 'target');
    const link = join(top, 'link');

    mkdirSync(target);
    chmodSync(target, 0o755);
    symlinkSync(target, link, 'dir');
    expect(distrust(target)).toBeUndefined();
    // A link can be pointed elsewhere at any time, so what it points at now says nothing.
    expect(distrust(link)).toStrictEqual({ kind: 'unreadable', code: 'ENOTDIR' });
    owners.set(link, 4242);
    onTestFinished(() => void owners.delete(link));
    expect(distrust(link)).toStrictEqual({ kind: 'unreadable', code: 'ENOTDIR' });
  });

  it.skipIf(process.platform === 'win32')('names a file as unreadable with ENOTDIR, also one that everyone can write to', () => {
    const file = join(realpathSync(tempDir('marmeon-trusted-')), 'file');

    writeFileSync(file, '');
    chmodSync(file, 0o666);
    expect(distrust(file)).toStrictEqual({ kind: 'unreadable', code: 'ENOTDIR' });
  });

  it.skipIf(process.platform === 'win32')('names a folder that does not exist as unreadable, with the code of the error', () => {
    const dir = join(realpathSync(tempDir('marmeon-trusted-')), 'missing');

    expect(distrust(dir)).toEqual({ kind: 'unreadable', code: 'ENOENT' });
  });

  it.skipIf(unavailable)('names a folder below one that cannot be searched as unreadable with EACCES', () => {
    const parent = realpathSync(tempDir('marmeon-trusted-'));
    const dir = join(parent, 'inner');

    mkdirSync(dir);
    chmodSync(parent, 0o000);
    onTestFinished(() => chmodSync(parent, 0o755));
    expect(distrust(dir)).toEqual({ kind: 'unreadable', code: 'EACCES' });
  });

  it.skipIf(process.platform === 'win32')(
    'names a folder as unreadable with code unknown when stat throws without a string code',
    () => {
      const dir = realpathSync(tempDir('marmeon-trusted-'));

      // Without the fallback the folder would be refused with no code to show, or a non-string code would reach the warning text.
      onTestFinished(() => {
        failures.delete(dir);
      });
      for (const thrown of [new Error('no code'), Object.assign(new Error('number code'), { code: 13 }), 'a string', null]) {
        failures.set(dir, thrown);
        expect(distrust(dir)).toEqual({ kind: 'unreadable', code: 'unknown' });
      }
    },
  );
});

describe('trustedWay', () => {
  it.skipIf(unavailable)('gives the first folder above the app that it refuses and why, from the same stat', () => {
    const top = realpathSync(tempDir('marmeon-trusted-'));
    const app = join(top, 'project/app');

    mkdirSync(app, { recursive: true });
    chmodSync(join(top, 'project'), 0o777);
    onTestFinished(() => chmodSync(join(top, 'project'), 0o755));
    expect(trustedWay(app)).toEqual({ top: app, refused: { at: join(top, 'project'), because: { kind: 'open' } } });
  });

  it.skipIf(unavailable)('ends the way and the lockfile search at a folder with the sticky bit too', () => {
    const top = realpathSync(tempDir('marmeon-trusted-'));
    const app = join(top, 'project/app');

    mkdirSync(app, { recursive: true });
    writeFileSync(join(top, 'project/pnpm-lock.yaml'), '');
    onTestFinished(() => chmodSync(join(top, 'project'), 0o755));
    chmodSync(join(top, 'project'), 0o1777);
    expect(trustedWay(app)).toMatchObject({ top: app, refused: { at: join(top, 'project'), because: { kind: 'open' } } });
    expect(findLockfile(app, CORE)).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('names the user of a folder that another user owns', () => {
    const top = realpathSync(tempDir('marmeon-trusted-'));
    const app = join(top, 'project/app');

    mkdirSync(app, { recursive: true });
    // A user the test cannot become: `stat` reports it for the folder, the owner of the app stays the real one.
    owners.set(join(top, 'project'), 4242);
    onTestFinished(() => void owners.delete(join(top, 'project')));
    expect(trustedWay(app)).toEqual({ top: app, refused: { at: join(top, 'project'), because: { kind: 'owner', uid: 4242 } } });
  });

  it('reaches the root of the file system with no folder refused', () => {
    const root = parse(process.cwd()).root;

    expect(trustedWay(root)).toEqual({ top: root });
  });
});
