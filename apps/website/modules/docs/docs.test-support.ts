import { resolve } from 'node:path';
import docsConfig from '../../docs.config.ts';
import type { SearchResults } from './search.ts';

export const repo = resolve(import.meta.dirname, '../../../..');

/** Every page of the docs in the order of docs.config.ts — across the sections. */
export const ENTRIES = docsConfig.sections.flatMap((section) => section.pages);
export { fileOf } from './DocsRepository.ts';
export const SECTIONS = [
  'Prologue',
  'Getting Started',
  'Recipes',
  'Architecture Concepts',
  'The Basics',
  'Frontend',
  'Digging Deeper',
  'Security',
  'Database',
  'Testing',
  'Tools',
  'Package Development',
];

const searched = (response: { page(): { props: unknown } | undefined }) =>
  (response.page()!.props as { results: SearchResults }).results;
/** The section hits of a search answer. */
export const results = (response: { page(): { props: unknown } | undefined }) => [...searched(response).sections];
/** The page hits of a search answer. */
export const pageResults = (response: { page(): { props: unknown } | undefined }) => [...searched(response).pages];
