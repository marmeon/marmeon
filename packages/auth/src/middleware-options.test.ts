import { describe, expect, it } from 'vitest';
import { authenticate, confirmedPassword } from './middleware.ts';
import { confirmedSecondFactor, twoFactor } from './two-factor/index.ts';

describe('confirmedPassword() options', () => {
  it('refuses the old `seconds` for an untyped caller instead of using the default window', () => {
    // @ts-expect-error — the window is `maxAge`, a Duration
    expect(() => confirmedPassword({ seconds: 5 })).toThrow('`seconds` was renamed `maxAge`');
  });

  it('takes a Duration', () => {
    expect(() => confirmedPassword({ maxAge: { minutes: 5 } })).not.toThrow();
    expect(() => confirmedPassword({ maxAge: 300 })).not.toThrow();
  });

  it('takes only a window above zero', () => {
    for (const maxAge of [0, -1, { minutes: 0 }])
      expect(() => confirmedPassword({ maxAge }), String(maxAge)).toThrow('Duration above zero');
    expect(() => confirmedPassword({ maxAge: Number.NaN })).toThrow(TypeError);
  });

  it('takes true or false for returnToReferer, and nothing else', () => {
    expect(() => confirmedPassword({ returnToReferer: true })).not.toThrow();
    expect(() => confirmedPassword({ returnToReferer: false })).not.toThrow();
    expect(() => confirmedPassword({ returnToReferer: 'yes' as never })).toThrow(TypeError);
    expect(() => confirmedPassword({ returnToReferer: 1 as never })).toThrow('takes true or false');
    // @ts-expect-error a string is no boolean
    expect(() => confirmedPassword({ returnToReferer: 'yes' })).toThrow(TypeError);
  });

  it('takes afterAuthorize as true or false and refuses anything else, as an untyped caller would pass it', () => {
    for (const afterAuthorize of ['yes', 1, null, {}])
      expect(() => confirmedPassword({ afterAuthorize: afterAuthorize as never }), String(afterAuthorize)).toThrow(
        new TypeError('confirmedPassword({ afterAuthorize }) takes true or false.'),
      );
    expect(() => confirmedPassword({ afterAuthorize: true })).not.toThrow();
    expect(() => confirmedPassword({ afterAuthorize: false })).not.toThrow();
  });
});

describe.each([
  ['authenticate', (returnToReferer: never) => authenticate({ returnToReferer })],
  ['twoFactor', (returnToReferer: never) => twoFactor({ setup: 'a', verify: 'b', returnToReferer })],
  ['confirmedSecondFactor', (returnToReferer: never) => confirmedSecondFactor({ verify: 'b', returnToReferer })],
])('%s() options', (name, make) => {
  it('takes true or false for returnToReferer, and nothing else', () => {
    for (const value of ['yes', 1, null])
      expect(() => make(value as never), String(value)).toThrow(
        new TypeError(`${name}({ returnToReferer }) takes true or false.`),
      );
    for (const value of [true, false, undefined]) expect(() => make(value as never), String(value)).not.toThrow();
  });
});
