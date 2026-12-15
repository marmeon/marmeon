import { notYet, type Method } from './types.ts';

/** The resources family of the dispatch table. */
export const resourceMethods: Readonly<Record<string, Method>> = Object.freeze({
  'resources/list': notYet('resources/list'),
  'resources/read': notYet('resources/read'),
  'resources/templates/list': notYet('resources/templates/list'),
});
