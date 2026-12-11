import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { generateManifest, marmeonField } from './discover.ts';
import { runtimeConditions, type PackageInfo } from './resolve.ts';

// Wall-clock tests run alone and last (the `timing` project), so no other test competes for the CPU. `discovery.test.ts` proves
// what these inputs yield; here is only how long it takes.
describe('the time discovery needs for a hostile package.json', () => {
  it('reads a field of 200 000 keys, 5 000 levels and 100 000 entries in linear time', () => {
    // Walking each key against all the others would be 4·10¹⁰ steps, minutes against the bound of 2 s; the linear read takes
    // a few tens of milliseconds.
    const field = (marmeon: unknown): PackageInfo => ({
      name: '@acme/marmeon-audit',
      dir: '/x',
      json: { name: '@acme/marmeon-audit', marmeon } as PackageInfo['json'],
    });
    const many = Object.fromEntries(Array.from({ length: 200_000 }, (_, index) => [`key${index}`, index]));
    let deep: unknown = 'leaf';

    for (let level = 0; level < 5_000; level++) deep = { next: deep };
    const started = performance.now();

    expect(() => marmeonField(field(many))).toThrow('unknown key "key0"');
    expect(() => marmeonField(field({ providers: ['A'], extra: deep }))).toThrow('unknown key "extra"');
    expect(() => marmeonField(field({ providers: deep }))).toThrow('"providers" is not a list');
    expect(() => marmeonField(field({ experimental: deep }))).toThrow('"experimental" is neither');
    expect(marmeonField(field({ providers: Array.from({ length: 100_000 }, () => 'A') }))?.providers).toHaveLength(100_000);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('ignores "dependencies" that is no object in well under a second, even as a 10 MB string', () => {
    // Reading a 10 MB string as a list of names would look up 10⁷ packages on disk: minutes against the bound of 1 s.
    for (const dependencies of ['x'.repeat(10_000_000), 42, true, ['a', 'b'], null]) {
      const root = tempDir('marmeon-hostile-');
      const app = join(root, 'app');

      mkdirSync(app, { recursive: true });
      writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'app', type: 'module', dependencies }));
      const started = performance.now();

      expect(generateManifest({ root: app, conditions: runtimeConditions([], '') }).summary.packages).toEqual([]);
      expect(performance.now() - started).toBeLessThan(1_000);
    }
  });

  it('derives the lists of 250 classes bundled behind 250 subpaths in time that does not grow with the square of that number', () => {
    // A class without a JavaScript file for its declaration asks which other subpaths export it. Reading the exports of every subpath
    // again for every class took tens of seconds at this size; reading them once per package takes a fraction of a second.
    const count = 250;
    const root = tempDir('marmeon-bundled-');
    const dir = join(root, 'node_modules/@acme/svc');
    const exports: Record<string, unknown> = {};

    mkdirSync(join(dir, 'types'), { recursive: true });
    mkdirSync(join(dir, 'lib'), { recursive: true });
    mkdirSync(join(root, 'node_modules/@acme/dep'), { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'app', type: 'module', dependencies: { '@acme/svc': '1.0.0' } }),
    );
    writeFileSync(
      join(root, 'node_modules/@acme/dep/package.json'),
      JSON.stringify({ name: '@acme/dep', version: '1.0.0', type: 'module', main: 'index.js', types: 'index.d.ts' }),
    );
    writeFileSync(join(root, 'node_modules/@acme/dep/index.js'), 'export class Dep {}\n');
    writeFileSync(join(root, 'node_modules/@acme/dep/index.d.ts'), 'export declare class Dep {}\n');

    for (let index = 0; index < count; index++) {
      exports[`./s${index}`] = { types: `./types/s${index}.d.ts`, default: `./lib/s${index}.bundle.js` };
      writeFileSync(
        join(dir, `types/s${index}.d.ts`),
        `import { Dep } from '@acme/dep';\nexport declare class C${index} {\n    constructor(d: Dep);\n}\n`,
      );
      writeFileSync(join(dir, `lib/s${index}.bundle.js`), `export class C${index} {}\n`);
    }

    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: '@acme/svc',
        version: '1.0.0',
        type: 'module',
        marmeon: {},
        exports,
        dependencies: { '@acme/dep': '1.0.0' },
      }),
    );
    const started = performance.now();
    const { manifest } = generateManifest({ root, conditions: runtimeConditions([], '') });

    expect(manifest.injections.filter((entry) => 'inject' in entry)).toHaveLength(count);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
