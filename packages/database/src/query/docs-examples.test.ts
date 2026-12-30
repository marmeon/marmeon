import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { AMBIENT, TYPES } from './__fixtures__/docs-examples.ts';

// Every TypeScript example of the page is compiled, not run: running one takes a database with its rows.

const repository = join(import.meta.dirname, '../../../..');
const database = join(import.meta.dirname, '../..');
const PAGE = readFileSync(join(repository, 'docs/query-builder.md'), 'utf8');

interface Block {
  /** The line of the page the code starts on. */
  readonly line: number;
  readonly title?: string;
  readonly code: string;
}

function blocksOf(page: string): Block[] {
  return [...page.matchAll(/^```ts(?: title="([^"]+)")?\n([\s\S]*?)^```$/gm)].map((match) => ({
    line: page.slice(0, match.index).split('\n').length + 1,
    ...(match[1] ? { title: match[1] } : {}),
    code: match[2]!,
  }));
}

const IMPORT = /^import (type )?\{([^}]+)\} from '([^']+)';/gm;
const AMBIENT_NAMES = [...AMBIENT.matchAll(/^export declare (?:let|const) (\w+)/gm)].map((match) => match[1]!);
const uses = (code: string, name: string) => new RegExp(`(?<![\\w.])${name}\\b`).test(code);
const declaredIn = (code: string): Set<string> =>
  new Set(
    [...code.matchAll(/\b(?:const|let|function|class) (?:\{ ([\w, ]+) \}|(\w+))/g)].flatMap((match) =>
      (match[1] ?? match[2]!).split(', '),
    ),
  );
const importedBy = (code: string) =>
  [...code.matchAll(IMPORT)].flatMap(([, type, names, from]) =>
    names!.split(',').map((part) => {
      const name = part.trim();

      return { local: name.split(' as ').at(-1)!, line: `import ${type ?? ''}{ ${name} } from '${from}';` };
    }),
  );
const relativeTo = (from: string, to: string) => {
  const path = posix.relative(dirname(from), to);

  return path.startsWith('.') ? path : `./${path}`;
};

/** A file for each block, and the line of the page that each line of the file stands on. */
function filesOf(page: string) {
  const files: { name: string; text: string; lineOf: (line: number) => number }[] = [];
  /** What the blocks before have shown: an import, and what they export and where. */
  const imports = new Map<string, string>();
  const exported = new Map<string, string>();
  const titles = new Set<string>();

  for (const block of blocksOf(page)) {
    // Two blocks of one title are two states of one file.
    const name = block.title ? (titles.has(block.title) ? `at${block.line}/${block.title}` : block.title) : `b${block.line}.ts`;
    let head: string[] = [];
    let body = block.code;

    if (!block.title) {
      const own = new Set(importedBy(body).map(({ local }) => local));
      const declared = declaredIn(body);
      const free = (local: string) => !own.has(local) && !declared.has(local);
      const inClass = /\bthis\./.test(body) && !/\bclass /.test(body);
      // `contains()` takes a text, where `whereIf()` of another block takes one that may be missing.
      const ambient = AMBIENT_NAMES.filter((one) => free(one) && one !== 'word').map((one) =>
        one === 'term' && body.includes('contains(term)') ? 'word as term' : one,
      );

      head = [
        `import { ${ambient.join(', ')} } from '${relativeTo(name, 'ambient.ts')}';`,
        // `Database` and `Repository` are one thing or the other, by where a block imports them from.
        ...[...imports]
          .filter(([local]) => free(local) && local !== 'Database' && local !== 'Repository')
          .map(([, line]) => line),
        ...[...exported]
          .filter(([local]) => free(local) && uses(body, local))
          .map(([local, file]) => `import { ${local} } from '${relativeTo(name, file)}';`),
      ];
      if (inClass) {
        // The imports of a block stand above the class it is put into; each leaves its lines empty.
        const taken: string[] = [];
        const rest = body.replace(/^import [\s\S]*?;$/gm, (found) => {
          taken.push(found);

          return found.replace(/[^\n]/g, '');
        });

        head.push(
          ...taken,
          "import { Repository } from '@marmeon/database/query';",
          "export class Holder extends Repository<'notes'> {",
          "static table = 'notes' as const;",
          'async export(_: unknown) {}',
          'async block() {',
        );
        body = `${rest}}\n}\n`;
      }
    }

    for (const { local, line } of importedBy(block.code)) if (!block.title) imports.set(local, line);
    for (const [, one] of block.code.matchAll(/^export (?:const|function|class) (\w+)/gm)) exported.set(one!, name);
    if (block.title) titles.add(block.title);

    // A taken import may span lines of its own.
    const above = head.join('\n').split('\n').length;
    const before = head.length ? above : 0;

    files.push({
      name,
      text: `${[...head, body].join('\n')}`,
      lineOf: (line) => block.line + line - before - 1,
    });
  }

  return files;
}

/** What the compiler says of the examples, with the lines of the page. */
function compile(page: string) {
  const files = filesOf(page);
  const root = workspaceTempDir('marmeon-query-docs-');
  const written = [{ name: 'database.d.ts', text: TYPES }, { name: 'ambient.ts', text: AMBIENT }, ...files];

  mkdirSync(join(root, 'node_modules/@marmeon'), { recursive: true });
  symlinkSync(database, join(root, 'node_modules/@marmeon/database'));
  for (const { name, text } of written) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }

  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      extends: join(repository, 'tsconfig.base.json'),
      compilerOptions: { noEmit: true, allowImportingTsExtensions: true, rewriteRelativeImportExtensions: false },
      files: written.map(({ name }) => name),
    }),
  );
  const { status, stdout, stderr } = spawnSync(join(repository, 'node_modules/.bin/tsc'), ['-p', '.', '--pretty', 'false'], {
    cwd: root,
    encoding: 'utf8',
  });
  const output = `${stdout}${stderr}`.replace(/^([^\s(][^(\n]*)\((\d+),(\d+)\)/gm, (found, name: string, line: string) => {
    const file = files.find((one) => one.name === name);

    return file ? `docs/query-builder.md:${file.lineOf(Number(line))} (${found})` : found;
  });

  return { status, output, blocks: files.length };
}

describe('the examples of docs/query-builder.md', () => {
  it('compile, every TypeScript one of them', { timeout: 120_000 }, () => {
    const { status, output, blocks } = compile(PAGE);

    // Also a block that is indented or quoted: one that is not compiled has to show here.
    expect(blocks).toBe(PAGE.match(/^[> \t]*```(ts|tsx|typescript)\b/gm)?.length);
    expect(output).toBe('');
    expect(status).toBe(0);
  });

  it('are found out when one is wrong, with the line of the page (control)', { timeout: 120_000 }, () => {
    const at = PAGE.indexOf('.where((n) => n.user_id.eq(userId))', PAGE.indexOf('## Reading'));
    const line = PAGE.slice(0, at).split('\n').length;
    const { status, output } = compile(`${PAGE.slice(0, at)}${PAGE.slice(at).replace('n.user_id', 'n.owner_id')}`);

    expect(at).toBeGreaterThan(0);
    expect(status).not.toBe(0);
    expect(output).toMatch(new RegExp(`^docs/query-builder\\.md:${line} .*owner_id`, 'm'));
  });
});
