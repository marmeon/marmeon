import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import type { DocNode } from '../docs/types.ts';
import { ComparePages, type ComparisonPage } from './ComparePages.ts';
import { contentProblems } from './compare-content.ts';

const heading = (text: string) => ({ depth: 2, text, id: text.toLowerCase().replaceAll(' ', '-') });
const TOC = ['What each is', 'At a glance', 'How they differ', 'When Example is the better choice', 'Moving from Example', 'Sources'].map(heading);
const link = (href: string): DocNode => ({ t: 'p', c: [{ t: 'a', a: { href }, c: ['Docs'] }] });
const sources = (...hrefs: DocNode[]): DocNode[] => [{ t: 'h2', a: { id: 'sources' }, c: ['Sources'] }, ...hrefs];
const lead: DocNode = { t: 'p', c: ['A plain lead.'] };
const table: DocNode = { t: 'table', c: [{ t: 'tr', c: [{ t: 'td', c: ['cell'] }] }] };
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
  body: [lead, table, ...sources(link('https://example.com/docs'))],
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
    ['no table', { body: [lead, ...sources(link('https://example.com/docs'))] }, [problem('no table in the body.')]],
    ['no Sources section', { body: [lead, table] }, [problem('no Sources section.')]],
    ['an empty Sources section', { body: [lead, table, ...sources()] }, [problem('the Sources section has no link.')]],
    [
      'a source on marmeon.com',
      { body: [lead, table, ...sources(link('https://marmeon.com/docs'))] },
      [problem('the source https://marmeon.com/docs is on marmeon.com.')],
    ],
    [
      'a source on a marmeon.com subdomain',
      { body: [lead, table, ...sources(link('https://docs.marmeon.com/x'))] },
      [problem('the source https://docs.marmeon.com/x is on marmeon.com.')],
    ],
    ['a source that is no URL', { body: [lead, table, ...sources(link('not a url'))] }, [problem('the source not a url is not a URL.')]],
    ['an http source', { body: [lead, table, ...sources(link('http://example.com/docs'))] }, [problem('the source http://example.com/docs is not an https URL.')]],
    ['a description under 50 characters', { description: 'Too short.' }, [problem('the description has 10 characters, not 50 to 160.')]],
    ['a description over 160 characters', { description: 'x'.repeat(161) }, [problem('the description has 161 characters, not 50 to 160.')]],
    ['a bad asOf.month', { asOf: { month: 'Dec 2026', version: 'Example 1.0' } }, [problem("asOf.month 'Dec 2026' is no month and year.")]],
    ['an asOf.version without a digit', { asOf: { month: 'December 2026', version: 'latest' } }, [problem("asOf.version 'latest' holds no digit.")]],
    [
      'a marketing word',
      { body: [{ t: 'p', c: ['A seamless lead.'] }, table, ...sources(link('https://example.com/docs'))] },
      [problem("the text holds the marketing word 'seamless'.")],
    ],
    [
      'a marketing word split by inline markup',
      { body: [{ t: 'p', c: [{ t: 'strong', c: ['blaz'] }, 'ing lead.'] }, table, ...sources(link('https://example.com/docs'))] },
      [problem("the text holds the marketing word 'blazing'.")],
    ],
  ];
  it('does not join words across list items', () => {
    const list: DocNode = { t: 'ul', c: [{ t: 'li', c: ['A blaz'] }, { t: 'li', c: ['ing item'] }] };
    expect(contentProblems({ ...GOOD, body: [lead, list, table, ...sources(link('https://example.com/docs'))] })).toEqual([]);
  });

  it.each(cases)('names exactly one problem for %s', (_name, change, expected) => {
    expect(contentProblems({ ...GOOD, ...change })).toEqual(expected);
  });
});
