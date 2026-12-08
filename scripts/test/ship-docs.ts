/**
 * Vitest global setup of the repository (`vitest.config.ts`): the tests of the `marmeon` package read the documentation it ships
 * (`packages/cli/docs`), which only `pnpm build` writes and git ignores. When that copy is missing, this makes it once —
 * before any worker starts, and when two runs of one checkout start together, one ships while the other waits (`shipOnce`), so no
 * test reads a half-written directory. `pnpm build` and `pnpm pack:check` call `shipDocs` directly and are not guarded.
 */
import { join } from 'node:path';
import { shipDocs, shipOnce } from '../docs-ship.ts';

const root = join(import.meta.dirname, '..', '..');

export default async function setup(): Promise<void> {
  const target = join(root, 'packages/cli');

  await shipOnce(target, () => shipDocs(root, target));
}
