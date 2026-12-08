import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RouteBinder } from '@marmeon/http';
import docsConfig from '../../docs.config.ts';
import { fileOf } from '../docs/DocsRepository.ts';
import { renderMarkdown } from '../docs/markdown.ts';
import type { DocNode, TocEntry } from '../docs/types.ts';
import { splitSections, type ComparisonSections } from './compare-sections.ts';
import { COMPARISONS, comparisonPath, type Comparison } from './comparisons.ts';

/** A comparison page as the view shows it: the registry's entry, its `#` heading and the rest as nodes. */
export interface ComparisonPage extends Comparison {
  readonly title: string;
  readonly body: readonly DocNode[];
  /** The body cut at its H2 headings, without `## Sources`: what the view lays out. */
  readonly sections: ComparisonSections;
  /** The H2 and H3 of the body, in order. */
  readonly toc: readonly TocEntry[];
  readonly path: string;
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const repoFile = (slug: string) => `apps/website/content/compare/${slug}.md`;

/** The `href` of every internal link (`data-internal`) in the nodes. */
function internalLinks(nodes: readonly DocNode[]): string[] {
  return nodes.flatMap((node) => {
    if (typeof node === 'string' || 'html' in node) return [];
    const own = node.a && node.a['data-internal'] !== undefined && node.a['href'] !== undefined ? [node.a['href']] : [];
    return [...own, ...internalLinks(node.c ?? [])];
  });
}

/**
 * The comparison pages — `content/compare/<slug>.md` for each entry of `comparisons.ts`, read and rendered once when the app boots with
 * the docs' Markdown renderer (raw HTML stays text). An app singleton without request data; a request only looks a slug up in a map the
 * boot built, and nothing of it reaches the file system. They are no pages of the docs: not in its navigation, not in its search.
 */
export class ComparePages {
  readonly #directory: string;
  readonly #comparisons: readonly Comparison[];
  #pages: ReadonlyMap<string, ComparisonPage> | undefined;

  constructor(directory: string, options: { comparisons?: readonly Comparison[] } = {}) {
    this.#directory = directory;
    this.#comparisons = options.comparisons ?? COMPARISONS;
  }

  /**
   * Reads and renders every page; throws one error that lists every problem it finds: an invalid or duplicate slug, a description
   * outside 50 to 160 characters, a listed file that is missing, a `.md` the registry does not list (hidden names are ignored), a first
   * heading other than `# Marmeon vs <name>`, a code block, a link to a file, and a link to a path that is no page of the docs or a
   * comparison. Anchors are not checked here: `links.test.ts` checks them.
   */
  load(): void {
    const problems: string[] = [];
    const listed = new Set<string>();
    const pages = new Map<string, ComparisonPage>();
    for (const comparison of this.#comparisons) {
      const length = comparison.description.length;
      if (length < 50 || length > 160)
        problems.push(`The description of '${comparison.slug}' in comparisons.ts has ${length} characters, not 50 to 160.`);
      if (!SLUG.test(comparison.slug))
        problems.push(`The slug '${comparison.slug}' in comparisons.ts is not lower-case words with dashes.`);
      else if (listed.has(comparison.slug)) problems.push(`The slug '${comparison.slug}' is listed twice in comparisons.ts.`);
      else listed.add(comparison.slug);
    }
    const files = existsSync(this.#directory)
      ? readdirSync(this.#directory).filter((name) => name.endsWith('.md') && !name.startsWith('.'))
      : [];
    for (const name of files) {
      if (!listed.has(name.slice(0, -'.md'.length)))
        problems.push(`${name} has no entry in comparisons.ts — add it, or remove the file.`);
    }
    const docOf = new Map(
      docsConfig.sections.flatMap((section) => section.pages.map((entry) => [fileOf(entry), `/docs/${entry.slug}`] as const)),
    );
    const pageOf = (file: string) =>
      docOf.get(file) ??
      [...listed].map((slug) => [repoFile(slug), comparisonPath(slug)] as const).find(([path]) => path === file)?.[1];
    const known = new Set([...docOf.values(), ...[...listed].map(comparisonPath)]);
    for (const comparison of this.#comparisons) {
      if (!listed.has(comparison.slug) || pages.has(comparison.slug)) continue;
      const name = `${comparison.slug}.md`;
      const file = join(this.#directory, name);
      if (!files.includes(name)) {
        problems.push(`comparisons.ts lists ${name}, but it does not exist in ${this.#directory}.`);
        continue;
      }
      try {
        const { title, body, toc, fileLinks } = renderMarkdown(readFileSync(file, 'utf8'), {
          file: repoFile(comparison.slug),
          pageOf,
          highlight: () => {
            throw new Error(`${name} holds a code block — the comparison pages have none.`);
          },
        });
        if (title !== `Marmeon vs ${comparison.name}`)
          problems.push(`${name} has the heading '${title}', not '# Marmeon vs ${comparison.name}'.`);
        for (const link of fileLinks)
          problems.push(`${name} links to ${link}, which is no page — link a page of the docs or a comparison.`);
        // A link to a README under a directory comes back from the renderer as a page link, so it is no `fileLink`: only a page of the docs or a comparison may be linked.
        for (const href of internalLinks(body)) {
          const path = href.split('#')[0]!;
          if (!known.has(path)) problems.push(`${name} links to ${href}, which is no page of the docs or of the comparisons.`);
        }
        pages.set(comparison.slug, {
          ...comparison,
          title,
          body,
          sections: splitSections(body, comparison.name, comparison.plural === true),
          toc,
          path: comparisonPath(comparison.slug),
        });
      } catch (error) {
        // A read or render error (a directory named like a page, a malformed link) names no file of its own: name it here.
        const message = error instanceof Error ? error.message : String(error);
        problems.push(message.startsWith(name) ? message : `${name}: ${message}`);
      }
    }
    if (problems.length > 0) throw new Error(`The comparison pages cannot be loaded:\n- ${problems.join('\n- ')}`);
    this.#pages = new Map(this.#comparisons.map((comparison) => [comparison.slug, pages.get(comparison.slug)!]));
  }

  /** Every page, in the order of the registry; throws before `load()`. */
  all(): readonly ComparisonPage[] {
    return [...this.#loaded().values()];
  }

  /** A page by its slug, or `undefined`; throws before `load()`. A map lookup: no key of an object prototype is a page. */
  get(slug: string): ComparisonPage | undefined {
    return this.#loaded().get(slug);
  }

  #loaded(): ReadonlyMap<string, ComparisonPage> {
    if (!this.#pages) throw new Error('The comparison pages are not loaded yet.');
    return this.#pages;
  }
}

/** `/compare/:comparison` → its page, or a 404. */
export class ComparisonBinding implements RouteBinder<ComparisonPage> {
  readonly #pages: ComparePages;

  constructor(pages: ComparePages) {
    this.#pages = pages;
  }

  resolveRouteBinding(value: string): ComparisonPage | undefined {
    return this.#pages.get(value);
  }
}
