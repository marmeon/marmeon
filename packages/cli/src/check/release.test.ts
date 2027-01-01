import { createApplication, Redactor, type Application } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { releaseApp } from './release.ts';
import type { StrayHold } from './report.ts';

// Built at run time; only the pattern that `boot()` adds covers it.
const marker = ['rel', 'k3v9q0d2mz'].join('_');

class BreaksTheRedactor {
  boot(app: Application) {
    app.container.make(Redactor).addPatterns(/\brel_[a-z0-9]{10}\b/);
  }

  shutdown(app: Application) {
    app.container.singleton(Redactor, () => {
      throw new Error('no redactor');
    });
    throw new Error(`refused ${marker}`);
  }
}

describe('releaseApp', () => {
  it('masks with what boot() added although shutdown() breaks the Redactor binding', async () => {
    const app = await createApplication(
      { root: import.meta.dirname, discover: false, providers: [BreaksTheRedactor] },
      { env: {} },
    );
    const hold: StrayHold = { strays: [], shutdowns: [] };

    await releaseApp(app, hold);

    expect(hold.shutdowns).toHaveLength(1);
    const [{ failures, mask }] = hold.shutdowns as [StrayHold['shutdowns'][number]];

    expect(mask.text((failures[0] as Error).message)).toBe('refused [redacted]');
  });
});
