import { describe, expect, it } from 'vitest';
import { assetPreloads, baseOf, parseManifest, preloadTags, stylesheetTags, type ViteManifest } from './preloads.ts';

const manifest: ViteManifest = {
  'index.html': { file: 'assets/index-a.js', isEntry: true, imports: ['_vendor'] },
  _vendor: { file: 'assets/vendor-a.js', imports: ['_rolldown-runtime'] },
  '_rolldown-runtime': { file: 'assets/rolldown-runtime-a.js' },
  _CopyButton: { file: 'assets/CopyButton-a.js', imports: ['_vendor'] },
  _descriptions: { file: 'assets/descriptions-a.js' },
  _Terminal: { file: 'assets/Terminal-a.js', imports: ['_vendor', '_CopyButton'] },
  _CodeBlock: { file: 'assets/CodeBlock-a.js', imports: ['_CopyButton'] },
  'modules/site/views/Landing.tsx': {
    file: 'assets/Landing-a.js',
    isDynamicEntry: true,
    imports: ['_vendor', 'index.html', '_CopyButton', '_descriptions', '_Terminal', '_CodeBlock'],
  },
  'modules/site/views/Docs.tsx': { file: 'assets/Docs-a.js', isDynamicEntry: true, imports: ['_vendor', '_CodeBlock'] },
  'node_modules/x/modules/a/views/B.tsx': { file: 'assets/B-a.js', isDynamicEntry: true },
  '../../packages/http/dist/client/features/tab-sync.js': {
    file: 'assets/tab-sync-a.js',
    isDynamicEntry: true,
    imports: ['_vendor'],
  },
  '../../packages/http/dist/client/prop-loader.js': {
    file: 'assets/prop-loader-a.js',
    isDynamicEntry: true,
    imports: ['_vendor'],
  },
  '../../packages/http/dist/client/features/history-fallback.js': { file: 'assets/history-fallback-a.js', isDynamicEntry: true },
};

const hrefs = (preloads: readonly { href: string }[]) => preloads.map((preload) => preload.href);

describe('assetPreloads', () => {
  it('lists the page chunk, its imports depth first and tab sync — each once, without the entry shell', () => {
    expect(hrefs(assetPreloads(manifest).forPage({ component: 'site/Landing' }))).toEqual([
      '/assets/Landing-a.js',
      '/assets/CopyButton-a.js',
      '/assets/descriptions-a.js',
      '/assets/Terminal-a.js',
      '/assets/CodeBlock-a.js',
      '/assets/tab-sync-a.js',
    ]);
  });

  it('names the entry and its imports as the initial set', () => {
    expect(hrefs(assetPreloads(manifest).initial)).toEqual([
      '/assets/index-a.js',
      '/assets/vendor-a.js',
      '/assets/rolldown-runtime-a.js',
    ]);
  });

  it('adds the chunks of a deep-linked layer; an unknown component gets only tab sync', () => {
    const preloads = assetPreloads(manifest);
    const withLayer = hrefs(
      preloads.forPage({ component: 'site/Docs', layers: [{ component: 'site/Landing', props: {}, url: '/' }] }),
    );

    expect(withLayer).toEqual(expect.arrayContaining(['/assets/Docs-a.js', '/assets/Landing-a.js', '/assets/tab-sync-a.js']));
    expect(withLayer.filter((href) => href === '/assets/CodeBlock-a.js')).toHaveLength(1);
    expect(hrefs(preloads.forPage({ component: 'site/Nope' }))).toEqual(['/assets/tab-sync-a.js']);
  });

  it('preloads no tab sync when the manifest has none, and never history-fallback', () => {
    const rest = { ...manifest };

    delete rest['../../packages/http/dist/client/features/tab-sync.js'];
    expect(hrefs(assetPreloads(rest).forPage({ component: 'site/Docs' }))).toEqual([
      '/assets/Docs-a.js',
      '/assets/CodeBlock-a.js',
      '/assets/CopyButton-a.js',
    ]);
    expect(hrefs(assetPreloads(manifest).forPage({ component: 'site/Docs' }))).not.toContain('/assets/history-fallback-a.js');
  });

  it('adds the loading of deferred props for a page that has deferred or streamed groups — and only for one', () => {
    const preloads = assetPreloads(manifest);

    expect(hrefs(preloads.forPage({ component: 'site/Docs' }))).not.toContain('/assets/prop-loader-a.js');
    expect(hrefs(preloads.forPage({ component: 'site/Docs', deferredProps: { default: ['stats'] } }))).toContain(
      '/assets/prop-loader-a.js',
    );
    expect(hrefs(preloads.forPage({ component: 'site/Docs', streamedProps: ['default'] }))).toContain('/assets/prop-loader-a.js');
    const rest = { ...manifest };

    delete rest['../../packages/http/dist/client/prop-loader.js'];
    expect(hrefs(assetPreloads(rest).forPage({ component: 'site/Docs', deferredProps: { default: ['stats'] } }))).not.toContain(
      '/assets/prop-loader-a.js',
    );
  });

  it('makes pages only of the app’s own views', () => {
    const preloads = assetPreloads({ ...manifest, 'modules/pkg::x/views/Page.tsx': { file: 'assets/P.js' } });

    expect(hrefs(preloads.forPage({ component: 'a/B' }))).toEqual(['/assets/tab-sync-a.js']);
    expect(hrefs(preloads.forPage({ component: 'pkg::x/Page' }))).toEqual(['/assets/tab-sync-a.js']);
  });

  it('ignores an import that is no chunk (an inherited property)', () => {
    const preloads = assetPreloads({
      ...manifest,
      'modules/site/views/Odd.tsx': { file: 'assets/Odd-a.js', imports: ['toString'] },
    });

    expect(hrefs(preloads.forPage({ component: 'site/Odd' }))).toEqual(['/assets/Odd-a.js', '/assets/tab-sync-a.js']);
  });
});

describe('preloadTags', () => {
  it('puts the nonce on modulepreloads only when there is one', () => {
    const preloads = [{ href: '/assets/a.js', as: 'script' as const }];

    expect(preloadTags(preloads, 'N0NCE')).toBe('<link rel="modulepreload" href="/assets/a.js" crossorigin nonce="N0NCE">');
    expect(preloadTags(preloads, undefined)).not.toContain('nonce');
  });

  it('preloads fonts without a nonce', () => {
    expect(preloadTags([{ href: '/assets/f.woff2', as: 'font' }], 'N0NCE')).toBe(
      '<link rel="preload" as="font" href="/assets/f.woff2" crossorigin>',
    );
  });

  it('escapes a file name that tries to leave the attribute', () => {
    const tags = preloadTags([{ href: '/x"><script>alert(1)</script>', as: 'script' }], undefined);

    expect(tags).not.toContain('<script');
    expect(tags).not.toContain('">');
  });
});

describe('parseManifest', () => {
  it('accepts the file names rolldown writes — non-ASCII, spaces — and preloads them as percent-encoded paths', () => {
    const parsed = parseManifest({ 'modules/site/views/Übersicht.tsx': { file: 'assets/Übersicht (1)~b-x.js' } }, 'm.json');

    expect(hrefs(assetPreloads(parsed).forPage({ component: 'site/Übersicht' }))).toEqual([
      '/assets/%C3%9Cbersicht%20(1)~b-x.js',
    ]);
  });

  it('returns a valid manifest', () => {
    expect(parseManifest(manifest, 'm.json')).toBe(manifest);
  });

  it.each([
    [[]],
    [{ a: { file: 1 } }],
    [{ a: { file: 'x', imports: 'y' } }],
    [{ a: { file: 'x', isEntry: 'false' } }],
    [{ a: { file: 'x.js', css: ['.//evil.com/x.css'] } }],
    [{ a: { file: 'x.js', css: ['//evil.com/x.css'] } }],
    [{ a: { file: 'x.js', css: 5 } }],
    [{ a: { file: 'x.js', css: [1] } }],
    [{ a: { file: '/x.js' } }],
    [{ a: { file: '//x/y.js' } }],
    [{ a: { file: '\t/evil.example/x.js' } }],
    [{ a: { file: '../x.js' } }],
    [{ a: { file: '%2e%2e/x.js' } }],
    [{ a: { file: 'assets\\..\\x.js' } }],
    [{ a: { file: 'assets/./x.js' } }],
    [{ a: { file: 'assets/a.js?x' } }],
    [{ a: { file: 'assets/a.js#x' } }],
    [{ a: { file: 'a%zz.js' } }],
    [{ a: { file: '\\x.js' } }],
    [null],
  ])('rejects %j, naming the file', (json) => {
    expect(() => parseManifest(json, 'dist/client/.vite/manifest.json')).toThrow(
      /dist\/client\/\.vite\/manifest\.json is not a Vite manifest/,
    );
  });
});

describe('stylesFor', () => {
  const styled: ViteManifest = {
    'index.html': { file: 'assets/index-a.js', isEntry: true, imports: ['_vendor'], css: ['assets/index-a.css'] },
    _vendor: { file: 'assets/vendor-a.js', css: ['assets/vendor-a.css'] },
    _shared: { file: 'assets/shared-a.js', imports: ['_vendor'], css: ['assets/shared-a.css'] },
    _nested: { file: 'assets/nested-a.js', imports: ['_shared'], css: ['assets/nested-a.css'] },
    'modules/site/views/Home.tsx': {
      file: 'assets/Home-a.js',
      isDynamicEntry: true,
      imports: ['index.html', '_nested', '_shared'],
      css: ['assets/Home-a.css'],
    },
    'modules/site/views/Docs.tsx': {
      file: 'assets/Docs-a.js',
      isDynamicEntry: true,
      imports: ['_shared'],
      css: ['assets/Docs-a.css'],
    },
    'modules/site/views/Plain.tsx': { file: 'assets/Plain-a.js', isDynamicEntry: true },
  };

  it("lists the CSS of the page, of its nested imports and of a shared chunk once — imports first, never the entry's", () => {
    expect(assetPreloads(styled).stylesFor({ component: 'site/Home' })).toEqual([
      '/assets/shared-a.css',
      '/assets/nested-a.css',
      '/assets/Home-a.css',
    ]);
  });

  it('adds the CSS of a layer without repeating what the page has, and nothing for a page without CSS or an unknown one', () => {
    const preloads = assetPreloads(styled);

    expect(preloads.stylesFor({ component: 'site/Docs', layers: [{ component: 'site/Home', props: {}, url: '/' }] })).toEqual([
      '/assets/shared-a.css',
      '/assets/Docs-a.css',
      '/assets/nested-a.css',
      '/assets/Home-a.css',
    ]);
    expect(preloads.stylesFor({ component: 'site/Plain' })).toEqual([]);
    expect(preloads.stylesFor({ component: 'site/Nope' })).toEqual([]);
  });

  it('writes the tags with the nonce and an escaped href', () => {
    expect(stylesheetTags(['/assets/a.css', '/assets/"b".css'], 'N')).toBe(
      '<link rel="stylesheet" href="/assets/a.css" crossorigin nonce="N">\n<link rel="stylesheet" href="/assets/&quot;b&quot;.css" crossorigin nonce="N">',
    );
    expect(stylesheetTags([], 'N')).toBe('');
  });
});

describe('a build under an absolute base', () => {
  const cdn = 'https://cdn.example/app/';
  const styled: ViteManifest = {
    ...manifest,
    'modules/site/views/Docs.tsx': { ...manifest['modules/site/views/Docs.tsx']!, css: ['assets/Docs-a.css'] },
  };

  it('starts every preload and page stylesheet with the base', () => {
    const preloads = assetPreloads(styled, { base: cdn });

    expect(hrefs(preloads.initial)).toEqual([
      `${cdn}assets/index-a.js`,
      `${cdn}assets/vendor-a.js`,
      `${cdn}assets/rolldown-runtime-a.js`,
    ]);
    expect(hrefs(preloads.forPage({ component: 'site/Docs' }))).toEqual([
      `${cdn}assets/Docs-a.js`,
      `${cdn}assets/CodeBlock-a.js`,
      `${cdn}assets/CopyButton-a.js`,
      `${cdn}assets/tab-sync-a.js`,
    ]);
    expect(preloads.stylesFor({ component: 'site/Docs' })).toEqual([`${cdn}assets/Docs-a.css`]);
  });

  it('keeps paths under / as before, and takes no base that is neither / nor an absolute URL', () => {
    expect(assetPreloads(styled).stylesFor({ component: 'site/Docs' })).toEqual(['/assets/Docs-a.css']);
    for (const base of [
      '',
      './',
      '/static/',
      'https://cdn.example',
      'https://cdn.example/?x=1',
      'ftp://cdn.example/',
      'https://u:p@cdn.example/',
    ]) {
      expect(() => assetPreloads(styled, { base })).toThrow(/base must be/);
    }
  });

  it('still refuses a manifest entry that leaves the base', () => {
    expect(() => parseManifest({ a: { file: 'assets/a.js', css: ['//evil.example/x.css'] } }, 'm')).toThrow(
      /not a Vite manifest/,
    );
  });
});

describe('baseOf', () => {
  const page = (src: string) =>
    `<!doctype html><html><head><script type="module" crossorigin src="${src}"></script></head><body></body></html>`;

  it('reads the base off the entry script of the built index.html', () => {
    expect(baseOf(page('/assets/index-a.js'), manifest)).toBe('/');
    expect(baseOf(page('https://cdn.example/app/assets/index-a.js'), manifest)).toBe('https://cdn.example/app/');
    expect(baseOf('<html><body></body></html>', manifest)).toBe('/');
  });

  it('reads a base whose characters the build wrote as HTML references', () => {
    expect(baseOf(page('https://cdn.example/a&amp;b/assets/index-a.js'), manifest)).toBe('https://cdn.example/a&b/');
    expect(baseOf(page('https://cdn.example/&#97;/assets/index-a.js'), manifest)).toBe('https://cdn.example/a/');
  });

  it('judges the base without a manifest by the entry script under assets/', () => {
    expect(baseOf(page('https://cdn.example/app/assets/index-a.js'))).toBe('https://cdn.example/app/');
    expect(baseOf(page('/assets/index-a.js'))).toBe('/');
    expect(() => baseOf(page('/static/assets/index-a.js'))).toThrow(/'\/static\/'/);
  });

  it('anchors the entry on a path segment, and checks every module script under assets/ when there is no manifest', () => {
    expect(baseOf(page('https://cdn.example/myassets/index-a.js'))).toBe('/');
    const foreign = '<script type="module" src="https://cdn.example/assets/lib.js"></script>';

    expect(() => baseOf(foreign + page('/static/assets/index-a.js'))).toThrow(/'\/static\/'/);
    expect(baseOf(foreign + page('https://cdn.example/assets/index-a.js'))).toBe('https://cdn.example/');
  });

  it('stops on a path or relative base, naming it', () => {
    expect(() => baseOf(page('/static/assets/index-a.js'), manifest)).toThrow(/'\/static\/'/);
    expect(() => baseOf(page('./assets/index-a.js'), manifest)).toThrow(/'\.\/'/);
  });
});

describe('assetPreloads of one entry', () => {
  // An app entry and a package entry sharing a React chunk; each with its own library and stylesheet.
  const split: ViteManifest = {
    'index.html': { file: 'assets/index-a.js', isEntry: true, imports: ['_react', '_app-lib'], css: ['assets/index-a.css'] },
    '../pkg/client.js': {
      file: 'assets/pkg-status-a.js',
      isEntry: true,
      imports: ['_react', '_status-lib'],
      css: ['assets/pkg-status-a.css'],
    },
    _react: { file: 'assets/react-a.js' },
    '_app-lib': { file: 'assets/app-lib-a.js' },
    '_status-lib': { file: 'assets/status-lib-a.js', css: ['assets/status-lib-a.css'] },
    'modules/site/views/Home.tsx': { file: 'assets/Home-a.js', isDynamicEntry: true, imports: ['_react', 'index.html'] },
    '../pkg/views/Index.js': {
      file: 'assets/Index-a.js',
      isDynamicEntry: true,
      imports: ['_react', '_status-lib', '../pkg/client.js'],
      css: ['assets/Index-a.css'],
    },
  };

  it("takes the initial set from the entry's own closure — nothing only the other entry reaches", () => {
    const app = assetPreloads(split, { entry: 'index.html' });

    expect(hrefs(app.initial)).toEqual(['/assets/index-a.js', '/assets/react-a.js', '/assets/app-lib-a.js']);
    expect(app.entryStylesheets).toEqual(['/assets/index-a.css']);

    const status = assetPreloads(split, { entry: '../pkg/client.js', pages: { 'status::Index': '../pkg/views/Index.js' } });

    expect(hrefs(status.initial)).toEqual(['/assets/pkg-status-a.js', '/assets/react-a.js', '/assets/status-lib-a.js']);
    expect(status.entryStylesheets).toEqual(['/assets/status-lib-a.css', '/assets/pkg-status-a.css']);
  });

  it("preloads a package page's own chunk without the entry's, and names pages only from the map it is given", () => {
    const status = assetPreloads(split, { entry: '../pkg/client.js', pages: { 'status::Index': '../pkg/views/Index.js' } });

    expect(hrefs(status.forPage({ component: 'status::Index' }))).toEqual(['/assets/Index-a.js']);
    expect(status.stylesFor({ component: 'status::Index' })).toEqual(['/assets/Index-a.css']);
    // The app's page is not one of this entry's.
    expect(hrefs(status.forPage({ component: 'site/Home' }))).toEqual([]);
  });

  it('refuses an entry the manifest lacks', () => {
    expect(() => assetPreloads(split, { entry: 'nope.html' })).toThrow("no entry 'nope.html'");
  });

  it('takes the union of every entry without one', () => {
    expect(hrefs(assetPreloads(split).initial)).toEqual(
      expect.arrayContaining(['/assets/app-lib-a.js', '/assets/status-lib-a.js']),
    );
  });
});
