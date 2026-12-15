import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Connections } from '@marmeon/database';
import { migratedConnections } from './__fixtures__/databases.ts';
import { DatabaseAccessTokens } from './tokens.ts';
import { tokenOfGuard } from './internal.ts';

const config = { tokenPrefix: 'marmeon_' } as never;
const options = { abilities: ['*'], expiresIn: null } as const;

describe('tokenOfGuard', () => {
  let connections: Connections;
  let close: () => Promise<void>;
  let app: DatabaseAccessTokens;
  let office: DatabaseAccessTokens;

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections('sqlite', undefined, undefined, true));
    app = new DatabaseAccessTokens(connections, config, { now: () => Date.now() });
    office = new DatabaseAccessTokens(
      connections,
      config,
      { now: () => Date.now() },
      {
        table: 'office_personal_access_tokens',
        guard: 'office',
      },
    );
  }, 120_000);
  afterAll(() => close(), 60_000);

  it("knows a token of a package guard's store only for that guard", async () => {
    const { token } = await office.create(1, 'office', options);

    expect(tokenOfGuard(token, 'office')).toBe(true);
    expect(tokenOfGuard(token, 'desk')).toBe(false);
    expect(tokenOfGuard(token, undefined)).toBe(false);
  });

  it("knows a token of the app's store only as the app's", async () => {
    const { token } = await app.create(1, 'app', options);

    expect(tokenOfGuard(token, undefined)).toBe(true);
    expect(tokenOfGuard(token, 'office')).toBe(false);
  });

  it('judges by the brand, not by the guard key: a plain object is no token of a guard', () => {
    expect(tokenOfGuard({ guard: 'office', abilities: [] }, 'office')).toBe(false);
    expect(tokenOfGuard({ guard: 'office', abilities: [] }, undefined)).toBe(true);
    expect(tokenOfGuard(null, 'office')).toBe(false);
    expect(tokenOfGuard('x', 'office')).toBe(false);
    expect(tokenOfGuard(null, undefined)).toBe(false);
    expect(tokenOfGuard('x', undefined)).toBe(false);
  });
});
