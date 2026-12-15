import { describe, expect, it } from 'vitest';
import { defineGuard, isTokenGuard } from './define-guard.ts';

class OfficeUsers {}

const options = { users: OfficeUsers as never, tablePrefix: 'office_' };

describe('isTokenGuard', () => {
  it('is true for a guard defined with accessTokens: true', () => {
    expect(isTokenGuard(defineGuard('office', { ...options, accessTokens: true }))).toBe(true);
  });

  it('is false for a guard without tokens, also with accessTokens: false', () => {
    expect(isTokenGuard(defineGuard('office', options))).toBe(false);
    expect(isTokenGuard(defineGuard('office', { ...options, accessTokens: false }))).toBe(false);
  });

  it('is false for an object that only has the shape of a token guard, and for what is no object', () => {
    expect(isTokenGuard({ name: 'office', tables: { accessTokens: 'office_tokens' }, authenticateToken() {} })).toBe(false);
    expect(isTokenGuard('api')).toBe(false);
    expect(isTokenGuard(null)).toBe(false);
    expect(isTokenGuard(undefined)).toBe(false);
  });
});
