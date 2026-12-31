import type { Session } from '@marmeon/session';
import { describe, expect, it } from 'vitest';
import { APP_GUARD_NAMES, guardNames } from './guard-names.ts';
import {
  changeSignIn,
  guardsThatActed,
  SIGN_IN_FIELDS,
  type AuthSessionKeys,
  type SignInChange,
  type SignInValues,
} from './session-keys.ts';

const office = guardNames('office');
const FIELDS = Object.keys(SIGN_IN_FIELDS) as (keyof AuthSessionKeys)[];

/** A session stand-in with both guards' fields taken, each by a value that names it. */
function filled() {
  const data = new Map<string, unknown>();

  for (const names of [APP_GUARD_NAMES, office]) {
    for (const field of FIELDS) data.set(names.session[field], `old:${names.name}:${field}`);
  }

  const session = {
    get: (key: string) => data.get(key),
    put: (key: string, value: unknown) => void data.set(key, value),
    forget: (...keys: string[]) => keys.forEach((key) => data.delete(key)),
  } as unknown as Session;

  return { data, session };
}

/** The fields of a guard the stand-in holds, by name. */
const stateOf = (data: Map<string, unknown>, names = office) =>
  Object.fromEntries(FIELDS.filter((field) => data.has(names.session[field])).map((f) => [f, data.get(names.session[f])]));

const pending = {
  id: 1,
  fingerprint: 'fingerprint',
  remember: false,
  via: 'attempt',
  typedAt: 1,
  until: 301,
  failures: 0,
  factors: ['totp'],
} as const;

const VALUES: { readonly [C in SignInChange]: SignInValues<C> } = {
  signedIn: {
    id: 2,
    password: 'new fingerprint',
    viaRemember: true,
    signedInAt: 100,
    rememberUntil: 200,
    signIn: 'row',
    throttleKey: 'key',
  },
  held: { pending },
  takenBack: {},
  dated: { signedInAt: 100 },
};

const CHANGES = Object.keys(VALUES) as SignInChange[];

const apply = <C extends SignInChange>(session: Session, change: C, completes?: boolean) =>
  changeSignIn(session, change, office, () => VALUES[change], completes);

/** The fields of the former state the table keeps at `change`. */
const kept = (change: SignInChange) =>
  Object.fromEntries(FIELDS.filter((f) => SIGN_IN_FIELDS[f][change] === 'keep').map((f) => [f, `old:office:${f}`]));

describe('changeSignIn()', () => {
  it.each(CHANGES)('keeps, forgets and writes the fields as the table says at %s', (change) => {
    const { data, session } = filled();
    const app = stateOf(data, APP_GUARD_NAMES);

    apply(session, change);

    expect(stateOf(data)).toStrictEqual({ ...kept(change), ...VALUES[change] });
    expect(stateOf(data, APP_GUARD_NAMES)).toStrictEqual(app);
  });

  it('leaves no key for a value that is undefined', () => {
    const { data, session } = filled();

    changeSignIn(session, 'signedIn', office, () => ({ ...VALUES.signedIn, rememberUntil: undefined }));

    expect(data.has(office.session.rememberUntil)).toBe(false);
  });

  it.each(['signedIn', 'held'] as const)('leaves nothing of the former sign-in when the values of %s throw', (change) => {
    const { data, session } = filled();

    expect(() =>
      changeSignIn(session, change, office, () => {
        throw new Error('no session key');
      }),
    ).toThrow('no session key');
    expect(stateOf(data)).toStrictEqual(kept(change));
  });

  // Asserted over the table, so a field added as `keep` there fails.
  it.each(['held', 'takenBack'] as const)('forgets or writes every field but pending at %s', (change) => {
    expect(FIELDS.filter((field) => field !== 'pending' && SIGN_IN_FIELDS[field][change] !== 'forget')).toEqual([]);
  });

  it('notes the guard as having acted after signedIn', () => {
    const { session } = filled();

    apply(session, 'signedIn');

    expect([...guardsThatActed(session)]).toEqual(['office']);
  });

  it('notes nobody when completes is false', () => {
    const { session } = filled();

    apply(session, 'signedIn', false);

    expect([...guardsThatActed(session)]).toEqual([]);
  });

  it.each(['held', 'takenBack', 'dated'] as const)('notes nobody after %s', (change) => {
    const { session } = filled();

    apply(session, change);

    expect([...guardsThatActed(session)]).toEqual([]);
  });
});
