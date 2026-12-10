// Type guarantees of reconcile() — checked by `tsc` (pnpm build / typecheck), never run.
import { describe, it } from 'vitest';
import type { ReconcileSteps } from './reconcile.ts';
import type { ReadResult } from './search.ts';

const read = async (): Promise<ReadResult> => ({ documents: [], removed: [], failed: [] });
const write = async (): Promise<void> => {};
const exhausted = (): Error => new Error('exhausted');
const subject = 'the test';

describe('ReconcileSteps', () => {
  it('takes synchronous hooks only, so a hook that rejects cannot slip past reconcile()', () => {
    const fine: ReconcileSteps = { subject, write, read, exhausted, afterWrite: () => undefined, beforeRewrite: () => undefined };

    void fine;
    // @ts-expect-error — afterWrite is synchronous: a promise it returned would never be awaited.
    const afterWrite: ReconcileSteps = { subject, write, read, exhausted, afterWrite: async () => {} };

    void afterWrite;
    // @ts-expect-error — beforeRewrite is synchronous: a promise it returned would never be awaited.
    const beforeRewrite: ReconcileSteps = { subject, write, read, exhausted, beforeRewrite: async () => {} };

    void beforeRewrite;
  });

  it('needs a subject, so every caller names itself in the errors of reconcile()', () => {
    // @ts-expect-error — subject names the call in the errors of reconcile().
    const noSubject: ReconcileSteps = { write, read, exhausted };

    void noSubject;
  });
});
