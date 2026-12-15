import { notYet, type Method } from './types.ts';

/** The tools family of the dispatch table. */
export const toolMethods: Readonly<Record<string, Method>> = Object.freeze({
  'tools/list': notYet('tools/list'),
  'tools/call': notYet('tools/call'),
});
