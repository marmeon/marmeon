import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Smoke } from './pack-smoke.ts';
import { tempDir } from './test/temp-dir.js';

describe('Smoke.buildWithoutEnv', () => {
  const key = ['base64', ':', 'B'.repeat(43), '='].join('');
  /** A command that writes the app's key into the package's dist/, as a build that leaked it would. */
  const leak = ['-e', `require('node:fs').writeFileSync('packages/x/dist/index.js', ${JSON.stringify(`const key = "${key}";`)})`];
  const app = () => {
    const dir = tempDir('marmeon-pack-smoke-');

    mkdirSync(join(dir, 'packages/x/dist'), { recursive: true });
    writeFileSync(join(dir, '.env'), `APP_KEY=${key}\n`);

    return new Smoke(dir, 'test');
  };

  it('reads the directories it is told to scan and names the file and the command', () => {
    const smoke = app();

    expect(() => smoke.buildWithoutEnv(process.execPath, leak, ['packages/x/dist'])).toThrow(
      /node -e .* wrote a secret \(or a placeholder key\) into its output: packages\/x\/dist\/index\.js/,
    );
    expect(readFileSync(join(smoke.app, '.env'), 'utf8')).toBe(`APP_KEY=${key}\n`);
    expect(existsSync(join(smoke.app, '.env.aside-for-the-build'))).toBe(false);
  });

  it('does not read a directory it is not told to scan', () => {
    const smoke = app();

    expect(() => smoke.buildWithoutEnv(process.execPath, leak)).not.toThrow();
    expect(readFileSync(join(smoke.app, '.env'), 'utf8')).toBe(`APP_KEY=${key}\n`);
    expect(existsSync(join(smoke.app, '.env.aside-for-the-build'))).toBe(false);
  });
});
