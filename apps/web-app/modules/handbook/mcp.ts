import { err, ok } from '@marmeon/core';
import { defineMcpServer } from '@marmeon/mcp';
import { Search } from '@marmeon/search';
import { rules as r, toJsonSchema } from '@marmeon/validation';
import { ArticleIndex } from './ArticleIndex.ts';
import { FaqIndex } from './FaqIndex.ts';
import { HandbookRepository, type Audience } from './HandbookRepository.ts';

/** The handbook for the agents of the app's users: `/api/handbook/mcp`, called with a token of the app's `api` guard. */
export const HandbookMcp = defineMcpServer('handbook', {
  guard: 'api',
  version: '1.0.0',
  title: 'Handbook',
  instructions: 'Search the handbook for articles and questions before you answer a question about the app.',
});

/** The arguments: the schema the agent reads is written from the rule that checks them. */
const SearchInput = r.object({ query: r.string().required().max(200) });

export const SearchHandbook = HandbookMcp.tool({
  name: 'search_handbook',
  description: 'Searches the published handbook articles and questions. Returns their titles with the matching passages.',
  scopes: ['handbook:read'],
  inputSchema: toJsonSchema(SearchInput),
  input: SearchInput,
  annotations: { readOnlyHint: true },
  async handle(input, call) {
    // The audience filter of the search page: a member is an account with a confirmed address.
    const audiences: readonly [Audience, ...Audience[]] =
      call.caller.user.email_verified_at != null ? ['public', 'members'] : ['public'];
    const result = await call.make(Search).query({
      in: [ArticleIndex, FaqIndex],
      term: input.query,
      filters: { audience: audiences },
      excerpts: true,
      perPage: 10,
    });
    if (!result.ok) return err({ kind: 'unavailable', message: 'The search is unavailable. Try again later.' });
    const entries = await call.make(HandbookRepository).entriesFor(result.value.data, audiences);
    return ok({
      entries: entries.map((entry) => ({
        kind: entry.kind,
        id: entry.id,
        title: entry.title,
        excerpt: entry.excerpt.map((segment) => segment.text).join(''),
      })),
    });
  },
});
