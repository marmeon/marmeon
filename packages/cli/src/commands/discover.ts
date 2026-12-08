import { relative } from 'node:path';
import { writeManifest } from '@marmeon/core/internal';
import type { CommandInput } from '../command.ts';

/**
 * Finds the providers and injection lists of the packages the app lists. Also runs automatically when dependencies change.
 * Writes the manifest of this process's conditions: `.marmeon/manifest.json` in an installed app,
 * `.marmeon/manifest.source.json` in the monorepo.
 */
export class DiscoverCommand {
  static command = 'discover';
  static description = 'Discover the packages the app lists (providers, injection lists)';
  static boots = false;

  handle({ output, root }: CommandInput): void {
    const summary = writeManifest({ root });

    for (const name of summary.packages) output.line(`  ${name}`);
    output.success(
      `${summary.packages.length} packages, ${summary.providers} providers, ${summary.injectable} injectable classes` +
        (summary.unresolvable ? `, ${summary.unresolvable} not injectable` : '') +
        ` → ${relative(root, summary.path)}`,
    );
  }
}
