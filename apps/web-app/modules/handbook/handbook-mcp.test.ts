import { OfficeGuard, type OfficeUser } from '@fixtures/back-office';
import { Connections } from '@marmeon/database';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory, type User } from '../auth/index.ts';
import { HandbookRepository, type ArticleValues, type FaqValues } from './HandbookRepository.ts';

const PATH = '/api/handbook/mcp';
const READ = { guard: 'api', abilities: ['handbook:read'] } as const;

let app: TestApp;
let member: User;
// Every test boots the app on a refreshed database — seconds on a busy machine, so its hook gets 30 s.
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh', seed: true });
  member = await app.factory(UserFactory).create();
}, 30_000);
afterEach(() => app.close());

const article = (values: Partial<ArticleValues> = {}): ArticleValues => ({
  locale: 'en',
  title: 'Zebrafinch care',
  summary: 'Feeding a zebrafinch.',
  body: 'Zebrafinch seed mix, twice a day.',
  audience: 'public',
  published_at: new Date().toISOString(),
  ...values,
});

const faq = (): FaqValues => ({
  locale: 'en',
  question: 'Which zebrafinch needs seed?',
  answer: 'Yes, a seed mix.',
  audience: 'public',
  published_at: new Date().toISOString(),
});

/** The JSON an error result carries as its one text block. */
const failure = (response: { rpc: { result?: { content?: unknown } } }) =>
  JSON.parse((response.rpc.result!.content as { text: string }[])[0]!.text) as unknown;

const search = (query: string) => app.actingAs(member, READ).mcp(PATH).callTool('search_handbook', { query });

describe('the handbook endpoint of the app’s tokens', { timeout: 30_000 }, () => {
  it('finds a published article and not an unpublished one', async () => {
    await app.make(HandbookRepository).saveArticle(article());
    await app.make(HandbookRepository).saveArticle(article({ title: 'Zebrafinch draft', published_at: null }));
    await app.make(HandbookRepository).saveFaq(faq());

    const found = await search('zebrafinch').assertOk();

    expect(found.rpc.result?.isError).toBeUndefined();
    const entries = (found.rpc.result!.structuredContent as { entries: { title: string; kind: string }[] }).entries;
    expect(entries.map((entry) => [entry.kind, entry.title]).sort()).toEqual([
      ['article', 'Zebrafinch care'],
      ['faq', 'Which zebrafinch needs seed?'],
    ]);
  });

  it('shows the members’ articles to a confirmed address only', async () => {
    await app.make(HandbookRepository).saveArticle(article({ title: 'Zebrafinch members', audience: 'members' }));
    const unconfirmed = await app.factory(UserFactory).state('unverified').create();

    const asGuest = await app
      .actingAs(unconfirmed, READ)
      .mcp(PATH)
      .callTool('search_handbook', { query: 'zebrafinch' })
      .assertOk();
    expect((asGuest.rpc.result!.structuredContent as { entries: unknown[] }).entries).toEqual([]);
    const asMember = await search('zebrafinch').assertOk();
    expect((asMember.rpc.result!.structuredContent as { entries: unknown[] }).entries).toHaveLength(1);
  });

  it('refuses an argument that is too long, and a missing one, as invalid input at `query`', async () => {
    const missing = await app.actingAs(member, READ).mcp(PATH).callTool('search_handbook', {}).assertOk();
    for (const refused of [await search('x'.repeat(201)).assertOk(), missing]) {
      expect(refused.rpc.result!.isError).toBe(true);
      const body = failure(refused) as { error: string; issues: { path: unknown[] }[] };
      expect(body.error).toBe('invalid-input');
      expect(body.issues.map((issue) => issue.path)).toEqual([['query']]);
    }
  });

  it('answers `unavailable` as a failure when the search service is down', async () => {
    await app.close();
    app = await createTestApp(application, { database: 'refresh', seed: true, search: 'fake' });
    member = await app.factory(UserFactory).create();
    app.search.failNext('unavailable');

    const down = await search('zebrafinch').assertOk();

    expect(down.rpc.result!.isError).toBe(true);
    expect(failure(down)).toMatchObject({ error: 'unavailable' });
  });

  it('shows no tool to a token without the ability, and refuses the call like an unknown tool', async () => {
    const client = app.actingAs(member, { guard: 'api', abilities: ['users:read'] }).mcp(PATH);

    const tools = await client.listTools().assertOk();
    expect(tools.rpc.result?.tools).toEqual([]);

    const refused = await client.callTool('search_handbook', { query: 'zebrafinch' }).assertOk();
    const unknown = await client.callTool('no_such_tool', { query: 'zebrafinch' }).assertOk();
    expect(refused.rpc.error?.code).toBe(-32602);
    expect(refused.rpc.error?.message).toBe('Unknown tool: "search_handbook".');
    expect(unknown.rpc.error?.message).toBe('Unknown tool: "no_such_tool".');
  });

  it('lists the tool for a token with the ability, with the schema written from the rule that checks its arguments', async () => {
    const tools = await app.actingAs(member, READ).mcp(PATH).listTools().assertOk();
    const listed = tools.rpc.result!.tools as { name: string; inputSchema: unknown }[];
    expect(listed.map((tool) => tool.name)).toEqual(['search_handbook']);
    expect(listed[0]!.inputSchema).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { query: { type: 'string', minLength: 1, maxLength: 200 } },
      required: ['query'],
      additionalProperties: false,
    });
  });

  it('answers 401 to a request without a token and to a token of the back office’s guard', async () => {
    await app.mcp(PATH).listTools().assertUnauthorized().assertHeader('www-authenticate', 'Bearer');

    const eve = (await app
      .make(Connections)
      .get<any>()
      .selectFrom('office_users')
      .select(['id', 'name', 'email', 'role'])
      .orderBy('id')
      .executeTakeFirstOrThrow()) as OfficeUser;
    await app
      .actingAs(eve, { guard: OfficeGuard, token: { abilities: ['handbook:read'] } })
      .mcp(PATH)
      .listTools()
      .assertUnauthorized();
  });
});
