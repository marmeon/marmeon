import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  chmodSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { keepLastBuild } from './last-build.ts';

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** Path → content of every entry below `dir`; a link reads as its target, without being followed. */
function tree(dir: string, prefix = ''): Record<string, string> {
  const found: Record<string, string> = {};

  for (const name of readdirSync(join(dir, prefix))) {
    const path = prefix === '' ? name : `${prefix}/${name}`;
    const entry = lstatSync(join(dir, path));

    if (entry.isSymbolicLink()) found[path] = `-> ${readlinkSync(join(dir, path))}`;
    else if (entry.isDirectory()) Object.assign(found, tree(dir, path));
    else found[path] = readFileSync(join(dir, path), 'utf8');
  }

  return found;
}

const app = () => {
  const root = tempDir('marmeon-last-build-');

  write(root, {
    'dist/client/index.html': 'old page',
    'dist/client/assets/a.js': 'old asset',
    'dist/server/ssr.js': 'old server',
  });

  return root;
};

/** What a failing Vite step leaves: client rewritten, a stray file in server. */
function rebuild(root: string): void {
  rmSync(join(root, 'dist/client/assets'), { recursive: true });
  write(root, { 'dist/client/index.html': 'new page', 'dist/client/assets/b.js': 'new asset', 'dist/server/extra.js': 'x' });
}

const root0 = process.getuid?.() === 0;

describe('keepLastBuild', () => {
  it('puts the last build back and keeps the copy until it is discarded', async () => {
    const root = app();
    const before = tree(join(root, 'dist'));
    const kept = await keepLastBuild(root);

    expect(kept.reused).toBe(false);
    rebuild(root);

    expect(await kept.putBack()).toBe(true);
    expect(tree(join(root, 'dist'))).toEqual(before);
    expect(readdirSync(join(root, '.marmeon'))).toEqual(['last-build']);
    expect(await kept.discard()).toBe(true);
    expect(readdirSync(join(root, '.marmeon'))).toEqual([]);
  });

  it('discard removes the copy, leaves dist/ as the build wrote it, and says when the copy was not there', async () => {
    const root = app();
    const kept = await keepLastBuild(root);

    rebuild(root);
    const built = tree(join(root, 'dist'));

    expect(await kept.discard()).toBe(true);
    expect(tree(join(root, 'dist'))).toEqual(built);
    expect(readdirSync(join(root, '.marmeon'))).toEqual([]);
    expect(await kept.discard()).toBe(false);
  });

  it('removes the folders that were not there before', async () => {
    const root = tempDir('marmeon-last-build-');
    const kept = await keepLastBuild(root);

    write(root, { 'dist/client/index.html': 'new', 'dist/server/ssr.js': 'new' });

    expect(await kept.putBack()).toBe(true);
    expect(readdirSync(join(root, 'dist'))).toEqual([]);
  });

  it('keeps dist/client a link to a directory, and its .git', async () => {
    const root = app();
    const target = tempDir('marmeon-last-build-target-');

    write(target, { 'index.html': 'old page', '.git/HEAD': 'ref' });
    rmSync(join(root, 'dist/client'), { recursive: true });
    symlinkSync(target, join(root, 'dist/client'), 'dir');
    const kept = await keepLastBuild(root);

    expect(existsSync(join(root, '.marmeon/last-build/client/.git'))).toBe(false);
    write(target, { 'index.html': 'new page', 'b.js': 'new' });

    expect(await kept.putBack()).toBe(true);
    expect(lstatSync(join(root, 'dist/client')).isSymbolicLink()).toBe(true);
    expect(tree(target)).toEqual({ '.git/HEAD': 'ref', 'index.html': 'old page' });
  });

  it('keeps nested links as links, and follows a change between file and directory', async () => {
    const root = app();
    const outside = tempDir('marmeon-last-build-outside-');

    write(outside, { 'kept.txt': 'outside' });
    write(root, { 'dist/server/file': 'file', 'dist/server/folder/inner': 'inner' });
    symlinkSync(outside, join(root, 'dist/server/link'), 'dir');
    symlinkSync('ssr.js', join(root, 'dist/server/alias.js'));
    const before = tree(join(root, 'dist'));
    const kept = await keepLastBuild(root);

    rmSync(join(root, 'dist/server/file'));
    rmSync(join(root, 'dist/server/folder'), { recursive: true });
    rmSync(join(root, 'dist/server/link'));
    rmSync(join(root, 'dist/server/alias.js'));
    write(root, {
      'dist/server/file/inner': 'now a directory',
      'dist/server/folder': 'now a file',
      'dist/server/link/new': 'now a directory',
      'dist/server/alias.js': 'now a file',
    });

    expect(await kept.putBack()).toBe(true);
    expect(tree(join(root, 'dist'))).toEqual(before);
    expect(readdirSync(outside)).toEqual(['kept.txt']);
  });

  it('gives a directory it creates again the mode it had', async () => {
    const root = app();
    const folders = ['dist/client', 'dist/client/assets'].map((path) => join(root, path));

    for (const folder of folders) chmodSync(folder, 0o750);
    const kept = await keepLastBuild(root);

    rmSync(join(root, 'dist/client'), { recursive: true });

    expect(await kept.putBack()).toBe(true);
    expect(folders.map((folder) => statSync(folder).mode & 0o777)).toEqual([0o750, 0o750]);
  });

  it('gives a directory that was created anew in between the mode it had', async () => {
    const root = app();
    const assets = join(root, 'dist/client/assets');

    chmodSync(assets, 0o750);
    const kept = await keepLastBuild(root);

    chmodSync(assets, 0o700);

    expect(await kept.putBack()).toBe(true);
    expect(statSync(assets).mode & 0o777).toBe(0o750);
  });

  it('with no build before, empties a dist/client that was a link to nothing and removes one that is a file', async () => {
    const root = tempDir('marmeon-last-build-');
    const target = join(tempDir('marmeon-last-build-target-'), 'later');

    mkdirSync(join(root, 'dist'));
    symlinkSync(target, join(root, 'dist/client'), 'dir');
    const kept = await keepLastBuild(root);

    write(target, { 'index.html': 'new', '.git/HEAD': 'ref' });
    write(root, { 'dist/server': 'a file' });

    expect(await kept.putBack()).toBe(true);
    expect(lstatSync(join(root, 'dist/client')).isSymbolicLink()).toBe(true);
    expect(tree(target)).toEqual({ '.git/HEAD': 'ref' });
    expect(existsSync(join(root, 'dist/server'))).toBe(false);
  });

  it('puts a file back with the time it had', async () => {
    const root = app();
    const file = join(root, 'dist/server/ssr.js');
    const then = new Date('2020-01-01T00:00:00Z');

    utimesSync(file, then, then);
    const kept = await keepLastBuild(root);

    write(root, { 'dist/server/ssr.js': 'changed' });

    expect(await kept.putBack()).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('old server');
    expect(statSync(file).mtime).toEqual(then);
  });

  it('uses the copy a killed build left, not the dist/ it left', async () => {
    const root = app();
    const before = tree(join(root, 'dist'));

    await keepLastBuild(root);
    rebuild(root);
    const kept = await keepLastBuild(root);

    expect(kept.reused).toBe(true);
    expect(await kept.putBack()).toBe(true);
    expect(tree(join(root, 'dist'))).toEqual(before);
  });

  it('replaces a directory under the name of the copy that has no record or lacks a recorded folder', async () => {
    const half = { '.marmeon/last-build/client/index.html': 'half' };
    const record = (content: string) => ({ ...half, '.marmeon/last-build/folders.json': content });
    const cases: Record<string, string>[] = [half, record('{"client":true,"server":true}'), record('{')];

    for (const files of cases) {
      const root = app();
      const before = tree(join(root, 'dist'));

      write(root, files);
      const kept = await keepLastBuild(root);

      expect(kept.reused).toBe(false);
      rebuild(root);
      expect(await kept.putBack()).toBe(true);
      expect(tree(join(root, 'dist'))).toEqual(before);
    }
  });

  it('removes what a process that is gone left, and keeps the copy a running one fills', async () => {
    const root = app();
    // No process has this id: above the highest of Linux and macOS.
    const dead = '.marmeon/last-build-999999999-0a1b';
    const running = `.marmeon/last-build-${process.ppid}-0a1b`;

    write(root, { [`${dead}/client/index.html`]: 'half', [`${running}/client/index.html`]: 'half' });
    await keepLastBuild(root);

    expect(existsSync(join(root, dead))).toBe(false);
    expect(existsSync(join(root, running))).toBe(true);
  });

  it.skipIf(root0)('makes its copy although a leftover cannot be removed', async () => {
    const root = app();
    const stuck = join(root, '.marmeon/last-build-999999999-0a1b/stuck');

    write(stuck, { file: 'x' });
    chmodSync(stuck, 0o500);
    try {
      const kept = await keepLastBuild(root);

      expect(await kept.putBack()).toBe(true);
    } finally {
      // Renamed away before the removal that fails.
      for (const name of readdirSync(join(root, '.marmeon'))) {
        const moved = join(root, '.marmeon', name, 'stuck');

        if (existsSync(moved)) chmodSync(moved, 0o700);
      }
    }
  });

  it.skipIf(root0)('keeps the file in place and the copy when a file of the copy cannot be read', async () => {
    const root = app();
    const kept = await keepLastBuild(root);
    const unreadable = join(root, '.marmeon/last-build/server/ssr.js');

    write(root, { 'dist/server/ssr.js': 'changed' });
    chmodSync(unreadable, 0o000);
    try {
      await expect(kept.putBack()).rejects.toThrow('EACCES');
      expect(readFileSync(join(root, 'dist/server/ssr.js'), 'utf8')).toBe('changed');
      expect(existsSync(unreadable)).toBe(true);
    } finally {
      chmodSync(unreadable, 0o600);
    }
  });

  it('touches nothing when the copy is gone', async () => {
    const root = app();
    const kept = await keepLastBuild(root);

    rebuild(root);
    const built = tree(join(root, 'dist'));

    rmSync(join(root, '.marmeon/last-build'), { recursive: true });

    expect(await kept.putBack()).toBe(false);
    expect(tree(join(root, 'dist'))).toEqual(built);
  });

  it('touches nothing when the record does not say which folders there were', async () => {
    const root = app();
    const kept = await keepLastBuild(root);

    rebuild(root);
    const built = tree(join(root, 'dist'));

    write(root, { '.marmeon/last-build/folders.json': '{}' });

    expect(await kept.putBack()).toBe(false);
    expect(tree(join(root, 'dist'))).toEqual(built);
  });

  it('touches nothing when a recorded folder vanished from the copy', async () => {
    const root = app();
    const kept = await keepLastBuild(root);

    rebuild(root);
    const built = tree(join(root, 'dist'));

    rmSync(join(root, '.marmeon/last-build/server'), { recursive: true });

    expect(await kept.putBack()).toBe(false);
    expect(tree(join(root, 'dist'))).toEqual(built);
  });

  it('does not take a folder it cannot look at for one that is not there', async () => {
    const root = tempDir('marmeon-last-build-');

    write(root, { dist: 'a file' });

    await expect(keepLastBuild(root)).rejects.toThrow('ENOTDIR');
  });

  it('refuses a dist/client that is a file', async () => {
    const root = tempDir('marmeon-last-build-');

    write(root, { 'dist/client': 'a file' });

    await expect(keepLastBuild(root)).rejects.toThrow('dist/client is not a directory');
    expect(tree(join(root, 'dist'))).toEqual({ client: 'a file' });
  });

  it('refuses a .marmeon that leads out of the app, and writes nothing there', async () => {
    const root = app();
    const outside = tempDir('marmeon-last-build-outside-');

    symlinkSync(outside, join(root, '.marmeon'), 'dir');

    await expect(keepLastBuild(root)).rejects.toThrow('leads out of the project');
    expect(readdirSync(outside)).toEqual([]);
  });
});
