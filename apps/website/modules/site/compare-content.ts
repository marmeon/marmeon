import type { DocNode } from '../docs/types.ts';
import type { ComparisonPage } from './ComparePages.ts';

const MONTH = /^(January|February|March|April|May|June|July|August|September|October|November|December) \d{4}$/;
/** Marketing adjectives a comparison page does not use; the tone review's helper, not a boot refusal. */
export const MARKETING_WORDS = [
  'blazing',
  'seamless',
  'powerful',
  'effortless',
  'robust',
  'cutting-edge',
  'best-in-class',
  'world-class',
  'lightning',
  'revolutionary',
  'game-changing',
  'delightful',
];

const elementOf = (node: DocNode) => (typeof node === 'string' || 'html' in node ? undefined : node);
const INLINE = new Set(['a', 'strong', 'em', 'code', 'del', 's', 'b', 'i', 'span', 'sub', 'sup', 'mark']);
const isInline = (node: DocNode) => typeof node === 'string' || 'html' in node || INLINE.has(node.t);
/** The text of the nodes: inline neighbours are joined without a gap, so a word split by emphasis stays one word; blocks (paragraphs, cells, list items) are joined with a space, so words never glue across them. */
const textOf = (nodes: readonly DocNode[]): string =>
  nodes
    .map((node, index) => {
      const own = typeof node === 'string' ? node : 'html' in node ? '' : textOf(node.c ?? []);
      return index > 0 && !(isInline(node) && isInline(nodes[index - 1]!)) ? ` ${own}` : own;
    })
    .join('');
const hasTag = (nodes: readonly DocNode[], tag: string): boolean => nodes.some((node) => elementOf(node)?.t === tag || hasTag(elementOf(node)?.c ?? [], tag));
const hrefsOf = (nodes: readonly DocNode[]): string[] =>
  nodes.flatMap((node) => {
    const element = elementOf(node);
    if (!element) return [];
    return [...(element.t === 'a' && element.a?.['href'] !== undefined ? [element.a['href']] : []), ...hrefsOf(element.c ?? [])];
  });

/** The links of the `## Sources` section, from its heading up to the next H2; `undefined` without the section. */
function sourceLinks(body: readonly DocNode[]): string[] | undefined {
  const start = body.findIndex((node) => elementOf(node)?.t === 'h2' && elementOf(node)?.a?.['id'] === 'sources');
  if (start < 0) return undefined;
  const rest = body.slice(start + 1);
  const end = rest.findIndex((node) => elementOf(node)?.t === 'h2');
  return hrefsOf(end < 0 ? rest : rest.slice(0, end));
}

/** Every way `page` departs from the template, the sources, the metadata and the tone rules; empty when it holds to them. */
export function contentProblems(page: ComparisonPage): string[] {
  const problems: string[] = [];
  const h2 = page.toc.filter((entry) => entry.depth === 2).map((entry) => entry.text);
  const expected = ['What each is', 'At a glance', 'How they differ', `When ${page.name} is the better choice`, `Moving from ${page.name}`, 'Sources'];
  if (JSON.stringify(h2) !== JSON.stringify(expected)) problems.push(`${page.slug}: the H2 headings are [${h2.join(' | ')}], not [${expected.join(' | ')}].`);
  if (!hasTag(page.body, 'table')) problems.push(`${page.slug}: no table in the body.`);
  const links = sourceLinks(page.body);
  if (links === undefined) problems.push(`${page.slug}: no Sources section.`);
  else {
    if (links.length === 0) problems.push(`${page.slug}: the Sources section has no link.`);
    for (const href of links) {
      let url: URL | undefined;
      try {
        url = new URL(href);
      } catch {
        problems.push(`${page.slug}: the source ${href} is not a URL.`);
        continue;
      }
      if (url.protocol !== 'https:') problems.push(`${page.slug}: the source ${href} is not an https URL.`);
      else if (url.hostname === 'marmeon.com' || url.hostname.endsWith('.marmeon.com')) problems.push(`${page.slug}: the source ${href} is on marmeon.com.`);
    }
  }
  if (page.description.length < 50 || page.description.length > 160) problems.push(`${page.slug}: the description has ${page.description.length} characters, not 50 to 160.`);
  if (!MONTH.test(page.asOf.month)) problems.push(`${page.slug}: asOf.month '${page.asOf.month}' is no month and year.`);
  if (!/\d/.test(page.asOf.version)) problems.push(`${page.slug}: asOf.version '${page.asOf.version}' holds no digit.`);
  const text = textOf(page.body).toLowerCase();
  for (const word of MARKETING_WORDS) if (text.includes(word)) problems.push(`${page.slug}: the text holds the marketing word '${word}'.`);
  return problems;
}
