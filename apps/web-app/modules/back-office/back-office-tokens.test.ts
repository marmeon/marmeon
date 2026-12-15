import { crc32 } from 'node:zlib';
import { DeleteEditorAccount, OfficeAccessTokens, OfficeGuard, type OfficeUser } from '@fixtures/back-office';
import { AccessTokenStore } from '@marmeon/auth';
import { Connections, SchemaRequirements } from '@marmeon/database';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from '../auth/warm-up.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

// The API tokens of the back office's guard: its own table, its own hash domain. Eve (the editor) and Ada (the customer) have the same id, so a token that
// resolved its user in the wrong table would hand one the other's account.
const OPTIONS = { abilities: ['office:read'], expiresIn: null } as const;
// Both abilities: a refusal is the other table's, never a missing ability.
const BOTH = { abilities: ['office:read', 'users:read'], expiresIn: null } as const;

let app: TestApp;
let eve: OfficeUser;
let victor: OfficeUser;
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh', seed: true });
  [eve, victor] = (await db().selectFrom('office_users').select(['id', 'name', 'email', 'role']).orderBy('id').execute()) as [
    OfficeUser,
    OfficeUser,
  ];
});
afterEach(() => app.close());

const db = () => app.make(Connections).get<any>();
const bearer = (plainText: string) => app.withHeaders({ authorization: `Bearer ${plainText}` });
const mint = async (user: OfficeUser, options: { abilities: readonly string[]; expiresIn: null } = OPTIONS) =>
  (await app.make(OfficeAccessTokens).create(user.id, 'CLI', options)).plainText;

describe('the API tokens of the back office’s guard', () => {
  it('opens the route for the editor the token was issued to, with the abilities it carries', async () => {
    const response = await bearer(await mint(eve)).get('/office/api/me');

    response.assertOk();
    expect(response.json()).toEqual({
      id: eve.id,
      name: 'Eve Editor',
      token: { id: expect.any(Number), abilities: ['office:read'] },
    });
  });

  it('lets a viewer in too: the policy asks for a role, not for the editor', async () => {
    (await bearer(await mint(victor)).get('/office/api/me')).assertOk();
  });

  it('answers 401 to a request without a token and to a token nobody issued', async () => {
    (await app.get('/office/api/me')).assertUnauthorized().assertHeader('www-authenticate', 'Bearer');
    (await bearer(`${(await mint(eve)).slice(0, -8)}00000000`).get('/office/api/me'))
      .assertUnauthorized()
      .assertHeader('www-authenticate', 'Bearer');
  });

  it('refuses the app’s token of the customer with the same id, and the customer signed in to the app’s api guard', async () => {
    const ada = (await db().selectFrom('users').select(['id', 'name']).orderBy('id').executeTakeFirstOrThrow()) as { id: number };
    expect(ada.id).toBe(eve.id);
    const theirs = (await app.make(AccessTokenStore).create(ada.id, 'CLI', BOTH)).plainText;

    (await bearer(theirs).get('/office/api/me')).assertUnauthorized();
    (await app.actingAs(ada as never, { guard: 'api' }).get('/office/api/me')).assertUnauthorized();
    (await bearer(theirs).get('/api/users')).assertOk();
  });

  it('refuses the editor’s token on the app’s token route, though the id has a customer there', async () => {
    const ours = await mint(eve, BOTH);

    (await bearer(ours).get('/api/users')).assertUnauthorized();
    (
      await app.actingAs(eve, { guard: OfficeGuard, token: { abilities: ['users:read'] } }).get('/api/users')
    ).assertUnauthorized();
  });

  it('answers 403 to a token without `office:read`', async () => {
    (await bearer(await mint(eve, { abilities: ['office:write'], expiresIn: null })).get('/office/api/me')).assertForbidden();
    (
      await app.actingAs(eve, { guard: OfficeGuard, token: { abilities: ['office:write'] } }).get('/office/api/me')
    ).assertForbidden();
  });

  it('answers 403 to a token of an editor whose role the policy refuses', async () => {
    await db().updateTable('office_users').set({ role: 'suspended' }).where('id', '=', victor.id).execute();

    (await bearer(await mint(victor)).get('/office/api/me')).assertForbidden();
  });

  it('opens with actingAs() and the guard’s token as it does with a minted one', async () => {
    const response = await app.actingAs(eve, { guard: OfficeGuard, token: { abilities: ['office:read'] } }).get('/office/api/me');

    response.assertOk();
    expect(response.json()).toMatchObject({ id: eve.id, name: 'Eve Editor', token: { abilities: ['office:read'] } });
  });

  it('is not opened by an editor’s browser session without a token', async () => {
    (await app.actingAs(eve, { guard: OfficeGuard }).get('/office/api/me')).assertUnauthorized();
  });

  it('is no sign-in of the browser: the token opens none of the session routes', async () => {
    (await bearer(await mint(eve)).get('/office')).assertRedirect('/office/login');
  });

  it('leaves no token behind when the editor’s account is deleted', async () => {
    await mint(eve);
    await mint(victor);

    expect((await app.make(DeleteEditorAccount).delete(eve.id)).ok).toBe(true);

    const rows = (await db().selectFrom('office_personal_access_tokens').select('user_id').execute()) as { user_id: number }[];
    expect(rows.map((row) => row.user_id)).toEqual([victor.id]);
  });

  it('is part of readiness: the guard requires its table', () => {
    expect(
      app
        .make(SchemaRequirements)
        .all()
        .map((requirement) => requirement.table),
    ).toContain('office_personal_access_tokens');
  });
});

describe('the back office with the app’s users', () => {
  it('answers 404 on the token route: the guard has no users in this mode', async () => {
    await app.close();
    app = await createTestApp(application, { database: 'refresh', seed: true, env: { BACK_OFFICE_USERS: 'app' } });

    // Well-formed (prefix, 40 characters, checksum) and never issued: the 404 comes before any lookup, and no row is written.
    const body = `marmeon_${'a'.repeat(40)}`;
    const neverIssued = `${body}${crc32(body).toString(16).padStart(8, '0')}`;

    (await bearer(neverIssued).get('/office/api/me')).assertNotFound();
    expect(await db().selectFrom('office_personal_access_tokens').select('id').execute()).toEqual([]);
  });
});
