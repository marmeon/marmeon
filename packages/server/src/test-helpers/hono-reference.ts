import { tokenizePattern } from '@marmeon/router/internal';

/**
 * The path as Hono compiles it, for comparing the route table with Hono's router: a parameter that takes the rest of the path (`:path*`) becomes Hono's wildcard, which only
 * decides that the route answers (the router reads the value itself). A constraint with a top-level alternative
 * (`:role{guest|admin}`) is enclosed in a non-capturing group: Hono's RegExpRouter can end a constraint at a later `}` (after
 * `\{1}`), and the group keeps the alternative inside its own constraint. Every other constraint, and `Route.path` itself,
 * stays as written. The router refuses a constraint that is no regular expression on its own, so the group is balanced.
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

    const { constraint } = token;

    out += `/:${token.name}`;
    if (constraint !== undefined) out += `{${hasTopLevelAlternative(constraint) ? `(?:${constraint})` : constraint}}`;
    if (token.optional) out += '?';
  }

  return out;
}

function hasTopLevelAlternative(pattern: string): boolean {
  let groups = 0;
  let inClass = false;

  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];

    if (char === '\\') i++;
    else if (inClass) inClass = char !== ']';
    else if (char === '[') inClass = true;
    else if (char === '(') groups++;
    else if (char === ')') groups--;
    else if (char === '|' && groups === 0) return true;
  }

  return false;
}
