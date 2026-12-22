import { mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './temp-dir.js';

export function tree(directory, prefix = '') {
  const entries = {};

  for (const entry of readdirSync(join(directory, prefix), { withFileTypes: true })) {
    const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    const path = join(directory, name);

    if (entry.isSymbolicLink()) entries[name] = `-> ${readlinkSync(path)}`;
    else if (entry.isDirectory()) Object.assign(entries, { [name]: 'directory' }, tree(directory, name));
    else entries[name] = readFileSync(path, 'utf8');
  }

  return entries;
}

export function migrationsLinkedOut(root) {
  const outside = tempDir('marmeon-linked-out-');

  mkdirSync(join(root, 'modules/system'), { recursive: true });
  symlinkSync(outside, join(root, 'modules/system/migrations'), 'dir');

  return outside;
}

export const MIGRATIONS_LINKED_OUT =
  '✗ modules/system/migrations leads out of the project, and the command would write through it. Replace the link with a real file or directory. Nothing was written.';
