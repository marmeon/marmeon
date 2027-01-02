import type { Session } from '@marmeon/session';
import { describe, expect, it } from 'vitest';
import { APP_GUARD_NAMES, guardNames } from '../guard-names.ts';
import { issueChallenge, takeChallenge, type ChallengePurpose } from './challenge.ts';

/** Just what the challenge helpers use of a session. */
function fakeSession(): Session {
  const data = new Map<string, unknown>();

  return {
    started: true,
    put: (key: string, value: unknown) => data.set(key, value),
    claim: async (key: string) => {
      if (!data.has(key)) return { outcome: 'none' };
      const value = data.get(key);

      data.delete(key);

      return { outcome: 'claimed', value };
    },
  } as unknown as Session;
}

/** A started session whose one `claim()` answers with `claim`. */
const claiming = (claim: () => Promise<unknown>): Session => ({ started: true, claim }) as unknown as Session;

describe('challenges', () => {
  const purposes: ChallengePurpose[] = ['register', 'sign-in', 'second-factor', 'step-up', 'confirm'];

  it('serve only their own purpose, also when both name the same account', async () => {
    for (const issued of ['second-factor', 'step-up', 'register', 'confirm'] as const) {
      for (const asked of purposes.filter((purpose) => purpose !== issued)) {
        const session = fakeSession();

        issueChallenge(session, issued, 1000, 7, undefined, APP_GUARD_NAMES);
        expect(await takeChallenge(session, asked, () => 1001, 7, APP_GUARD_NAMES), `${issued} -> ${asked}`).toEqual({
          ok: false,
          error: { kind: 'invalid' },
        });
      }

      const session = fakeSession();
      const { challenge } = issueChallenge(session, issued, 1000, 7, undefined, APP_GUARD_NAMES);

      expect(await takeChallenge(session, issued, () => 1001, 7, APP_GUARD_NAMES)).toMatchObject({
        ok: true,
        value: { challenge },
      });
    }
  });

  it('are kept per guard: a ceremony opened for one guard serves neither the app nor another guard', async () => {
    const session = fakeSession();
    const office = guardNames('office');
    const { challenge } = issueChallenge(session, 'sign-in', 1000, undefined, undefined, office);

    expect(await takeChallenge(session, 'sign-in', () => 1001, undefined, APP_GUARD_NAMES), 'app').toEqual({
      ok: false,
      error: { kind: 'no-challenge' },
    });
    expect(await takeChallenge(session, 'sign-in', () => 1001, undefined, guardNames('shop')), 'other guard').toEqual({
      ok: false,
      error: { kind: 'no-challenge' },
    });
    expect(await takeChallenge(session, 'sign-in', () => 1001, undefined, office)).toMatchObject({
      ok: true,
      value: { challenge },
    });
  });

  it('are gone after one take, and after their five minutes', async () => {
    const session = fakeSession();

    issueChallenge(session, 'step-up', 1000, 7, undefined, APP_GUARD_NAMES);
    expect((await takeChallenge(session, 'step-up', () => 1001, 7, APP_GUARD_NAMES)).ok).toBe(true);
    expect(await takeChallenge(session, 'step-up', () => 1001, 7, APP_GUARD_NAMES)).toEqual({
      ok: false,
      error: { kind: 'no-challenge' },
    });
    issueChallenge(session, 'step-up', 1000, 7, undefined, APP_GUARD_NAMES);
    expect(await takeChallenge(session, 'step-up', () => 1300, 7, APP_GUARD_NAMES)).toEqual({
      ok: false,
      error: { kind: 'expired' },
    });
  });

  it('are expired when the clock gives no number', async () => {
    const session = fakeSession();

    issueChallenge(session, 'step-up', 1000, 7, undefined, APP_GUARD_NAMES);
    expect(await takeChallenge(session, 'step-up', () => Number.NaN, 7, APP_GUARD_NAMES)).toEqual({
      ok: false,
      error: { kind: 'expired' },
    });
  });

  const noChallenge = { ok: false, error: { kind: 'no-challenge' } };
  const take = (session: Session) => takeChallenge(session, 'sign-in', () => 1001, undefined, APP_GUARD_NAMES);

  it('are not there when the session cannot be written', async () => {
    expect(await take(claiming(async () => ({ outcome: 'unwritable' })))).toEqual(noChallenge);
  });

  it('are not there for a stored null', async () => {
    expect(await take(claiming(async () => ({ outcome: 'claimed', value: null })))).toEqual(noChallenge);
  });

  it('pass on what the session store throws', async () => {
    const error = new Error('the store is away');

    await expect(take(claiming(() => Promise.reject(error)))).rejects.toBe(error);
  });
});
