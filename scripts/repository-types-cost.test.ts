import { expect, it } from 'vitest';
import { repositoryTypesCost } from './repository-types-cost.ts';
import { workspaceTempDir } from './test/temp-dir.js';

// The count when it was last set (236 927), plus a quarter, as in `query-types-cost.test.ts`.
const CEILING = 296_000;

it('keeps what 100 repositories cost the compiler under the ceiling', { timeout: 60_000 }, async () => {
  const cost = await repositoryTypesCost(workspaceTempDir('marmeon-repository-types-'), 100);

  // A class whose query became `any` costs next to nothing.
  expect(cost).toBeGreaterThan(CEILING / 2);
  expect(cost).toBeLessThan(CEILING);
});
