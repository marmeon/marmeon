import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import type { DocNode } from '../docs/types.ts';
import { ComparePages, type ComparisonPage } from './ComparePages.ts';
import { contentProblems, registryProblems } from './compare-content.ts';
import { splitSections } from './compare-sections.ts';
import { DocsRepository } from '../docs/DocsRepository.ts';
import { COMPARISONS, FEATURES, type Comparison, type FeatureClaim } from './comparisons.ts';

const heading = (text: string) => ({ depth: 2, text, id: text.toLowerCase().replaceAll(' ', '-') });
const TOC = [
  'What each is',
  'At a glance',
  'How they differ',
  'When Marmeon is the better choice',
  'When Example is the better choice',
  'Moving from Example',
  'Sources',
].map(heading);
const link = (href: string): DocNode => ({ t: 'p', c: [{ t: 'a', a: { href }, c: ['Docs'] }] });
const sources = (...hrefs: DocNode[]): DocNode[] => [{ t: 'h2', a: { id: 'sources' }, c: ['Sources'] }, ...hrefs];
const lead: DocNode = { t: 'p', c: ['A plain lead.'] };
const row = (...cells: string[]): DocNode => ({ t: 'tr', c: cells.map((cell) => ({ t: 'th', c: [cell] })) });
const tableOf = (...cells: string[]): DocNode => ({
  t: 'table',
  c: [
    { t: 'thead', c: [row(...cells)] },
    { t: 'tbody', c: [{ t: 'tr', c: [{ t: 'td', c: ['cell'] }] }] },
  ],
});
const table = tableOf('', 'Marmeon', 'Example');
const h = (depth: 2 | 3, text: string): DocNode => ({
  t: `h${depth}`,
  a: { id: text.toLowerCase().replaceAll(' ', '-') },
  c: [text, { t: 'a', a: { href: '#x', class: 'anchor' }, c: ['#'] }],
});
const para = (text: string): DocNode => ({ t: 'p', c: [text] });
const item = (text: string, href?: string): DocNode => ({
  t: 'li',
  c: href === undefined ? [text] : [text, { t: 'a', a: { href }, c: ['Docs'] }],
});
const list = (...items: DocNode[]): DocNode[] => [{ t: 'ul', c: items }];
const docsItems = (count: number): DocNode[] =>
  Array.from({ length: count }, (_, index) => item(`Marmeon ${index}`, '/docs/routing#route-model-binding'));
const otherItems = (count: number): DocNode[] => Array.from({ length: count }, (_, index) => item(`Example ${index}`));
const SOURCES = sources(link('https://example.com/docs'));
interface Parts {
  each?: DocNode[];
  differ?: DocNode[];
  glance?: DocNode[];
  tail?: DocNode[];
  marmeon?: DocNode[];
  other?: DocNode[];
  /** A "Using Marmeon with" section placed before "Moving from" (the right place), or after it with `usingLate`. */
  using?: DocNode[];
  usingLate?: boolean;
  /** Leaves a whole section out, heading included. */
  omit?: 'each' | 'differ' | 'marmeon';
}
/** A body that holds the template: lead, the two cards, the table, one topic, both columns, then the sources. */
const bodyOf = ({
  each = [para('Marmeon.'), para('Example.')],
  differ = [h(3, 'Topic'), para('Text.')],
  glance = [table],
  tail = SOURCES,
  marmeon = list(...docsItems(5)),
  other = list(...otherItems(2)),
  using,
  usingLate = false,
  omit,
}: Parts = {}): DocNode[] => [
  lead,
  ...(omit === 'each' ? [] : [h(2, 'What each is'), ...each]),
  h(2, 'At a glance'),
  ...glance,
  ...(omit === 'differ' ? [] : [h(2, 'How they differ'), ...differ]),
  ...(omit === 'marmeon' ? [] : [h(2, 'When Marmeon is the better choice'), ...marmeon]),
  h(2, 'When Example is the better choice'),
  ...other,
  ...(using && !usingLate ? [h(2, 'Using Marmeon with Example'), ...using] : []),
  h(2, 'Moving from Example'),
  para('Move.'),
  ...(using && usingLate ? [h(2, 'Using Marmeon with Example'), ...using] : []),
  ...tail,
];
/** Every key a built-in claim with the listed source, `override` replacing one key. */
function featuresOf(override: Partial<Record<(typeof FEATURES)[number]['key'], FeatureClaim>> = {}): Comparison['features'] {
  return Object.fromEntries(
    FEATURES.map(({ key }) => [key, override[key] ?? { status: 'built-in', source: 'https://example.com/docs' }]),
  ) as Comparison['features'];
}
const GOOD: ComparisonPage = {
  slug: 'example',
  name: 'Example',
  kind: 'Test tool',
  summary: 'A made-up tool.',
  description: 'How Marmeon compares with Example, a made-up tool that exists only to test the content checks of the website.',
  asOf: { month: 'December 2026', version: 'Example 1.0' },
  group: 'React frameworks',
  features: featuresOf(),
  title: 'Marmeon vs Example',
  path: '/compare/example',
  toc: TOC,
  body: bodyOf(),
  sections: splitSections(bodyOf(), 'Example'),
};
const without = (...texts: string[]) => TOC.filter((entry) => !texts.includes(entry.text));
const problem = (text: string) => `example: ${text}`;
const EXPECTED =
  'What each is | At a glance | How they differ | When Marmeon is the better choice | When Example is the better choice | Moving from Example | Sources';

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

  const claim = (override: FeatureClaim, key: (typeof FEATURES)[number]['key'] = 'mail') => ({
    features: featuresOf({ [key]: override }),
  });
  const note = (text: string): FeatureClaim => ({ status: 'partly', source: 'https://example.com/docs', note: text });
  const claimCases: [string, Partial<ComparisonPage>, string[]][] = [
    [
      'a source that is not listed under Sources',
      claim({ status: 'built-in', source: 'https://example.com/other' }),
      [problem('mail: the source https://example.com/other is not listed under Sources.')],
    ],
    [
      'an http claim source',
      claim({ status: 'built-in', source: 'http://example.com/docs' }),
      [
        problem('mail: the source http://example.com/docs is not an https URL.'),
        problem('mail: the source http://example.com/docs is not listed under Sources.'),
      ],
    ],
    [
      'a claim source on marmeon.com',
      claim({ status: 'built-in', source: 'https://marmeon.com/docs' }),
      [
        problem('mail: the source https://marmeon.com/docs is on marmeon.com.'),
        problem('mail: the source https://marmeon.com/docs is not listed under Sources.'),
      ],
    ],
    ['an empty note', claim(note('')), [problem('mail: the note has 0 characters, not 1 to 120.')]],
    ['a 121-character note', claim(note('x'.repeat(121))), [problem('mail: the note has 121 characters, not 1 to 120.')]],
    [
      'a marketing word in a note',
      claim(note('A seamless set of mail tools')),
      [problem("mail: the note holds the marketing word 'seamless'.")],
    ],
    [
      'a note that ends with a period',
      claim(note('Mail comes from a service.')),
      [problem('mail: the note ends with a period.')],
    ],
    [
      'an http source on the first key',
      claim({ status: 'built-in', source: 'http://example.com/docs' }, 'routing'),
      [
        problem('routing: the source http://example.com/docs is not an https URL.'),
        problem('routing: the source http://example.com/docs is not listed under Sources.'),
      ],
    ],
    [
      'a 121-character note on the last key',
      claim({ ...note('x'.repeat(121)) }, 'testing'),
      [problem('testing: the note has 121 characters, not 1 to 120.')],
    ],
    [
      'a claim source that is no URL',
      claim({ status: 'built-in', source: 'not a url' }),
      [problem("mail: the source 'not a url' is not a URL.")],
    ],
    [
      'a claim that is missing',
      { features: { ...featuresOf(), mail: undefined } as unknown as Comparison['features'] },
      [problem('mail has no claim.')],
    ],
    [
      'a partial claim without a note',
      { features: featuresOf({ mail: { status: 'partly', source: 'https://example.com/docs' } as unknown as FeatureClaim }) },
      [problem('mail: a partly claim needs a note.')],
    ],
    [
      'a scope claim that is not bring-your-own',
      claim({ status: 'hosted', scope: true, note: 'Not covered by the docs' } as unknown as FeatureClaim),
      [problem('mail rests on the scope rule, which only bring-your-own may.')],
    ],
    [
      'a scope claim that also sets a source',
      claim({
        status: 'bring-your-own',
        scope: true,
        source: 'https://example.com/docs',
        note: 'Not covered by the docs',
      } as unknown as FeatureClaim),
      [problem('mail sets both a source and the scope rule.')],
    ],
    [
      'a scope claim whose note does not say so',
      claim({ status: 'bring-your-own', scope: true, note: 'Mail is up to you' }),
      [problem("mail rests on the scope rule, so its note must start with 'Not covered by'.")],
    ],
  ];
  it.each(claimCases)('names the problems of %s', (_name, change, expected) => {
    expect(contentProblems({ ...GOOD, ...change })).toEqual(expected);
  });

  it('accepts a scope claim marked as such, with no source', () => {
    expect(
      contentProblems({
        ...GOOD,
        ...claim({ status: 'bring-your-own', scope: true, note: 'Not covered by the Example documentation' }),
      }),
    ).toEqual([]);
  });

  const inGroup = (group: Comparison['group']): Comparison => ({ ...GOOD, group });
  it('finds a group that comes back after another one started', () => {
    expect(registryProblems([inGroup('React frameworks'), inGroup('Backend platforms'), inGroup('React frameworks')])).toEqual([
      "example: the group 'React frameworks' comes after 'Backend platforms'; the registry lists the groups in the order React frameworks | JavaScript server frameworks | Backend platforms | Other languages.",
    ]);
    expect(registryProblems([inGroup('Other' as Comparison['group'])])).toEqual([
      "example: the group 'Other' is none of React frameworks | JavaScript server frameworks | Backend platforms | Other languages.",
    ]);
    expect(registryProblems([inGroup('React frameworks'), inGroup('Backend platforms')])).toEqual([]);
    expect(registryProblems([inGroup('Backend platforms')])).toEqual([]);
  });

  it('names the docs page and anchor behind each feature', () => {
    const pages = new Map(
      app!
        .make(DocsRepository)
        .pages()
        .map((page) => [`/docs/${page.name}`, new Set(page.anchors)]),
    );
    const missing = FEATURES.flatMap(({ key, docs }) => {
      const [path = '', anchor] = docs.split('#');
      const anchors = pages.get(path);
      return anchors?.has(anchor ?? '') ? [] : [`${key}: ${docs}`];
    });
    expect(missing).toEqual([]);
  });

  const plural = (name: string, titles: string[]) => ({
    name,
    plural: true as const,
    toc: titles.map(heading),
  });
  it('words the better-choice heading "are" for a plural entry and refuses "is"', () => {
    const toc = (verb: string) => [
      'What each is',
      'At a glance',
      'How they differ',
      'When Marmeon is the better choice',
      `When Example ${verb} the better choice`,
      'Moving from Example',
      'Sources',
    ];
    const body = bodyOf().map((node) =>
      JSON.stringify(node).includes('When Example is') ? h(2, 'When Example are the better choice') : node,
    );
    expect(contentProblems({ ...GOOD, ...plural('Example', toc('are')), body })).toEqual([]);
    expect(contentProblems({ ...GOOD, ...plural('Example', toc('is')) })).toEqual([
      problem(
        'the H2 headings are [What each is | At a glance | How they differ | When Marmeon is the better choice | When Example is the better choice | Moving from Example | Sources], not [What each is | At a glance | How they differ | When Marmeon is the better choice | When Example are the better choice | Moving from Example | Sources].',
      ),
    ]);
  });

  it('holds the real registry to the group order', () => {
    expect(registryProblems(COMPARISONS)).toEqual([]);
  });

  const cases: [string, Partial<ComparisonPage>, string[]][] = [
    [
      'a missing How they differ',
      { toc: without('How they differ') },
      [
        problem(
          `the H2 headings are [${without('How they differ')
            .map((e) => e.text)
            .join(' | ')}], not [${EXPECTED}].`,
        ),
      ],
    ],
    [
      'H2 headings in the wrong order',
      { toc: [TOC[1]!, TOC[0]!, ...TOC.slice(2)] },
      [
        problem(
          `the H2 headings are [At a glance | What each is | ${TOC.slice(2)
            .map((e) => e.text)
            .join(' | ')}], not [${EXPECTED}].`,
        ),
      ],
    ],
    ['no table', { body: bodyOf({ glance: [] }) }, [problem("no table under 'At a glance'.")]],
    ['no Sources section', { body: bodyOf({ tail: [] }) }, [problem('no Sources section.')]],
    ['an empty Sources section', { body: bodyOf({ tail: sources() }) }, [problem('the Sources section has no link.')]],
    [
      'a source on marmeon.com',
      { body: bodyOf({ tail: sources(link('https://marmeon.com/docs'), link('https://example.com/docs')) }) },
      [problem('the source https://marmeon.com/docs is on marmeon.com.')],
    ],
    [
      'a source on a marmeon.com subdomain',
      { body: bodyOf({ tail: sources(link('https://docs.marmeon.com/x'), link('https://example.com/docs')) }) },
      [problem('the source https://docs.marmeon.com/x is on marmeon.com.')],
    ],
    [
      'a source that is no URL',
      { body: bodyOf({ tail: sources(link('not a url'), link('https://example.com/docs')) }) },
      [problem('the source not a url is not a URL.')],
    ],
    [
      'an http source',
      { body: bodyOf({ tail: sources(link('http://example.com/docs'), link('https://example.com/docs')) }) },
      [problem('the source http://example.com/docs is not an https URL.')],
    ],
    [
      'a description under 50 characters',
      { description: 'Too short.' },
      [problem('the description has 10 characters, not 50 to 160.')],
    ],
    [
      'a description over 160 characters',
      { description: 'x'.repeat(161) },
      [problem('the description has 161 characters, not 50 to 160.')],
    ],
    [
      'a bad asOf.month',
      { asOf: { month: 'Dec 2026', version: 'Example 1.0' } },
      [problem("asOf.month 'Dec 2026' is no month and year.")],
    ],
    [
      'an asOf.version without a digit',
      { asOf: { month: 'December 2026', version: 'latest' } },
      [problem("asOf.version 'latest' holds no digit.")],
    ],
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
      [
        problem(
          "the second column of the table under 'At a glance' is headed 'Example', not 'Marmeon' (first column: row labels).",
        ),
      ],
    ],
    [
      'a table under How they differ and text under At a glance',
      { body: bodyOf({ glance: [para('Text.')], differ: [h(3, 'Topic'), para('Text.'), table] }) },
      [problem("no table under 'At a glance'.")],
    ],
    [
      "Marmeon's section with 4 items",
      { body: bodyOf({ marmeon: list(...docsItems(4)) }) },
      [problem("'When Marmeon is the better choice' lists 4 item(s), not 5 to 8.")],
    ],
    [
      "Marmeon's section with 9 items",
      { body: bodyOf({ marmeon: list(...docsItems(9)) }) },
      [problem("'When Marmeon is the better choice' lists 9 item(s), not 5 to 8.")],
    ],
    [
      'a Marmeon item without a docs link',
      { body: bodyOf({ marmeon: list(...docsItems(4), item('No link here.', 'https://example.com/x')) }) },
      [problem("1 item(s) of 'When Marmeon is the better choice' link no page of the docs.")],
    ],
    [
      'a Marmeon item with no link at all',
      { body: bodyOf({ marmeon: list(...docsItems(4), item('Plain text.')) }) },
      [problem("1 item(s) of 'When Marmeon is the better choice' link no page of the docs.")],
    ],
    [
      "a paragraph after Marmeon's list",
      { body: bodyOf({ marmeon: [...list(...docsItems(5)), para('More.')] }) },
      [problem("'When Marmeon is the better choice' holds 2 element(s), not exactly one list.")],
    ],
    [
      "a paragraph after the other tool's list",
      { body: bodyOf({ other: [...list(...otherItems(2)), para('More.')] }) },
      [problem("'When Example is the better choice' holds 2 element(s), not exactly one list.")],
    ],
    [
      "Marmeon's section as a paragraph",
      { body: bodyOf({ marmeon: [para('Text.')] }) },
      [problem("'When Marmeon is the better choice' holds 1 element(s), not exactly one list.")],
    ],
    [
      "the other tool's section with 1 item",
      { body: bodyOf({ other: list(...otherItems(1)) }) },
      [problem("'When Example is the better choice' lists 1 item(s), not 2 to 5.")],
    ],
    [
      "the other tool's section with 6 items",
      { body: bodyOf({ other: list(...otherItems(6)) }) },
      [problem("'When Example is the better choice' lists 6 item(s), not 2 to 5.")],
    ],
    [
      'Using Marmeon with after Moving from',
      {
        toc: [...TOC.slice(0, 6), heading('Using Marmeon with Example'), TOC[6]!],
        body: bodyOf({ using: [link('/docs/api-tokens#introduction')], usingLate: true }),
      },
      [
        problem(
          `the H2 headings are [${[...TOC.slice(0, 6), heading('Using Marmeon with Example'), TOC[6]!].map((e) => e.text).join(' | ')}], not [${[...TOC.slice(0, 5), heading('Using Marmeon with Example'), ...TOC.slice(5)].map((e) => e.text).join(' | ')}].`,
        ),
      ],
    ],
    [
      'Using Marmeon with without a docs link',
      {
        toc: [...TOC.slice(0, 5), heading('Using Marmeon with Example'), ...TOC.slice(5)],
        body: bodyOf({ using: [link('https://example.com/x')] }),
      },
      [problem("'Using Marmeon with Example' links no page of the docs.")],
    ],
    [
      'a missing Marmeon section',
      { toc: without('When Marmeon is the better choice'), body: bodyOf({ omit: 'marmeon' }) },
      [
        problem(
          `the H2 headings are [${without('When Marmeon is the better choice')
            .map((e) => e.text)
            .join(' | ')}], not [${EXPECTED}].`,
        ),
      ],
    ],
    [
      'no How they differ in the body and the headings',
      { toc: without('How they differ'), body: bodyOf({ omit: 'differ' }) },
      [
        problem(
          `the H2 headings are [${without('How they differ')
            .map((e) => e.text)
            .join(' | ')}], not [${EXPECTED}].`,
        ),
      ],
    ],
    [
      'no What each is in the body and the headings',
      { toc: without('What each is'), body: bodyOf({ omit: 'each' }) },
      [
        problem(
          `the H2 headings are [${without('What each is')
            .map((e) => e.text)
            .join(' | ')}], not [${EXPECTED}].`,
        ),
      ],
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
    expect(sections.marmeonBetter.nodes).toEqual(list(...docsItems(5)));
    expect(sections.betterChoice.nodes).toEqual(list(...otherItems(2)));
    expect(sections.usingWith.nodes).toEqual([]);
    expect(sections.movingFrom.nodes).toEqual([para('Move.')]);
    expect(JSON.stringify(sections)).not.toContain('example.com');
  });

  it('cuts a page without the template into empty sections', () => {
    const empty = splitSections([lead], 'Example');
    expect(empty.whatEachIs.marmeon).toEqual([]);
    expect(empty.differences.topics).toEqual([]);
    expect(empty.atAGlance.id).toBe('at-a-glance');
  });

  it('finds "Using Marmeon with" and the Marmeon section, and a plural entry\'s heading only with "are"', () => {
    const using = [link('/docs/api-tokens#introduction')];
    const found = splitSections(bodyOf({ using }), 'Example');
    expect(found.usingWith.nodes).toEqual(using);
    expect(found.usingWith.id).toBe('using-marmeon-with-example');
    expect(found.marmeonBetter.id).toBe('when-marmeon-is-the-better-choice');
    expect(splitSections(bodyOf(), 'Example', true).betterChoice.nodes).toEqual([]);
    expect(
      splitSections([h(2, 'When A and B are the better choice'), para('Text.')], 'A and B', true).betterChoice.nodes,
    ).toEqual([para('Text.')]);
    expect(splitSections([h(2, 'When A and B is the better choice'), para('Text.')], 'A and B', true).betterChoice.nodes).toEqual(
      [],
    );
  });

  it('accepts the upper bounds of both lists', () => {
    expect(contentProblems({ ...GOOD, body: bodyOf({ marmeon: list(...docsItems(8)), other: list(...otherItems(5)) }) })).toEqual(
      [],
    );
  });

  it('accepts "Using Marmeon with" before "Moving from" and holds the order of the sequence', () => {
    const using = [link('/docs/api-tokens#introduction')];
    const toc = [...TOC.slice(0, 5), heading('Using Marmeon with Example'), ...TOC.slice(5)];
    expect(
      contentProblems({ ...GOOD, toc, body: bodyOf({ using }), sections: splitSections(bodyOf({ using }), 'Example') }),
    ).toEqual([]);
  });

  it('does not join words across list items', () => {
    const list: DocNode = {
      t: 'ul',
      c: [
        { t: 'li', c: ['A blaz'] },
        { t: 'li', c: ['ing item'] },
      ],
    };
    expect(contentProblems({ ...GOOD, body: bodyOf({ glance: [list, table] }) })).toEqual([]);
  });

  it.each(cases)('names exactly one problem for %s', (_name, change, expected) => {
    expect(contentProblems({ ...GOOD, ...change })).toEqual(expected);
  });
});
