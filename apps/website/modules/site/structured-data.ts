import type { JsonLd, JsonLdNode } from '@marmeon/react';
import { COMPANY_NAME, COMPANY_URL, GITHUB_URL, YOUTUBE_URL, COMPARE_URL } from './links.ts';

/** What the pages know about the site: from the `site` once-prop. */
export interface SiteFacts {
  /** `https://marmeon.com`: the scheme and host of `APP_URL`, no trailing slash. */
  readonly origin: string;
  readonly version: string;
  /** The SPDX identifier of the framework's license. */
  readonly license: string;
}

/** One entity of a `@graph`. */
export type GraphNode = JsonLdNode;

const NPM_URL = 'https://www.npmjs.com/package/marmeon';

/** The `@id` of an entity of the site: `https://marmeon.com/#website`. */
const idOf = (site: SiteFacts, name: 'website' | 'organization' | 'software' | 'webpage'): string => `${site.origin}/#${name}`;
const ref = (id: string) => ({ '@id': id });

/** The organization behind the site, the operator named in the imprint: its name and URL come from `links.ts`. */
const organization = (site: SiteFacts): GraphNode => ({
  '@type': 'Organization',
  '@id': idOf(site, 'organization'),
  name: COMPANY_NAME,
  url: COMPANY_URL,
});

/**
 * The entities of every page: the website, the organization behind it and the framework as source code, so that every
 * reference of a page resolves in its own graph. No search action: `/docs/search` is closed to crawlers (robots.txt).
 */
export function siteNodes(site: SiteFacts, description: string): GraphNode[] {
  return [
    {
      '@type': 'WebSite',
      '@id': idOf(site, 'website'),
      name: 'Marmeon',
      url: `${site.origin}/`,
      description,
      inLanguage: 'en',
      publisher: ref(idOf(site, 'organization')),
    },
    organization(site),
    {
      '@type': 'SoftwareSourceCode',
      '@id': idOf(site, 'software'),
      name: 'Marmeon',
      description,
      codeRepository: GITHUB_URL,
      sameAs: [NPM_URL, YOUTUBE_URL],
      programmingLanguage: 'TypeScript',
      runtimePlatform: 'Node.js',
      license: `https://spdx.org/licenses/${site.license}.html`,
      version: site.version,
      author: ref(idOf(site, 'organization')),
      publisher: ref(idOf(site, 'organization')),
    },
  ];
}

/** The landing page: the page about the software. */
export function landingNodes(site: SiteFacts, description: string): GraphNode[] {
  return [
    {
      '@type': 'WebPage',
      '@id': idOf(site, 'webpage'),
      url: `${site.origin}/`,
      name: 'Marmeon',
      description,
      inLanguage: 'en',
      isPartOf: ref(idOf(site, 'website')),
      about: ref(idOf(site, 'software')),
    },
  ];
}

type Trail = { name: string; item?: string }[];

/** A trail of pages as a `BreadcrumbList`; the last item names the page itself and has no `item`. */
const breadcrumb = (id: string, trail: Trail): GraphNode => ({
  '@type': 'BreadcrumbList',
  '@id': id,
  itemListElement: trail.map(({ name, item }, index) => ({
    '@type': 'ListItem',
    position: index + 1,
    name,
    ...(item === undefined ? {} : { item }),
  })),
});

/**
 * A page of the docs: its article and its trail. `path` is the canonical path, `title` the headline; the trail ends at the page and
 * runs through the release line when there is one. `own` is the page's own path (a release line's page differs from the canonical one) and names the entities, `url` stays the canonical.
 */
export function docsNodes(
  site: SiteFacts,
  page: { title: string; description: string; path: string; own?: string; version: string; line?: string },
): GraphNode[] {
  const url = new URL(page.path, site.origin).href;
  const own = new URL(page.own ?? page.path, site.origin).href;
  const trail: Trail = [
    { name: 'Home', item: `${site.origin}/` },
    { name: 'Docs', item: `${site.origin}/docs` },
    ...(page.line === undefined ? [] : [{ name: page.line, item: `${site.origin}/docs/${page.line}` }]),
    { name: page.title },
  ];
  return [
    {
      '@type': 'TechArticle',
      '@id': `${own}#article`,
      headline: page.title,
      description: page.description,
      url,
      inLanguage: 'en',
      version: page.version,
      isPartOf: ref(idOf(site, 'website')),
      about: ref(idOf(site, 'software')),
      publisher: ref(idOf(site, 'organization')),
    },
    breadcrumb(`${own}#breadcrumb`, trail),
  ];
}

/** A comparison page: its article and its trail (Home, Compare, the page). `path` is the canonical path. */
export function comparisonNodes(site: SiteFacts, page: { title: string; description: string; path: string }): GraphNode[] {
  const url = new URL(page.path, site.origin).href;
  return [
    {
      '@type': 'Article',
      '@id': `${url}#article`,
      headline: page.title,
      description: page.description,
      url,
      inLanguage: 'en',
      isPartOf: ref(idOf(site, 'website')),
      about: ref(idOf(site, 'software')),
      publisher: ref(idOf(site, 'organization')),
    },
    breadcrumb(`${url}#breadcrumb`, [
      { name: 'Home', item: `${site.origin}/` },
      { name: 'Compare', item: `${site.origin}${COMPARE_URL}` },
      { name: page.title },
    ]),
  ];
}

/** The overview of the comparison pages: a collection page and its trail (Home, Compare). */
export function comparisonsNodes(site: SiteFacts, description: string): GraphNode[] {
  const url = `${site.origin}${COMPARE_URL}`;
  return [
    {
      '@type': 'CollectionPage',
      '@id': `${url}#webpage`,
      url,
      name: 'Marmeon compared',
      description,
      inLanguage: 'en',
      isPartOf: ref(idOf(site, 'website')),
      about: ref(idOf(site, 'software')),
    },
    breadcrumb(`${url}#breadcrumb`, [{ name: 'Home', item: `${site.origin}/` }, { name: 'Compare' }]),
  ];
}

/**
 * The nodes as one `<Head jsonLd>` block with a `@graph`. The head writes the block like any other (`<` escaped, see docs/seo.md#structured-data).
 */
export function graphBlock(nodes: readonly GraphNode[]): JsonLd {
  return { '@context': 'https://schema.org', '@graph': nodes };
}
