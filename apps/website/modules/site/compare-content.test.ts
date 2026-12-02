import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import type { DocNode } from '../docs/types.ts';
import { ComparePages, type ComparisonPage } from './ComparePages.ts';
import { contentProblems } from './compare-content.ts';
import { splitSections } from './compare-sections.ts';

const heading = (text: string) => ({ depth: 2, text, id: text.toLowerCase().replaceAll(' ', '-') });
const TOC = ['What each is', 'At a glance', 'How they differ', 'When Example is the better choice', 'Moving from Example', 'Sources'].map(heading);
const link = (href: string): DocNode => ({ t: 'p', c: [{ t: 'a', a: { href }, c: ['Docs'] }] });
const sources = (...hrefs: DocNode[]): DocNode[] => [{ t: 'h2', a: { id: 'sources' }, c: ['Sources'] }, ...hrefs];
const lead: DocNode = { t: 'p', c: ['A plain lead.'] };
const row = (...cells: string[]): DocNode => ({ t: 'tr', c: cells.map((cell) => ({ t: 'th', c: [cell] })) });
const tableOf = (...cells: string[]): DocNode => ({ t: 'table', c: [{ t: 'thead', c: [row(...cells)] }, { t: 'tbody', c: [{ t: 'tr', c: [{ t: 'td', c: ['cell'] }] }] }] });
const table = tableOf('', 'Marmeon', 'Example');
const h = (depth: 2 | 3, text: string): DocNode => ({ t: `h${depth}`, a: { id: text.toLowerCase().replaceAll(' ', '-') }, c: [text, { t: 'a', a: { href: '#x', class: 'anchor' }, c: ['#'] }] });
const para = (text: string): DocNode => ({ t: 'p', c: [text] });
const SOURCES = sources(link('https://example.com/docs'));
interface Parts {
  each?: DocNode[];
  differ?: DocNode[];
  glance?: DocNode[];
  tail?: DocNode[];
  /** Leaves a whole section out, heading included. */
  omit?: 'each' | 'differ';
}
/** A body that holds the template: lead, the two cards, the table, one topic, both columns, then the sources. */
const bodyOf = ({ each = [para('Marmeon.'), para('Example.')], differ = [h(3, 'Topic'), para('Text.')], glance = [table], tail = SOURCES, omit }: Parts = {}): DocNode[] => [
  lead,
  ...(omit === 'each' ? [] : [h(2, 'What each is'), ...each]),
  h(2, 'At a glance'),
  ...glance,
  ...(omit === 'differ' ? [] : [h(2, 'How they differ'), ...differ]),
  h(2, 'When Example is the better choice'),
  para('Better.'),
  h(2, 'Moving from Example'),
  para('Move.'),
  ...tail,
];
const GOOD: ComparisonPage = {
  slug: 'example',
  name: 'Example',
  kind: 'Test tool',
  summary: 'A made-up tool.',
  description: 'How Marmeon compares with Example, a made-up tool that exists only to test the content checks of the website.',
  asOf: { month: 'December 2026', version: 'Example 1.0' },
  title: 'Marmeon vs Example',
  path: '/compare/example',
  toc: TOC,
  body: bodyOf(),
  sections: splitSections(bodyOf(), 'Example'),
};
const without = (...texts: string[]) => TOC.filter((entry) => !texts.includes(entry.text));
const problem = (text: string) => `example: ${text}`;
const EXPECTED = 'What each is | At a glance | How they differ | When Example is the better choice | Moving from Example | Sources';

describe('the comparison pages', () => {
  let app: TestApp | undefined;
  beforeAll(async () => {
    app = await createTestApp(application);
  }, 60_000);
  afterAll(async () => {
    await app?.close();
  });

  it('hold to the template, the sources, the metadata and the tone', () => {
    const pages = app!.make(ComparePages).all();
    expect(pages.length).toBeGreaterThan(0);
    expect(pages.flatMap(contentProblems)).toEqual([]);
  });

  it('accepts a page that holds to every rule', () => {
    expect(contentProblems(GOOD)).toEqual([]);
  });

  const cases: [string, Partial<ComparisonPage>, string[]][] = [
    ['a missing How they differ', { toc: without('How they differ') }, [problem(`the H2 headings are [${without('How they differ').map((e) => e.text).join(' | ')}], not [${EXPECTED}].`)]],
    [
      'H2 headings in the wrong order',
      { toc: [TOC[1]!, TOC[0]!, ...TOC.slice(2)] },
      [problem(`the H2 headings are [At a glance | What each is | ${TOC.slice(2).map((e) => e.text).join(' | ')}], not [${EXPECTED}].`)],
    ],
    ['no table', { body: bodyOf({ glance: [] }) }, [problem("no table under 'At a glance'.")]],
    ['no Sources section', { body: bodyOf({ tail: [] }) }, [problem('no Sources section.')]],
    ['an empty Sources section', { body: bodyOf({ tail: sources() }) }, [problem('the Sources section has no link.')]],
    [
      'a source on marmeon.com',
      { body: bodyOf({ tail: sources(link('https://marmeon.com/docs')) }) },
      [problem('the source https://marmeon.com/docs is on marmeon.com.')],
    ],
    [
      'a source on a marmeon.com subdomain',
      { body: bodyOf({ tail: sources(link('https://docs.marmeon.com/x')) }) },
      [problem('the source https://docs.marmeon.com/x is on marmeon.com.')],
    ],
    ['a source that is no URL', { body: bodyOf({ tail: sources(link('not a url')) }) }, [problem('the source not a url is not a URL.')]],
    ['an http source', { body: bodyOf({ tail: sources(link('http://example.com/docs')) }) }, [problem('the source http://example.com/docs is not an https URL.')]],
    ['a description under 50 characters', { description: 'Too short.' }, [problem('the description has 10 characters, not 50 to 160.')]],
    ['a description over 160 characters', { description: 'x'.repeat(161) }, [problem('the description has 161 characters, not 50 to 160.')]],
    ['a bad asOf.month', { asOf: { month: 'Dec 2026', version: 'Example 1.0' } }, [problem("asOf.month 'Dec 2026' is no month and year.")]],
    ['an asOf.version without a digit', { asOf: { month: 'December 2026', version: 'latest' } }, [problem("asOf.version 'latest' holds no digit.")]],
    [
      'a marketing word',
      { body: [{ t: 'p', c: ['A seamless lead.'] }, ...bodyOf().slice(1)] },
      [problem("the text holds the marketing word 'seamless'.")],
    ],
    [
      'a marketing word split by inline markup',
      { body: [{ t: 'p', c: [{ t: 'strong', c: ['blaz'] }, 'ing lead.'] }, ...bodyOf().slice(1)] },
      [problem("the text holds the marketing word 'blazing'.")],
    ],
    [
      'one paragraph under What each is',
      { body: bodyOf({ each: [para('Marmeon.')] }) },
      [problem("'What each is' holds 1 element(s), not exactly two paragraphs (Marmeon first, then Example).")],
    ],
    [
      'three paragraphs under What each is',
      { body: bodyOf({ each: [para('A.'), para('B.'), para('C.')] }) },
      [problem("'What each is' holds 3 element(s), not exactly two paragraphs (Marmeon first, then Example).")],
    ],
    [
      'a list among the two nodes under What each is',
      { body: bodyOf({ each: [para('A.'), { t: 'ul', c: [{ t: 'li', c: ['B.'] }] }] }) },
      [problem("'What each is' holds 2 element(s), not exactly two paragraphs (Marmeon first, then Example).")],
    ],
    ['no H3 under How they differ', { body: bodyOf({ differ: [] }) }, [problem("'How they differ' has no H3 topic.")]],
    [
      'text before the first H3 under How they differ',
      { body: bodyOf({ differ: [para('Intro.'), h(3, 'Topic'), para('Text.')] }) },
      [problem("'How they differ' holds text before its first H3, which the page does not show.")],
    ],
    [
      'a table whose second column is not Marmeon',
      { body: bodyOf({ glance: [tableOf('', 'Example', 'Marmeon')] }) },
      [problem("the second column of the table under 'At a glance' is headed 'Example', not 'Marmeon' (first column: row labels).")],
    ],
    [
      'a table under How they differ and text under At a glance',
      { body: bodyOf({ glance: [para('Text.')], differ: [h(3, 'Topic'), para('Text.'), table] }) },
      [problem("no table under 'At a glance'.")],
    ],
    [
      'no How they differ in the body and the headings',
      { toc: without('How they differ'), body: bodyOf({ omit: 'differ' }) },
      [problem(`the H2 headings are [${without('How they differ').map((e) => e.text).join(' | ')}], not [${EXPECTED}].`)],
    ],
    [
      'no What each is in the body and the headings',
      { toc: without('What each is'), body: bodyOf({ omit: 'each' }) },
      [problem(`the H2 headings are [${without('What each is').map((e) => e.text).join(' | ')}], not [${EXPECTED}].`)],
    ],
  ];
  it('cuts a page into the lead, two cards, the table, one topic per H3 and both columns, without its sources', () => {
    const { sections } = GOOD;
    expect(sections.lead).toEqual([lead]);
    expect(sections.whatEachIs.marmeon).toEqual([para('Marmeon.')]);
    expect(sections.whatEachIs.other).toEqual([para('Example.')]);
    expect(sections.atAGlance.nodes).toEqual([table]);
    expect(sections.differences.topics).toEqual([{ id: 'topic', title: ['Topic'], body: [para('Text.')] }]);
    expect(sections.betterChoice.id).toBe('when-example-is-the-better-choice');
    expect(sections.movingFrom.nodes).toEqual([para('Move.')]);
    expect(JSON.stringify(sections)).not.toContain('example.com');
  });

  it('cuts a page without the template into empty sections', () => {
    const empty = splitSections([lead], 'Example');
    expect(empty.whatEachIs.marmeon).toEqual([]);
    expect(empty.differences.topics).toEqual([]);
    expect(empty.atAGlance.id).toBe('at-a-glance');
  });

  it('does not join words across list items', () => {
    const list: DocNode = { t: 'ul', c: [{ t: 'li', c: ['A blaz'] }, { t: 'li', c: ['ing item'] }] };
    expect(contentProblems({ ...GOOD, body: bodyOf({ glance: [list, table] }) })).toEqual([]);
  });

  it.each(cases)('names exactly one problem for %s', (_name, change, expected) => {
    expect(contentProblems({ ...GOOD, ...change })).toEqual(expected);
  });
});
