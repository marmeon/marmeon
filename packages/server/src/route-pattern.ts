import { tokenizePattern } from '@marmeon/router/internal';

/**
 * The path as Hono compiles it: a parameter that takes the rest of the path (`:path*`) becomes Hono's wildcard, which only
 * decides that the route answers (the router reads the value itself). Every other part, a constraint included, stays as
 * written; Hono matches a constraint as a whole, and the router refuses one that is no regular expression on its own.
 */
export function honoPath(path: string): string {
  let out = '';
  for (const token of tokenizePattern(path)) {
    if ('text' in token) {
      out += token.text;
      continue;
    }
    if (token.rest) {
      out += '/*';
      continue;
    }
    out += `/:${token.name}`;
    if (token.constraint !== undefined) out += `{${token.constraint}}`;
    if (token.optional) out += '?';
  }
  return out;
}
