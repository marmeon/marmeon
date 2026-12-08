import { describe, expect, it, vi } from 'vitest';
import { RESULT_READERS } from './results.ts';

// Kept in a file of its own: the mock replaces the module for every import that follows it in the file.
vi.mock('@marmeon/encryption', () => {
  throw new Error('the package is missing');
});

describe('reading an encrypted result when the encryption package cannot be loaded', () => {
  it("rethrows the cipher's own error, not the failure to load the package", async () => {
    const job = class {
      static readonly job = 'test.secret-report';
      static readonly result = { '~standard': { version: 1, vendor: 'test', validate: () => ({ value: {} }) } };
      static readonly encrypted = true;
    };
    const cipher = { encrypt: async () => '', decrypt: () => Promise.reject(new Error('the key store is down')) };

    await expect(
      RESULT_READERS[1]!({ v: 1, encrypted: true, data: 'AAAA' }, job as never, crypto.randomUUID(), {
        cipher: async () => cipher,
        warn() {},
      }),
    ).rejects.toThrow('the key store is down');
  });
});
