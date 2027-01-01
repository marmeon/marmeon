import { execFile } from 'node:child_process';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { bin, repo } from './__fixtures__/cli.js';

const VALUE = 'hunter2-secret';

describe('a start that fails on a variable never prints its value', { timeout: 60_000 }, () => {
  let app: string;

  beforeAll(() => {
    app = realpathSync(tempDir('marmeon-config-values-'));
    const valibot = pathToFileURL(join(repo, 'packages/validation/node_modules/valibot/dist/index.mjs')).href;

    mkdirSync(join(app, 'bootstrap'));
    symlinkSync(join(repo, 'apps/blank-app/node_modules'), join(app, 'node_modules'), 'dir');
    writeFileSync(join(app, 'package.json'), '{ "name": "config-values", "type": "module", "private": true }');
    writeFileSync(
      join(app, 'bootstrap/app.ts'),
      [
        "import { join } from 'node:path';",
        "import { ConfigError, defineApplication, defineConfig, env } from '@marmeon/core';",
        `import * as v from '${valibot}';`,
        'const text = env({ VENDOR_ACCOUNT: env.string() });',
        'const same = (e) => e;',
        'const cases = {',
        "  'a check': { env: env({ VENDOR_ACCOUNT: env.string().check((value) => JSON.parse(value) !== null, 'bad') }), resolve: same },",
        "  'a check between variables': { env: text.check((e) => JSON.parse(e.VENDOR_ACCOUNT) !== null, 'bad', 'VENDOR_ACCOUNT'), resolve: same },",
        "  'resolve': { env: text, resolve: (e) => JSON.parse(e.VENDOR_ACCOUNT) },",
        "  'resolve with a URL': { env: text, resolve: (e) => new URL(e.VENDOR_ACCOUNT) },",
        "  'a schema that rejects': { env: { '~standard': { version: 1, vendor: 'test', validate: async (e) => ({ value: JSON.parse(e.VENDOR_ACCOUNT) }) } }, resolve: same },",
        "  'a ConfigError': { env: text, resolve: () => { throw new ConfigError('the text of the app'); } },",
        "  'an issue of Valibot': { env: v.object({ VENDOR_ACCOUNT: v.pipe(v.string(), v.url()) }), resolve: same },",
        '};',
        "export default defineApplication({ root: join(import.meta.dirname, '..'), discover: false, config: [defineConfig('vendor', cases[process.env.CASE])] });",
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(app, 'boot.ts'),
      "import { createApplication } from '@marmeon/core';\nimport app from './bootstrap/app.ts';\nawait createApplication(app);\n",
    );
  });

  /** Runs Node in the app; what it printed on both streams, and its exit code. */
  function run(args: string[], name: string): Promise<{ code: unknown; printed: string }> {
    const { MARMEON_CHILD: _child, ...parent } = process.env;
    const env = { ...parent, NODE_ENV: 'production', NO_COLOR: '1', CASE: name, VENDOR_ACCOUNT: VALUE };

    return new Promise((resolve) => {
      execFile(process.execPath, args, { cwd: app, env, timeout: 30_000 }, (error, stdout, stderr) =>
        resolve({ code: error ? error.code : 0, printed: stdout + stderr }),
      );
    });
  }

  it.each(['a check', 'resolve'])('marmeon build ends at a throw of %s and prints no value', async (name) => {
    const { code, printed } = await run([bin, 'build'], name);

    expect(code).toBe(1);
    expect(printed).toContain('• vendor: ');
    expect(printed).toContain('threw (SyntaxError)');
    expect(printed).not.toContain(VALUE);
  });

  const starts = {
    'marmeon start': [bin, 'start'],
    'a script of its own': ['--import', '@marmeon/core/register', 'boot.ts'],
  };

  for (const [start, args] of Object.entries(starts)) {
    it.each([
      'a check',
      'a check between variables',
      'resolve',
      'resolve with a URL',
      'a schema that rejects',
      'an issue of Valibot',
    ])(`${start}: %s`, async (name) => {
      const { code, printed } = await run(args, name);

      expect(code).toBe(1);
      expect(printed).toContain('Invalid configuration');
      expect(printed).toContain(
        name === 'an issue of Valibot'
          ? "• vendor: VENDOR_ACCOUNT — refused by valibot (url). The library's message is hidden, because it may quote the value (docs/configuration.md#messages-of-another-library)."
          : '• vendor: ',
      );
      expect(printed).not.toContain(VALUE);
    });

    it(`${start}: a ConfigError keeps its text`, async () => {
      const { code, printed } = await run(args, 'a ConfigError');

      expect(code).toBe(1);
      expect(printed).toContain('the text of the app');
    });
  }
});
