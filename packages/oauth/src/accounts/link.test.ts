import type { AuthUserId } from '@marmeon/auth';
import { withCode } from '@marmeon/core/internal';
import type { Connections } from '@marmeon/database';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SocialUser } from '../definition.ts';
import { markVerified } from '../verified.ts';
import { drivers, migratedConnections } from '../__fixtures__/databases.ts';
import { marked, UnboundFactors, world, type World, type WorldOptions } from '../test-helpers/social-accounts.ts';
import { SocialAccountLinked, SocialAccountUnlinked } from './events.ts';
import { removeLinkById } from './store.ts';

// Also runs on MySQL: the variable MARMEON_TEST_MYSQL_URL of `pnpm test:mysql`; this mention selects the file for it.

// The take-out of a link is a function of the module, not a method: wrapped so that a test can make it fail once.
vi.mock('./store.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./store.ts')>();

  return { ...actual, removeLinkById: vi.fn(actual.removeLinkById) };
});

describe.each(drivers)('SocialAccounts link and unlink on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let w: World;
  const fresh = (options: WorldOptions = {}) => {
    w = world(connections, options);

    return w;
  };
  const providersOf = async (id: number) =>
    (await w.store.forUser(id as AuthUserId)).map((record) => `${record.provider}:${record.providerId}`);
  const link = (id: string, provider = 'github', flowUserId = '1') => marked('link', { id, provider }, flowUserId);

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections(driver));
  });
  afterAll(() => close());
  beforeEach(async () => {
    await connections.get<any>().deleteFrom('social_accounts').execute();
    await connections.get<any>().deleteFrom('users').execute();
    fresh();
  });

  it('links for a fresh confirmation only, checked here and not only in the middleware', async () => {
    w.signInAs(await w.add({ id: 1 }));
    w.state.confirmed = false;
    expect(await w.accounts.link(link('gh-1'))).toEqual({ ok: false, error: { kind: 'confirmation-required' } });
    expect(await providersOf(1)).toEqual([]);
    expect(w.state.events).toEqual([]);
    w.state.confirmed = true;
    const linked = await w.accounts.link(link('gh-1'));

    expect(linked).toMatchObject({ ok: true, value: { provider: 'github', email: 'ada@example.com', nickname: 'ada' } });
    expect(await providersOf(1)).toEqual(['github:gh-1']);
  });

  it('answers signed-out for nobody', async () => {
    await w.add({ id: 1 });
    expect(await w.accounts.link(link('gh-1'))).toEqual({ ok: false, error: { kind: 'signed-out' } });
    expect(await w.accounts.unlink('github')).toEqual({ ok: false, error: { kind: 'signed-out' } });
    expect(await w.accounts.list()).toEqual([]);
  });

  it('refuses a link result from a flow of another user', async () => {
    w.signInAs(await w.add({ id: 1 }));
    await w.add({ id: 2 });
    await expect(w.accounts.link(link('gh-1', 'github', '2'))).rejects.toThrow(TypeError);
    await expect(w.accounts.link(marked('link', { id: 'gh-1' }, undefined))).rejects.toThrow(TypeError);
    expect(await providersOf(1)).toEqual([]);
    expect(await providersOf(2)).toEqual([]);
  });

  it('never moves a provider account that belongs to another user', async () => {
    w.signInAs(await w.add({ id: 1 }));
    await w.add({ id: 2 });
    await w.store.create(2 as AuthUserId, marked('link', { id: 'gh-1' }, '2'));
    expect(await w.accounts.link(link('gh-1'))).toEqual({ ok: false, error: { kind: 'taken' } });
    expect(await providersOf(2)).toEqual(['github:gh-1']);
    expect(await providersOf(1)).toEqual([]);
    expect(w.state.events).toEqual([]);
  });

  it('links the same account of the same user again without a new link or event, and refreshes what the provider reports', async () => {
    w.signInAs(await w.add({ id: 1 }));
    w.clock.freeze(new Date('2030-01-01T00:00:00Z'));
    expect((await w.accounts.link(link('gh-1'))).ok).toBe(true);
    w.clock.freeze(new Date('2030-01-02T00:00:00Z'));
    const again = await w.accounts.link(marked('link', { id: 'gh-1', email: 'new@example.com', nickname: 'ada-new' }, '1'));

    expect(again).toMatchObject({ ok: true, value: { email: 'new@example.com', nickname: 'ada-new' } });
    expect(await providersOf(1)).toEqual(['github:gh-1']);
    expect(w.state.events).toHaveLength(1);
    expect((await w.store.find('github', 'gh-1'))?.lastUsedAt?.toISOString()).toBe('2030-01-02T00:00:00.000Z');
  });

  it('refuses a user whose address is not confirmed: a reset would strip the link, and a squatter could add one', async () => {
    w.signInAs(await w.add({ id: 1, emailVerified: false }));
    expect(await w.accounts.link(link('gh-1'))).toEqual({ ok: false, error: { kind: 'email-unconfirmed' } });
    expect(await providersOf(1)).toEqual([]);
    expect(w.state.events).toEqual([]);
  });

  it('counts an address as confirmed only when emailConfirmed answers exactly true', async () => {
    w.signInAs(await w.add({ id: 1 }));
    for (const answer of [new Date(), 1, 'yes']) {
      w.state.confirmedAnswer = answer;
      expect(await w.accounts.link(link('gh-1'))).toEqual({ ok: false, error: { kind: 'email-unconfirmed' } });
    }

    expect(await providersOf(1)).toEqual([]);
  });

  it('refuses a provider account that cannot be stored as invalid-account', async () => {
    w.signInAs(await w.add({ id: 1 }));
    expect(await w.accounts.link(link('a'.repeat(256)))).toEqual({ ok: false, error: { kind: 'invalid-account' } });
    expect(await w.accounts.link(link('gh-\ud800'))).toEqual({ ok: false, error: { kind: 'invalid-account' } });
    expect(await w.accounts.link(marked('link', { id: 'gh-1', email: 'a@example.com\r\nBcc: x' }, '1'))).toEqual({
      ok: false,
      error: { kind: 'invalid-account' },
    });
    expect(await providersOf(1)).toEqual([]);
  });

  it('reads the profile once: an accessor cannot link another provider id than the one the checks saw', async () => {
    w.signInAs(await w.add({ id: 1 }));
    let reads = 0;
    const accessors = {
      provider: 'github',
      email: 'ada@example.com',
      emailVerified: true,
      name: null,
      nickname: null,
      avatar: null,
      raw: {},
      tokens: { accessToken: 'x', scopes: [] as string[] },
      get id() {
        return reads++ === 0 ? 'gh-1' : 'gh-other';
      },
    } as SocialUser;

    markVerified(accessors, { intent: 'link', flowUserId: '1' });
    expect((await w.accounts.link(accessors)).ok).toBe(true);
    expect(await providersOf(1)).toEqual(['github:gh-1']);
  });

  it('refuses to link an account that was unlinked after it was found', async () => {
    w.signInAs(await w.add({ id: 1 }));
    await w.accounts.link(link('gh-1'));
    vi.spyOn(w.store, 'touch').mockResolvedValue(false);
    expect(await w.accounts.link(link('gh-1'))).toEqual({ ok: false, error: { kind: 'taken' } });
  });

  it('refuses a second account of a provider', async () => {
    w.signInAs(await w.add({ id: 1 }));
    await w.accounts.link(link('gh-1'));
    expect(await w.accounts.link(link('gh-2'))).toEqual({ ok: false, error: { kind: 'provider-linked' } });
    expect(await providersOf(1)).toEqual(['github:gh-1']);
  });

  it('lists the accounts of the signed-in user with the label of an active provider', async () => {
    fresh({ active: ['github'] });
    w.signInAs(await w.add({ id: 1 }));
    await w.accounts.link(link('gh-1'));
    await w.accounts.link(link('gl-1', 'gitlab'));
    const list = await w.accounts.list();

    expect(list.map((entry) => [entry.provider, entry.label])).toEqual([
      ['github', 'GITHUB'],
      ['gitlab', 'gitlab'],
    ]);
  });

  it('unlinks while a password remains', async () => {
    w.signInAs(await w.add({ id: 1, passwordHash: 'hash' }));
    await w.accounts.link(link('gh-1'));
    expect(await w.accounts.unlink('github')).toEqual({ ok: true, value: undefined });
    expect(await providersOf(1)).toEqual([]);
  });

  it('unlinks while a passkey remains', async () => {
    w.signInAs(await w.add({ id: 1, passwordHash: null }));
    w.factors.factorsOf.set(1, ['passkey']);
    await w.accounts.link(link('gh-1'));
    expect((await w.accounts.unlink('github')).ok).toBe(true);
    expect(await providersOf(1)).toEqual([]);
  });

  it('refuses to unlink the last way in', async () => {
    w.signInAs(await w.add({ id: 1, passwordHash: null }));
    w.factors.factorsOf.set(1, ['totp']);
    await w.accounts.link(link('gh-1'));
    expect(await w.accounts.unlink('github')).toEqual({ ok: false, error: { kind: 'last-method' } });
    expect(await providersOf(1)).toEqual(['github:gh-1']);
    expect(w.state.events.filter((event) => event instanceof SocialAccountUnlinked)).toEqual([]);
  });

  it('does not count a passkey when TwoFactorState is not bound', async () => {
    fresh({ factors: new UnboundFactors() });
    w.signInAs(await w.add({ id: 1, passwordHash: null }));
    await w.accounts.link(link('gh-1'));
    expect(await w.accounts.unlink('github')).toEqual({ ok: false, error: { kind: 'last-method' } });
    expect(await providersOf(1)).toEqual(['github:gh-1']);
  });

  it('counts a remaining account at an active provider as a way in, and one at a provider that is not active as none', async () => {
    fresh({ active: ['gitlab'] });
    w.signInAs(await w.add({ id: 1, passwordHash: null }));
    await w.accounts.link(link('gh-1'));
    await w.accounts.link(link('gl-1', 'gitlab'));
    expect((await w.accounts.unlink('github')).ok).toBe(true);
    expect(await w.accounts.unlink('gitlab')).toEqual({ ok: false, error: { kind: 'last-method' } });

    fresh({ active: [] });
    w.signInAs(await w.add({ id: 2, passwordHash: null }));
    await w.accounts.link(link('gh-2', 'github', '2'));
    await w.accounts.link(link('gl-2', 'gitlab', '2'));
    expect(await w.accounts.unlink('github')).toEqual({ ok: false, error: { kind: 'last-method' } });
  });

  it('answers not-found for a provider the user has no account at, and needs a fresh confirmation to unlink', async () => {
    w.signInAs(await w.add({ id: 1 }));
    await w.accounts.link(link('gh-1'));
    expect(await w.accounts.unlink('gitlab')).toEqual({ ok: false, error: { kind: 'not-found' } });
    w.state.confirmed = false;
    expect(await w.accounts.unlink('github')).toEqual({ ok: false, error: { kind: 'confirmation-required' } });
    expect(await providersOf(1)).toEqual(['github:gh-1']);
  });

  it('dispatches SocialAccountLinked and SocialAccountUnlinked after the change only', async () => {
    const ada = await w.add({ id: 1 });

    w.signInAs(ada);
    await w.accounts.link(link('gh-1'));
    expect(w.state.events).toHaveLength(1);
    expect(w.state.events[0]).toBeInstanceOf(SocialAccountLinked);
    expect(w.state.events[0]).toMatchObject({ user: ada, provider: 'github', email: 'ada@example.com', nickname: 'ada' });
    // The account was stored when the event went out.
    expect(w.state.heldAtEvent).toEqual([true]);

    await w.accounts.unlink('github');
    expect(w.state.events[1]).toBeInstanceOf(SocialAccountUnlinked);
    expect(w.state.events[1]).toMatchObject({ user: ada, provider: 'github' });
    // And gone when the unlink event went out.
    expect(w.state.heldAtEvent[1]).toBe(false);
    // A refusal dispatches nothing.
    await w.accounts.unlink('github');
    expect(w.state.events).toHaveLength(2);
  });

  describe('under the claim of the account', () => {
    it('links and dispatches exactly one event when the claim holds', async () => {
      w.signInAs(await w.add({ id: 1 }));
      expect((await w.accounts.link(link('gh-1'))).ok).toBe(true);
      expect(await providersOf(1)).toEqual(['github:gh-1']);
      expect(w.state.events).toHaveLength(1);
    });

    it('links nothing for a session that ended after the checks and before the insert, and signs it out', async () => {
      w.signInAs(await w.add({ id: 1 }));
      w.state.beforeClaim = async () => {
        w.state.claim = false;
      };

      w.state.stillClaimed = [false];
      expect(await w.accounts.link(link('gh-1'))).toEqual({ ok: false, error: { kind: 'signed-out' } });
      expect(await providersOf(1)).toEqual([]);
      expect(w.state.events).toEqual([]);
      expect(w.state.signedIn).toBeUndefined();
    });

    it('throws when the claim failed but the session still fits the account', async () => {
      w.signInAs(await w.add({ id: 1 }));
      w.state.claim = false;
      await expect(w.accounts.link(link('gh-1'))).rejects.toThrow(/updateSessionKey/);
      expect(await providersOf(1)).toEqual([]);
      expect(w.state.events).toEqual([]);
    });

    it('leaves no link when a password reset of an unconfirmed address commits during the link: the seeded link is gone, none is added', async () => {
      w.signInAs(await w.add({ id: 1 }));
      await w.store.create(1 as AuthUserId, link('gl-1', 'gitlab'));
      // The reset strips the links of the unconfirmed address in its own transaction, after the first check; the claim holds (the key is not what changed here).
      w.state.afterFirstCheck = async () => {
        w.users.set(1, { ...w.users.get(1)!, emailVerified: false });
        await w.store.removeAll(1 as AuthUserId);
      };

      expect(await w.accounts.link(link('gh-1'))).toEqual({ ok: false, error: { kind: 'email-unconfirmed' } });
      expect(await providersOf(1)).toEqual([]);
      expect(w.state.events).toEqual([]);
    });

    it('answers signed-out when the user is gone under the claim, and signs the session out', async () => {
      w.signInAs(await w.add({ id: 1 }));
      w.state.beforeClaim = async () => {
        w.users.delete(1);
      };

      w.state.stillClaimed = [false];
      expect(await w.accounts.link(link('gh-1'))).toEqual({ ok: false, error: { kind: 'signed-out' } });
      expect(w.state.signedIn).toBeUndefined();
      expect(await providersOf(1)).toEqual([]);
      expect(w.state.events).toEqual([]);
    });

    it('refuses to run inside a database transaction and writes nothing', async () => {
      w.signInAs(await w.add({ id: 1 }));
      // Caught inside, so that the transaction commits: a rollback would hide anything written before the refusal.
      const error = await connections.transaction(() => w.accounts.link(link('gh-1')).catch((thrown: unknown) => thrown));

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(
        /^SocialAccounts\.link\(\) must run outside a database transaction: its check that the session still stands .*docs\/authentication\.md#inside-a-transaction-of-your-own\.$/,
      );
      expect(await providersOf(1)).toEqual([]);
      expect(w.state.events).toEqual([]);
    });

    it('answers email-unconfirmed for an address that became unconfirmed between the first check and the claim', async () => {
      const ada = await w.add({ id: 1 });

      w.signInAs(ada);
      w.state.beforeClaim = async () => {
        w.users.set(1, { ...ada, emailVerified: false });
      };

      expect(await w.accounts.link(link('gh-1'))).toEqual({ ok: false, error: { kind: 'email-unconfirmed' } });
      expect(await providersOf(1)).toEqual([]);
      expect(w.state.events).toEqual([]);
    });

    // MySQL and Postgres: SQLite has one writer, and nothing can commit while the link's transaction holds it.
    // Models a `UserProvider` whose claim reads the account before it locks (the real one locks with an UPDATE first): that read fixes the snapshot of a
    // repeatable-read transaction, and an address unconfirmed after it and before the lock has to be seen by the reads under the claim.
    it.runIf(driver !== 'sqlite')(
      'sees an address that became unconfirmed after a read of the claim that came before its lock',
      async () => {
        w.signInAs(await w.add({ id: 1 }));
        w.state.confirmedInDatabase = true;
        w.state.beforeClaim = async () => {
          await connections.get<any>().selectFrom('users').select('email_verified').where('id', '=', 1).execute();
          // Committed on a connection of its own: the infrastructure connection never joins the transaction of the link.
          await connections
            .infrastructure<any>()
            .updateTable('users')
            .set({ email_verified: false })
            .where('id', '=', 1)
            .execute();
        };

        expect(await w.accounts.link(link('gh-1'))).toEqual({ ok: false, error: { kind: 'email-unconfirmed' } });
        expect(await providersOf(1)).toEqual([]);
        expect(w.state.events).toEqual([]);
      },
    );

    it('takes the written link out again when the session ended right after the commit, with no event', async () => {
      w.signInAs(await w.add({ id: 1 }));
      w.state.stillClaimed = [false];
      expect(await w.accounts.link(link('gh-1'))).toEqual({ ok: false, error: { kind: 'signed-out' } });
      expect(await providersOf(1)).toEqual([]);
      expect(w.state.events).toEqual([]);
      expect(w.state.signedIn).toBeUndefined();
    });

    it('takes the link out for the user as the row stores it when auth.id() has another form: signed-out, no row left, no event', async () => {
      const ada = await w.add({ id: 1 });

      w.signInAs({ ...ada, id: '01' as unknown as number });
      w.state.stillClaimed = [false];
      expect(await w.accounts.link(link('gh-1', 'github', '01'))).toEqual({ ok: false, error: { kind: 'signed-out' } });
      expect(await providersOf(1)).toEqual([]);
      expect(w.state.events).toEqual([]);
      // The stored form (the number the row holds), not the one of `auth.id()`.
      const lastCall = vi.mocked(removeLinkById).mock.calls.at(-1)!;

      expect(lastCall[1]).toBe(1);
      expect(lastCall[3]).toBe('github');
    });

    it('throws and logs, and dispatches no event, when the link just written was already gone at the take-out', async () => {
      w.signInAs(await w.add({ id: 1 }));
      w.state.stillClaimed = [false];
      vi.mocked(removeLinkById).mockResolvedValueOnce(false);
      await expect(w.accounts.link(link('gh-1'))).rejects.toThrow(/already gone/);
      expect(w.state.logs.some((entry) => entry.level === 'error' && /already gone/.test(entry.message))).toBe(true);
      expect(w.state.events).toEqual([]);
    });

    it('keeps a link that was there before when the session ended after a repeated link', async () => {
      w.signInAs(await w.add({ id: 1 }));
      await w.accounts.link(link('gh-1'));
      w.state.stillClaimed = [false];
      expect(await w.accounts.link(link('gh-1'))).toEqual({ ok: false, error: { kind: 'signed-out' } });
      expect(await providersOf(1)).toEqual(['github:gh-1']);
      expect(w.state.events).toHaveLength(1);
    });

    it('logs and rethrows when taking the link out again fails', async () => {
      w.signInAs(await w.add({ id: 1 }));
      w.state.stillClaimed = [false];
      const failure = new Error('database gone');

      vi.mocked(removeLinkById).mockRejectedValueOnce(failure);
      await expect(w.accounts.link(link('gh-1'))).rejects.toBe(failure);
      expect(w.state.logs.filter((entry) => entry.level === 'error')).toHaveLength(1);
      expect(w.state.events).toEqual([]);
    });

    it('throws the error of the failed take-out, not the one of the logger, when the logger throws on its line', async () => {
      w.signInAs(await w.add({ id: 1 }));
      w.state.stillClaimed = [false];
      const failure = new Error('database gone');
      let calls = 0;

      w.state.afterLog = () => {
        calls++;
        throw new Error('sink is down');
      };

      vi.mocked(removeLinkById).mockRejectedValueOnce(failure);
      await expect(w.accounts.link(link('gh-1'))).rejects.toBe(failure);
      expect(calls).toBe(1);
      expect(w.state.events).toEqual([]);
    });

    it('throws the already-gone error, not the one of the logger, when the logger throws on its line', async () => {
      w.signInAs(await w.add({ id: 1 }));
      w.state.stillClaimed = [false];
      let calls = 0;

      w.state.afterLog = () => {
        calls++;
        throw new Error('sink is down');
      };

      vi.mocked(removeLinkById).mockResolvedValueOnce(false);
      await expect(w.accounts.link(link('gh-1'))).rejects.toThrow(/already gone/);
      expect(calls).toBe(1);
      expect(w.state.events).toEqual([]);
    });

    it('throws the error of the failed take-out and leaves no unhandled rejection when the logger rejects on its line', async () => {
      w.signInAs(await w.add({ id: 1 }));
      w.state.stillClaimed = [false];
      const failure = new Error('database gone');
      let calls = 0;
      const unhandled: unknown[] = [];
      const listener = (reason: unknown) => void unhandled.push(reason);

      w.state.afterLog = () => {
        calls++;

        return Promise.reject(new Error('sink rejected'));
      };

      vi.mocked(removeLinkById).mockRejectedValueOnce(failure);
      process.on('unhandledRejection', listener);
      try {
        await expect(w.accounts.link(link('gh-1'))).rejects.toBe(failure);
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      } finally {
        process.off('unhandledRejection', listener);
      }

      expect(calls).toBe(1);
      expect(unhandled).toEqual([]);
    });

    it('throws the already-gone error and leaves no unhandled rejection when the logger rejects on its line', async () => {
      w.signInAs(await w.add({ id: 1 }));
      w.state.stillClaimed = [false];
      let calls = 0;
      const unhandled: unknown[] = [];
      const listener = (reason: unknown) => void unhandled.push(reason);

      w.state.afterLog = () => {
        calls++;

        return Promise.reject(new Error('sink rejected'));
      };

      vi.mocked(removeLinkById).mockResolvedValueOnce(false);
      process.on('unhandledRejection', listener);
      try {
        await expect(w.accounts.link(link('gh-1'))).rejects.toThrow(/already gone/);
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      } finally {
        process.off('unhandledRejection', listener);
      }

      expect(calls).toBe(1);
      expect(unhandled).toEqual([]);
    });

    it('takes the written link out when the check after the commit throws, and rethrows that error', async () => {
      w.signInAs(await w.add({ id: 1 }));
      const failure = new Error('read failed');

      w.state.stillClaimed = [failure];
      await expect(w.accounts.link(link('gh-1'))).rejects.toBe(failure);
      expect(await providersOf(1)).toEqual([]);
      expect(w.state.events).toEqual([]);
      expect(w.state.logs.filter((entry) => entry.level === 'error')).toEqual([]);
    });

    it('keeps a link that was there before when the check after the commit throws on a repeated link', async () => {
      w.signInAs(await w.add({ id: 1 }));
      await w.accounts.link(link('gh-1'));
      const failure = new Error('read failed');

      w.state.stillClaimed = [failure];
      await expect(w.accounts.link(link('gh-1'))).rejects.toBe(failure);
      expect(await providersOf(1)).toEqual(['github:gh-1']);
    });

    const expectBoth = (
      error: unknown,
      takeOutError: unknown,
      checkError: unknown,
      takeOutReason: string,
      checkReason = 'read failed',
    ) => {
      expect(error).toBeInstanceOf(AggregateError);
      const both = error as AggregateError;

      expect(both.errors).toHaveLength(2);
      expect(both.errors[0]).toBe(takeOutError);
      expect(both.errors[1]).toBe(checkError);
      expect(both.cause).toBe(checkError);
      expect(both.message).toBe(
        `The check of the session after a provider account ("github") was linked failed, and taking the link out again failed too: the link may be on without its owner having added it.\nTaking it out: ${takeOutReason}\nThe check: ${checkReason}`,
      );
    };

    it('logs the failed take-out and throws both errors, when the check and the take-out throw', async () => {
      w.signInAs(await w.add({ id: 1 }));
      const failure = new Error('read failed');
      const takeOutFailure = new Error('database gone');

      w.state.stillClaimed = [failure];
      vi.mocked(removeLinkById).mockRejectedValueOnce(takeOutFailure);
      const thrown = await w.accounts.link(link('gh-1')).catch((error: unknown) => error);

      expectBoth(thrown, takeOutFailure, failure, 'database gone');
      expect(w.state.logs.filter((entry) => entry.level === 'error')).toHaveLength(1);
      expect(w.state.events).toEqual([]);
    });

    it('throws both errors when the take-out rejects with a value that is not an Error', async () => {
      w.signInAs(await w.add({ id: 1 }));
      const failure = new Error('read failed');
      // No prototype: turning it into a string throws.
      const takeOutFailure: unknown = Object.create(null);

      w.state.stillClaimed = [failure];
      vi.mocked(removeLinkById).mockRejectedValueOnce(takeOutFailure);
      const thrown = await w.accounts.link(link('gh-1')).catch((error: unknown) => error);

      expectBoth(thrown, takeOutFailure, failure, 'a value that is not an Error');
    });

    it('quotes the check error with its code, and the name of a take-out error that has no message', async () => {
      w.signInAs(await w.add({ id: 1 }));
      const failure = new Error(withCode('A5', 'read failed'));
      const takeOutFailure = new AggregateError([], '');

      w.state.stillClaimed = [failure];
      vi.mocked(removeLinkById).mockRejectedValueOnce(takeOutFailure);
      const thrown = await w.accounts.link(link('gh-1')).catch((error: unknown) => error);

      expectBoth(thrown, takeOutFailure, failure, 'AggregateError', '[marmeon:A5] read failed');
    });

    it("throws both errors when the check's error has a message that cannot be printed", async () => {
      w.signInAs(await w.add({ id: 1 }));
      // As a user API's error body assigned to an error: the message is no string.
      const failure = Object.assign(new Error(), { message: Object.create(null) as unknown });
      const takeOutFailure = new Error('database gone');

      w.state.stillClaimed = [failure as Error];
      vi.mocked(removeLinkById).mockRejectedValueOnce(takeOutFailure);
      const thrown = await w.accounts.link(link('gh-1')).catch((error: unknown) => error);

      expectBoth(thrown, takeOutFailure, failure, 'database gone', 'an error that cannot be printed');
    });

    it.each([
      [
        'throws',
        () => {
          throw new Error('sink is down');
        },
      ],
      ['rejects', () => Promise.reject(new Error('sink rejected'))],
    ])('throws both errors and keeps the trace of the link that stays on, when the logger %s', async (_how, sink) => {
      w.signInAs(await w.add({ id: 1 }));
      const failure = new Error('read failed');
      const takeOutFailure = new Error('database gone');
      let calls = 0;
      const unhandled: unknown[] = [];
      const listener = (reason: unknown) => void unhandled.push(reason);
      let thrown: unknown;

      w.state.stillClaimed = [failure];
      w.state.afterLog = () => {
        calls++;

        return sink();
      };

      vi.mocked(removeLinkById).mockRejectedValueOnce(takeOutFailure);
      process.on('unhandledRejection', listener);
      try {
        thrown = await w.accounts.link(link('gh-1')).catch((error: unknown) => error);
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      } finally {
        process.off('unhandledRejection', listener);
      }

      expectBoth(thrown, takeOutFailure, failure, 'database gone');
      expect(calls).toBe(1);
      expect(await providersOf(1)).toEqual(['github:gh-1']);
      expect(w.state.events).toEqual([]);
      expect(unhandled).toEqual([]);
    });

    it('throws both errors when the link was already gone at the take-out after the check threw, and the logger fails', async () => {
      w.signInAs(await w.add({ id: 1 }));
      const failure = new Error('read failed');
      let calls = 0;

      w.state.stillClaimed = [failure];
      w.state.afterLog = () => {
        calls++;
        throw new Error('sink is down');
      };

      vi.mocked(removeLinkById).mockResolvedValueOnce(false);
      const thrown = await w.accounts.link(link('gh-1')).catch((error: unknown) => error);
      const gone = (thrown as AggregateError).errors?.[0] as Error;

      expect(gone?.message).toMatch(/already gone/);
      expectBoth(thrown, gone, failure, gone.message);
      expect(calls).toBe(1);
      expect(w.state.events).toEqual([]);
    });
  });
});
