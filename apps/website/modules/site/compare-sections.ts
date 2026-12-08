import type { DocElement, DocNode } from '../docs/types.ts';

/** A section of the page under its H2: the heading's `id` from the Markdown and the nodes up to the next H2. */
export interface CompareSection {
  readonly id: string;
  readonly nodes: readonly DocNode[];
}

/** One H3 of "How they differ": its `id`, its title (the heading without its anchor link) and the nodes up to the next H3. */
export interface CompareTopic {
  readonly id: string;
  readonly title: readonly DocNode[];
  readonly body: readonly DocNode[];
}

/**
 * A comparison page cut at its H2 headings into what the view lays out. The cut is total: a section the file lacks is empty, so a page
 * that departs from the template still renders — the content test is what refuses it (not a boot refusal). The `## Sources` section is not part of it:
 * the page never shows it.
 */
export interface ComparisonSections {
  /** The Markdown before the first H2. */
  readonly lead: readonly DocNode[];
  /** `nodes` is the section as written; `marmeon` and `other` are its first and second paragraph. */
  readonly whatEachIs: CompareSection & { readonly marmeon: readonly DocNode[]; readonly other: readonly DocNode[] };
  readonly atAGlance: CompareSection;
  /** `intro` is what stands before the first H3; the page does not show it. */
  readonly differences: { readonly id: string; readonly intro: readonly DocNode[]; readonly topics: readonly CompareTopic[] };
  /** "When Marmeon is the better choice". */
  readonly marmeonBetter: CompareSection;
  /** "When <Name> is the better choice". */
  readonly betterChoice: CompareSection;
  /** "Using Marmeon with <Name>": optional, so `nodes` is empty when the page has none. */
  readonly usingWith: CompareSection;
  readonly movingFrom: CompareSection;
}

export const elementOf = (node: DocNode): DocElement | undefined =>
  typeof node === 'string' || 'html' in node ? undefined : node;
const isAnchor = (node: DocNode) => elementOf(node)?.t === 'a' && elementOf(node)?.a?.['class'] === 'anchor';
/** A heading's content without the "#" link the renderer appends. */
const titleNodes = (heading: DocElement): DocNode[] => (heading.c ?? []).filter((node) => !isAnchor(node));
const plain = (nodes: readonly DocNode[]): string =>
  nodes.map((node) => (typeof node === 'string' ? node : 'html' in node ? '' : plain(node.c ?? []))).join('');

/** The id of a section the file lacks: only a page the content test refuses gets here, and nothing links to it. */
const kebab = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-|-$/g, '');

/** The H2 headings the template has, by their text, for the other tool called `name`; `plural` when `name` names more than one tool: "are the better choice". */
export const sectionTitles = (name: string, plural = false) => ({
  whatEachIs: 'What each is',
  atAGlance: 'At a glance',
  differences: 'How they differ',
  marmeonBetter: 'When Marmeon is the better choice',
  betterChoice: `When ${name} ${plural ? 'are' : 'is'} the better choice`,
  usingWith: `Using Marmeon with ${name}`,
  movingFrom: `Moving from ${name}`,
});

/** Cuts the nodes of a page (after its `#` heading) at the H2 headings; the first heading with a given text is the one used. */
export function splitSections(body: readonly DocNode[], name: string, plural = false): ComparisonSections {
  const lead: DocNode[] = [];
  const groups: { title: string; id: string; nodes: DocNode[] }[] = [];
  for (const node of body) {
    const element = elementOf(node);
    if (element?.t === 'h2') groups.push({ title: plain(titleNodes(element)), id: element.a?.['id'] ?? '', nodes: [] });
    else (groups.at(-1)?.nodes ?? lead).push(node);
  }
  const titles = sectionTitles(name, plural);
  const find = (title: string): CompareSection => {
    const group = groups.find((candidate) => candidate.title === title);
    return { id: group?.id || kebab(title), nodes: group?.nodes ?? [] };
  };
  const whatEachIs = find(titles.whatEachIs);
  const paragraphs = whatEachIs.nodes.filter((node) => elementOf(node)?.t === 'p');
  const differences = find(titles.differences);
  const intro: DocNode[] = [];
  const topics: { id: string; title: DocNode[]; body: DocNode[] }[] = [];
  for (const node of differences.nodes) {
    const element = elementOf(node);
    if (element?.t === 'h3') topics.push({ id: element.a?.['id'] ?? '', title: titleNodes(element), body: [] });
    else (topics.at(-1)?.body ?? intro).push(node);
  }
  return {
    lead,
    whatEachIs: { ...whatEachIs, marmeon: paragraphs.slice(0, 1), other: paragraphs.slice(1, 2) },
    atAGlance: find(titles.atAGlance),
    differences: { id: differences.id, intro, topics },
    marmeonBetter: find(titles.marmeonBetter),
    betterChoice: find(titles.betterChoice),
    usingWith: find(titles.usingWith),
    movingFrom: find(titles.movingFrom),
  };
}
