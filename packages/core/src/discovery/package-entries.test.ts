import { describe, expect, it } from 'vitest';
import { PACKAGE_ENTRIES_FILE, packageEntriesText, parsePackageEntries, ssrEntryName } from './package-entries.ts';

const where = 'dist/client/.vite/marmeon-entries.json';
const refuse = (message: string) => new Error(message);
const chunks = new Set(['status.js', 'report.js', 'index.js', 'edit.js']);
const hasChunk = (key: string) => chunks.has(key);

const parse = (text: string, has: ((key: string) => boolean) | undefined = hasChunk) =>
  parsePackageEntries(text, { where, hasChunk: has, refuse });

const notAList = `${where} is not a list of package entries this server reads — run \`marmeon build\` again with the same version of Marmeon.`;
const noManifest = `${where} needs the build's .vite/manifest.json, which is missing.`;

/** The text of a file with `parts` over an otherwise valid one. */
const file = (parts: Record<string, unknown>) =>
  JSON.stringify({ format: 1, entries: { status: { client: 'status.js' } }, pages: { 'status::Index': 'index.js' }, ...parts });

describe('the package entries of a build', () => {
  it('names the file and the server entry', () => {
    expect(PACKAGE_ENTRIES_FILE).toBe('.vite/marmeon-entries.json');
    expect(ssrEntryName('status')).toBe('ssr-status');
  });

  it('writes the exact text', () => {
    expect(packageEntriesText({ entries: { status: 'status.js' }, pages: { 'status::Index': 'index.js' } })).toBe(
      [
        '{',
        '  "format": 1,',
        '  "entries": {',
        '    "status": {',
        '      "client": "status.js"',
        '    }',
        '  },',
        '  "pages": {',
        '    "status::Index": "index.js"',
        '  }',
        '}',
        '',
      ].join('\n'),
    );
  });

  it('reads what it wrote', () => {
    const listed = {
      entries: { report: 'report.js', status: 'status.js' },
      pages: { 'report::entries/Edit': 'edit.js', 'status::Index': 'index.js' },
    };

    expect(parse(packageEntriesText(listed))).toEqual(listed);
  });

  it.each([
    ['no JSON', 'nope', notAList],
    ['null', 'null', notAList],
    ['an array', '[]', notAList],
    ['format 2', file({ format: 2 }), notAList],
    ['no format', file({ format: undefined }), notAList],
    ['entries that are an array', file({ entries: [], pages: {} }), notAList],
    ['pages missing', file({ pages: undefined }), notAList],
    ['a bad namespace', file({ entries: { app: { client: 'status.js' } }, pages: {} }), notAList],
    ['an entry that is null', file({ entries: { status: null }, pages: {} }), notAList],
    ['a client that is no string', file({ entries: { status: { client: 1 } }, pages: {} }), notAList],
    ['a page without ::', file({ pages: { Index: 'index.js' } }), notAList],
    ['a page key that is no string', file({ pages: { 'status::Index': 1 } }), notAList],
    ['a page of an unlisted namespace', file({ pages: { 'report::Index': 'index.js' } }), notAList],
    [
      'a missing client chunk',
      file({ entries: { status: { client: 'gone.js' } } }),
      `${where} names a client entry for "status" that .vite/manifest.json does not have — run \`marmeon build\` again.`,
    ],
    [
      'a missing page chunk',
      file({ pages: { 'status::Index': 'gone.js' } }),
      `${where} lists a page that .vite/manifest.json does not have — run \`marmeon build\` again.`,
    ],
  ])('refuses with the message for each defect: %s', (_defect, text, message) => {
    let thrown: unknown;

    try {
      parse(text);
    } catch (error) {
      thrown = error;
    }

    expect((thrown as Error | undefined)?.message).toBe(message);
  });

  it('refuses with the message for each defect: no manifest', () => {
    expect(() => parsePackageEntries(file({}), { where, hasChunk: undefined, refuse })).toThrow(new Error(noManifest));
  });

  it('judges the format before the manifest', () => {
    expect(() => parsePackageEntries(file({ format: 2 }), { where, hasChunk: undefined, refuse })).toThrow(new Error(notAList));
  });
});
