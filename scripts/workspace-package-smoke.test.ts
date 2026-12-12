import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SmokeError, secretsIn } from './pack-smoke.ts';
import {
  BUILD_SCRIPT,
  buildRecipe,
  checkWorkspacePackage,
  COMMANDS,
  runBuildScript,
  sectionBlocks,
  type WorkspaceTarget,
} from './workspace-package-smoke.ts';
import { tempDir } from './test/temp-dir.js';

const PAGE = readFileSync(new URL('../docs/package-workspace.md', import.meta.url), 'utf8');
/** `PAGE` with `from` replaced once, searched after the heading of the section. */
const inSection = (from: string, to: string, heading = "A package in your app's workspace"): string => {
  const start = PAGE.indexOf(`\n## ${heading}\n`);
  const at = PAGE.indexOf(from, start);

  expect(at).toBeGreaterThan(start);

  return PAGE.slice(0, at) + to + PAGE.slice(at + from.length);
};

describe('the section "A package in your app\'s workspace"', () => {
  it('parses, and its sh block holds the commands the smoke runs', () => {
    const { titled, commands } = sectionBlocks(PAGE);

    expect(commands).toEqual(COMMANDS);
    expect([...titled.keys()]).toContain('packages/status-board/src/index.ts');
  });

  it('names a block title that is missing', () => {
    const page = inSection('```ts title="modules/home/status.ts"', '```ts');

    expect(() => sectionBlocks(page)).toThrow(
      'the section "A package in your app\'s workspace" has no block titled modules/home/status.ts.',
    );
  });

  it('names a block title that stands twice', () => {
    const page = inSection('```json title="package.json"', '```json title="tsconfig.json"');

    expect(() => sectionBlocks(page)).toThrow(
      'the section "A package in your app\'s workspace" has two blocks titled tsconfig.json.',
    );
  });

  it('refuses a changed sh block', () => {
    const page = inSection('pnpm marmeon check\n', 'pnpm marmeon doctor\n');

    expect(() => sectionBlocks(page)).toThrow(
      /the sh block of "A package in your app's workspace" holds:\n[^]*pnpm marmeon doctor/,
    );
  });

  it('refuses a second sh block', () => {
    const page = inSection('### What to watch for\n', '### What to watch for\n\n```sh\npnpm build\n```\n');

    expect(() => sectionBlocks(page)).toThrow(
      'the section "A package in your app\'s workspace" must hold one sh block, it holds 2.',
    );
  });
});

/** A target on a temporary app that holds a few files; `install` stands for the `pnpm install` that ends the restore. */
function target(
  install: (app: string) => void = (app) => rmSync(join(app, 'node_modules/@acme'), { recursive: true, force: true }),
) {
  const app = tempDir('marmeon-workspace-smoke-');

  mkdirSync(join(app, 'node_modules'), { recursive: true });
  writeFileSync(join(app, 'package.json'), '{"name":"app"}\n');
  writeFileSync(join(app, 'tsconfig.json'), '{}\n');
  const smoke = {
    app,
    env: {},
    run: (command: string, args: string[]) => {
      if (command === 'pnpm' && args[0] === 'install') install(app);

      return '';
    },
    buildWithoutEnv: () => '',
    serve: async () => undefined,
    launch: () => {
      throw new Error('the fake target starts nothing');
    },
  } satisfies WorkspaceTarget;

  return smoke;
}

describe('the restore of the app', () => {
  it('passes when the proof leaves the app as it was', async () => {
    const smoke = target();

    await checkWorkspacePackage(smoke, [], PAGE, async (app) => {
      writeFileSync(join(app.app, 'package.json'), '{"changed":true}\n');
      writeFileSync(join(app.app, 'extra.txt'), 'x');
      mkdirSync(join(app.app, 'packages/status-board'), { recursive: true });
      mkdirSync(join(app.app, 'node_modules/@acme'), { recursive: true });
    });
    expect(readFileSync(join(smoke.app, 'package.json'), 'utf8')).toBe('{"name":"app"}\n');
    expect(() => readFileSync(join(smoke.app, 'extra.txt'))).toThrow();
  });

  it('reports a file the install leaves behind, with its path', async () => {
    const smoke = target((app) => writeFileSync(join(app, 'left.txt'), 'x'));

    await expect(checkWorkspacePackage(smoke, [], PAGE, async () => undefined)).rejects.toThrow(
      'the app is not as it was before the workspace package: left.txt',
    );
  });

  it('reports a file the install changes, with its path', async () => {
    const smoke = target((app) => writeFileSync(join(app, 'tsconfig.json'), '{"a":1}\n'));

    await expect(checkWorkspacePackage(smoke, [], PAGE, async () => undefined)).rejects.toThrow(
      'the app is not as it was before the workspace package: tsconfig.json',
    );
  });

  it('reports a node_modules/@acme the install leaves', async () => {
    const smoke = target((app) => mkdirSync(join(app, 'node_modules/@acme/status-board'), { recursive: true }));

    await expect(checkWorkspacePackage(smoke, [], PAGE, async () => undefined)).rejects.toThrow('node_modules/@acme');
  });

  it("restores the app after a failed proof and keeps the proof's error", async () => {
    const smoke = target();
    const failure = checkWorkspacePackage(smoke, [], PAGE, async (app) => {
      writeFileSync(join(app.app, 'package.json'), '{"changed":true}\n');
      throw new SmokeError('the proof failed here');
    });

    await expect(failure).rejects.toThrow('the proof failed here');
    expect(readFileSync(join(smoke.app, 'package.json'), 'utf8')).toBe('{"name":"app"}\n');
  });

  it("attaches a failing restore to the proof's error, which stays the first line", async () => {
    const smoke = target((app) => writeFileSync(join(app, 'left.txt'), 'x'));
    const error = (await checkWorkspacePackage(smoke, [], PAGE, async () => {
      throw new SmokeError('the proof failed here');
    }).catch((caught: Error) => caught)) as Error;

    expect(error.message.split('\n')[0]).toBe('the proof failed here');
    expect(error.message).toContain(
      'and restoring the app failed too: the app is not as it was before the workspace package: left.txt',
    );
  });
});

const RECIPE_HEADING = 'Build packages before the app';
const recipeSection = (from: string, to: string): string => inSection(from, to, RECIPE_HEADING);

describe('the section "Build packages before the app"', () => {
  it('holds one package.json block with the build script the smoke runs, for the package the first section writes', () => {
    expect(buildRecipe(PAGE)).toEqual({ scripts: { build: BUILD_SCRIPT } });
    expect(BUILD_SCRIPT).toBe('marmeon package:build packages/status-board --clean && marmeon build');
    expect([...sectionBlocks(PAGE).titled.keys()]).toContain('packages/status-board/package.json');
  });

  it('names a section that is missing', () => {
    const page = PAGE.replace('## Build packages before the app', '## Something else');

    expect(() => buildRecipe(page)).toThrow('docs/package-workspace.md has no section "Build packages before the app".');
  });

  it('refuses a script that builds another package', () => {
    const page = recipeSection('packages/status-board --clean', 'packages/other --clean');

    expect(() => buildRecipe(page)).toThrow(/the build script of "Build packages before the app" is:\n[^]*packages\/other/);
  });

  it('refuses marmeon build before package:build', () => {
    const page = recipeSection(BUILD_SCRIPT, 'marmeon build && marmeon package:build packages/status-board --clean');

    expect(() => buildRecipe(page)).toThrow('the build script of "Build packages before the app" is:');
  });

  it('refuses a block that lost its title', () => {
    const page = recipeSection('```json title="package.json"', '```json');

    expect(() => buildRecipe(page)).toThrow('has no block titled package.json.');
  });

  it('refuses a second titled block', () => {
    const page = recipeSection('With several packages', '```json title="tsconfig.json"\n{}\n```\n\nWith several packages');

    expect(() => buildRecipe(page)).toThrow('must hold one titled block');
  });

  it('refuses an extra key', () => {
    const page = recipeSection('"scripts": {', '"private": true,\n  "scripts": {');

    expect(() => buildRecipe(page)).toThrow('must hold only scripts.build');
  });

  it('refuses a second script', () => {
    const page = recipeSection(`${BUILD_SCRIPT}"`, `${BUILD_SCRIPT}",\n    "start": "marmeon start"`);

    expect(() => buildRecipe(page)).toThrow('must hold only scripts.build');
  });

  it('refuses broken JSON', () => {
    const page = recipeSection('  }\n}\n```', '  }\n```');

    expect(() => buildRecipe(page)).toThrow('the package.json block of "Build packages before the app" is no JSON');
  });
});

describe('the build script on the app', () => {
  const recipe = { scripts: { build: BUILD_SCRIPT } };
  const DIST = 'packages/status-board/dist';
  const appWithScripts = () => {
    const smoke = target();

    writeFileSync(
      join(smoke.app, 'package.json'),
      '{"name":"app","scripts":{"build":"marmeon build","start":"marmeon start","marmeon":"NODE_OPTIONS=--conditions=@marmeon/source marmeon"}}\n',
    );

    return smoke;
  };
  const withBuild = (smoke: ReturnType<typeof target>, build: (app: string) => void, nodeOptions = '') => {
    const calls: { command?: string; args?: string[]; script?: string; scan?: readonly string[] }[] = [];

    return {
      app: smoke.app,
      calls,
      run: (command: string, args: string[]) => {
        const probe = (JSON.parse(readFileSync(join(smoke.app, 'package.json'), 'utf8')) as { scripts: Record<string, string> })
          .scripts['marmeon-smoke-env'];

        expect([command, ...args]).toEqual(['pnpm', 'run', '--silent', 'marmeon-smoke-env']);
        expect(probe).toBe('node -p "process.env.NODE_OPTIONS ?? \'\'"');

        return `${nodeOptions}\n`;
      },
      buildWithoutEnv: (command?: string, args?: string[], scan?: readonly string[]) => {
        const script = (JSON.parse(readFileSync(join(smoke.app, 'package.json'), 'utf8')) as { scripts: { build: string } })
          .scripts.build;

        calls.push({ command, args, script, scan });
        build(smoke.app);

        return 'built';
      },
    };
  };
  const writeIndex = (app: string) => {
    writeFileSync(join(app, DIST, 'index.js'), '');
    writeFileSync(join(app, DIST, 'index.d.ts'), '');
  };

  it('merges the script, runs pnpm run build with it and keeps the other scripts', () => {
    const fake = withBuild(appWithScripts(), (app) => {
      writeIndex(app);
      rmSync(join(app, DIST, 'stale-from-an-older-build.txt'));
    });

    expect(runBuildScript(fake, recipe)).toBe('built');
    expect(fake.calls).toEqual([
      { command: 'pnpm', args: ['run', 'build'], script: BUILD_SCRIPT, scan: ['packages/status-board/dist'] },
    ]);
    const manifest = JSON.parse(readFileSync(join(fake.app, 'package.json'), 'utf8')) as {
      name: string;
      scripts: Record<string, string>;
    };

    expect(manifest.name).toBe('app');
    expect(manifest.scripts.start).toBe('marmeon start');
    expect(manifest.scripts.marmeon).toBe('NODE_OPTIONS=--conditions=@marmeon/source marmeon');
    expect(manifest.scripts.build).toBe(BUILD_SCRIPT);
  });

  it.each(['index.js', 'index.d.ts'])('refuses a dist/%s that is there before the script ran, and builds nothing', (file) => {
    const fake = withBuild(appWithScripts(), writeIndex);

    mkdirSync(join(fake.app, DIST), { recursive: true });
    writeFileSync(join(fake.app, DIST, file), '');

    expect(() => runBuildScript(fake, recipe)).toThrow('exists before the build script ran');
    expect(fake.calls).toEqual([]);
  });

  it('refuses a recipe whose script is not the one the smoke runs, and builds nothing', () => {
    const fake = withBuild(appWithScripts(), writeIndex);

    expect(() => runBuildScript(fake, { scripts: { build: 'marmeon build' } })).toThrow(
      /holds the build script "marmeon build", expected:\n[^]*package:build/,
    );
    expect(fake.calls).toEqual([]);
  });

  it('refuses a pnpm that sets NODE_OPTIONS for its scripts, and builds nothing', () => {
    const fake = withBuild(appWithScripts(), writeIndex, '--conditions=@marmeon/source');

    expect(() => runBuildScript(fake, recipe)).toThrow(
      /NODE_OPTIONS to "--conditions=@marmeon\/source" \(the pnpm setting nodeOptions/,
    );
    expect(fake.calls).toEqual([]);
  });

  it('refuses a build that writes nothing', () => {
    const fake = withBuild(appWithScripts(), () => undefined);

    expect(() => runBuildScript(fake, recipe)).toThrow('pnpm run build did not build packages/status-board: no dist/index.js');
  });

  it('refuses a build that writes index.js but not index.d.ts', () => {
    const fake = withBuild(appWithScripts(), (app) => writeFileSync(join(app, DIST, 'index.js'), ''));

    expect(() => runBuildScript(fake, recipe)).toThrow('did not build packages/status-board: no dist/index.d.ts');
  });

  it('refuses a build that leaves the marker of an older build', () => {
    const fake = withBuild(appWithScripts(), writeIndex);

    expect(() => runBuildScript(fake, recipe)).toThrow('its package:build did not run with --clean');
    expect(existsSync(join(fake.app, DIST, 'index.js'))).toBe(true);
  });

  it('fails a page with a wrong script before the proof and leaves package.json as it was', async () => {
    const smoke = appWithScripts();
    const before = readFileSync(join(smoke.app, 'package.json'), 'utf8');
    let proven = false;
    const page = recipeSection('packages/status-board --clean', 'packages/other --clean');

    await expect(
      checkWorkspacePackage(smoke, [], page, async () => {
        proven = true;
      }),
    ).rejects.toThrow('the build script of "Build packages before the app" is:');
    expect(proven).toBe(false);
    expect(readFileSync(join(smoke.app, 'package.json'), 'utf8')).toBe(before);
  });
});

describe('the secret scan of a package build', () => {
  it("reads the directories it is given, not only the app's own dist/", () => {
    const app = tempDir('marmeon-secret-scan-');
    const key = ['base64', ':', 'A'.repeat(43), '='].join('');

    mkdirSync(join(app, 'packages/status-board/dist'), { recursive: true });
    writeFileSync(join(app, 'packages/status-board/dist/index.js'), `export const key = "${key}";\n`);

    expect(secretsIn(app, [])).toEqual([]);
    expect(secretsIn(app, [], ['packages/status-board/dist'])).toEqual([
      expect.stringContaining('packages/status-board/dist/index.js'),
    ]);
  });
});
