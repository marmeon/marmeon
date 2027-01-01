import { describe, expect, it } from 'vitest';
import { SessionFingerprints } from './fingerprint.ts';
import { APP_GUARD_NAMES, guardNames } from './guard-names.ts';

describe('SessionFingerprints over an account without a session key', () => {
  const fingerprints = new SessionFingerprints({ key: new Uint8Array(32).fill(7), previousKeys: [] });
  const keyed = { user: { id: 7, name: 'U', email: 'u@example.com' }, passwordHash: null, sessionKey: 'k'.repeat(43) };
  const keyless = { ...keyed, sessionKey: null };

  it('makes no reset seal and matches none', () => {
    expect(() => fingerprints.resetSeal('value', keyless)).toThrow(/session key/);
    expect(() => fingerprints.of(keyless)).toThrow(/session key/);
    const seal = fingerprints.resetSeal('value', keyed);

    expect(fingerprints.resetSealMatches(seal, 'value', keyed)).toBe(true);
    expect(fingerprints.resetSealMatches(seal, 'value', keyless)).toBe(false);
    expect(fingerprints.matches(fingerprints.of(keyed), keyless)).toBe(false);
  });
});

describe('SessionFingerprints under APP_KEY and a previous key', () => {
  const OLD = new Uint8Array(32).fill(7);
  const NEW = new Uint8Array(32).fill(9);
  const OTHER = new Uint8Array(32).fill(5);
  const account = { user: { id: 7, name: 'U', email: 'u@example.com' }, passwordHash: null, sessionKey: 'k'.repeat(43) };

  it.each([
    {
      guard: 'app',
      names: APP_GUARD_NAMES,
      // Computed outside this code. A changed value ends what apps have signed: a new format, never an update of the literal.
      fingerprint: {
        old: 'dOaq1OZApS2DpML8j6KXHBX_DK7lRUMqWb8VTktdMyQ',
        new: 'Ynxf0feK4GfwgDCuc_S3TzZjVmRyNmJggn-KYOL48w4',
      },
      seal: {
        old: 'Cp66_sYAX0XoFRFTDYNFeoRsuvKJunedSi9hiMpfijk',
        new: '0LbggHCroO94AJOyQkuvr9FIvX3__OsFTEWZWzEROE0',
      },
    },
    {
      guard: 'office',
      names: guardNames('office'),
      fingerprint: {
        old: 'R8WHfsMvbYgkrAi92yAqYBvuz-zFQqTo3HNVEIetQzo',
        new: '5qP97vNsUfwqmLvUL_VRgtd0nhLBiz1Rq4XFedNo5Sg',
      },
      seal: {
        old: '7DRYCNYcBDe41ECOO9A-xSdV7-Qf89iauqYrKES0wus',
        new: 'RA46weie_RaeBsFNBrBF4RbTviprQMJN6mymED0aTKI',
      },
    },
  ])('writes the fingerprint and the reset seal it always wrote ($guard guard)', ({ names, fingerprint, seal }) => {
    const old = new SessionFingerprints({ key: OLD, previousKeys: [] }, names);
    const rotated = new SessionFingerprints({ key: NEW, previousKeys: [OTHER, OLD] }, names);
    const renewed = new SessionFingerprints({ key: NEW, previousKeys: [] }, names);

    expect(old.of(account)).toBe(fingerprint.old);
    expect(rotated.of(account), 'rotated makes the NEW value').toBe(fingerprint.new);
    expect(rotated.matches(fingerprint.old, account), 'rotated accepts the OLD value').toBe(true);
    expect(rotated.matches(fingerprint.new, account), 'rotated accepts the NEW value').toBe(true);
    expect(renewed.matches(fingerprint.old, account), 'NEW alone refuses the OLD value').toBe(false);

    expect(old.resetSeal('reset-value', account)).toBe(seal.old);
    expect(rotated.resetSeal('reset-value', account), 'rotated makes the NEW seal').toBe(seal.new);
    expect(rotated.resetSealMatches(seal.old, 'reset-value', account), 'rotated accepts the OLD seal').toBe(true);
    expect(rotated.resetSealMatches(seal.new, 'reset-value', account), 'rotated accepts the NEW seal').toBe(true);
    expect(renewed.resetSealMatches(seal.old, 'reset-value', account), 'NEW alone refuses the OLD seal').toBe(false);
  });
});
