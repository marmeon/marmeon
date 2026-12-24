import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  fixtureChanges,
  formatProblems,
  isShippedMigration,
  labelProblems,
  migrationDirectoryProblems,
  migrationProblems,
  releaseTags,
  stable,
} from './api-label.ts';
import { compareSnapshots, renderSnapshot, type ApiItem, type ApiSection } from './api-snapshot.ts';
import { tempDir } from './test/temp-dir.js';

const item = (name: string, text: string, section: ApiSection = 'stable', entry = '@marmeon/demo'): ApiItem => ({
  entry,
  section,
  name,
  text,
});
const problems = (before: ApiItem[], after: ApiItem[], ...labels: string[]) =>
  labelProblems(compareSnapshots(before, after), labels);

const a = item('a', 'export declare const a: 1;');
const b = item('b', 'export declare const b: 1;');
const a2 = item('a', 'export declare const a: 2;');

describe('labelProblems', () => {
  it('wants "breaking" for a removed entry, and "api-compatible" never helps', () => {
    expect(problems([a, b], [a], 'feature')).toHaveLength(1);
    expect(problems([a, b], [a], 'feature')[0]).toContain('removes @marmeon/demo b');
    expect(problems([a, b], [a], 'breaking')).toEqual([]);
    expect(problems([a, b], [a], 'fix', 'api-compatible')).toHaveLength(1);
    expect(problems([a, b], [a], 'breaking', 'api-compatible')).toEqual([]);
  });

  it('takes "hardening" for a removed or changed entry like "breaking", and only that exact name', () => {
    expect(problems([a, b], [a], 'hardening')).toEqual([]);
    expect(problems([a], [a2], 'hardening')).toEqual([]);
    for (const label of ['Hardening', 'fix']) {
      expect(problems([a, b], [a], label)).toHaveLength(1);
      expect(problems([a, b], [a], label)[0]).toContain('"hardening"');
      expect(problems([a], [a2], label)).toHaveLength(1);
    }
  });

  it('takes "hardening" for a new entry, as any release label but "docs" and "internal"', () => {
    expect(problems([a], [a, b], 'hardening')).toEqual([]);
  });

  it('wants "breaking" or "api-compatible" for a changed entry', () => {
    expect(problems([a], [a2], 'fix')).toHaveLength(1);
    expect(problems([a], [a2], 'fix')[0]).toContain('changes @marmeon/demo a');
    expect(problems([a], [a2], 'fix', 'api-compatible')).toEqual([]);
    expect(problems([a], [a2], 'breaking')).toEqual([]);
    expect(problems([a], [a2])).toHaveLength(1);
  });

  it('counts a removed helper type as a change: a rename, or a numbered twin sliding down', () => {
    const opts = item('Opts', 'interface Opts { a: 1 }', 'referenced');
    const fooOptions = item('FooOptions', 'interface FooOptions { a: 1 }', 'referenced');
    const before = [item('foo', 'export declare function foo(o: Opts): void;'), opts];
    const after = [item('foo', 'export declare function foo(o: FooOptions): void;'), fooOptions];

    expect(problems(before, after, 'fix')).toHaveLength(1);
    expect(problems(before, after, 'fix')[0]).toContain('changes');
    expect(problems(before, after, 'fix', 'api-compatible')).toEqual([]);
    expect(problems(before, after, 'breaking')).toEqual([]);
    const twins = [
      item('X', 'interface X { a: 1 }', 'referenced'),
      item('X (2)', 'interface X { b: 1 }', 'referenced'),
      item('X (3)', 'interface X { c: 1 }', 'referenced'),
    ];

    expect(problems(twins, twins.slice(0, 2), 'fix', 'api-compatible')).toEqual([]);
    expect(problems(twins, twins.slice(0, 2), 'fix')).toHaveLength(1);
  });

  it('keeps a removed stable, augments, environment or commands item a removal', () => {
    const removals: ApiItem[] = [
      item('s', 'x'),
      item('@marmeon/core.ApplicationDefinition', 'x', 'augments'),
      item('PORT', 'x', 'environment', ''),
      item('demo:run', 'x', 'commands', ''),
    ];

    for (const removal of removals) expect(problems([removal], [], 'fix', 'api-compatible'), removal.section).toHaveLength(1);
  });

  it('asks no "breaking" for a hidden command that changes or goes', () => {
    const step = item('demo:step', 'marmeon demo:step\n--a (boolean)', 'hidden', '');
    const owed = (before: ApiItem[], after: ApiItem[]) => labelProblems(compareSnapshots(stable(before), stable(after)), ['fix']);

    expect(owed([step], [])).toEqual([]);
    expect(owed([step], [{ ...step, text: 'marmeon demo:step' }])).toEqual([]);
    expect(owed([{ ...step, section: 'commands' }], [step])).toHaveLength(1);
    expect(owed([item('demo:run', 'x', 'commands', '')], [])).toHaveLength(1);
  });

  it('refuses a new entry under "docs" and "internal", whatever else is on the pull request', () => {
    expect(problems([a], [a, b], 'internal')).toHaveLength(1);
    expect(problems([a], [a, b], 'docs')).toHaveLength(1);
    expect(problems([a], [a, b], 'docs', 'api-compatible')).toHaveLength(1);
    for (const added of [
      item('@marmeon/core.X', 'x', 'augments'),
      item('PORT', 'x', 'environment', ''),
      item('demo:run', 'x', 'commands', ''),
    ]) {
      expect(problems([a], [a, added], 'internal', 'api-compatible'), added.section).toHaveLength(1);
      expect(problems([a], [a, added], 'internal', 'api-compatible')[0], added.section).toContain('adds ');
    }

    expect(problems([a], [a, b], 'fix')).toEqual([]);
    expect(problems([a], [a, b], 'feature')).toEqual([]);
    expect(problems([a], [a, b], 'breaking')).toEqual([]);
  });

  it('counts a new helper type as a change under "docs" and "internal", and asks nothing for it under another label', () => {
    const base = item('Base', 'declare class Base { find(): void }', 'referenced');
    const before = [item('Repo', 'export declare class Repo { find(): void }')];
    const after = [item('Repo', 'export declare class Repo extends Base {}'), base];

    for (const label of ['docs', 'internal']) {
      expect(problems(before, after, label), label).toHaveLength(1);
      expect(problems(before, after, label)[0], label).toContain('changes @marmeon/demo Repo, @marmeon/demo Base');
      expect(problems(before, after, label, 'api-compatible'), label).toEqual([]);
      // Alone, and next to a new entry an app can import.
      expect(problems(before, [...before, base], label), label).toEqual([
        'changes @marmeon/demo Base in the public API — this needs the label "breaking" or "hardening", or "api-compatible" when no app breaks',
      ]);
      expect(problems(before, [...before, base], label, 'api-compatible'), label).toEqual([]);
      expect(problems(before, [...after, b], label, 'api-compatible'), label).toEqual([
        'adds @marmeon/demo b to the public API — a new entry needs a release label other than "docs" and "internal"',
      ]);
    }

    expect(problems(before, [...before, base], 'feature')).toEqual([]);
  });

  it('reports every broken rule at once', () => {
    expect(problems([a, b], [a2, item('c', 'x')], 'internal')).toHaveLength(3);
  });

  it('treats an environment variable and a command like any other entry', () => {
    const env = item('PORT', 'number, default 3000', 'environment', '');
    const loud = item('PORT', 'number, default 8080', 'environment', '');

    expect(problems([env], [loud], 'feature')[0]).toContain('changes environment PORT');
    expect(problems([env], [loud], 'breaking')).toEqual([]);
    const command = item('demo:run', 'Runs the demo.', 'commands', '');

    expect(problems([command], [], 'fix')[0]).toContain('removes commands demo:run');
  });

  it('names at most ten entries and counts the rest', () => {
    const many = Array.from({ length: 12 }, (_, index) => item(`n${String(index).padStart(2, '0')}`, 'x'));
    const [message] = problems(many, [], 'fix');

    expect(message).toContain('n09');
    expect(message).not.toContain('n10');
    expect(message).toContain('and 2 more');
  });

  it('puts the package in front of a message', () => {
    expect(labelProblems(compareSnapshots([a], []), ['fix'], '@marmeon/demo')[0]).toMatch(/^@marmeon\/demo: removes /);
  });

  it('asks nothing of a pull request that changes no entry', () => {
    for (const label of ['internal', 'docs', 'fix', 'feature', 'breaking']) expect(problems([a, b], [a, b], label)).toEqual([]);
  });
});

describe('formatProblems', () => {
  const path = 'packages/queue/src/__fixtures__/formats/job/v1.json';
  const change = (status: string, file = path) => [{ status, path: file }];

  it('lets a new fixture through and refuses a changed, deleted or renamed one', () => {
    expect(formatProblems(change('A'), ['fix'])).toEqual([]);
    for (const status of ['M', 'D', 'R100', 'R087', 'T', 'X']) {
      const [message, ...rest] = formatProblems(change(status), ['fix']);

      expect(rest, status).toEqual([]);
      expect(message, status).toContain(`changes the fixture ${path} of a stored or wire format`);
    }
  });

  it('is satisfied by "hardening" like "breaking", and "api-compatible" still does not lift it', () => {
    expect(formatProblems(change('M'), ['hardening'])).toEqual([]);
    expect(formatProblems(change('M'), ['api-compatible'])).toHaveLength(1);
    expect(formatProblems(change('M'), ['Hardening'])[0]).toContain('"hardening"');
  });

  it('is satisfied by "breaking", and "api-compatible" never lifts it', () => {
    expect(formatProblems(change('M'), ['breaking'])).toEqual([]);
    expect(formatProblems(change('D'), ['breaking', 'api-compatible'])).toEqual([]);
    expect(formatProblems(change('M'), ['fix', 'api-compatible'])).toHaveLength(1);
    expect(formatProblems(change('R100'), [])).toHaveLength(1);
  });

  it('asks "breaking" only for a fixture that a release ships: one that no release has is free to change', () => {
    const shipped = (file: string) => file.endsWith('v1.json');
    const other = 'packages/queue/src/__fixtures__/formats/job/v2-new.json';

    for (const status of ['M', 'D', 'R100']) {
      expect(formatProblems(change(status), ['fix'], shipped)).toHaveLength(1);
      expect(formatProblems(change(status, other), ['fix'], shipped), status).toEqual([]);
    }

    // Without the answer of a release every fixture counts as shipped.
    expect(formatProblems(change('M', other), ['fix'])).toHaveLength(1);
  });

  it('names every fixture it refuses', () => {
    expect(
      formatProblems(
        [...change('M'), ...change('D', 'packages/http/src/__fixtures__/formats/page/v1.json'), ...change('A', 'x')],
        ['feature'],
      ),
    ).toHaveLength(2);
  });
});

describe('fixtureChanges', () => {
  it('reads the NUL-separated list of git, with the old path of a rename and the names that git would quote', () => {
    const list = [
      'M',
      'packages/a/src/__fixtures__/formats/x/v1-ünï.json',
      'D',
      'packages/a/src/__fixtures__/formats/x/v2 with space.json',
      'R087',
      'packages/a/src/__fixtures__/formats/x/old\nname.json',
      'packages/a/src/__fixtures__/formats/x/new.json',
      'A',
      'packages/a/src/__fixtures__/formats/x/v3.json',
      '',
    ].join('\0');

    expect(fixtureChanges(list)).toEqual([
      { status: 'M', path: 'packages/a/src/__fixtures__/formats/x/v1-ünï.json' },
      { status: 'D', path: 'packages/a/src/__fixtures__/formats/x/v2 with space.json' },
      { status: 'R087', path: 'packages/a/src/__fixtures__/formats/x/old\nname.json' },
      { status: 'A', path: 'packages/a/src/__fixtures__/formats/x/v3.json' },
    ]);
    expect(fixtureChanges('')).toEqual([]);
  });
});

describe('releaseTags', () => {
  it('takes every release, and none of the pre-releases or tags of another shape', () => {
    expect(releaseTags(['v1.2.3', 'v1.10.0', 'v1.9.9', 'v1.0.0-rc.8', 'v2.0.0-rc.1'])).toEqual(['v1.2.3', 'v1.10.0', 'v1.9.9']);
    expect(releaseTags([])).toEqual([]);
    expect(releaseTags(['v1.0.0-rc.5', 'v1.0.0-rc.6'])).toEqual([]);
    expect(releaseTags(['1.2.3', 'v1.2', 'vNext', 'v1.2.3+build', 'release-1', 'v01.2.3'])).toEqual([]);
  });
});

describe('migrationProblems', () => {
  const directory = 'packages/queue/stubs/migrations';
  const shipped = (dir: string) =>
    dir === directory ? ['2026_01_01_000000_create_jobs_table.ts', '2026_02_01_000000_add_queue_column.ts'] : [];
  const at = (status: string, name: string) => [{ status, path: `${directory}/${name}` }];

  it('refuses a changed, deleted or renamed migration', () => {
    for (const status of ['M', 'D', 'T', 'R100', 'C090']) {
      const [message, ...rest] = migrationProblems(at(status, '2026_01_01_000000_create_jobs_table.ts'), shipped);

      expect(rest, status).toEqual([]);
      expect(message, status).toContain(
        `${directory}/2026_01_01_000000_create_jobs_table.ts: a migration a package ships never changes or goes`,
      );
    }
  });

  it('lets a change of content through only for a file no release has; a rename or a deletion stays refused', () => {
    const unreleased = () => false;

    expect(migrationProblems(at('M', '2026_01_01_000000_create_jobs_table.ts'), shipped, unreleased)).toEqual([]);
    expect(migrationProblems(at('M', '2026_01_01_000000_create_jobs_table.ts'), shipped, () => true)).toHaveLength(1);
    for (const status of ['D', 'T', 'R100', 'C090'])
      expect(migrationProblems(at(status, '2026_01_01_000000_create_jobs_table.ts'), shipped, unreleased), status).toHaveLength(
        1,
      );
    for (const mode of ['120000', '160000'])
      expect(
        migrationProblems(
          [{ status: 'M', path: `${directory}/2026_01_01_000000_create_jobs_table.ts`, mode }],
          shipped,
          unreleased,
        ),
        mode,
      ).toHaveLength(1);
  });

  it('lets a file through that sorts after every shipped one, and one in a new directory', () => {
    expect(migrationProblems(at('A', '2026_03_01_000000_add_priority.ts'), shipped)).toEqual([]);
    expect(
      migrationProblems(
        [{ status: 'A', path: 'packages/audit/stubs/migrations/2020_01_01_000000_create_audit_table.ts' }],
        shipped,
      ),
    ).toEqual([]);
  });

  it('judges a name per directory: the same name in another shipped directory of the package is free', () => {
    const other = 'packages/queue/stubs/other/migrations';
    const both = (dir: string) =>
      dir === directory
        ? ['2026_01_01_000000_create_jobs_table.ts']
        : dir === other
          ? ['2026_01_01_000000_create_other_table.ts']
          : [];

    expect(migrationProblems([{ status: 'A', path: `${other}/2026_05_01_000000_create_jobs_table.ts` }], both)).toEqual([]);
  });

  it('refuses a new file that sorts before a shipped one and names the first it precedes', () => {
    const [message, ...rest] = migrationProblems(at('A', '2026_01_15_000000_add_priority.ts'), shipped);

    expect(rest).toEqual([]);
    expect(message).toBe(
      `${directory}/2026_01_15_000000_add_priority.ts sorts before 2026_02_01_000000_add_queue_column.ts, which is already shipped: name it after every file in its directory`,
    );
  });
});

describe('migrationDirectoryProblems', () => {
  const base: Record<string, string[]> = {
    cache: ['packages/cache/stubs/migrations'],
    auth: ['packages/auth/stubs/migrations', 'packages/auth/stubs/react/modules/auth/migrations'],
  };
  const shipped = (pkg: string) => base[pkg] ?? [];
  const problems = (...paths: string[]) => migrationDirectoryProblems(paths, shipped);

  it('lets a file into a directory the package already ships from, the kit among them', () => {
    expect(problems('packages/cache/stubs/migrations/2026_03_01_000000_a.ts')).toEqual([]);
    expect(problems('packages/auth/stubs/react/modules/auth/migrations/2026_03_01_000000_a.ts')).toEqual([]);
  });

  it('refuses a file in a new directory of a package that ships migrations and names where they are', () => {
    const [message, ...rest] = problems('packages/cache/stubs/v2/migrations/2026_03_01_000000_a.ts');

    expect(rest).toEqual([]);
    expect(message).toContain(
      'cache ships its migrations from packages/cache/stubs/migrations, and a package never moves them or adds a directory',
    );
    expect(problems('packages/auth/stubs/other/migrations/2026_03_01_000000_a.ts')).toHaveLength(1);
  });

  it('lets the first stubs/migrations of a package without migrations through, and no other directory', () => {
    expect(problems('packages/acme/stubs/migrations/2026_03_01_000000_a.ts')).toEqual([]);
    const [message] = problems('packages/acme/stubs/db/migrations/2026_03_01_000000_a.ts');

    expect(message).toContain('acme ships its migrations from packages/acme/stubs/migrations');
  });

  it('names every file it refuses', () => {
    expect(
      problems(
        'packages/cache/stubs/v2/migrations/a.ts',
        'packages/cache/stubs/migrations/b.ts',
        'packages/acme/stubs/db/migrations/c.ts',
      ),
    ).toHaveLength(2);
  });
});

describe('where a stub may sit', () => {
  it('recognises where a stub may sit', () => {
    expect(isShippedMigration('packages/queue/stubs/migrations/a.ts')).toBe(true);
    expect(isShippedMigration('packages/auth/stubs/react/modules/auth/migrations/a.ts')).toBe(true);
    expect(isShippedMigration('packages/queue/src/migrations/a.ts')).toBe(false);
    expect(isShippedMigration('packages/queue/migrations/a.ts')).toBe(false);
  });
});

describe('the script', () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), 'api-label.ts');

  const snapshot = (items: ApiItem[]) => renderSnapshot('@marmeon/demo', items, new Map([['@marmeon/demo', []]]));

  /**
   * A repository shaped like the checkout of a pull request: `before` is the base, `after` the pull request's change, `moved`
   * what other pull requests merged into the base since the branch point; `HEAD` is the merge commit of both (`linear`: the
   * change on top of the base, no merge).
   */
  function repository(
    before: Record<string, ApiItem[]>,
    after: Record<string, ApiItem[] | null>,
    moved: Record<string, ApiItem[] | null> = {},
    linear = false,
  ) {
    const directory = tempDir('marmeon-api-label-');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
        cwd: directory,
        encoding: 'utf8',
      }).trim();
    const write = (files: Record<string, ApiItem[] | null>) => {
      for (const [name, items] of Object.entries(files)) {
        const file = join(directory, 'packages', name, 'api.md');

        mkdirSync(dirname(file), { recursive: true });
        if (items === null) git('rm', '-q', '-f', join('packages', name, 'api.md'));
        else writeFileSync(file, snapshot(items));
      }
    };

    git('init', '-q', '-b', 'main');
    write(before);
    writeFileSync(join(directory, 'README.md'), 'x');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    if (linear) {
      write(after);
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', 'change');
    } else {
      git('checkout', '-q', '-b', 'pr');
      write(after);
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', 'change');
      git('checkout', '-q', 'main');
      write(moved);
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', 'merged meanwhile');
      git('merge', '-q', '--no-ff', '-m', 'merge', 'pr');
    }

    const run = (labels: string[]) => {
      const result = spawnSync('node', [script], {
        cwd: directory,
        env: { PATH: process.env.PATH, LABELS: JSON.stringify(labels) },
        encoding: 'utf8',
      });

      return { status: result.status, out: result.stdout + result.stderr };
    };

    return { run, directory };
  }

  it('says there is nothing to label when no api.md changed', () => {
    const { run } = repository({ demo: [a] }, {});
    const result = run(['internal']);

    expect(result.status).toBe(0);
    expect(result.out).toContain('api.md: no public change');
  });

  it('fails a removal without "breaking" and names the package and the entry', () => {
    const { run } = repository({ demo: [a, b] }, { demo: [a] });
    const result = run(['feature', 'api-compatible']);

    expect(result.status).toBe(1);
    expect(result.out).toContain('::error title=API label::@marmeon/demo: removes @marmeon/demo b');
    expect(run(['breaking']).status).toBe(0);
  });

  it('lets "hardening" cover a removal', () => {
    const { run } = repository({ demo: [a, b] }, { demo: [a] });

    expect(run(['fix']).status).toBe(1);
    expect(run(['hardening']).status).toBe(0);
  });

  it('lets "api-compatible" cover a change', () => {
    const { run } = repository({ demo: [a] }, { demo: [a2] });

    expect(run(['fix']).status).toBe(1);
    expect(run(['fix', 'api-compatible']).status).toBe(0);
  });

  it('refuses a new entry under "internal", and reads a new file against nothing', () => {
    const { run } = repository({}, { demo: [a] });

    expect(run(['internal']).status).toBe(1);
    expect(run(['feature']).status).toBe(0);
  });

  it('counts a deleted api.md as a removal', () => {
    const { run } = repository({ demo: [a] }, { demo: null });

    expect(run(['fix']).status).toBe(1);
    expect(run(['breaking']).status).toBe(0);
  });

  it('does not enforce the experimental section', () => {
    const probe = item('Probe', 'export declare class Probe {}', 'experimental');
    const { run } = repository(
      { demo: [a, probe] },
      { demo: [a, item('Probe', 'export declare class Probe { x: 1 }', 'experimental')] },
    );

    expect(run(['internal']).status).toBe(0);
    const removed = repository({ demo: [a, probe] }, { demo: [a] });

    expect(removed.run(['internal']).status).toBe(0);
  });

  it('counts a move from stable to experimental as a removal', () => {
    const { run } = repository({ demo: [a, b] }, { demo: [a, item('b', 'export declare const b: 1;', 'experimental')] });

    expect(run(['feature']).status).toBe(1);
    expect(run(['breaking']).status).toBe(0);
  });

  it('refuses malformed labels instead of passing', () => {
    const { directory } = repository({ demo: [a] }, { demo: [a2] });
    const noLabels = spawnSync('node', [script], {
      cwd: directory,
      env: { PATH: process.env.PATH, LABELS: '{"fix":1}' },
      encoding: 'utf8',
    });

    expect(noLabels.status).toBe(1);
    expect(noLabels.stdout + noLabels.stderr).toContain('LABELS');
  });

  it('compares with the first parent: what merged into the base since the branch point is not the pull request’s', () => {
    // The base gained b and lost nothing; the pull request itself only touches a README-level nothing.
    const { run } = repository({ demo: [a] }, {}, { demo: [a, b] });
    const result = run(['internal']);

    expect(result.status).toBe(0);
    expect(result.out).toContain('api.md: no public change');
    // The base removed b (another pull request's breaking change); this one changed nothing in demo.
    const removedMeanwhile = repository({ demo: [a, b] }, {}, { demo: [a] });

    expect(removedMeanwhile.run(['fix']).status).toBe(0);
    // A file that exists only on the moved base is no addition of this pull request.
    const newPackage = repository({}, {}, { other: [a] });

    expect(newPackage.run(['internal']).status).toBe(0);
  });

  it('still sees the pull request’s own change on a moved base', () => {
    const { run } = repository({ demo: [a, b] }, { demo: [a] }, { other: [a] });

    expect(run(['fix']).status).toBe(1);
    expect(run(['breaking']).status).toBe(0);
  });

  it('fails outside a git repository, without a word about fixtures', () => {
    const directory = tempDir('marmeon-api-label-');
    const result = spawnSync('node', [script], {
      cwd: directory,
      env: { PATH: process.env.PATH, LABELS: '["breaking"]' },
      encoding: 'utf8',
    });

    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('::error title=API label::');
  });

  describe('fixtures of formats', () => {
    const fixture = 'packages/queue/src/__fixtures__/formats/job/v1.json';
    const other = 'packages/queue/src/__fixtures__/job.json';

    /** A merge commit whose base holds the two files above and whose pull request applies `change`. */
    function withFixtures(
      change: (directory: string, git: (...args: string[]) => string) => void,
      tags: { name: string; before?: boolean }[] = [],
      names: string[] = [fixture, other],
    ) {
      const directory = tempDir('marmeon-api-label-');
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
          cwd: directory,
          encoding: 'utf8',
        }).trim();

      git('init', '-q', '-b', 'main');
      // A release tag on the commit before the fixtures exist, or on the base that holds them.
      writeFileSync(join(directory, 'README.md'), 'init');
      git('add', '-A');
      git('commit', '-q', '-m', 'init');
      for (const { name } of tags.filter((tag) => tag.before === true)) git('tag', name);
      for (const file of names) {
        mkdirSync(dirname(join(directory, file)), { recursive: true });
        writeFileSync(join(directory, file), '{"v":1,"padding":"a record long enough for git to see a rename"}\n');
      }

      git('add', '-A');
      git('commit', '-q', '-m', 'base');
      for (const { name } of tags.filter((tag) => tag.before !== true)) git('tag', name);
      git('checkout', '-q', '-b', 'pr');
      change(directory, git);
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', 'change');
      git('checkout', '-q', 'main');
      writeFileSync(join(directory, 'README.md'), 'x');
      git('add', '-A');
      git('commit', '-q', '-m', 'merged meanwhile');
      git('merge', '-q', '--no-ff', '-m', 'merge', 'pr');

      return (labels: string[]) => {
        const result = spawnSync('node', [script], {
          cwd: directory,
          env: { PATH: process.env.PATH, LABELS: JSON.stringify(labels) },
          encoding: 'utf8',
        });

        return { status: result.status, out: result.stdout + result.stderr };
      };
    }

    it('lets a new fixture and a change outside formats/ through', () => {
      const run = withFixtures((directory) => {
        writeFileSync(join(directory, fixture.replace('v1', 'v2')), '{"v":2}\n');
        writeFileSync(join(directory, other), '{"v":9}\n');
      });

      expect(run(['internal']).status).toBe(0);
    });

    const edit = (directory: string) => writeFileSync(join(directory, fixture), '{"v":1,"padding":"changed"}\n');

    it('needs "breaking" for a fixture that the latest release ships, and lets one that no release has through', () => {
      const shipped = withFixtures(edit, [{ name: 'v1.0.0' }]);

      expect(shipped(['fix']).status).toBe(1);
      expect(shipped(['breaking']).status).toBe(0);
      // The release is older than the fixture: nobody has data in this format, so it is free to change, delete or rename.
      expect(withFixtures(edit, [{ name: 'v1.0.0', before: true }])(['fix']).status).toBe(0);
      expect(
        withFixtures((_directory, git) => git('rm', '-q', fixture), [{ name: 'v1.0.0', before: true }])(['fix']).status,
      ).toBe(0);
      expect(
        withFixtures(
          (_directory, git) => git('mv', fixture, fixture.replace('v1', 'v1-old')),
          [{ name: 'v1.0.0', before: true }],
        )(['fix']).status,
      ).toBe(0);
    });

    describe('with names that git quotes or that look like patterns', () => {
      const unicode = 'packages/queue/src/__fixtures__/formats/job/v1-ünï.json';
      const names = [unicode, other];
      const editUnicode = (directory: string) => writeFileSync(join(directory, unicode), '{"v":1,"padding":"changed"}\n');

      it('needs "breaking" for a changed, deleted or renamed fixture of the release, and none for one that no release has', () => {
        for (const change of [
          editUnicode,
          (_directory: string, git: (...args: string[]) => string) => git('rm', '-q', unicode),
          (_directory: string, git: (...args: string[]) => string) => git('mv', unicode, unicode.replace('v1', 'v1-old')),
        ]) {
          const shipped = withFixtures(change, [{ name: 'v1.0.0' }], names);

          expect(shipped(['fix']).status).toBe(1);
          expect(shipped(['fix']).out).toContain('v1-ünï.json');
          expect(shipped(['breaking']).status).toBe(0);
          expect(withFixtures(change, [{ name: 'v1.0.0', before: true }], names)(['fix']).status).toBe(0);
        }
      });
    });

    it('holds a fixture to the strict rule when a tag cannot be read: a tag on an object that is not there', () => {
      // A tag names no object: git lists it, and cannot say what it holds.
      const broken = (directory: string) => {
        writeFileSync(join(directory, '.git/refs/tags/v9.9.9'), '1111111111111111111111111111111111111111\n');
        edit(directory);
      };

      expect(withFixtures(broken, [{ name: 'v1.0.0', before: true }])(['fix']).status).toBe(1);
    });

    it('judges by every release, so a newer tag never frees a file an older release ships, and by no pre-release', () => {
      // The fixture is in v1.1.0 but not in v1.0.0: a release ships it.
      expect(withFixtures(edit, [{ name: 'v1.0.0', before: true }, { name: 'v1.1.0' }])(['fix']).status).toBe(1);
      // A higher tag on an older commit (a stray tag, or the release of another line) lacks it: v1.0.0 still ships it.
      expect(withFixtures(edit, [{ name: 'v9.0.0', before: true }, { name: 'v1.0.0' }])(['fix']).status).toBe(1);
      // A pre-release that ships it is not a release: the only release does not have it.
      expect(withFixtures(edit, [{ name: 'v1.0.0', before: true }, { name: 'v1.1.0-rc.1' }])(['fix']).status).toBe(0);
    });

    it('holds a fixture to the strict rule when no release can be found: no tag, or only pre-releases', () => {
      expect(withFixtures(edit)(['fix']).status).toBe(1);
      expect(withFixtures(edit, [{ name: 'v1.0.0-rc.1', before: true }])(['fix']).status).toBe(1);
      expect(withFixtures(edit, [{ name: 'nightly' }])(['fix']).status).toBe(1);
    });

    it('fails a changed, deleted or renamed fixture without "breaking", and "api-compatible" does not help', () => {
      const changed = withFixtures((directory) => writeFileSync(join(directory, fixture), '{"v":1,"padding":"changed"}\n'));
      const deleted = withFixtures((_directory, git) => git('rm', '-q', fixture));
      const renamed = withFixtures((_directory, git) => git('mv', fixture, fixture.replace('v1', 'v1-old')));

      for (const run of [changed, deleted, renamed]) {
        const result = run(['fix', 'api-compatible']);

        expect(result.status).toBe(1);
        expect(result.out).toContain(`::error title=API label::changes the fixture ${fixture} of a stored or wire format`);
        expect(run(['breaking']).status).toBe(0);
      }
    });
  });

  describe('shipped migrations', () => {
    const stubs = ['packages/queue/stubs/migrations', 'packages/auth/stubs/react/modules/auth/migrations'];
    const first = (directory: string) => `${directory}/2026_01_01_000000_create_things_table.ts`;
    const manifest = (from?: string) =>
      JSON.stringify({ name: 'x', ...(from === undefined ? {} : { marmeon: { migrations: { format: 2, module: 'x', from } } }) });

    /** A merge commit whose base ships a migration in each of `stubs` and one in `src/`, and whose pull request applies `change`. */
    function withMigrations(
      change: (directory: string, git: (...args: string[]) => string) => void,
      tags: { name: string; before?: boolean }[] = [],
      after: 'release' | 'changelog' | 'release-before' | undefined = undefined,
    ) {
      const directory = tempDir('marmeon-api-label-');
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
          cwd: directory,
          encoding: 'utf8',
        }).trim();

      git('init', '-q', '-b', 'main');
      if (after === 'release-before') {
        // A release commit from before the migrations, with no tag.
        mkdirSync(join(directory, '.github'), { recursive: true });
        writeFileSync(join(directory, '.github/release-base'), 'queue\n');
        git('add', '-A');
        git('commit', '-q', '-m', 'Release 1.0.0');
      }

      // A release tag on a commit before the migrations exist, or on the base that holds them.
      if (tags.some((tag) => tag.before === true)) {
        writeFileSync(join(directory, 'RELEASE.md'), 'init');
        git('add', '-A');
        git('commit', '-q', '-m', 'init');
        for (const { name } of tags.filter((tag) => tag.before === true)) git('tag', name);
      }

      for (const file of [...stubs.map(first), 'packages/queue/src/migrations/2026_01_01_000000_inside.ts']) {
        mkdirSync(dirname(join(directory, file)), { recursive: true });
        writeFileSync(join(directory, file), 'export const up = () => 1;\n'.repeat(5));
      }

      // Files in the stub directory that are not migrations: a README and a folder.
      writeFileSync(join(directory, 'packages/queue/stubs/migrations/README.md'), 'x\n');
      mkdirSync(join(directory, 'packages/queue/stubs/migrations/zz'), { recursive: true });
      writeFileSync(join(directory, 'packages/queue/stubs/migrations/zz/a.ts'), 'x\n');
      writeFileSync(join(directory, 'packages/queue/package.json'), manifest('stubs/migrations'));
      mkdirSync(join(directory, 'packages/cache'), { recursive: true });
      writeFileSync(join(directory, 'packages/cache/package.json'), manifest());
      git('add', '-A');
      git('commit', '-q', '-m', 'base');
      for (const { name } of tags.filter((tag) => tag.before !== true)) git('tag', name);
      if (after === 'release') {
        // A release commit that holds the migrations, merged before its tag exists.
        mkdirSync(join(directory, '.github'), { recursive: true });
        writeFileSync(join(directory, '.github/release-base'), 'queue\n');
        git('add', '-A');
        git('commit', '-q', '-m', 'Release 1.1.0');
      } else if (after === 'changelog') {
        // A pull request that adds a package writes its first changelog: no release.
        mkdirSync(join(directory, 'packages/search'), { recursive: true });
        writeFileSync(join(directory, 'packages/search/CHANGELOG.md'), '# @marmeon/search\n');
        git('add', '-A');
        git('commit', '-q', '-m', 'Add a package');
      }

      git('checkout', '-q', '-b', 'pr');
      change(directory, git);
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', 'change');
      git('checkout', '-q', 'main');
      writeFileSync(join(directory, 'README.md'), 'x');
      git('add', '-A');
      git('commit', '-q', '-m', 'merged meanwhile');
      git('merge', '-q', '--no-ff', '-m', 'merge', 'pr');

      return (labels: string[]) => {
        const result = spawnSync('node', [script], {
          cwd: directory,
          env: { PATH: process.env.PATH, LABELS: JSON.stringify(labels) },
          encoding: 'utf8',
        });

        return { status: result.status, out: result.stdout + result.stderr };
      };
    }

    it('lets the content of a migration change that no release has shipped, and refuses it once a release ships it or when no release can be found', () => {
      const edit = (directory: string) =>
        writeFileSync(join(directory, first(stubs[0]!)), 'export const up = () => 2;\n'.repeat(5));

      expect(withMigrations(edit, [{ name: 'v1.0.0', before: true }])(['fix']).status).toBe(0);
      const released = withMigrations(edit, [{ name: 'v1.0.0' }])(['fix']);

      expect(released.status).toBe(1);
      expect(released.out).toContain(`${first(stubs[0]!)}: a migration a package ships never changes or goes`);
      // No release tag at all, or only a pre-release: every migration counts as released.
      expect(withMigrations(edit)(['fix']).status).toBe(1);
      expect(withMigrations(edit, [{ name: 'v1.0.0-rc.1', before: true }])(['fix']).status).toBe(1);
      // A release commit that holds it counts before its tag exists, and so does any older release once a newer tag lacks it.
      expect(withMigrations(edit, [{ name: 'v1.0.0', before: true }], 'release')(['fix']).status).toBe(1);
      // A changelog alone makes no release: the commit that adds a package does not ship the migrations before it.
      expect(withMigrations(edit, [{ name: 'v1.0.0', before: true }], 'changelog')(['fix']).status).toBe(0);
      // A release commit without any release tag, from before the migrations: still the strict rule, not a lookup in that commit alone.
      expect(withMigrations(edit, [], 'release-before')(['fix']).status).toBe(1);
      expect(withMigrations(edit, [{ name: 'v9.0.0', before: true }, { name: 'v1.0.0' }])(['fix']).status).toBe(1);
      // A deletion moves a name that main carries: refused also before any release.
      expect(
        withMigrations((_directory, git) => git('rm', '-q', first(stubs[0]!)), [{ name: 'v1.0.0', before: true }])(['fix'])
          .status,
      ).toBe(1);
    });

    it('lets a later file, a file in a new directory and a change outside the stubs through', () => {
      const run = withMigrations((directory) => {
        for (const stub of stubs) writeFileSync(join(directory, stub, '2026_02_01_000000_add_column.ts'), 'x\n');
        mkdirSync(join(directory, 'packages/audit/stubs/migrations'), { recursive: true });
        writeFileSync(join(directory, 'packages/audit/stubs/migrations/2020_01_01_000000_create_audit_table.ts'), 'x\n');
        writeFileSync(join(directory, 'packages/queue/src/migrations/2026_01_01_000000_inside.ts'), 'changed\n');
        writeFileSync(
          join(directory, 'packages/queue/package.json'),
          JSON.stringify({
            name: 'x',
            version: '2',
            marmeon: { migrations: { format: 2, module: 'x', from: 'stubs/migrations' } },
          }),
        );
        writeFileSync(join(directory, 'packages/cache/package.json'), manifest('stubs/migrations'));
      });

      expect(run(['internal']).status).toBe(0);
    });

    it('counts only the .ts files of a directory as shipped', () => {
      // The README and the folder in the base sort after the new file; neither is a migration.
      const run = withMigrations((directory) =>
        writeFileSync(join(directory, 'packages/queue/stubs/migrations/2026_02_01_000000_add_column.ts'), 'x\n'),
      );

      expect(run(['fix']).status).toBe(0);
    });

    it('does not read a package.json: whatever a manifest says about migrations is no problem', () => {
      const moved = withMigrations((directory) =>
        writeFileSync(join(directory, 'packages/queue/package.json'), manifest('stubs/elsewhere')),
      );
      const dropped = withMigrations((directory) => writeFileSync(join(directory, 'packages/queue/package.json'), manifest()));

      for (const run of [moved, dropped]) expect(run(['internal']).status).toBe(0);
    });

    it('fails a new file in a new directory of a package that ships migrations, whatever the labels say', () => {
      const moved = 'packages/queue/stubs/other/migrations/2026_05_01_000000_create_things_table.ts';
      const run = withMigrations((directory) => {
        mkdirSync(dirname(join(directory, moved)), { recursive: true });
        writeFileSync(join(directory, moved), 'x\n');
      });
      const result = run(['breaking', 'api-compatible']);

      expect(result.status).toBe(1);
      expect(result.out).toContain(
        `::error title=API label::${moved}: queue ships its migrations from packages/queue/stubs/migrations, and a package never moves them`,
      );
    });

    it('lets the first stubs/migrations of a package through, and fails another directory of it', () => {
      const first = withMigrations((directory) => {
        mkdirSync(join(directory, 'packages/acme/stubs/migrations'), { recursive: true });
        writeFileSync(join(directory, 'packages/acme/stubs/migrations/2026_05_01_000000_create_acme_table.ts'), 'x\n');
      });

      expect(first(['internal']).status).toBe(0);
      const other = withMigrations((directory) => {
        mkdirSync(join(directory, 'packages/acme/stubs/db/migrations'), { recursive: true });
        writeFileSync(join(directory, 'packages/acme/stubs/db/migrations/2026_05_01_000000_create_acme_table.ts'), 'x\n');
      });
      const result = other(['breaking']);

      expect(result.status).toBe(1);
      expect(result.out).toContain('acme ships its migrations from packages/acme/stubs/migrations');
    });

    it('fails a new file that repeats a name of its own directory', () => {
      const same = 'packages/queue/stubs/migrations/2026_05_01_000000_create_things_table.ts';
      const repeated = withMigrations((directory) => writeFileSync(join(directory, same), 'x\n'));
      const result = repeated(['breaking']);

      expect(result.status).toBe(1);
      expect(result.out).toContain(`${same} repeats the name of 2026_01_01_000000_create_things_table.ts`);
    });

    it('fails a new symlink among the migrations', () => {
      const link = 'packages/queue/stubs/migrations/2026_02_01_000000_link.ts';
      const run = withMigrations((directory) => symlinkSync('2026_01_01_000000_create_things_table.ts', join(directory, link)));
      const result = run(['breaking']);

      expect(result.status).toBe(1);
      expect(result.out).toContain(`${link}: a migration is a regular file`);
    });

    it('fails a changed, deleted or renamed migration whatever the labels say', () => {
      for (const stub of stubs) {
        const changed = withMigrations((directory) => writeFileSync(join(directory, first(stub)), 'changed\n'));
        const deleted = withMigrations((_directory, git) => git('rm', '-q', first(stub)));
        const renamed = withMigrations((_directory, git) =>
          git('mv', first(stub), `${stub}/2026_01_01_000000_make_things_table.ts`),
        );

        for (const run of [changed, deleted, renamed]) {
          const result = run(['breaking', 'api-compatible']);

          expect(result.status).toBe(1);
          expect(result.out).toContain(
            `::error title=API label::${first(stub)}: a migration a package ships never changes or goes`,
          );
        }
      }
    }, 30_000);

    it('fails a new file that sorts before a shipped one', () => {
      const early = 'packages/queue/stubs/migrations/2025_12_01_000000_early.ts';
      const run = withMigrations((directory) => writeFileSync(join(directory, early), 'x\n'));
      const result = run(['breaking']);

      expect(result.status).toBe(1);
      expect(result.out).toContain(`${early} sorts before 2026_01_01_000000_create_things_table.ts, which is already shipped`);
    });
  });

  it('fails clearly when HEAD is not a merge commit', () => {
    const { run } = repository({ demo: [a, b] }, { demo: [a] }, {}, true);
    const result = run(['breaking']);

    expect(result.status).toBe(1);
    expect(result.out).toContain('is not a merge commit with two parents (it has 1)');
  });

  it('fails when git cannot read the base instead of taking the file for new', () => {
    const { run, directory } = repository({ demo: [a, b] }, { demo: [a] });
    const blob = execFileSync('git', ['rev-parse', 'HEAD^1:packages/demo/api.md'], { cwd: directory, encoding: 'utf8' }).trim();

    rmSync(join(directory, '.git/objects', blob.slice(0, 2), blob.slice(2)), { force: true });
    const result = run(['fix']);

    expect(result.status).toBe(1);
    expect(result.out).not.toContain('api.md:');
    expect(result.out).toContain('::error title=API label::');
  });
});
