import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { storedKey } from './database.ts';

describe('the key a database store holds', () => {
  it('is the key itself on SQLite and Postgres, however long', () => {
    const key = 'k'.repeat(5000);

    expect(storedKey('sqlite', key)).toBe(key);
    expect(storedKey('pgsql', key)).toBe(key);
  });

  it('is the key itself on MySQL up to 767 code points, and fixed at 768 from 768 on', () => {
    expect(storedKey('mysql', '😀'.repeat(767))).toBe('😀'.repeat(767));
    expect([...storedKey('mysql', '😀'.repeat(768))]).toHaveLength(768);
    expect([...storedKey('mysql', 'a'.repeat(100_000))]).toHaveLength(768);
    expect(storedKey('mysql', 'a'.repeat(768))).not.toBe(storedKey('mysql', `${'a'.repeat(767)}b`));
  });

  it("is the first 703 code points, #, and the 64 hex digits of the key's SHA-256 from 768 on — 768 in all", () => {
    const key = `${'é'.repeat(900)}😀`;
    const stored = storedKey('mysql', key);

    expect(stored).toBe(`${'é'.repeat(703)}#${createHash('sha256').update(key).digest('hex')}`);
    expect([...stored]).toHaveLength(768);
  });
});
