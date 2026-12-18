import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DISCOVERY_SAID } from '@marmeon/core/internal';
import { beforeAll, describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { bin } from './__fixtures__/cli.ts';

const NOTICE = '@acme/kit depends on @acme/extra, which has service providers, but the app does not list it';

describe('the launcher and the discovery notice of a command that `marmeon build` runs', () => {
  let root: string;

  /** An app that lists `@acme/kit`, which depends on `@acme/extra` (with providers) that the app does not list. */
  const write = (dir: string, files: Record<string, string | object>) => {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), typeof content === 'string' ? content : JSON.stringify(content));
    }
  };
  const unit = (name: string, provider: string, json: object = {}) =>
    write(join(root, 'node_modules', name), {
      'package.json': {
        name,
        version: '1.0.0',
        type: 'module',
        main: 'index.js',
        types: 'index.d.ts',
        marmeon: { providers: [provider] },
        ...json,
      },
      'index.js': `export class ${provider} {\n  register() {}\n}\n`,
      'index.d.ts': `export declare class ${provider} {\n    register(): void;\n}\n`,
    });

  beforeAll(() => {
    root = workspaceTempDir('marmeon-launcher-notice-');
    write(root, {
      'package.json': { name: 'app', type: 'module', dependencies: { '@acme/kit': '1.0.0' } },
      'bootstrap/app.ts':
        "import { defineApplication } from '@marmeon/core';\nexport default defineApplication({ root: import.meta.dirname + '/..' });\n",
    });
    unit('@acme/kit', 'Kit', { dependencies: { '@acme/extra': '1.0.0' } });
    unit('@acme/extra', 'Extra');
  });

  /** The launcher in a Node of its own — under `pnpm test` NODE_OPTIONS carries the source condition, which would skip its second Node. */
  const run = (said?: string) => {
    const { MARMEON_CHILD: _child, NODE_OPTIONS: _options, [DISCOVERY_SAID]: _said, ...parent } = process.env;
    const result = spawnSync(process.execPath, [bin, 'modules:list'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...parent, NODE_ENV: 'development', NO_COLOR: '1', ...(said === undefined ? {} : { [DISCOVERY_SAID]: said }) },
    });

    return { code: result.status, stderr: result.stderr, stdout: result.stdout };
  };
  const count = (text: string) => text.split(NOTICE).length - 1;

  it('says it once when nothing says it was said before, and when the value is no pid of this process', () => {
    for (const said of [undefined, '1', String(process.pid + 1)]) {
      const { code, stderr } = run(said);

      expect({ said, code, notices: count(stderr) }).toEqual({ said, code: 0, notices: 1 });
    }
  });

  it('says nothing when its parent said it: the child it starts is bound to the launcher, not to the parent', () => {
    const { code, stderr } = run(String(process.pid));

    expect({ code, notices: count(stderr) }).toEqual({ code: 0, notices: 0 });
  });
});
