import type { Session } from '@marmeon/session';
import { APP_GUARD_NAMES } from './guard-names.ts';
import { changeSignIn, SIGN_IN_FIELDS, type SignInChange, type SignInFields } from './session-keys.ts';

declare const session: Session;

// Every field needs a row.
const { typedPassword: _, ...missing } = SIGN_IN_FIELDS;

SIGN_IN_FIELDS satisfies SignInFields;
// @ts-expect-error `typedPassword` has no row
missing satisfies SignInFields;

// Every row needs every change.
({ ...SIGN_IN_FIELDS, id: { signedIn: 'write', held: 'forget', takenBack: 'forget', dated: 'keep' } }) satisfies SignInFields;
// @ts-expect-error the row has no rule for `dated`
({ ...SIGN_IN_FIELDS, id: { signedIn: 'write', held: 'forget', takenBack: 'forget' } }) satisfies SignInFields;

const written = {
  id: 1,
  password: 'fingerprint',
  viaRemember: undefined,
  signedInAt: 1,
  rememberUntil: undefined,
  signIn: 'row',
  throttleKey: 'key',
};
const { signIn: _signIn, ...withoutSignIn } = written;
const { viaRemember: _viaRemember, ...withoutViaRemember } = written;

changeSignIn(session, 'signedIn', APP_GUARD_NAMES, () => written);
// @ts-expect-error `signIn` is written at `signedIn`
changeSignIn(session, 'signedIn', APP_GUARD_NAMES, () => withoutSignIn);
// @ts-expect-error a written field has a value
changeSignIn(session, 'signedIn', APP_GUARD_NAMES, () => ({ ...written, id: undefined }));
// @ts-expect-error `viaRemember` is named, if only as undefined
changeSignIn(session, 'signedIn', APP_GUARD_NAMES, () => withoutViaRemember);
// @ts-expect-error `confirmedAt` is forgotten at `signedIn`
changeSignIn(session, 'signedIn', APP_GUARD_NAMES, () => ({ ...written, confirmedAt: 1 }));

changeSignIn(session, 'takenBack', APP_GUARD_NAMES, () => ({}));
// @ts-expect-error `id` is forgotten at `takenBack`
changeSignIn(session, 'takenBack', APP_GUARD_NAMES, () => ({ id: 1 }));

changeSignIn(session, 'dated', APP_GUARD_NAMES, () => ({ signedInAt: 1 }));
// @ts-expect-error `twoFactorAt` is kept at `dated`
changeSignIn(session, 'dated', APP_GUARD_NAMES, () => ({ signedInAt: 1, twoFactorAt: 1 }));

// A change is one literal: no values fit two changes, because one writes what the other forgets or keeps.
declare const either: 'signedIn' | 'held';
declare const anyChange: SignInChange;

// @ts-expect-error no values fit both `signedIn` and `held`
changeSignIn(session, either, APP_GUARD_NAMES, () => ({}));
// @ts-expect-error no values fit every change
changeSignIn(session, anyChange, APP_GUARD_NAMES, () => ({}));
