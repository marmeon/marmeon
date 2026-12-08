import { COMPANY_NAME } from './links.ts';

/** The meta descriptions of the pages that are not a page of the docs; a page of the docs derives its own from its first paragraph. */
export const DESCRIPTIONS = {
  landing:
    'Marmeon is a full-stack TypeScript framework for Node.js: one type from the database to the form error, and the pieces of an app included.',
  docs: 'The Marmeon documentation: install the framework, build an app from modules, and learn routing, pages, the database, security, queues and testing.',
  search:
    'Search the Marmeon documentation: every page and section, from routing and pages to the database, security and testing.',
  compare:
    'How Marmeon compares with other frameworks and backend services: what each is, where they differ, and when each is the better choice.',
  imprint: `Site notice of the Marmeon website, operated by ${COMPANY_NAME}: who publishes it and how to reach them.`,
  privacy: `Privacy policy of the Marmeon website, operated by ${COMPANY_NAME}: what a visit records, who receives it, and your rights.`,
} as const;
