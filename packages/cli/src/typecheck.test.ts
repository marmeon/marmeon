import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { hasPackage } from './commands/schema-project.ts';
import { findBin } from './typecheck.ts';

/** An app with an empty folder `node_modules/typescript`, below a directory that has the package when `above` is set. */
function app(above: boolean): { readonly outer: string; readonly root: string } {
  const outer = tempDir('marmeon-lookup-');
  const root = join(outer, 'app');

  mkdirSync(join(root, 'node_modules/typescript'), { recursive: true });
  if (above) {
    mkdirSync(join(outer, 'node_modules/typescript'), { recursive: true });
    writeFileSync(join(outer, 'node_modules/typescript/package.json'), JSON.stringify({ bin: { tsc: 'bin/tsc' } }));
  }

  return { outer, root };
}

describe('a folder in node_modules without a package.json', () => {
  it('is passed over by findBin, which takes the bin of the package further up', () => {
    const { outer, root } = app(true);

    expect(findBin(root, 'typescript', 'tsc')).toBe(join(outer, 'node_modules/typescript/bin/tsc'));
  });

  it('is passed over by hasPackage, which finds the package further up', () => {
    expect(hasPackage(app(true).root, 'typescript')).toBe(true);
  });

  it('is no installed package for hasPackage when there is none further up', () => {
    // A name of its own: the directories above the temporary one are not this test's.
    const { root } = app(false);

    mkdirSync(join(root, 'node_modules/marmeon-lookup-absent'));

    expect(hasPackage(root, 'marmeon-lookup-absent')).toBe(false);
  });
});
