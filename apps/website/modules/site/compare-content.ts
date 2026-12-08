import type { DocElement, DocNode } from '../docs/types.ts';
import type { ComparisonPage } from './ComparePages.ts';
import { elementOf, sectionTitles, splitSections } from './compare-sections.ts';
import { FEATURES, GROUPS, type Comparison } from './comparisons.ts';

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
const hasTag = (nodes: readonly DocNode[], tag: string): boolean =>
  nodes.some((node) => elementOf(node)?.t === tag || hasTag(elementOf(node)?.c ?? [], tag));
const hrefsOf = (nodes: readonly DocNode[]): string[] =>
  nodes.flatMap((node) => {
    const element = elementOf(node);
    if (!element) return [];
    return [...(element.t === 'a' && element.a?.['href'] !== undefined ? [element.a['href']] : []), ...hrefsOf(element.c ?? [])];
  });

/** The first element with the tag `tag` in the nodes, depth first. */
function firstOf(nodes: readonly DocNode[], tag: string): DocElement | undefined {
  for (const node of nodes) {
    const element = elementOf(node);
    if (!element) continue;
    if (element.t === tag) return element;
    const inner = firstOf(element.c ?? [], tag);
    if (inner) return inner;
  }
  return undefined;
}

/** The links of the `## Sources` section, from its heading up to the next H2; `undefined` without the section. */
function sourceLinks(body: readonly DocNode[]): string[] | undefined {
  const start = body.findIndex((node) => elementOf(node)?.t === 'h2' && elementOf(node)?.a?.['id'] === 'sources');
  if (start < 0) return undefined;
  const rest = body.slice(start + 1);
  const end = rest.findIndex((node) => elementOf(node)?.t === 'h2');
  return hrefsOf(end < 0 ? rest : rest.slice(0, end));
}

const SCOPE_NOTE = 'Not covered by';

/**
 * The problems of one claim, judged for `key` of the page `slug`.
 * `listed` holds the links of the page's Sources. Without any, the Sources problem is already named, so no claim is judged against it.
 * A claim rests on a source or, for bring-your-own only, on the scope rule.
 * A source is an https URL off marmeon.com that the page lists. A scope claim has no source and its note starts with "Not covered by".
 * The types forbid the rest too; this mirrors them at run time for a registry built without them.
 */
function claimProblems(
  slug: string,
  key: string,
  claim: Comparison['features'][keyof Comparison['features']] | undefined,
  listed: readonly string[] | undefined,
): string[] {
  const at = `${slug}: ${key}`;
  if (claim === undefined) return [`${at} has no claim.`];
  const problems: string[] = [];
  if ('scope' in claim && claim.scope === true) {
    if (claim.status !== 'bring-your-own') problems.push(`${at} rests on the scope rule, which only bring-your-own may.`);
    if ((claim as { source?: unknown }).source !== undefined) problems.push(`${at} sets both a source and the scope rule.`);
    if (typeof claim.note !== 'string' || !claim.note.startsWith(SCOPE_NOTE))
      problems.push(`${at} rests on the scope rule, so its note must start with '${SCOPE_NOTE}'.`);
  } else {
    let url: URL | undefined;
    try {
      url = new URL(claim.source);
    } catch {
      problems.push(`${at}: the source '${claim.source}' is not a URL.`);
    }
    if (url) {
      if (url.protocol !== 'https:') problems.push(`${at}: the source ${claim.source} is not an https URL.`);
      else if (url.hostname === 'marmeon.com' || url.hostname.endsWith('.marmeon.com'))
        problems.push(`${at}: the source ${claim.source} is on marmeon.com.`);
      if (listed && listed.length > 0 && !listed.includes(claim.source))
        problems.push(`${at}: the source ${claim.source} is not listed under Sources.`);
    }
  }
  if (claim.note === undefined) {
    if (claim.status !== 'built-in') problems.push(`${at}: a ${claim.status} claim needs a note.`);
  } else {
    if (claim.note.length < 1 || claim.note.length > 120)
      problems.push(`${at}: the note has ${claim.note.length} characters, not 1 to 120.`);
    if (claim.note.endsWith('.')) problems.push(`${at}: the note ends with a period.`);
    for (const word of MARKETING_WORDS)
      if (claim.note.toLowerCase().includes(word)) problems.push(`${at}: the note holds the marketing word '${word}'.`);
  }
  return problems;
}

/** The problems of the registry as a whole: every group is one of `GROUPS`, and the groups appear in that order (a group may be absent, but may not come back after another one started). */
export function registryProblems(comparisons: readonly Comparison[]): string[] {
  const problems: string[] = [];
  let highest = -1;
  for (const comparison of comparisons) {
    const index = (GROUPS as readonly string[]).indexOf(comparison.group);
    if (index < 0) problems.push(`${comparison.slug}: the group '${comparison.group}' is none of ${GROUPS.join(' | ')}.`);
    else if (index < highest)
      problems.push(
        `${comparison.slug}: the group '${comparison.group}' comes after '${GROUPS[highest]}'; the registry lists the groups in the order ${GROUPS.join(' | ')}.`,
      );
    highest = Math.max(highest, index);
  }
  return problems;
}

/** Every way `page` departs from the template, the sources, the metadata and the tone rules; empty when it holds to them. */
export function contentProblems(page: ComparisonPage): string[] {
  const problems: string[] = [];
  const h2 = page.toc.filter((entry) => entry.depth === 2).map((entry) => entry.text);
  const titles = sectionTitles(page.name, page.plural === true);
  // "Using Marmeon with" is optional: it belongs in the sequence, at its place, only when the page has it.
  const expected = [
    titles.whatEachIs,
    titles.atAGlance,
    titles.differences,
    titles.marmeonBetter,
    titles.betterChoice,
    ...(h2.includes(titles.usingWith) ? [titles.usingWith] : []),
    titles.movingFrom,
    'Sources',
  ];
  if (JSON.stringify(h2) !== JSON.stringify(expected))
    problems.push(`${page.slug}: the H2 headings are [${h2.join(' | ')}], not [${expected.join(' | ')}].`);
  // The page lays these sections out as cards and columns, so the shape the layout reads is part of the template. Only a section that is there is judged: a missing one is the heading problem above.
  const sections = splitSections(page.body, page.name, page.plural === true);
  const each = sections.whatEachIs.nodes;
  if (h2.includes(titles.whatEachIs) && (each.length !== 2 || each.some((node) => elementOf(node)?.t !== 'p'))) {
    problems.push(
      `${page.slug}: '${titles.whatEachIs}' holds ${each.length} element(s), not exactly two paragraphs (Marmeon first, then ${page.name}).`,
    );
  }
  if (h2.includes(titles.differences)) {
    if (sections.differences.topics.length === 0) problems.push(`${page.slug}: '${titles.differences}' has no H3 topic.`);
    if (sections.differences.intro.length > 0)
      problems.push(`${page.slug}: '${titles.differences}' holds text before its first H3, which the page does not show.`);
  }
  // The first column holds the row labels, the second one Marmeon: the page highlights the second column.
  const header = firstOf(firstOf(sections.atAGlance.nodes, 'table')?.c ?? [], 'tr');
  if (header) {
    const second = textOf(header.c?.slice(1, 2) ?? []).trim();
    if (second !== 'Marmeon')
      problems.push(
        `${page.slug}: the second column of the table under '${titles.atAGlance}' is headed '${second}', not 'Marmeon' (first column: row labels).`,
      );
  }
  if (h2.includes(titles.atAGlance) && !hasTag(sections.atAGlance.nodes, 'table'))
    problems.push(`${page.slug}: no table under '${titles.atAGlance}'.`);
  // The other tool's section is one list of two to five items; Marmeon's is one list of five to eight, each pointing at a docs page.
  const listProblem = (title: string, nodes: readonly DocNode[], min: number, max: number, docs: boolean) => {
    const lists = nodes.filter((node) => elementOf(node)?.t === 'ul');
    const items = lists.length === 1 ? (elementOf(lists[0]!)?.c ?? []).filter((node) => elementOf(node)?.t === 'li') : [];
    if (lists.length !== 1 || nodes.length !== 1)
      problems.push(`${page.slug}: '${title}' holds ${nodes.length} element(s), not exactly one list.`);
    else if (items.length < min || items.length > max)
      problems.push(`${page.slug}: '${title}' lists ${items.length} item(s), not ${min} to ${max}.`);
    else if (docs) {
      const bare = items.filter((item) => !hrefsOf([item]).some((href) => href.startsWith('/docs/'))).length;
      if (bare > 0) problems.push(`${page.slug}: ${bare} item(s) of '${title}' link no page of the docs.`);
    }
  };
  if (h2.includes(titles.marmeonBetter)) listProblem(titles.marmeonBetter, sections.marmeonBetter.nodes, 5, 8, true);
  if (h2.includes(titles.betterChoice)) listProblem(titles.betterChoice, sections.betterChoice.nodes, 2, 5, false);
  if (h2.includes(titles.usingWith) && !hrefsOf(sections.usingWith.nodes).some((href) => href.startsWith('/docs/')))
    problems.push(`${page.slug}: '${titles.usingWith}' links no page of the docs.`);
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
      else if (url.hostname === 'marmeon.com' || url.hostname.endsWith('.marmeon.com'))
        problems.push(`${page.slug}: the source ${href} is on marmeon.com.`);
    }
  }
  for (const { key } of FEATURES) problems.push(...claimProblems(page.slug, key, page.features[key], links));
  if (page.description.length < 50 || page.description.length > 160)
    problems.push(`${page.slug}: the description has ${page.description.length} characters, not 50 to 160.`);
  if (!MONTH.test(page.asOf.month)) problems.push(`${page.slug}: asOf.month '${page.asOf.month}' is no month and year.`);
  if (!/\d/.test(page.asOf.version)) problems.push(`${page.slug}: asOf.version '${page.asOf.version}' holds no digit.`);
  const text = textOf(page.body).toLowerCase();
  for (const word of MARKETING_WORDS)
    if (text.includes(word)) problems.push(`${page.slug}: the text holds the marketing word '${word}'.`);
  return problems;
}
