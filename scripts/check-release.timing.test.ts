import { describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkCanaryWorkflow,
  checkCiWorkflow,
  checkLabelWorkflow,
  ciTreeProblems,
  movesTheTree,
  readWorkflow,
} from './check-release.ts';
import { tempDir } from './test/temp-dir.js';

const root = fileURLToPath(new URL('..', import.meta.url));

/** A workflow in a pull request can be anything: the check of its commands may not take time that grows faster than the line. */
describe('check:release — the tree-moving commands are found in linear time', () => {
  it.each([
    ['many options', `git ${'-! '.repeat(100_000)}`],
    ['many options before a command', `git ${'-! '.repeat(100_000)}checkout`],
    ['many git words', 'git '.repeat(100_000)],
    ['overlapping starts', `echo ${'git -! '.repeat(50_000)}`],
  ])('%s', (_name, text) => {
    const start = performance.now();

    movesTheTree(text);
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe('check:release — the expressions of a workflow are found in linear time', () => {
  const real = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');

  it('many "${{" without a closing "}}" in a script are one finding, read at once', () => {
    const tree = readWorkflow(
      'ci.yml',
      `name: x\njobs:\n  check:\n    name: x\n    runs-on: ubuntu-latest\n    timeout-minutes: 1\n    steps:\n      - run: |\n          ${'${{ '.repeat(160_000)}\n`,
      true,
    );
    const start = performance.now();
    const problems = typeof tree === 'string' ? [tree] : ciTreeProblems('ci.yml', tree);
    const time = performance.now() - start;

    expect(problems.filter((problem) => problem.includes('without a closing'))).toHaveLength(1);
    expect(time, `took ${Math.round(time)} ms`).toBeLessThan(2000);
  });

  it('many "${{" without a closing "}}" in one value line cost no more than the line', () => {
    const directory = tempDir('marmeon-check-release-timing-');

    mkdirSync(join(directory, '.github/workflows'), { recursive: true });
    writeFileSync(
      join(directory, '.github/workflows/ci.yml'),
      real.replace('\njobs:\n', () => `\nx: y ${'${{ '.repeat(160_000)}\njobs:\n`),
    );
    const start = performance.now();

    checkCiWorkflow(directory);
    const time = performance.now() - start;

    expect(time, `took ${Math.round(time)} ms`).toBeLessThan(2000);
  });

  /** `name` of the workflows with `text` added to the one that is read, in a repository of its own. */
  const checkedWith = (name: string, check: (directory: string) => string[], mutate: (workflow: string) => string): number => {
    const directory = tempDir('marmeon-check-release-timing-');

    mkdirSync(join(directory, '.github/workflows'), { recursive: true });
    writeFileSync(
      join(directory, '.github/workflows', name),
      mutate(readFileSync(join(root, '.github/workflows', name), 'utf8')),
    );
    const start = performance.now();

    check(directory);

    return performance.now() - start;
  };

  it('many "${{" without a closing "}}" in a script of the canary cost no more than the script', () => {
    // The script is the last text of the file: no later "}}" ends the expressions, so every "${{" would look for one to the end.
    const time = checkedWith(
      'kysely-canary.yml',
      checkCanaryWorkflow,
      (workflow) => `${workflow.trimEnd()}\n      - run: |\n          ${'${{ '.repeat(160_000)}\n`,
    );

    expect(time, `took ${Math.round(time)} ms`).toBeLessThan(2000);
  });

  it('a CATEGORIES line of many spaces costs no more than the line', () => {
    const time = checkedWith('pr-label.yml', checkLabelWorkflow, (workflow) =>
      workflow.replace(/(\n\s+CATEGORIES:[^\n]*)\n/, (_all, line: string) => `${line}${' '.repeat(160_000)}x\n`),
    );

    expect(time, `took ${Math.round(time)} ms`).toBeLessThan(2000);
  });
});
