import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { inlinedServerFiles, inlineLimit } from './inlined-files.ts';
import { serverCode, type ServerCode } from './server-code.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

function app(files: Record<string, string>): string {
  const root = tempDir('marmeon-inlined-files-');

  for (const [path, content] of Object.entries({ 'package.json': '{ "name": "fixture" }', ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  return root;
}

const LFS = `version https://git-lfs.github.com/spec/v1\n`;
const bytes = (length: number) => Buffer.alloc(length, 'a');

describe('inlineLimit()', () => {
  const code = serverCode({ root: app({}) });
  const recorded = (limit: Parameters<typeof inlineLimit>[0], content: Buffer) => {
    const seen = new Map();
    const answer = inlineLimit(limit, code, seen)('/elsewhere/a.png', content);

    return [answer, seen.size];
  };

  it.each([
    ['0 inlines nothing', 0, 0, false, 0],
    ['0 inlines no byte', 0, 1, false, 0],
    ['below the limit', 100, 99, undefined, 1],
    ['at the limit', 100, 100, false, 0],
    ['the default, below it', 4096, 4095, undefined, 1],
    ['the default, at it', 4096, 4096, false, 0],
    ['above 4096, below Vite’s default', 10_000, 4095, undefined, 1],
    ['above 4096, at Vite’s default', 10_000, 4096, true, 1],
    ['above 4096, below it', 10_000, 9999, true, 1],
    ['above 4096, at it', 10_000, 10_000, false, 0],
  ])('answers like a number: %s', (_, limit, length, answer, seen) => {
    expect(recorded(limit, bytes(length))).toEqual([answer, seen]);
  });

  it.each([
    ['below Vite’s default, which applies its own rule', 10_000, Buffer.from(LFS), undefined],
    ['between the default and the limit', 10_000, Buffer.from(LFS + 'x'.repeat(5000)), false],
  ])('never inlines a Git LFS placeholder: %s', (_, limit, content, answer) => {
    expect(recorded(limit, content)).toEqual([answer, 0]);
  });

  const functions: [string, Exclude<Parameters<typeof inlineLimit>[0], number>, number, boolean | undefined, number][] = [
    ['yes', () => true, 5000, true, 1],
    ['no', () => false, 10, false, 0],
    ['nothing, for a small file', () => undefined, 10, undefined, 1],
    ['nothing, for a large file', () => undefined, 5000, undefined, 0],
  ];

  it.each(functions)('hands on what the app’s function answers: %s', (_, limit, length, answer, seen) => {
    expect(recorded(limit, bytes(length))).toEqual([answer, seen]);
  });

  it('records nothing of a Git LFS placeholder that the app’s function leaves to Vite', () => {
    expect(recorded(() => undefined, Buffer.from(LFS))).toEqual([undefined, 0]);
  });

  it('says no for a server file, whatever the app says, and records nothing of it', () => {
    const root = app({ 'config/a.txt': 'a' });
    const seen = new Map();

    expect(inlineLimit(() => true, serverCode({ root }), seen)(join(root, 'config/a.txt'), bytes(1))).toBe(false);
    expect(seen.size).toBe(0);
  });
});

describe('inlinedServerFiles()', () => {
  const find = (root: string, text: string, code: ServerCode = serverCode({ root }), moduleIds: string[] = []) =>
    inlinedServerFiles({
      outputs: [{ fileName: 'assets/a.js', text }],
      code,
      moduleIds,
      assetSources: [],
      codeOf: () => null,
      outDir: join(root, 'dist/client'),
      seen: new Map(),
    }).inlined;

  it('lists and reads no file when the output holds no data: URL', () => {
    const root = app({ 'config/a.txt': 'a' });
    let judged = 0;
    const judge = () => {
      judged += 1;

      return undefined;
    };
    const code: ServerCode = { ...serverCode({ root }), serverFile: judge, walkedFile: judge };

    expect(find(root, 'const a = "data:text/plain,hi";', code)).toEqual([]);
    expect(judged).toBe(0);
  });

  it('is not explained by a server file that is a module of the graph', () => {
    const root = app({ 'config/a.txt': 'a secret' });
    const text = `const a = "data:text/plain;base64,${Buffer.from('a secret').toString('base64')}";`;

    expect(find(root, text, serverCode({ root }), [join(root, 'config/a.txt')]).map((hit) => hit.rel)).toEqual(['config/a.txt']);
  });

  const SVG = `<svg xmlns="http://www.w3.org/2000/svg">\n <desc>50% %41 #1 'q' "r"</desc>\n</svg>\n`;
  /** As Vite writes it. */
  const encoded =
    'data:image/svg+xml,' +
    SVG.trim()
      .replaceAll(/>\s+</g, '><')
      .replaceAll('"', "'")
      .replaceAll('%', '%25')
      .replaceAll('#', '%23')
      .replaceAll('<', '%3c')
      .replaceAll('>', '%3e')
      .replaceAll(/\s+/g, '%20');

  it.each([
    ['in a JavaScript string', `const a = ${JSON.stringify(encoded)};`],
    ['in a CSS url() with escapes', `.a{background:url("${encoded.replaceAll("'", '\\27 ')}")}`],
    ['with escaped quotes', `const a = '${encoded.replaceAll("'", "\\'")}';`],
  ])('finds an SVG with %, # and both quotes %s', (_, text) => {
    const root = app({ 'config/a.svg': SVG });

    expect(find(root, text).map((hit) => hit.rel)).toEqual(['config/a.svg']);
  });

  describe('with a client file that Vite inlined in an earlier build', () => {
    const recorded = (more: Record<string, string> = {}) => {
      const root = app({ 'config/a.txt': 'a secret', 'views/a.txt': 'a secret', ...more });
      const code = serverCode({ root });
      const seen = new Map();
      const client = join(root, 'views/a.txt');

      inlineLimit(4096, code, seen)(client, Buffer.from('a secret'));
      const found = () =>
        inlinedServerFiles({
          outputs: [{ fileName: 'assets/a.js', text: `"data:text/plain;base64,${Buffer.from('a secret').toString('base64')}"` }],
          code,
          moduleIds: [],
          assetSources: [],
          codeOf: () => null,
          outDir: join(root, 'dist/client'),
          seen,
        }).inlined.map((hit) => hit.rel);

      return { root, client, found };
    };

    it('is explained while the file is unchanged', () => {
      expect(recorded().found()).toEqual([]);
    });

    it.each([
      ['deleted', (_: string, client: string) => rmSync(client)],
      ['moved into a server folder', (root: string, client: string) => renameSync(client, join(root, 'config/b.txt'))],
      [
        'replaced by a link to a server file',
        (root: string, client: string) => {
          rmSync(client);
          symlinkSync(join(root, 'config/a.txt'), client);
        },
      ],
      ['rewritten', (_: string, client: string) => writeFileSync(client, 'public')],
    ])('is not explained once the file is %s', (_, change) => {
      const { root, client, found } = recorded();

      change(root, client);

      expect(found()).toContain('config/a.txt');
    });
  });

  it('finds nothing for an SVG that differs, and none for one with no text to compare', () => {
    const root = app({ 'config/a.svg': SVG.replace('q', 'z'), 'config/empty.svg': '  \n' });

    expect(find(root, `const a = ${JSON.stringify(encoded)};`)).toEqual([]);
  });
});
