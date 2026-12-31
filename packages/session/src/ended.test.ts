import { describe, expect, it } from 'vitest';
import { accountScope, sessionScope } from './ended.ts';

describe('scopes', () => {
  it('an account scope is never a session scope of the same value, and is stable per account', () => {
    expect(accountScope('7')).not.toBe(sessionScope('7'));
    expect(accountScope('7')).toBe(accountScope(7));
    expect(accountScope('7')).not.toBe(accountScope('8'));
    expect(accountScope('7')).toMatch(/^[\w-]{22}$/);
  });

  it('are the ones they always were', () => {
    // Computed outside this code. Live tokens are signed over the session's scope, and processes of two releases tell each other whose
    // streams end by both: with a changed value they miss each other's during a deploy.
    expect(sessionScope('a'.repeat(43))).toBe('jEJ_w2xQawWbVS13v0peLD');
    expect(accountScope(7)).toBe('eEfXrcoY8aCTOQ5_PdPCRp');
    expect(accountScope(7, 'office')).toBe('bgPgSkjv2dQcXwbt-hDbyv');
  });
});
