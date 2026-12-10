import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseNotes, prepare, sectionBody } from './release-prepare.ts';
import type { Runner } from './release-rules.ts';
import { tempDir } from './test/temp-dir.js';

const PR = 'https://github.com/marmeon/marmeon/pull';

/** What GitHub returns for the categories of `.github/release.yml`. */
function notes(
  options: {
    breaking?: string[];
    hardening?: string[];
    feature?: string[];
    fix?: string[];
    docs?: string[];
    unlabelled?: string[];
    contributors?: string[];
    to?: string;
  } = {},
) {
  const block = (title: string, lines: string[] | undefined) =>
    lines && lines.length > 0 ? `### ${title}\n${lines.map((line) => `* ${line}`).join('\n')}\n` : '';

  return [
    '<!-- Release notes generated using configuration in .github/release.yml at main -->',
    '',
    "## What's Changed",
    block('Breaking changes', options.breaking) +
      block('Security hardening', options.hardening) +
      block('Features', options.feature) +
      block('Fixes', options.fix) +
      block('Documentation', options.docs) +
      block('Without a release label', options.unlabelled),
    options.contributors ? `## New Contributors\n${options.contributors.map((line) => `* ${line}`).join('\n')}\n` : '',
    `**Full Changelog**: https://github.com/marmeon/marmeon/compare/v0.1.2...v${options.to ?? '0.1.3'}`,
    '',
  ].join('\n');
}

const fixes = [`Escape the cookie name by @max in ${PR}/12`, `Close the socket on abort by @max in ${PR}/13`];

interface World {
  branch?: string;
  dirty?: boolean;
  head?: string;
  origin?: string;
  previous?: string;
  /** The last tag of any kind, a release candidate included; defaults to `previous`. */
  lastTag?: string;
  /** Tags origin knows (`ls-remote`). */
  remoteTags?: string[];
  /** Tags in the local clone (after the fetch). */
  localTags?: string[];
  /** Tags not reachable from HEAD, each with the CHANGELOG of the `core` package at that tag. */
  unreachable?: Record<string, string>;
  /** The notes `gh` returns, by the `tag_name` it is asked for; the default entry answers every other tag. */
  generate: Record<string, string>;
  /** Answers the n-th (0-based) generate call instead of `generate`. */
  sequence?: string[];
  /** A merged release commit: what `git log` finds and its first parent. */
  releaseCommit?: { commit: string; parent: string };
}

const HEAD = 'a'.repeat(40);

function fake(world: World) {
  const calls: string[][] = [];
  const run: Runner = (command, args) => {
    calls.push([command, ...args]);
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    const joined = args.join(' ');

    if (command === 'gh') {
      const tag = args.find((arg) => arg.startsWith('tag_name='))!.slice('tag_name='.length);
      const nth = calls.filter((call) => call[0] === 'gh').length - 1;

      return ok(world.sequence?.[nth] ?? world.generate[tag] ?? world.generate.default);
    }

    if (joined === 'status --porcelain') return ok(world.dirty ? ' M file\n' : '');
    if (joined === 'branch --show-current') return ok(`${world.branch ?? 'main'}\n`);
    if (joined === 'fetch origin --tags') return ok();
    if (joined === 'rev-parse HEAD') return ok(`${world.head ?? HEAD}\n`);
    if (args[0] === 'log')
      return world.releaseCommit ? ok(`${world.releaseCommit.commit}\n`) : { status: 0, stdout: '', stderr: '' };
    if (world.releaseCommit && joined === `rev-parse ${world.releaseCommit.commit}^1`)
      return ok(`${world.releaseCommit.parent}\n`);
    if (args[0] === 'rev-parse') return ok(`${world.origin ?? world.head ?? HEAD}\n`);
    if (args[0] === 'describe')
      return ok(`${(args.includes('--exclude') ? undefined : world.lastTag) ?? world.previous ?? 'v0.1.2'}\n`);
    if (args[0] === 'ls-remote')
      return ok((world.remoteTags ?? []).includes(args[3]!.replace('refs/tags/', '')) ? `abc\t${args[3]}\n` : '');
    if (args[0] === 'tag' && args.includes('--no-merged')) return ok(Object.keys(world.unreachable ?? {}).join('\n'));
    if (args[0] === 'tag') return ok((world.localTags ?? []).filter((tag) => tag === args[2]).join('\n'));
    if (args[0] === 'show') {
      const text = world.unreachable?.[args[1]!.split(':')[0]!];

      return text === undefined || !args[1]!.includes('/core/') ? { status: 128, stdout: '', stderr: 'missing' } : ok(text);
    }

    throw new Error(`unexpected call: ${command} ${joined}`);
  };

  return {
    run,
    calls,
    generated: () => calls.filter((call) => call[0] === 'gh').map((call) => call.find((arg) => arg.startsWith('tag_name='))!),
  };
}

const SHORTS = ['core', 'http'];

/** A repository with two packages at `version`, each with a CHANGELOG that has the old releases. */
function repository(version = '0.1.2', extra: { changelog?: (short: string) => string; upgrading?: string } = {}) {
  const dir = tempDir('marmeon-release-prepare-');

  for (const short of SHORTS) {
    mkdirSync(join(dir, 'packages', short), { recursive: true });
    writeFileSync(
      join(dir, 'packages', short, 'package.json'),
      `{\n  "name": "@marmeon/${short}",\n  "version": "${version}",\n  "dependencies": {\n    "x": "1.0.0"\n  }\n}\n`,
    );
    writeFileSync(
      join(dir, 'packages', short, 'CHANGELOG.md'),
      extra.changelog?.(short) ??
        `# @marmeon/${short}\n\n## 0.1.2\n\nNo changes in this release.\n\n## 0.1.1\n\n- f56608b: Publish through the workflow.\n`,
    );
  }

  writeFileSync(join(dir, 'UPGRADING.md'), extra.upgrading ?? '# Upgrading\n\nIntro.\n');
  const read = (path: string) => readFileSync(join(dir, path), 'utf8');

  return { dir, read };
}

/** The files under the `src` of each package of a fixture, as the deprecation check reads them (the fixture is no git repository). */
function sourceFiles(dir: string) {
  const files: { path: string; text: string }[] = [];
  const walk = (path: string) => {
    for (const entry of readdirSync(join(dir, path), { withFileTypes: true })) {
      if (entry.isDirectory()) walk(`${path}/${entry.name}`);
      else files.push({ path: `${path}/${entry.name}`, text: readFileSync(join(dir, path, entry.name), 'utf8') });
    }
  };

  for (const short of SHORTS) if (existsSync(join(dir, 'packages', short, 'src'))) walk(`packages/${short}/src`);

  return files;
}

function go(
  repo: { dir: string },
  world: World,
  dryRun = false,
  flags: { rc?: boolean; major?: boolean; replace?: boolean } = {},
) {
  const runner = fake(world);
  const log: string[] = [];
  const result = prepare({
    root: repo.dir,
    run: runner.run,
    dryRun,
    ...flags,
    files: () => sourceFiles(repo.dir),
    log: (line) => log.push(line),
  });

  return { ...runner, result, log };
}

describe('parseNotes and sectionBody', () => {
  it('reads a categorised response and writes the section text', () => {
    const body = notes({
      breaking: [`Drop the legacy cookie option by @max in ${PR}/20`],
      fix: fixes,
      contributors: [`@newbie made their first contribution in ${PR}/13`],
      to: '0.2.0',
    });
    const parsed = parseNotes(body);

    expect(parsed.entries.get('breaking')).toEqual([`Drop the legacy cookie option by @max in ${PR}/20`]);
    expect(parsed.entries.get('fix')).toEqual(fixes);
    expect(parsed.unlabelled).toEqual([]);
    expect(parsed.contributors).toEqual([`@newbie made their first contribution in ${PR}/13`]);
    expect(sectionBody(parsed)).toBe(
      [
        '### Breaking changes',
        '',
        `- Drop the legacy cookie option by @max in ${PR}/20`,
        '',
        '### Fixes',
        '',
        `- Escape the cookie name by @max in ${PR}/12`,
        `- Close the socket on abort by @max in ${PR}/13`,
        '',
        '### New contributors',
        '',
        `- @newbie made their first contribution in ${PR}/13`,
        '',
        '**Full Changelog**: https://github.com/marmeon/marmeon/compare/v0.1.2...v0.2.0',
      ].join('\n'),
    );
  });

  it('reads a Security hardening block and puts it after Breaking changes and before Features, whatever the response order', () => {
    const hardening = `Refuse the old token form by @max in ${PR}/30`;
    const parsed = parseNotes(
      `## What's Changed\n### Features\n* Feat by @a in https://x/pull/2\n### Security hardening\n* ${hardening}\n### Breaking changes\n* Break by @a in https://x/pull/1\n`,
    );

    expect(parsed.entries.get('hardening')).toEqual([hardening]);
    expect(sectionBody(parsed)).toBe(
      [
        '### Breaking changes',
        '',
        '- Break by @a in https://x/pull/1',
        '',
        '### Security hardening',
        '',
        `- ${hardening}`,
        '',
        '### Features',
        '',
        '- Feat by @a in https://x/pull/2',
      ].join('\n'),
    );
  });

  it('puts the categories in their fixed order whatever the response order', () => {
    const parsed = parseNotes(
      "## What's Changed\n### Documentation\n* Doc by @a in https://x/pull/1\n### Features\n* Feat by @a in https://x/pull/2\n",
    );

    expect(sectionBody(parsed)).toBe(
      '### Features\n\n- Feat by @a in https://x/pull/2\n\n### Documentation\n\n- Doc by @a in https://x/pull/1',
    );
  });

  it('collects the unlabelled pull requests apart', () => {
    expect(parseNotes(notes({ unlabelled: [`Mystery by @max in ${PR}/9`] })).unlabelled).toEqual([`Mystery by @max in ${PR}/9`]);
  });

  it('refuses an unknown category and a flat list', () => {
    expect(() => parseNotes("## What's Changed\n### Chores\n* a\n")).toThrow(/Unknown category/);
    expect(() => parseNotes("## What's Changed\n* A flat list by @a in https://x/pull/1\n")).toThrow(/outside any category/);
  });
});

describe('prepare', () => {
  it('prints the release commit with a sign-off, as the DCO check demands', () => {
    const { log } = go(repository(), { generate: { default: notes({ fix: fixes }) } });
    const next = log.at(-1)!;

    expect(next).toContain('  git commit -s -m "Release 0.1.3"');
    expect(next).toContain('git add -A, git commit -s, pnpm run ci');
    expect(next).not.toMatch(/git commit(?! -s)/);
  });

  it('makes 0.1.3 from fixes: versions, identical sections, nothing else touched', () => {
    const repo = repository();
    const { generated, result } = go(repo, { generate: { default: notes({ fix: fixes }) } });

    expect(result).toMatchObject({ version: '0.1.3', bump: 'patch', previous: '0.1.2' });
    expect(generated()).toEqual(['tag_name=v0.1.3']);
    for (const short of SHORTS) {
      expect(repo.read(`packages/${short}/package.json`)).toBe(
        `{\n  "name": "@marmeon/${short}",\n  "version": "0.1.3",\n  "dependencies": {\n    "x": "1.0.0"\n  }\n}\n`,
      );
      const changelog = repo.read(`packages/${short}/CHANGELOG.md`);

      expect(changelog.startsWith(`# @marmeon/${short}\n\n## 0.1.3\n\n### Fixes\n\n- Escape the cookie name`)).toBe(true);
      expect(changelog).toContain('\n\n## 0.1.2\n\nNo changes in this release.\n\n## 0.1.1\n');
    }

    expect(repo.read('packages/core/CHANGELOG.md').split('## 0.1.3')[1]!.split('## 0.1.2')[0]).toBe(
      repo.read('packages/http/CHANGELOG.md').split('## 0.1.3')[1]!.split('## 0.1.2')[0],
    );
    expect(repo.read('UPGRADING.md')).toBe('# Upgrading\n\nIntro.\n');
    expect(repo.read('.github/release-base')).toBe(`0.1.3 ${'a'.repeat(40)}\n`);
  });

  it('writes the first section into a heading-only CHANGELOG of a package that is new, the same section as everywhere', () => {
    const repo = repository('0.1.2', {
      changelog: (short) =>
        short === 'http' ? '# @marmeon/http\n\n' : `# @marmeon/${short}\n\n## 0.1.2\n\nNo changes in this release.\n`,
    });

    go(repo, { generate: { default: notes({ fix: fixes }) } });
    const section = (text: string) => text.split('## 0.1.3')[1]!.split('## 0.1.2')[0]!.trim();

    expect(
      repo.read('packages/http/CHANGELOG.md').startsWith('# @marmeon/http\n\n## 0.1.3\n\n### Fixes\n\n- Escape the cookie name'),
    ).toBe(true);
    expect(repo.read('packages/http/CHANGELOG.md')).not.toContain('## 0.1.2');
    expect(section(repo.read('packages/http/CHANGELOG.md'))).toBe(section(repo.read('packages/core/CHANGELOG.md')));
    expect(repo.read('.github/released-packages')).toBe('@marmeon/core\n@marmeon/http\n');
  });

  it('makes 0.2.0 from a breaking pull request, asks for the notes again and writes the UPGRADING heading', () => {
    const repo = repository();
    const breaking = [`Drop the legacy cookie option by @max in ${PR}/20`];
    const { generated, result } = go(repo, {
      generate: { default: notes({ breaking, fix: fixes }), 'v0.2.0': notes({ breaking, fix: fixes, to: '0.2.0' }) },
    });

    expect(result).toMatchObject({ version: '0.2.0', bump: 'minor' });
    expect(generated()).toEqual(['tag_name=v0.1.3', 'tag_name=v0.2.0']);
    expect(repo.read('packages/core/package.json')).toContain('"version": "0.2.0"');
    expect(repo.read('packages/core/CHANGELOG.md')).toContain('compare/v0.1.2...v0.2.0');
    const upgrading = repo.read('UPGRADING.md');

    expect(upgrading).toContain(
      '## Upgrading to 0.2.0 from 0.1.2\n\n<!-- One entry per breaking pull request: #20 Drop the legacy cookie option — then list',
    );
    expect(upgrading.startsWith('# Upgrading\n\nIntro.\n\n## Upgrading to 0.2.0')).toBe(true);
  });

  it('puts the new UPGRADING section above the older ones and leaves an existing section of the version alone', () => {
    const older = '# Upgrading\n\n## Upgrading to 0.2.0 from 0.1.2\n\nOlder text.\n';
    const repo = repository('0.2.0', {
      upgrading: older,
      changelog: (short) => `# @marmeon/${short}\n\n## 0.2.0\n\nold\n\n## 0.1.2\n\nx\n`,
    });

    go(repo, {
      previous: 'v0.1.2',
      generate: { default: notes({ breaking: [`Break by @a in ${PR}/1`], fix: fixes, to: '0.2.0' }) },
    });
    expect(repo.read('UPGRADING.md')).toBe(older);
    expect(repo.read('packages/core/CHANGELOG.md')).not.toContain('old');

    const stacked = repository('0.2.0', { upgrading: '# Upgrading\n\n## Upgrading to 0.2.0 from 0.1.2\n\nText.\n' });

    go(stacked, { previous: 'v0.2.0', generate: { default: notes({ breaking: [`Break by @a in ${PR}/1`], to: '0.3.0' }) } });
    expect(stacked.read('UPGRADING.md')).toMatch(
      /^# Upgrading\n\n## Upgrading to 0\.3\.0 from 0\.2\.0\n\n<!-- .* -->\n\n## Upgrading to 0\.2\.0 from 0\.1\.2\n\nText\.\n$/s,
    );
  });

  it('prepares the same version again: previous tag to HEAD, versions untouched, section replaced', () => {
    const repo = repository('0.1.3', {
      changelog: (short) =>
        `# @marmeon/${short}\n\n## 0.1.3\n\n### Fixes\n\n- Escape the cookie name by @max in ${PR}/12\n\n**Full Changelog**: x\n\n## 0.1.2\n\nNo changes in this release.\n`,
    });
    const before = repo.read('packages/core/package.json');
    const late = [...fixes, `Fix the late bug by @max in ${PR}/15`];
    const { generated, result, calls } = go(repo, { generate: { default: notes({ fix: late }) } });

    expect(result.version).toBe('0.1.3');
    expect(generated()).toEqual(['tag_name=v0.1.3']);
    expect(calls.find((call) => call[0] === 'gh')).toContain('previous_tag_name=v0.1.2');
    expect(calls.some((call) => call[1] === 'ls-remote')).toBe(true);
    expect(repo.read('packages/core/package.json')).toBe(before);
    const changelog = repo.read('packages/core/CHANGELOG.md');

    expect(changelog.match(/## 0\.1\.3/g)).toHaveLength(1);
    expect(changelog).toContain('Fix the late bug');
    expect(changelog).toContain('\n\n## 0.1.2\n\nNo changes');
  });

  it('refuses a second preparation that changes nothing once its release commit is merged, and allows it before', () => {
    const repo = repository();
    const world = { generate: { default: notes({ fix: fixes }) } };

    go(repo, world);
    const first = repo.read('packages/core/CHANGELOG.md');
    const merged = { commit: 'd'.repeat(40), parent: HEAD };

    expect(() => go(repo, { ...world, releaseCommit: merged })).toThrow(
      /Nothing new since the last preparation of 0\.1\.3 — the release commit on main is ready: start the Release workflow/,
    );
    expect(repo.read('packages/core/CHANGELOG.md')).toBe(first);
    // main moved before the release was merged: the release commit's parent is not the recorded base, so a new base is worth a pull request
    go(repo, { ...world, head: 'e'.repeat(40), releaseCommit: { ...merged, parent: 'f'.repeat(40) } });
    expect(repo.read('.github/release-base')).toBe(`0.1.3 ${'e'.repeat(40)}\n`);
  });

  it('prepares again when only the commit changed: the base moves, the CHANGELOGs stay', () => {
    const repo = repository();
    const world = { generate: { default: notes({ fix: fixes }) } };

    go(repo, world);
    const changelog = repo.read('packages/core/CHANGELOG.md');
    const moved = 'c'.repeat(40);

    go(repo, { ...world, head: moved });
    expect(repo.read('.github/release-base')).toBe(`0.1.3 ${moved}\n`);
    expect(repo.read('packages/core/CHANGELOG.md')).toBe(changelog);
  });

  it('refuses a version that is already tagged locally', () => {
    expect(() => go(repository(), { localTags: ['v0.1.3'], generate: { default: notes({ fix: fixes }) } })).toThrow(
      /v0\.1\.3 is already tagged/,
    );
  });

  it('judges the notes it writes: a pull request unlabelled or made breaking between the two calls is caught', () => {
    const breaking = [`Break by @a in ${PR}/1`];

    expect(() =>
      go(repository(), {
        generate: {},
        sequence: [
          notes({ breaking, fix: fixes }),
          notes({ breaking, fix: fixes, unlabelled: [`Late by @a in ${PR}/2`], to: '0.2.0' }),
        ],
      }),
    ).toThrow(/Label these pull requests[\s\S]*Late/);
    expect(() => go(repository(), { generate: {}, sequence: [notes({ fix: fixes }), notes({ fix: fixes })] })).not.toThrow();
    expect(() => go(repository('0.1.2'), { branch: '0.1.x', generate: {}, sequence: [notes({ fix: fixes })] })).not.toThrow();
  });

  it('turns an untagged 0.1.3 into 0.2.0 when a breaking pull request came in, dropping the 0.1.3 section', () => {
    const repo = repository();

    go(repo, { generate: { default: notes({ fix: fixes }) } });
    const breaking = [`Drop it by @max in ${PR}/30`];

    go(repo, { generate: { default: notes({ breaking, fix: fixes }), 'v0.2.0': notes({ breaking, fix: fixes, to: '0.2.0' }) } });
    const changelog = repo.read('packages/core/CHANGELOG.md');

    expect(changelog).not.toContain('## 0.1.3');
    expect(changelog).toContain('## 0.2.0');
    expect(repo.read('packages/http/package.json')).toContain('"version": "0.2.0"');
  });

  it('refuses when an UPGRADING section of an untagged version is left behind', () => {
    const repo = repository('0.1.3', {
      upgrading: '# Upgrading\n\n## Upgrading to 0.2.0 from 0.1.2\n\nText.\n',
      changelog: (short) => `# @marmeon/${short}\n\n## 0.1.3\n\nold\n\n## 0.1.2\n\nx\n`,
    });

    expect(() => go(repo, { generate: { default: notes({ fix: fixes }) } })).toThrow(
      /Upgrading to 0\.2\.0 from 0\.1\.2.*makes 0\.1\.3/s,
    );
  });

  it('refuses when an UPGRADING section of a version prepared too high is left behind, and comes down when there is none', () => {
    const changelog = (short: string) => `# @marmeon/${short}\n\n## 0.2.0\n\nold\n\n## 0.1.2\n\nx\n`;
    const left = repository('0.2.0', { upgrading: '# Upgrading\n\n## Upgrading to 0.2.0 from 0.1.2\n\nText.\n', changelog });

    expect(() => go(left, { generate: { default: notes({ fix: fixes }) } })).toThrow(
      /Upgrading to 0\.2\.0 from 0\.1\.2.*makes 0\.1\.3/s,
    );
    expect(go(repository('0.2.0', { changelog }), { generate: { default: notes({ fix: fixes }) } }).result.version).toBe('0.1.3');
  });

  it('refuses when the packages are at a version that is already tagged on origin', () => {
    const repo = repository('0.1.3');

    expect(() => go(repo, { remoteTags: ['v0.1.3'], generate: { default: notes({ fix: fixes }) } })).toThrow(
      /v0\.1\.3 is tagged on origin/,
    );
  });

  it('refuses packages below the last tag and packages that disagree', () => {
    expect(() => go(repository('0.1.1'), { generate: { default: notes({ fix: fixes }) } })).toThrow(/below the last tag/);
    const repo = repository();

    writeFileSync(join(repo.dir, 'packages/http/package.json'), '{\n  "name": "@marmeon/http",\n  "version": "0.1.0"\n}\n');
    expect(() => go(repo, { generate: { default: notes({ fix: fixes }) } })).toThrow(/do not share one version/);
  });

  it('refuses unlabelled pull requests naming them, and a release with nothing to ship', () => {
    const mystery = `Mystery by @max in ${PR}/9`;

    expect(() => go(repository(), { generate: { default: notes({ fix: fixes, unlabelled: [mystery] }) } })).toThrow(
      new RegExp(`Label these pull requests[\\s\\S]*${mystery}`),
    );
    expect(() => go(repository(), { generate: { default: notes({ unlabelled: [mystery] }) } })).toThrow(
      /breaking, hardening, feature, fix, docs or internal/,
    );
    expect(() => go(repository(), { generate: { default: notes() } })).toThrow(/Nothing to release since v0\.1\.2/);
  });

  it('does not let a title delete lines or hide the rest of the section', () => {
    const body = notes({
      fix: [`Render <!-- in docs by @a in ${PR}/5`, `Close --> handling by @a in ${PR}/6`],
      unlabelled: [`Mystery by @max in ${PR}/9`],
    });

    expect(parseNotes(body).unlabelled).toEqual([`Mystery by @max in ${PR}/9`]);
    expect(parseNotes(body).entries.get('fix')).toHaveLength(2);
    const text = sectionBody(parseNotes(notes({ fix: [`Render <!-- in docs by @a in ${PR}/5`] })));

    expect(text).not.toContain('<!--');
    expect(text).toContain('Render &lt;!-- in docs');
    const code = sectionBody(parseNotes(notes({ fix: ['Fix `<Form>` and <b> by @a in x', 'Fix `a <!-- b` by @a in y'] })));

    expect(code).toContain('- Fix `<Form>` and &lt;b> by @a in x');
    expect(code).toContain('- Fix `a &lt;!-- b` by @a in y');
    expect(() => go(repository(), { generate: { default: body } })).toThrow(/Label these pull requests[\s\S]*Mystery/);
  });

  it('keeps the UPGRADING placeholder one comment whatever a title holds', () => {
    const repo = repository();
    const breaking = [`Drop --> the <!-- option by @max in ${PR}/20`];

    go(repo, { generate: { default: notes({ breaking }), 'v0.2.0': notes({ breaking, to: '0.2.0' }) } });
    const comment = repo.read('UPGRADING.md').split('## Upgrading to 0.2.0 from 0.1.2')[1]!;

    expect(comment.match(/-->/g)).toHaveLength(1);
    expect(comment.match(/<!--/g)).toHaveLength(1);
    expect(comment).toContain('#20 Drop - the &lt;!- option');

    const guarded = repository('1.3.0', { changelog: (short) => `# @marmeon/${short}\n\n## 1.3.0\n\nx\n` });
    const hardening = [`Refuse --> the <!-- form -- by @max in ${PR}/40`];

    go(guarded, { previous: 'v1.3.0', generate: { default: notes({ hardening }) } });
    const step = guarded.read('UPGRADING.md').split('### Security hardening')[1]!;

    expect(step.match(/-->/g)).toHaveLength(1);
    expect(step.match(/<!--/g)).toHaveLength(1);
    expect(step).toContain('#40 Refuse - the &lt;!- form - ');
  });

  it('makes a patch from a hardening, on main and on the maintenance branch', () => {
    const hardening = [`Refuse the old token form by @max in ${PR}/30`];
    const at130 = () => repository('1.3.0', { changelog: (short) => `# @marmeon/${short}\n\n## 1.3.0\n\nx\n` });

    for (const branch of ['main', '1.x']) {
      const repo = at130();
      const { result, log } = go(repo, {
        branch,
        previous: 'v1.3.0',
        generate: { default: notes({ hardening, to: '1.3.1' }) },
      });

      expect(result, branch).toMatchObject({ version: '1.3.1', bump: 'patch', previous: '1.3.0' });
      expect(log, branch).toContain(
        'Version 1.3.1 (patch; no breaking pull request; hardening: #30 Refuse the old token form), from v1.3.0.',
      );
      expect(repo.read('packages/core/CHANGELOG.md'), branch).toContain('### Security hardening\n\n- Refuse the old token form');
    }
  });

  describe('the Security hardening step of the upgrade guide', () => {
    const hardening = [`Refuse the old token form by @max in ${PR}/40`];
    const older = '## Upgrading to 1.3.0 from 1.2.3\n\n#### Low: an older change\n\nText.\n';
    const step = (text: string) => text.match(/### Security hardening/g)?.length ?? 0;
    const at130 = (upgrading: string, version = '1.3.0') =>
      repository(version, {
        upgrading,
        changelog: (short) => `# @marmeon/${short}\n\n## ${version}\n\nx\n\n## 1.2.3\n\nx\n`,
      });
    const world = (branch = 'main') => ({
      branch,
      previous: 'v1.3.0',
      generate: { default: notes({ hardening, fix: fixes, to: '1.3.1' }) },
    });

    it('writes the section, the step and its placeholder for a patch, on main and on the maintenance branch', () => {
      for (const branch of ['main', '1.x']) {
        const repo = at130(`# Upgrading\n\nIntro.\n\n${older}`);
        const { log } = go(repo, world(branch));
        const upgrading = repo.read('UPGRADING.md');

        expect(upgrading, branch).toMatch(
          /^# Upgrading\n\nIntro\.\n\n## Upgrading to 1\.3\.1 from 1\.3\.0\n\n### Security hardening\n\n<!-- One entry per hardening pull request: #40 Refuse the old token form — then list .* -->\n\n## Upgrading to 1\.3\.0 from 1\.2\.3\n\n#### Low: an older change\n\nText\.\n$/,
        );
        expect(repo.read('packages/core/CHANGELOG.md').indexOf('### Security hardening'), branch).toBeLessThan(
          repo.read('packages/core/CHANGELOG.md').indexOf('### Fixes'),
        );
        expect(log.join('\n'), branch).toContain('hardening: #40 Refuse the old token form');
        expect(log.join('\n'), branch).toContain('one entry per hardening pull request');
      }
    });

    it('puts the hardening step after the breaking placeholder in a breaking release, and asks for both', () => {
      const repo = repository();
      const breaking = [`Drop the legacy cookie option by @max in ${PR}/20`];
      const { log } = go(repo, {
        generate: {
          default: notes({ breaking, hardening }),
          'v0.2.0': notes({ breaking, hardening, to: '0.2.0' }),
        },
      });
      const section = repo.read('UPGRADING.md').split('## Upgrading to 0.2.0 from 0.1.2')[1]!;

      expect(section.indexOf('One entry per breaking pull request')).toBeGreaterThan(-1);
      expect(section.indexOf('One entry per breaking pull request')).toBeLessThan(section.indexOf('### Security hardening'));
      expect(section.indexOf('### Security hardening')).toBeLessThan(section.indexOf('One entry per hardening pull request'));
      expect(log.join('\n')).toContain(
        'Replace the placeholders with one entry per breaking pull request and one entry per hardening pull request under "### Security hardening"',
      );
    });

    it('appends the step to a section of the release that has none, and leaves one that has it alone', () => {
      const without = `# Upgrading\n\n## Upgrading to 1.3.1 from 1.3.0\n\n### Other\n\n#### Low: written ahead\n\nText.\n\n${older}`;
      const repo = at130(without);

      go(repo, world());
      expect(repo.read('UPGRADING.md')).toMatch(
        /^# Upgrading\n\n## Upgrading to 1\.3\.1 from 1\.3\.0\n\n### Other\n\n#### Low: written ahead\n\nText\.\n\n### Security hardening\n\n<!-- One entry per hardening pull request: #40 .* -->\n\n## Upgrading to 1\.3\.0 from 1\.2\.3\n\n#### Low: an older change\n\nText\.\n$/,
      );

      const only = at130('# Upgrading\n\n## Upgrading to 1.3.1 from 1.3.0\n\n### Other\n\nText.\n');

      go(only, world());
      expect(only.read('UPGRADING.md')).toMatch(
        /^# Upgrading\n\n## Upgrading to 1\.3\.1 from 1\.3\.0\n\n### Other\n\nText\.\n\n### Security hardening\n\n<!-- One entry per hardening pull request: #40 [^\n]* -->\n$/,
      );

      const has = `# Upgrading\n\n## Upgrading to 1.3.1 from 1.3.0\n\n### Security hardening\n\n#### Low: refuse the old token form\n\nText.\n\n${older}`;
      const kept = at130(has);
      const { log } = go(kept, world());

      expect(kept.read('UPGRADING.md')).toBe(
        has.replace(
          '### Security hardening\n\n',
          '### Security hardening\n\n<!-- Hardening pull requests of this release: #40 Refuse the old token form — check that each has an entry here, then delete this comment. List the anchors in UPGRADING_ANCHORS of scripts/check-release.ts. -->\n\n',
        ),
      );
      expect(log.join('\n')).toContain('Replace the placeholder with a check that each hardening pull request has its entry');
    });

    it('names every hardening pull request under a step that has entries already, and replaces its own placeholder instead of doubling it', () => {
      const has = `# Upgrading\n\n## Upgrading to 1.3.1 from 1.3.0\n\n### Security hardening\n\n#### Low: refuse the old token form\n\nText.\n\n${older}`;
      const repo = at130(has);
      const both = [...hardening, `Refuse the old cookie form by @max in ${PR}/42`];
      const state = { branch: 'main', previous: 'v1.3.0', generate: { default: notes({ hardening: both, to: '1.3.1' }) } };

      go(repo, state);
      const text = repo.read('UPGRADING.md');

      expect(text).toBe(
        `# Upgrading\n\n## Upgrading to 1.3.1 from 1.3.0\n\n### Security hardening\n\n<!-- Hardening pull requests of this release: #40 Refuse the old token form, #42 Refuse the old cookie form — check that each has an entry here, then delete this comment. List the anchors in UPGRADING_ANCHORS of scripts/check-release.ts. -->\n\n#### Low: refuse the old token form\n\nText.\n\n${older}`,
      );
      go(repo, state);
      expect(repo.read('UPGRADING.md')).toBe(text);
      expect(text.match(/<!--/g)).toHaveLength(1);
      // The first run's own placeholder (a step written with one entry per pull request) is replaced as well.
      const fresh = at130(`# Upgrading\n\n${older}`);

      go(fresh, state);
      go(fresh, state);
      expect(fresh.read('UPGRADING.md').match(/<!--/g)).toHaveLength(1);
      expect(fresh.read('UPGRADING.md')).toContain('#40 Refuse the old token form, #42 Refuse the old cookie form');
    });

    it('takes a step with trailing spaces, or one that ends the file without a newline, for the step', () => {
      for (const ending of ['### Security hardening  \n', '### Security hardening']) {
        const repo = at130(`# Upgrading\n\n## Upgrading to 1.3.1 from 1.3.0\n\n${ending}`);

        go(repo, world());
        const text = repo.read('UPGRADING.md');

        expect(step(text), JSON.stringify(ending)).toBe(1);
        expect(text, JSON.stringify(ending)).toMatch(
          /^### Security hardening *\n\n<!-- Hardening pull requests of this release: #40 [^\n]* -->\n$/m,
        );
        expect(text.endsWith('-->\n'), JSON.stringify(ending)).toBe(true);
      }
    });

    it('does not take a longer heading or a phrase for the step', () => {
      const other = `# Upgrading\n\n## Upgrading to 1.3.1 from 1.3.0\n\n### Security hardening of the tokens\n\nThe Security hardening of 1.3.1 in words.\n\n${older}`;
      const repo = at130(other);

      go(repo, world());
      const text = repo.read('UPGRADING.md');

      expect(text).toContain(
        '### Security hardening of the tokens\n\nThe Security hardening of 1.3.1 in words.\n\n### Security hardening\n\n<!-- One entry per hardening pull request: #40',
      );
    });

    it('writes nothing for a candidate, even when its release has a section written ahead', () => {
      const ahead = `# Upgrading\n\n## Upgrading to 1.3.1 from 1.3.0\n\n### Other\n\nText.\n\n${older}`;

      for (const upgrading of [`# Upgrading\n\n${older}`, ahead]) {
        const repo = at130(upgrading);
        const { result } = go(repo, world(), false, { rc: true });

        expect(result.version).toBe('1.3.1-rc.1');
        expect(repo.read('UPGRADING.md')).toBe(upgrading);
      }
    });

    it('moves the section of a rejected release with the step to its replacement and adds no second step', () => {
      const guide = `# Upgrading\n\n## Upgrading to 1.3.1 from 1.3.0\n\n### Security hardening\n\n#### Low: refuse the old token form\n\nText.\n`;
      const repo = repository('1.3.1', {
        upgrading: guide,
        changelog: (short) => `# @marmeon/${short}\n\n## 1.3.1\n\nrejected\n\n## 1.3.0\n\nx\n`,
      });
      const { result, log } = go(repo, { previous: 'v1.3.0', generate: { default: notes({ hardening, to: '1.3.2' }) } }, false, {
        replace: true,
      });

      expect(result.version).toBe('1.3.2');
      expect(repo.read('UPGRADING.md')).toBe(
        '# Upgrading\n\n## Upgrading to 1.3.2 from 1.3.0\n\n### Security hardening\n\n<!-- Hardening pull requests of this release: #40 Refuse the old token form — check that each has an entry here, then delete this comment. List the anchors in UPGRADING_ANCHORS of scripts/check-release.ts. -->\n\n#### Low: refuse the old token form\n\nText.\n',
      );
      expect(step(repo.read('UPGRADING.md'))).toBe(1);
      expect(log.join('\n')).toContain('rename UPGRADING_ANCHORS["1.3.1"] in scripts/check-release.ts to "1.3.2"');
    });
  });

  it('refuses a breaking pull request on a maintenance branch', () => {
    const repo = repository();

    expect(() => go(repo, { branch: '0.1.x', generate: { default: notes({ breaking: [`Break by @a in ${PR}/1`] }) } })).toThrow(
      /0\.1\.x releases 0\.1 fixes only/,
    );
    expect(go(repository(), { branch: '0.1.x', generate: { default: notes({ fix: fixes }) } }).result.version).toBe('0.1.3');
  });

  it('adds the sections of tags HEAD does not reach on main, in version order', () => {
    const repo = repository('0.1.3', {
      changelog: (short) => `# @marmeon/${short}\n\n## 0.1.3\n\nold\n\n## 0.1.2\n\nNo changes.\n`,
    });
    const breaking = [`Break by @a in ${PR}/1`];

    go(repo, {
      unreachable: { 'v0.1.4': '# @marmeon/core\n\n## 0.1.4\n\nBackported fix.\n\n## 0.1.3\n\nold\n' },
      generate: { default: notes({ breaking }), 'v0.2.0': notes({ breaking, to: '0.2.0' }) },
    });
    const versions = [...repo.read('packages/core/CHANGELOG.md').matchAll(/^## (\S+)$/gm)].map((match) => match[1]);

    expect(versions).toEqual(['0.2.0', '0.1.4', '0.1.2']);
    expect(repo.read('packages/core/CHANGELOG.md')).toContain('Backported fix.');
    // http has no such section at the tag (the fake shows only core's file): nothing added there
    expect([...repo.read('packages/http/CHANGELOG.md').matchAll(/^## (\S+)$/gm)].map((match) => match[1])).toEqual([
      '0.2.0',
      '0.1.2',
    ]);
  });

  it('starts a CHANGELOG for a package without one', () => {
    const repo = repository();

    rmSync(join(repo.dir, 'packages/http/CHANGELOG.md'));
    go(repo, { generate: { default: notes({ fix: fixes }) } });
    expect(repo.read('packages/http/CHANGELOG.md').startsWith('# @marmeon/http\n\n## 0.1.3\n\n### Fixes')).toBe(true);
  });

  it('refuses a dirty tree, a HEAD that is not origin and any other branch', () => {
    const world = { generate: { default: notes({ fix: fixes }) } };

    expect(() => go(repository(), { ...world, dirty: true })).toThrow(/not clean/);
    expect(() => go(repository(), { ...world, head: 'aaa', origin: 'bbb' })).toThrow(/HEAD is not origin\/main/);
    expect(() => go(repository(), { ...world, branch: 'feature/x' })).toThrow(/not on "feature\/x"/);
  });

  it('writes nothing on a dry run', () => {
    const repo = repository();
    const { result, log } = go(repo, { generate: { default: notes({ fix: fixes }) } }, true);

    expect(result.version).toBe('0.1.3');
    expect(log.join('\n')).toContain('Dry run');
    expect(repo.read('packages/core/package.json')).toContain('"version": "0.1.2"');
    expect(repo.read('packages/core/CHANGELOG.md')).not.toContain('0.1.3');
  });
});

describe('prepare — deprecations that are due', () => {
  const tag = (removedIn: string) =>
    `export const old = 1;\n/**\n * @deprecated Use {@link next} instead. Removed in ${removedIn}; docs/forms.md#remembering-input.\n */\nexport const legacy = 2;\n`;
  const withTag = (version: string, removedIn: string) => {
    const repo = repository(version, { changelog: (short) => `# @marmeon/${short}\n\n## ${version}\n\nx\n` });

    mkdirSync(join(repo.dir, 'packages/core/src'), { recursive: true });
    writeFileSync(join(repo.dir, 'packages/core/src/legacy.ts'), tag(removedIn));

    return repo;
  };
  const breaking = [`Break by @a in ${PR}/1`];

  it('refuses a breaking release that a deprecation is due in, and names the file and line', () => {
    const repo = withTag('0.4.1', '0.5');
    const world = { previous: 'v0.4.1', generate: { default: notes({ breaking, to: '0.5.0' }) } };

    expect(() => go(repo, world)).toThrow(
      /These deprecations are due in 0\.5\.0:\n  - packages\/core\/src\/legacy\.ts:3: @deprecated Use/,
    );
    expect(repo.read('packages/core/package.json')).toContain('"version": "0.4.1"');
  });

  it('refuses a dry run the same way', () => {
    const repo = withTag('0.4.1', '0.5');

    expect(() => go(repo, { previous: 'v0.4.1', generate: { default: notes({ breaking, to: '0.5.0' }) } }, true)).toThrow(
      /due in 0\.5\.0/,
    );
  });

  it('refuses a deprecation that a major release removes, and allows one for a later version', () => {
    const major = (removedIn: string) => withTag('1.2.0', removedIn);
    const world = { previous: 'v1.2.0', generate: { default: notes({ breaking, to: '2.0.0' }) } };

    expect(() => go(major('2.0'), world)).toThrow(/due in 2\.0\.0/);
    expect(go(major('2.1'), world).result.version).toBe('2.0.0');
  });

  it('refuses an overdue deprecation in a patch release too, and allows one for a later version', () => {
    const world = { previous: 'v0.4.1', generate: { default: notes({ fix: fixes, to: '0.4.2' }) } };

    expect(() => go(withTag('0.4.1', '0.3'), world)).toThrow(/due in 0\.4\.2/);
    expect(go(withTag('0.4.1', '0.5'), world).result.version).toBe('0.4.2');
  });
});

describe('prepare — 1.0 and release candidates', () => {
  const at093 = (version = '0.9.3') =>
    repository(version, {
      changelog: (short) => `# @marmeon/${short}\n\n## 0.9.3\n\nNo changes in this release.\n\n## 0.9.2\n\nx\n`,
    });
  const world = (extra: Partial<World> = {}): World => ({
    previous: 'v0.9.3',
    generate: { default: notes({ feature: fixes }) },
    ...extra,
  });
  const versionsOf = (repo: { read: (path: string) => string }) =>
    [...repo.read('packages/core/CHANGELOG.md').matchAll(/^## (\S+)$/gm)].map((match) => match[1]);
  const breaking = [`Break by @a in ${PR}/1`];

  it('makes 1.0.0 from 0.9.3 with --major, whatever the labels ask for, and says no pull request is breaking', () => {
    const repo = at093();
    const { result, generated, log } = go(repo, world(), false, { major: true });

    expect(result).toMatchObject({ version: '1.0.0', previous: '0.9.3', since: '0.9.3', bump: 'major' });
    expect(generated()).toEqual(['tag_name=v0.9.4', 'tag_name=v1.0.0']);
    expect(log.join('\n')).toContain('no merged pull request is breaking');
    expect(repo.read('packages/core/package.json')).toContain('"version": "1.0.0"');
    expect(repo.read('UPGRADING.md')).toContain('## Upgrading to 1.0.0 from 0.9.3');
    expect(versionsOf(repo)).toEqual(['1.0.0', '0.9.3', '0.9.2']);
  });

  it('names the breaking pull requests of --major', () => {
    const { log } = go(at093(), world({ generate: { default: notes({ breaking }) } }), true, { major: true });

    expect(log.join('\n')).toContain('breaking: #1 Break');
  });

  it('refuses --major from 1.x and on a maintenance branch, and --rc on one', () => {
    const from1 = repository('1.2.0', { changelog: (short) => `# @marmeon/${short}\n\n## 1.2.0\n\nx\n` });

    expect(() => go(from1, { previous: 'v1.2.0', generate: { default: notes({ fix: fixes }) } }, false, { major: true })).toThrow(
      /from 1\.0 on the labels decide/,
    );
    expect(() => go(at093(), world({ branch: '0.9.x' }), false, { major: true })).toThrow(/releases its own line only/);
    expect(() => go(at093(), world({ branch: '0.9.x' }), false, { rc: true })).toThrow(/Release candidates are made on main/);
  });

  it('replaces candidates for another release when --major asks for 1.0.0, with the notes since the release', () => {
    const repo = repository('0.10.0-rc.1', {
      changelog: (short) => `# @marmeon/${short}\n\n## 0.10.0-rc.1\n\nx\n\n## 0.9.3\n\nx\n`,
    });
    const replaced = go(repo, world({ lastTag: 'v0.10.0-rc.1' }), false, { major: true, rc: true });

    expect(replaced.result).toMatchObject({ version: '1.0.0-rc.1', since: '0.9.3' });
    expect(replaced.log.join('\n')).toContain('they are replaced');
    expect(replaced.calls.filter((call) => call[0] === 'gh').at(-1)).toContain('previous_tag_name=v0.9.3');
    expect(versionsOf(repo)).toEqual(['1.0.0-rc.1', '0.10.0-rc.1', '0.9.3']);
    expect(
      go(
        repository('0.10.0-rc.1', { changelog: (short) => `# @marmeon/${short}\n\n## 0.9.3\n\nx\n` }),
        world({ lastTag: 'v0.10.0-rc.1' }),
        false,
        { major: true },
      ).result.version,
    ).toBe('1.0.0');
  });

  it('says what to write for a 1.0.0 without a breaking pull request', () => {
    const repo = at093();
    const { log } = go(repo, world(), false, { major: true });

    expect(repo.read('UPGRADING.md')).toContain(
      'No pull request since v0.9.3 is labelled breaking. Write the entries an app needs to upgrade',
    );
    expect(repo.read('UPGRADING.md')).not.toContain('One entry per breaking pull request');
    expect(log.join('\n')).toContain('(major; a major release, and no merged pull request is breaking)');
    expect(log.join('\n')).toContain('the entries an app needs');
  });

  it('copies no candidate section of a tag HEAD does not reach', () => {
    const repo = repository('0.1.3', { changelog: (short) => `# @marmeon/${short}\n\n## 0.1.3\n\nold\n\n## 0.1.2\n\nx\n` });

    go(repo, {
      unreachable: { 'v0.1.4-rc.1': '# @marmeon/core\n\n## 0.1.4-rc.1\n\nBackported.\n' },
      generate: { default: notes({ fix: fixes }) },
    });
    expect(repo.read('packages/core/CHANGELOG.md')).not.toContain('Backported.');
  });

  it('makes 1.0.0-rc.1, then rc.2 with the notes since rc.1, then 1.0.0 with the notes since the last release', () => {
    const repo = at093();
    const first = go(repo, world(), false, { major: true, rc: true });

    expect(first.result).toMatchObject({ version: '1.0.0-rc.1', previous: '0.9.3', since: '0.9.3' });
    expect(first.generated()).toEqual(['tag_name=v0.9.4', 'tag_name=v1.0.0-rc.1']);
    expect(repo.read('packages/http/package.json')).toContain('"version": "1.0.0-rc.1"');
    expect(repo.read('.github/release-base')).toBe(`1.0.0-rc.1 ${HEAD}\n`);
    expect(repo.read('UPGRADING.md')).toBe('# Upgrading\n\nIntro.\n');

    // rc.1 is tagged now: the candidates follow it without --major, whatever the labels say
    const second = go(repo, world({ lastTag: 'v1.0.0-rc.1', generate: { default: notes({ fix: fixes }) } }), false, { rc: true });

    expect(second.result).toMatchObject({ version: '1.0.0-rc.2', previous: '0.9.3', since: '1.0.0-rc.1' });
    expect(second.calls.find((call) => call[0] === 'gh')).toContain('previous_tag_name=v1.0.0-rc.1');
    expect(versionsOf(repo)).toEqual(['1.0.0-rc.2', '1.0.0-rc.1', '0.9.3', '0.9.2']);

    const release = go(repo, world({ lastTag: 'v1.0.0-rc.2' }));

    expect(release.result).toMatchObject({ version: '1.0.0', previous: '0.9.3', since: '0.9.3', bump: 'major' });
    expect(release.calls.find((call) => call[0] === 'gh')).toContain('previous_tag_name=v0.9.3');
    expect(versionsOf(repo)).toEqual(['1.0.0', '1.0.0-rc.2', '1.0.0-rc.1', '0.9.3', '0.9.2']);
    expect(repo.read('packages/core/package.json')).toContain('"version": "1.0.0"');
    expect(repo.read('UPGRADING.md')).toContain('## Upgrading to 1.0.0 from 0.9.3');
  });

  it('prepares an untagged candidate again under the same number', () => {
    const repo = at093();

    go(repo, world(), false, { major: true, rc: true });
    const again = go(repo, world({ head: 'e'.repeat(40) }), false, { major: true, rc: true });

    expect(again.result.version).toBe('1.0.0-rc.1');
    expect(versionsOf(repo)).toEqual(['1.0.0-rc.1', '0.9.3', '0.9.2']);
  });

  it('makes a candidate of the version the labels ask for, without an upgrade guide heading', () => {
    const minor = go(repository(), { generate: { default: notes({ breaking, fix: fixes }) } }, false, { rc: true });

    expect(minor.result).toMatchObject({ version: '0.2.0-rc.1', bump: 'minor' });
    const patch = repository();

    expect(go(patch, { generate: { default: notes({ fix: fixes }) } }, false, { rc: true }).result.version).toBe('0.1.3-rc.1');
    expect(patch.read('UPGRADING.md')).toBe('# Upgrading\n\nIntro.\n');
  });

  it('keeps an upgrade guide section written ahead for the release of a candidate', () => {
    const ahead = '# Upgrading\n\n## Upgrading to 1.0.0 from 0.9.3\n\nWritten early.\n';
    const repo = repository('0.9.3', { upgrading: ahead, changelog: (short) => `# @marmeon/${short}\n\n## 0.9.3\n\nx\n` });

    expect(go(repo, world(), false, { major: true, rc: true }).result.version).toBe('1.0.0-rc.1');
    expect(repo.read('UPGRADING.md')).toBe(ahead);
  });

  describe('a series that the labels have outgrown', () => {
    const outgrown = () =>
      repository('1.3.0-rc.1', { changelog: (short) => `# @marmeon/${short}\n\n## 1.3.0-rc.1\n\nx\n\n## 1.2.0\n\nx\n` });
    const state = { previous: 'v1.2.0', lastTag: 'v1.3.0-rc.1', generate: { default: notes({ breaking }) } };

    it('is replaced by the release the labels ask for', () => {
      const repo = outgrown();
      const { result, log, calls } = go(repo, state);

      expect(result).toMatchObject({ version: '2.0.0', previous: '1.2.0', since: '1.2.0', bump: 'major' });
      expect(log.join('\n')).toContain('were for 1.3.0; the labels ask for 2.0.0, so they are replaced');
      expect(calls.filter((call) => call[0] === 'gh').at(-1)).toContain('previous_tag_name=v1.2.0');
      expect(versionsOf(repo)).toEqual(['2.0.0', '1.3.0-rc.1', '1.2.0']);
    });

    it('starts the candidates over at rc.1 with the notes since the release', () => {
      const repo = outgrown();
      const { result, calls } = go(repo, state, false, { rc: true });

      expect(result).toMatchObject({ version: '2.0.0-rc.1', since: '1.2.0' });
      expect(calls.filter((call) => call[0] === 'gh').at(-1)).toContain('previous_tag_name=v1.2.0');
      expect(versionsOf(repo)).toEqual(['2.0.0-rc.1', '1.3.0-rc.1', '1.2.0']);
    });
  });

  it('refuses packages below the last candidate', () => {
    const repo = at093();

    expect(() => go(repo, world({ lastTag: 'v1.0.0-rc.1' }), false, { rc: true })).toThrow(/below the last tag v1\.0\.0-rc\.1/);
  });

  it('refuses a candidate for a release whose deprecations are due, and the release too', () => {
    const repo = at093();

    mkdirSync(join(repo.dir, 'packages/core/src'), { recursive: true });
    writeFileSync(
      join(repo.dir, 'packages/core/src/legacy.ts'),
      'export const old = 1;\n/**\n * @deprecated Use {@link next} instead. Removed in 1.0; docs/forms.md#remembering-input.\n */\nexport const legacy = 2;\n',
    );
    expect(() => go(repo, world(), false, { major: true, rc: true })).toThrow(
      /These deprecations are due in 1\.0\.0-rc\.1:\n  - packages\/core\/src\/legacy\.ts:3/,
    );
    expect(() => go(repo, world(), false, { major: true })).toThrow(/due in 1\.0\.0:/);
    expect(repo.read('packages/core/package.json')).toContain('"version": "0.9.3"');
  });

  describe('--replace', () => {
    const rejected = () =>
      repository('1.0.0-rc.2', {
        changelog: (short) => `# @marmeon/${short}\n\n## 1.0.0-rc.2\n\nrejected\n\n## 1.0.0-rc.1\n\nx\n\n## 0.9.3\n\nx\n`,
      });
    const state = (extra: Partial<World> = {}): World => ({
      previous: 'v0.9.3',
      lastTag: 'v1.0.0-rc.1',
      generate: { default: notes({ fix: fixes }) },
      ...extra,
    });

    it('makes rc.3 of an untagged rc.2 with the notes since rc.1, and drops the rc.2 section', () => {
      const repo = rejected();
      const { result, calls, log } = go(repo, state({ releaseCommit: { commit: 'd'.repeat(40), parent: HEAD } }), false, {
        rc: true,
        replace: true,
      });

      expect(result).toMatchObject({ version: '1.0.0-rc.3', previous: '0.9.3', since: '1.0.0-rc.1' });
      expect(calls.find((call) => call[0] === 'gh')).toContain('previous_tag_name=v1.0.0-rc.1');
      expect(versionsOf(repo)).toEqual(['1.0.0-rc.3', '1.0.0-rc.1', '0.9.3']);
      expect([...repo.read('packages/http/CHANGELOG.md').matchAll(/^## (\S+)$/gm)].map((match) => match[1])).toEqual([
        '1.0.0-rc.3',
        '1.0.0-rc.1',
        '0.9.3',
      ]);
      expect(repo.read('packages/http/package.json')).toContain('"version": "1.0.0-rc.3"');
      expect(repo.read('.github/release-base')).toBe(`1.0.0-rc.3 ${HEAD}\n`);
      expect(log.join('\n')).toContain('reject the packages of 1.0.0-rc.2');
    });

    it('writes nothing on a dry run', () => {
      const repo = rejected();
      const before = repo.read('packages/core/CHANGELOG.md');

      expect(go(repo, state(), true, { rc: true, replace: true }).result.version).toBe('1.0.0-rc.3');
      expect(repo.read('packages/core/CHANGELOG.md')).toBe(before);
      expect(repo.read('packages/core/package.json')).toContain('"version": "1.0.0-rc.2"');
    });

    it('refuses when there is nothing to replace', () => {
      const tagged = repository('1.0.0-rc.1', { changelog: (short) => `# @marmeon/${short}\n\n## 1.0.0-rc.1\n\nx\n` });

      expect(() => go(tagged, state(), false, { rc: true, replace: true })).toThrow(/Nothing to replace/);
      expect(() => go(at093(), world(), false, { replace: true })).toThrow(/Nothing to replace/);
    });

    it('refuses a candidate replaced as a release, a release replaced as a candidate, and --major', () => {
      expect(() => go(rejected(), state(), false, { replace: true })).toThrow(/use --replace --rc/);
      expect(() =>
        go(
          repository('0.9.4', { changelog: (short) => `# @marmeon/${short}\n\n## 0.9.4\n\nx\n\n## 0.9.3\n\nx\n` }),
          world(),
          false,
          { rc: true, replace: true },
        ),
      ).toThrow(/leave out --rc/);
      expect(() => go(rejected(), state(), false, { rc: true, replace: true, major: true })).toThrow(/use one of them/);
    });

    const http = (repo: { read: (path: string) => string }) =>
      [...repo.read('packages/http/CHANGELOG.md').matchAll(/^## (\S+)$/gm)].map((match) => match[1]);

    it('is not undone by the plain run that follows it, for a candidate and for a release', () => {
      const candidate = repository('1.0.0-rc.3', {
        changelog: (short) => `# @marmeon/${short}\n\n## 1.0.0-rc.3\n\nx\n\n## 1.0.0-rc.1\n\nx\n\n## 0.9.3\n\nx\n`,
      });

      expect(go(candidate, state({ head: 'e'.repeat(40) }), false, { rc: true }).result.version).toBe('1.0.0-rc.3');
      expect(versionsOf(candidate)).toEqual(['1.0.0-rc.3', '1.0.0-rc.1', '0.9.3']);
      expect(candidate.read('packages/core/package.json')).toContain('"version": "1.0.0-rc.3"');
      const release = repository('0.9.5', { changelog: (short) => `# @marmeon/${short}\n\n## 0.9.5\n\nx\n\n## 0.9.3\n\nx\n` });

      expect(go(release, world({ generate: { default: notes({ fix: fixes }) } })).result.version).toBe('0.9.5');
      expect(release.read('packages/http/package.json')).toContain('"version": "0.9.5"');
    });

    it('replaces twice in a row: rc.3 becomes rc.4, the tagged rc.1 stays, in every package', () => {
      const repo = rejected();

      go(repo, state(), false, { rc: true, replace: true });
      const second = go(repo, state({ head: 'e'.repeat(40) }), false, { rc: true, replace: true });

      expect(second.result).toMatchObject({ version: '1.0.0-rc.4', since: '1.0.0-rc.1' });
      expect(versionsOf(repo)).toEqual(['1.0.0-rc.4', '1.0.0-rc.1', '0.9.3']);
      expect(http(repo)).toEqual(['1.0.0-rc.4', '1.0.0-rc.1', '0.9.3']);
    });

    it('takes the notes since the release when the rejected candidate was for another release than the tagged ones', () => {
      const repo = repository('2.0.0-rc.1', {
        changelog: (short) => `# @marmeon/${short}\n\n## 2.0.0-rc.1\n\nx\n\n## 1.3.0-rc.1\n\nx\n\n## 1.2.0\n\nx\n`,
      });
      const { result, calls } = go(
        repo,
        { previous: 'v1.2.0', lastTag: 'v1.3.0-rc.1', generate: { default: notes({ breaking }) } },
        false,
        { rc: true, replace: true },
      );

      expect(result).toMatchObject({ version: '2.0.0-rc.2', since: '1.2.0' });
      expect(calls.filter((call) => call[0] === 'gh').at(-1)).toContain('previous_tag_name=v1.2.0');
      expect(versionsOf(repo)).toEqual(['2.0.0-rc.2', '1.3.0-rc.1', '1.2.0']);
    });

    it('moves the upgrade guide section of a rejected breaking release to its replacement', () => {
      const guide = '# Upgrading\n\n## Upgrading to 1.0.0 from 0.9.3\n\n#### Low: a change\n\nText.\n';
      const repo = repository('1.0.0', {
        upgrading: guide,
        changelog: (short) => `# @marmeon/${short}\n\n## 1.0.0\n\nrejected\n\n## 1.0.0-rc.1\n\nx\n\n## 0.9.3\n\nx\n`,
      });
      const { result, log } = go(repo, state(), false, { replace: true });

      expect(result.version).toBe('1.0.1');
      expect(repo.read('UPGRADING.md')).toBe(guide.replace('to 1.0.0 from', 'to 1.0.1 from'));
      expect(log.join('\n')).toContain('rename UPGRADING_ANCHORS["1.0.0"] in scripts/check-release.ts to "1.0.1"');
      expect(log.join('\n')).not.toContain('Replace the placeholder');
    });

    it('works on a maintenance branch for a release, and refuses a candidate there', () => {
      const repo = repository('0.9.5', { changelog: (short) => `# @marmeon/${short}\n\n## 0.9.5\n\nx\n\n## 0.9.3\n\nx\n` });
      const branch = world({ branch: '0.9.x', generate: { default: notes({ fix: fixes }) } });

      expect(go(repo, branch, false, { replace: true }).result.version).toBe('0.9.6');
      expect(() => go(rejected(), { ...branch, lastTag: 'v1.0.0-rc.1' }, false, { rc: true, replace: true })).toThrow(
        /Release candidates are made on main/,
      );
    });

    it('makes the next patch of an untagged release, or what the labels ask for if higher', () => {
      const untagged = () =>
        repository('0.9.4', { changelog: (short) => `# @marmeon/${short}\n\n## 0.9.4\n\nrejected\n\n## 0.9.3\n\nx\n` });
      const patch = untagged();

      expect(go(patch, world({ generate: { default: notes({ fix: fixes }) } }), false, { replace: true }).result).toMatchObject({
        version: '0.9.5',
        since: '0.9.3',
      });
      expect(versionsOf(patch)).toEqual(['0.9.5', '0.9.3']);
      expect(go(untagged(), world({ generate: { default: notes({ breaking }) } }), false, { replace: true }).result.version).toBe(
        '0.10.0',
      );
    });
  });
});
