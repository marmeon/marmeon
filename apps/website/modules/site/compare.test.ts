import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Application, Container } from '@marmeon/core';
import { PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { createTestApp, startSsrServer, type SsrServer, type TestApp } from '@marmeon/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import application from '../../bootstrap/app.ts';
import { ComparePages } from './ComparePages.ts';
import { CompareServiceProvider } from './CompareServiceProvider.ts';
import { COMPARISONS, FEATURES, MARMEON_FEATURES, STATUSES, type Comparison } from './comparisons.ts';
import { DESCRIPTIONS } from './descriptions.ts';

const fixtures = join(import.meta.dirname, '__fixtures__/compare');
const entry = (slug: string, name: string): Comparison => ({
  slug,
  name,
  kind: 'Test tool',
  summary: `${name} is a made-up tool for the tests.`,
  description: `How Marmeon compares with ${name}, a made-up tool that exists only to test the comparison pages of the website.`,
  asOf: { month: 'December 2026', version: `${name} 1.0` },
  group: 'React frameworks',
  features: Object.fromEntries(
    FEATURES.map(({ key }) => [key, { status: 'built-in', source: 'https://example.com/docs' }]),
  ) as Comparison['features'],
});
/** Mixes all four statuses; one source URL appears nowhere but here. */
const MIXED: Comparison['features'] = {
  ...entry('x', 'X').features,
  routing: { status: 'built-in', source: 'https://example.com/only-in-the-registry' },
  pages: { status: 'partly', source: 'https://example.com/docs', note: 'Only the first half of pages' },
  validation: { status: 'hosted', source: 'https://example.com/docs', note: 'A service of the platform' },
  authentication: { status: 'bring-your-own', source: 'https://example.com/docs', note: 'Pick a library yourself' },
  authorization: { status: 'bring-your-own', scope: true, note: 'Not covered by the Example documentation' },
};
const EXAMPLE: Comparison = { ...entry('example', 'Example'), features: MIXED };
const OTHER: Comparison = { ...entry('other', 'Other'), label: 'Oth', plural: true, group: 'Other languages' };
/** The HTML text escapes of the server render: only the apostrophe occurs in the legend. */
const escape = (text: string) => text.replaceAll("'", '&#x27;');
const html = { headers: { accept: 'text/html' } };

/** A directory holding `files` (name → text), written inside the calling test. */
function directoryOf(files: Record<string, string>): string {
  const directory = tempDir('marmeon-compare-');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(directory, name), text);
  return directory;
}
const page = (name: string, extra = '') => `# Marmeon vs ${name}\n\nLead.\n${extra}`;
const loadError = (directory: string, comparisons: readonly Comparison[]): string => {
  try {
    new ComparePages(directory, { comparisons }).load();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('load() did not throw');
};

describe('DESCRIPTIONS.compare', () => {
  it('stays within 50 to 160 characters', () => {
    expect(DESCRIPTIONS.compare.length).toBeGreaterThanOrEqual(50);
    expect(DESCRIPTIONS.compare.length).toBeLessThanOrEqual(160);
  });
});

describe('ComparePages', () => {
  it('loads two pages in registry order, with a table, a callout and a docs link', () => {
    const directory = directoryOf({ 'other.md': page('Other'), 'example.md': readFixture() });
    const pages = new ComparePages(directory, { comparisons: [EXAMPLE, entry('other', 'Other')] });
    pages.load();
    expect(pages.all().map((found) => found.path)).toEqual(['/compare/example', '/compare/other']);
    expect(pages.get('example')?.title).toBe('Marmeon vs Example');
    const json = JSON.stringify(pages.get('example')!.body);
    expect(json).toContain('"table"');
    expect(json).toMatch(/Note/);
    expect(json).toContain('/docs/routing#route-model-binding');
    expect(json).toContain('data-internal');
  });

  it('turns a sibling link into the comparison path', () => {
    const directory = directoryOf({ 'example.md': page('Example', '\nSee [Other](other.md).\n'), 'other.md': page('Other') });
    const pages = new ComparePages(directory, { comparisons: [EXAMPLE, entry('other', 'Other')] });
    pages.load();
    expect(JSON.stringify(pages.get('example')!.body)).toContain('/compare/other');
  });

  it('refuses a listed file that is missing', () => {
    expect(loadError(directoryOf({}), [EXAMPLE])).toContain('example.md');
  });

  it('refuses a file the registry does not list', () => {
    expect(loadError(directoryOf({ 'example.md': page('Example'), 'stray.md': page('Stray') }), [EXAMPLE])).toContain('stray.md');
  });

  it('refuses a heading other than "Marmeon vs <name>"', () => {
    const message = loadError(directoryOf({ 'example.md': '# Example\n\nLead.\n' }), [EXAMPLE]);
    expect(message).toContain('example.md');
    expect(message).toContain("not '# Marmeon vs Example'");
  });

  it('renders an image as its alt text, so no logo can show', () => {
    const directory = directoryOf({ 'example.md': page('Example', '\n![logo](x.svg)\n') });
    const pages = new ComparePages(directory, { comparisons: [EXAMPLE] });
    pages.load();
    const json = JSON.stringify(pages.get('example')!.body);
    expect(json).toContain('logo');
    expect(json).not.toContain('"img"');
    expect(json).not.toContain('x.svg');
  });

  it('refuses a code block', () => {
    const message = loadError(directoryOf({ 'example.md': page('Example', '\n```ts\nconst a = 1;\n```\n') }), [EXAMPLE]);
    expect(message).toContain('example.md holds a code block');
  });

  it('names the file when reading or rendering it fails', () => {
    const directory = directoryOf({});
    mkdirSync(join(directory, 'example.md'));
    expect(loadError(directory, [EXAMPLE])).toMatch(/- example\.md: EISDIR/);
    expect(loadError(directoryOf({ 'example.md': page('Example', '\n[x](%E0%A4%A.md)\n') }), [EXAMPLE])).toMatch(
      /- example\.md: URI malformed/,
    );
  });

  it('refuses a link to a path that is no page of the docs or the comparisons', () => {
    const message = loadError(directoryOf({ 'example.md': page('Example', '\n[readme](../../README.md)\n') }), [EXAMPLE]);
    expect(message).toContain('example.md links to /apps/website/README.md');
    expect(message).toContain('which is no page of the docs or of the comparisons');
  });

  it.each(['../../../../packages/core/src/index.ts', '../../../../README.md'])('refuses a link to the file %s', (target) => {
    const message = loadError(directoryOf({ 'example.md': page('Example', `\n[file](${target})\n`) }), [EXAMPLE]);
    expect(message).toContain('example.md links to');
    expect(message).toContain('which is no page —');
  });

  it('accepts a link to an anchor of the page itself', () => {
    const pages = new ComparePages(directoryOf({ 'example.md': page('Example', '\n[down](#more)\n\n## More\n') }), {
      comparisons: [EXAMPLE],
    });
    pages.load();
    expect(JSON.stringify(pages.get('example')!.body)).toContain('"#more"');
  });

  it('keeps raw HTML as text', () => {
    const pages = new ComparePages(directoryOf({ 'example.md': page('Example', '\n<script>alert(1)</script>\n') }), {
      comparisons: [EXAMPLE],
    });
    pages.load();
    const json = JSON.stringify(pages.get('example')!.body);
    expect(json).not.toContain('"t":"script"');
    expect(json).toContain('<script>');
  });

  it.each([49, 161])('refuses a description of %i characters, naming the slug', (length) => {
    const message = loadError(directoryOf({ 'example.md': page('Example') }), [{ ...EXAMPLE, description: 'x'.repeat(length) }]);
    expect(message).toContain("'example'");
    expect(message).toContain(`${length} characters`);
  });

  it('ignores hidden files next to the pages (an editor lock file)', () => {
    const pages = new ComparePages(directoryOf({ 'example.md': page('Example'), '.#example.md': 'x', '._example.md': 'x' }), {
      comparisons: [EXAMPLE],
    });
    pages.load();
    expect(pages.all()).toHaveLength(1);
  });

  it.each(['Next.js', '../x'])('refuses the slug %s', (slug) => {
    expect(loadError(directoryOf({}), [entry(slug, 'Example')])).toContain(`'${slug}'`);
  });

  it('refuses a slug listed twice', () => {
    expect(loadError(directoryOf({ 'example.md': page('Example') }), [EXAMPLE, EXAMPLE])).toContain("'example' is listed twice");
  });

  it('lists several problems in one error', () => {
    const message = loadError(directoryOf({ 'example.md': '# Wrong\n', 'stray.md': page('Stray') }), [
      EXAMPLE,
      entry('missing', 'Missing'),
    ]);
    expect(message).toContain('example.md');
    expect(message).toContain('stray.md');
    expect(message).toContain('missing.md');
  });

  it('reads a missing directory as empty', () => {
    const pages = new ComparePages(join(tempDir('marmeon-compare-'), 'absent'), { comparisons: [] });
    pages.load();
    expect(pages.all()).toEqual([]);
  });

  it('throws from get() and all() before load()', () => {
    const pages = new ComparePages(directoryOf({}), { comparisons: [] });
    expect(() => pages.get('example')).toThrow(/not loaded/);
    expect(() => pages.all()).toThrow(/not loaded/);
  });

  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])('does not find %s, a key of an object prototype', (key) => {
    const pages = new ComparePages(directoryOf({ 'example.md': page('Example') }), { comparisons: [EXAMPLE] });
    pages.load();
    expect(pages.get(key)).toBeUndefined();
  });
});

function readFixture(): string {
  return readFileSync(join(fixtures, 'example.md'), 'utf8');
}

describe('CompareServiceProvider', () => {
  it('reads content/compare of the app root, and refuses what the registry does not list there', () => {
    const root = tempDir('marmeon-compare-');
    mkdirSync(join(root, 'content/compare'), { recursive: true });
    writeFileSync(join(root, 'content/compare/stray.md'), page('Stray'));
    const container = new Container();
    container.instance(Application, { root } as Application);
    const provider = new CompareServiceProvider();
    provider.register(container);
    expect(() => container.make(ComparePages).load()).toThrow(/stray\.md has no entry/);
  });
});

describe('the comparison routes', () => {
  let server: SsrServer;
  let app: TestApp;
  let real: TestApp;
  beforeAll(async () => {
    server = await startSsrServer(application);
    app = await createTestApp(application, {
      ssr: true,
      ssrServer: server,
      override: (c) => c.instance(ComparePages, new ComparePages(fixtures, { comparisons: [EXAMPLE, OTHER] })),
    });
    real = await createTestApp(application, { ssr: true, ssrServer: server });
  });
  afterAll(async () => {
    await Promise.all([app?.close(), real?.close(), server?.close()]);
  });

  it('takes the override: the boot loads the swapped instance', () => {
    expect(
      app
        .make(ComparePages)
        .all()
        .map((found) => found.slug),
    ).toEqual(['example', 'other']);
    expect(app.make(ComparePages).get('example')?.title).toBe('Marmeon vs Example');
    expect(
      real
        .make(ComparePages)
        .all()
        .map((found) => found.slug),
    ).toEqual(COMPARISONS.map((comparison) => comparison.slug));
  });

  it('renders /compare/example on the server with its title, as-of line and eyebrow link', async () => {
    const response = await app.get('/compare/example', html).assertOk().assertServerRendered().assertHydrates();
    const body = response.body;
    expect(body.match(/<h1[ >]/g)).toHaveLength(1);
    expect(body).toContain('<h1>Marmeon vs Example</h1>');
    expect(body).toContain('As of December 2026, compared with Example 1.0.');
    expect(body).toMatch(/<p class="compare-eyebrow"><a [^>]*href="\/compare"[^>]*>Compare<\/a><\/p>/);
    expect(body).toContain('>Marmeon vs Example — Marmeon</title>');
    expect(body).toMatch(/property="og:type" content="article"/);
    expect(body).toContain('rel="canonical" href="http://localhost/compare/example"');
    expect(body).toContain(EXAMPLE.description);
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(body).not.toMatch(/<[a-z][^>]*\sstyle=|<style\b/i);
  });

  it('lays the page out: a lead, two cards, the table in its scroll box, one card per topic and both columns', async () => {
    const body = (await app.get('/compare/example', html).assertOk()).body;
    expect(body).toMatch(/<div class="compare-lead doc"><p>Example is a made-up tool/);
    const pair = body.slice(body.indexOf('compare-cards-pair'), body.indexOf('id="at-a-glance"'));
    expect(pair.match(/class="compare-card[ "]/g)).toHaveLength(2);
    expect(pair).toMatch(
      /class="compare-card compare-card-marmeon"><h3>Marmeon<\/h3>[\s\S]*class="compare-card"><h3>Example<\/h3>/,
    );
    expect(pair).toMatch(/<h3>Marmeon<\/h3>[\s\S]*Marmeon is the first card/);
    expect(pair).toMatch(/<h3>Example<\/h3>[\s\S]*Example is the second card/);
    expect(body).toMatch(/<div class="compare-table doc"><div class="table"><table>/);
    const topics = body.slice(body.indexOf('compare-cards-topics'), body.indexOf('id="when-marmeon-is-the-better-choice"'));
    expect(topics.match(/class="compare-card"/g)).toHaveLength(2);
    expect(topics).toMatch(/<h3 id="first-topic">First topic<\/h3>/);
    expect(topics).toContain('<h3 id="second-topic">Second topic</h3>');
    const rest = body.slice(body.indexOf('class="compare-columns"'));
    // Both classes must be there, or the order check below would compare -1.
    expect(rest).toContain('class="compare-section compare-using"');
    expect(rest).toContain('compare-moving');
    const columns = rest.slice(0, rest.indexOf('compare-using'));
    expect(columns).not.toContain('using-marmeon-with-example');
    expect(rest.indexOf('compare-using')).toBeLessThan(rest.indexOf('compare-moving'));
    expect(columns).toContain('<h2 id="when-marmeon-is-the-better-choice">When Marmeon is the better choice</h2>');
    expect(columns).toContain('<h2 id="when-example-is-the-better-choice">When Example is the better choice</h2>');
    expect(columns.indexOf('when-marmeon-is-the-better-choice')).toBeLessThan(
      columns.indexOf('when-example-is-the-better-choice'),
    );
    expect(columns).toMatch(/class="compare-section compare-card compare-card-marmeon"><h2 id="when-marmeon/);
    expect(columns.match(/marker of the test fixture/g)).toHaveLength(5);
    expect(rest).toContain('<h2 id="using-marmeon-with-example">Using Marmeon with Example</h2>');
    expect(rest).toContain('<h2 id="moving-from-example">Moving from Example</h2>');
    expect(rest.indexOf('using-marmeon-with-example')).toBeLessThan(rest.indexOf('moving-from-example'));
    for (const id of ['what-each-is', 'at-a-glance', 'how-they-differ']) expect(body).toContain(`<h2 id="${id}">`);
  });

  it('shows the status checklist before "In detail": a row per feature in order, every badge with its label, the legend, and no source', async () => {
    const body = (await app.get('/compare/example', html).assertOk()).body;
    const start = body.indexOf('<table class="compare-status">');
    const table = body.slice(start, body.indexOf('</table>', start));
    expect(table).toContain('<caption class="visually-hidden">What Marmeon and Example bring</caption>');
    const rows = table.split('<tbody>')[1]!.split('<tr').slice(1);
    expect(rows).toHaveLength(12);
    FEATURES.forEach(({ key, label, docs }, index) => {
      const marmeon = STATUSES[MARMEON_FEATURES[key]].label;
      const other = EXAMPLE.features[key];
      expect(rows[index], key).toContain(`<th scope="row">${label}</th>`);
      expect(rows[index], key).toMatch(
        new RegExp(
          `<a [^>]*href="${docs}"[^>]*class="compare-badge compare-badge-${MARMEON_FEATURES[key]}"[^>]*>${marmeon}<span class="visually-hidden">: ${label} in the docs</span></a>|<a [^>]*class="compare-badge compare-badge-${MARMEON_FEATURES[key]}"[^>]*href="${docs}"[^>]*>${marmeon}<span class="visually-hidden">: ${label} in the docs</span></a>`,
        ),
      );
      expect(rows[index], key).toContain(
        `<span class="compare-badge compare-badge-${other.status}">${STATUSES[other.status].label}</span>`,
      );
      expect(rows[index], key).toContain(
        other.note === undefined ? '</span></td>' : `<span class="compare-status-note">${other.note}</span>`,
      );
      if (other.note === undefined) expect(rows[index], key).not.toContain('compare-status-note');
    });
    expect(table.split(': Routing in the docs').length - 1).toBe(1);
    for (const { label, meaning } of Object.values(STATUSES))
      expect(body).toContain(`<dt>${label}</dt><dd>${escape(meaning)}</dd>`);
    expect(body.indexOf('<table class="compare-status">')).toBeLessThan(
      body.indexOf('<h3 class="compare-detail-title">In detail</h3>'),
    );
    expect(body.indexOf('<h3 class="compare-detail-title">In detail</h3>')).toBeLessThan(
      body.indexOf('<div class="compare-table doc">'),
    );
    // The sources stay in the registry: not in the HTML, and so not in the serialized props.
    expect(body).not.toContain('only-in-the-registry');
  });

  it('hands the view each feature as a status and a note only: no source in the page object', async () => {
    const response = await app.get('/compare/example', { headers: { [PAGE_HEADER]: PROTOCOL_VERSION } }).assertOk();
    const props = JSON.parse(response.body).props as {
      features: { key: string; label: string; marmeon: unknown; other: unknown }[];
    };
    expect(props.features.map((feature) => feature.key)).toEqual(FEATURES.map(({ key }) => key));
    props.features.forEach((feature, index) => {
      const claim = EXAMPLE.features[FEATURES[index]!.key];
      expect(feature.other).toEqual(
        claim.note === undefined ? { status: claim.status } : { status: claim.status, note: claim.note },
      );
    });
    expect(response.body).not.toContain('only-in-the-registry');
    expect(response.body).not.toContain('example.com/docs');
  });

  it('never shows the Sources section or its links', async () => {
    const body = (await app.get('/compare/example', html).assertOk()).body;
    expect(body).not.toMatch(/Sources/);
    expect(body).not.toContain('id="sources"');
    expect(body).not.toContain('source-marker');
    expect(body).not.toContain('example.com/docs');
    const shipped = (await real.get('/compare/supabase', html).assertOk()).body;
    expect(shipped).not.toMatch(/>Sources</);
    expect(shipped).not.toContain('id="sources"');
    expect(shipped).not.toContain('supabase.com/docs/guides/getting-started/features');
  });

  it('titles the card with the label and words a plural entry\'s heading "are"', async () => {
    const body = (await app.get('/compare/other', html).assertOk()).body;
    expect(body).toContain('<h3>Oth</h3>');
    expect(body).toContain('When Other are the better choice');
    // The section under the plural heading is found and rendered, not only its title (which the view prints itself).
    expect(body).toContain('<li>Never.</li>');
    // The page has the Marmeon section and no "Using Marmeon with": the optional heading is absent, not empty.
    expect(body).toContain('<h2 id="when-marmeon-is-the-better-choice">When Marmeon is the better choice</h2>');
    expect(body).toContain('Marmeon marker five');
    expect(body).not.toContain('Using Marmeon with');
    expect((await app.get('/compare/example', html).assertOk()).body).toContain('<h3>Example</h3>');
  });

  it('shows the overview as a card per comparison, under a heading per non-empty group in registry order', async () => {
    const body = (await app.get('/compare', html).assertOk()).body;
    expect(body.match(/<li class="compare-card">/g)).toHaveLength(2);
    const first = body.indexOf('<h2>React frameworks</h2>');
    const second = body.indexOf('<h2>Other languages</h2>');
    expect(first).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(first);
    expect(body).not.toContain('Backend platforms');
    const react = body.slice(first, second);
    const other = body.slice(second);
    expect(react).toMatch(/href="\/compare\/example"/);
    expect(react).not.toContain('/compare/other');
    expect(other).toMatch(/href="\/compare\/other"/);
    expect(other).not.toContain('/compare/example');
  });

  it('opens the overview with a matrix: Marmeon first, a column per feature, a row per tool with hidden status words, the legend, and no note or source', async () => {
    const body = (await app.get('/compare', html).assertOk()).body;
    const region = body.slice(
      body.indexOf('<div class="compare-matrix"'),
      body.indexOf('</table>', body.indexOf('<div class="compare-matrix"')),
    );
    expect(region).toMatch(/^<div class="compare-matrix"[^>]*>/);
    expect(region.slice(0, region.indexOf('>'))).toMatch(/role="region"/);
    expect(region.slice(0, region.indexOf('>'))).toMatch(/tabindex="0"/);
    expect(region.slice(0, region.indexOf('>'))).toContain('aria-labelledby="compare-matrix-title"');
    expect(body).toContain('<h2 id="compare-matrix-title">What each brings</h2>');
    const heads = [...region.split('<tbody>')[0]!.matchAll(/<th scope="col">([^<]*)<\/th>/g)].map((match) => match[1]);
    expect(heads).toEqual(['Tool', ...FEATURES.map(({ label }) => label)]);
    const rows = region.split('<tbody>')[1]!.split('<tr').slice(1);
    expect(rows).toHaveLength(3);
    const words = (row: string) => [...row.matchAll(/<span class="visually-hidden">([^<]*)<\/span>/g)].map((match) => match[1]);
    expect(rows[0]).toContain('<th scope="row">Marmeon</th>');
    expect(rows[0]).not.toContain('<a ');
    const dots = (row: string) => [...row.matchAll(/class="compare-dot compare-dot-([a-z-]+)"/g)].map((match) => match[1]);
    expect(dots(rows[0]!)).toEqual(FEATURES.map(({ key }) => MARMEON_FEATURES[key]));
    expect(dots(rows[1]!)).toEqual(FEATURES.map(({ key }) => EXAMPLE.features[key].status));
    expect(dots(rows[2]!)).toEqual(FEATURES.map(({ key }) => OTHER.features[key].status));
    expect(words(rows[0]!)).toEqual(FEATURES.map(({ key }) => STATUSES[MARMEON_FEATURES[key]].label));
    expect(rows[1]).toMatch(/<th scope="row"><a [^>]*href="\/compare\/example"[^>]*>Example<\/a><\/th>/);
    expect(words(rows[1]!)).toEqual(FEATURES.map(({ key }) => STATUSES[EXAMPLE.features[key].status].label));
    expect(rows[1]).toContain('compare-dot compare-dot-hosted');
    expect(rows[2]).toMatch(/<th scope="row"><a [^>]*href="\/compare\/other"[^>]*>Oth<\/a><\/th>/);
    for (const [key, { label, meaning }] of Object.entries(STATUSES)) {
      expect(body).toContain(
        `<span class="compare-dot compare-dot-${key}" aria-hidden="true"></span> ${label}</dt><dd>${escape(meaning)}</dd>`,
      );
    }
    expect(body.indexOf('compare-legend')).toBeGreaterThan(body.indexOf('</table>'));
    expect(body.indexOf('compare-legend')).toBeLessThan(body.indexOf('<h2>React frameworks</h2>'));
    expect(body).not.toContain('only-in-the-registry');
    expect(body).not.toContain('Pick a library yourself');
    expect(body).not.toContain('example.com/docs');
  });

  it('answers 200 with the intro only for an empty registry', async () => {
    const empty = await createTestApp(application, {
      ssr: true,
      ssrServer: server,
      override: (c) => c.instance(ComparePages, new ComparePages(directoryOf({}), { comparisons: [] })),
    });
    try {
      const body = (await empty.get('/compare', html).assertOk()).body;
      expect(body).toContain('<h1>Marmeon compared</h1>');
      expect(body).not.toContain('compare-matrix');
      expect(body).not.toContain('compare-card');
    } finally {
      await empty.close();
    }
  });

  it('links the other comparisons below the text, and not the page itself', async () => {
    const body = (await app.get('/compare/example', html).assertOk()).body;
    const nav = body.slice(
      body.indexOf('<nav aria-label="More comparisons"'),
      body.indexOf('</nav>', body.indexOf('<nav aria-label="More comparisons"')),
    );
    expect(nav).toContain('<h2>More comparisons</h2>');
    expect(nav).toContain('href="/compare/other"');
    expect(nav).not.toContain('href="/compare/example"');
  });

  it('keeps raw HTML of a page as text', async () => {
    const body = (await app.get('/compare/other', html).assertOk()).body;
    expect(body).toContain('&lt;b&gt;This tag&lt;/b&gt;');
  });

  it('writes the website, the organization, the software, an article and a trail', async () => {
    const body = (await app.get('/compare/example', html).assertOk()).body;
    const graph = jsonLd(body);
    expect(graph.map((node) => node['@type'])).toEqual([
      'WebSite',
      'Organization',
      'SoftwareSourceCode',
      'Article',
      'BreadcrumbList',
    ]);
  });

  it('lists the comparison on /compare, with a collection page', async () => {
    const body = (await app.get('/compare', html).assertOk().assertServerRendered()).body;
    expect(body).toContain('<h1>Marmeon compared</h1>');
    expect(body).toMatch(/<a [^>]*href="\/compare\/example"[^>]*>Marmeon vs Example<\/a>/);
    expect(body).toContain('Test tool');
    expect(body).toContain(EXAMPLE.summary);
    expect(body).toMatch(/<a [^>]*href="\/compare\/other"[^>]*>Marmeon vs Other<\/a>/);
    expect(jsonLd(body).map((node) => node['@type'])).toEqual([
      'WebSite',
      'Organization',
      'SoftwareSourceCode',
      'CollectionPage',
      'BreadcrumbList',
    ]);
  });

  it('names both in the sitemap', async () => {
    const body = (await app.get('/sitemap.xml').assertOk()).body;
    expect(body).toContain('<loc>http://localhost/compare</loc>');
    expect(body).toContain('<loc>http://localhost/compare/example</loc>');
    expect(body).toContain('<loc>http://localhost/compare/other</loc>');
  });

  it.each([
    '/compare/unknown',
    '/compare/Example',
    '/compare/example.md',
    '/compare/..%2Fprivacy',
    '/compare/constructor',
    '/compare/__proto__',
    '/compare/example/',
  ])('answers 404 for %s', async (path) => {
    const response = await app.get(path, html);
    expect(response.status, path).toBe(404);
    expect(response.body).not.toContain('Marmeon vs Example');
  });

  it('boots the real app with the registry as it is, and /compare answers 200', async () => {
    await real.get('/compare', html).assertOk();
  });

  it('lists the real comparisons on /compare in registry order, and each links the other under More comparisons', async () => {
    const overview = (await real.get('/compare', html).assertOk()).body;
    const order = COMPARISONS.map((comparison) => overview.indexOf(`href="/compare/${comparison.slug}"`));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((first, second) => first - second));
    const more = async (slug: string) => {
      const body = (await real.get(`/compare/${slug}`, html).assertOk()).body;
      const start = body.indexOf('<nav aria-label="More comparisons"');
      return body.slice(start, body.indexOf('</nav>', start));
    };
    for (const { slug } of COMPARISONS) {
      const nav = await more(slug);
      for (const other of COMPARISONS) {
        if (other.slug === slug) expect(nav).not.toContain(`href="/compare/${slug}"`);
        else expect(nav).toContain(`href="/compare/${other.slug}"`);
      }
    }
    expect((await real.get('/compare/nextjs', html).assertOk()).body).toContain('<h1>Marmeon vs Next.js</h1>');
  });
});

function jsonLd(body: string): Record<string, unknown>[] {
  const blocks = [...body.matchAll(/<script [^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)];
  expect(blocks).toHaveLength(1);
  return JSON.parse(blocks[0]![1]!)['@graph'];
}
