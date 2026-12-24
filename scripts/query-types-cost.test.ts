import { expect, it } from 'vitest';
import { queryTypesCost } from './query-types-cost.ts';
import { workspaceTempDir } from './test/temp-dir.js';

// Each ceiling is the count when it was last set, plus a quarter. Raise one for a type that is worth it, or a TypeScript that
// counts otherwise.
const CEILINGS = {
  /** A `Database` over the app's tables as they are (263 809). */
  app: 330_000,
  /** `databaseOf(connections)` over the whole app (283 837). */
  connections: 355_000,
  /** The databases of ten modules (431 792). */
  modules: 540_000,
};
/** What `ReadsOf` costs: the second count less the first (20 028). */
const READS_CEILING = 25_000;

it('keeps what 500 queries over 200 tables cost the compiler under the ceilings', { timeout: 60_000 }, async () => {
  const cost = await queryTypesCost(workspaceTempDir('marmeon-query-types-'), 200, 500);

  // A handle that became `any` costs next to nothing.
  for (const [root, ceiling] of Object.entries(CEILINGS) as [keyof typeof CEILINGS, number][]) {
    expect.soft(cost[root], root).toBeGreaterThan(ceiling / 2);
    expect.soft(cost[root], root).toBeLessThan(ceiling);
  }

  expect(cost.connections - cost.app).toBeLessThan(READS_CEILING);
});
