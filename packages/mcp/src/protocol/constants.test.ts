import { describe, expect, it } from 'vitest';
import { LEGACY_VERSIONS, MODERN_METHODS, MODERN_VERSIONS } from './constants.ts';

describe('protocol constants', () => {
  it.each([
    ['MODERN_VERSIONS', MODERN_VERSIONS],
    ['LEGACY_VERSIONS', LEGACY_VERSIONS],
    ['MODERN_METHODS', MODERN_METHODS],
  ])('freezes %s', (_name, list) => {
    expect(Object.isFrozen(list)).toBe(true);
  });
});
