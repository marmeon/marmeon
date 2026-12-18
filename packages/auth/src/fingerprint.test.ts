import { describe, expect, it } from 'vitest';
import { SessionFingerprints } from './fingerprint.ts';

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
