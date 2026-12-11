import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Redactor, type Application } from '@marmeon/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { loadApplication, redactorAfter, safeRedactor } from './load.ts';

// Built at run time; only the pattern of the app's definition covers it.
const marker = ['st', 'ray', 'k3v9q0d2mz'].join('_');
const PATTERN = '/\\bst_ray_[a-z0-9]{10}\\b/';

/** An app whose definition counts its evaluations in `<root>/evaluated`. */
function appWith(root: string, body: (evaluated: string) => string): string {
  const evaluated = join(root, 'evaluated');

  mkdirSync(join(root, 'bootstrap'), { recursive: true });
  writeFileSync(
    join(root, 'bootstrap/app.ts'),
    `import { appendFileSync } from 'node:fs';\nimport { defineApplication } from '@marmeon/core';\nappendFileSync(${JSON.stringify(evaluated)}, '1');\n${body(evaluated)}\n`,
  );

  return root;
}

const evaluations = (root: string) =>
  existsSync(join(root, 'evaluated')) ? readFileSync(join(root, 'evaluated'), 'utf8').length : 0;

describe('redactorAfter', () => {
  let loaded: string;
  let broken: string;
  let never: string;

  beforeAll(() => {
    loaded = appWith(workspaceTempDir('marmeon-load-'), () => '');
    writeFileSync(join(loaded, 'package.json'), JSON.stringify({ name: 'loaded', type: 'module' }));
    writeFileSync(
      join(loaded, 'bootstrap/app.ts'),
      `import { defineApplication } from '@marmeon/core';\nexport default defineApplication({ root: ${JSON.stringify(loaded)}, redact: { patterns: [${PATTERN}] } });\n`,
    );
    broken = appWith(workspaceTempDir('marmeon-load-'), () => `throw new Error('top level');`);
    never = appWith(
      workspaceTempDir('marmeon-load-'),
      () => `export default defineApplication({ root: '.', redact: { patterns: [${PATTERN}] } });`,
    );
  });

  it("masks with the core's lists alone and imports no app code while the app was not loaded", async () => {
    const redactor = await redactorAfter(undefined, never);

    expect(redactor.text(`value ${marker}`)).toBe(`value ${marker}`);
    expect(evaluations(never)).toBe(0);
  });

  it("masks with the app's definition once loadApplication imported it", async () => {
    expect(await loadApplication(loaded, 'build')).not.toBeInstanceOf(Error);

    expect((await redactorAfter(undefined, loaded)).text(`value ${marker}`)).toBe('value [redacted]');
  });

  it("falls back to the core's lists for a definition whose import threw, without evaluating it again", async () => {
    expect(await loadApplication(broken, 'build')).toBeInstanceOf(Error);

    const redactor = await redactorAfter(undefined, broken);

    expect(redactor.text(`value ${marker}`)).toBe(`value ${marker}`);
    expect(evaluations(broken)).toBe(1);
  });
});

describe('safeRedactor', () => {
  it("falls back to the patterns of the app's definition when its redactor cannot be built", () => {
    const app = {
      container: {
        has: () => true,
        make: () => {
          throw new Error('no redactor');
        },
      },
      definition: { root: '/srv/app', redact: { patterns: [/\bst_ray_[a-z0-9]{10}\b/] } },
    } as unknown as Application;

    expect(safeRedactor(app).text(`value ${marker}`)).toBe('value [redacted]');
    // A fallback the caller passes still wins.
    expect(safeRedactor(app, new Redactor()).text(`value ${marker}`)).toBe(`value ${marker}`);
  });
});
