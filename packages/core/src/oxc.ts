import { createRequire } from 'node:module';
import type * as Oxc from 'oxc-parser';
import { runtimeConditions } from './discovery/resolve.ts';

let oxc: typeof Oxc | undefined;

/** The parser cannot be loaded because a Node flag of this process removes what it needs: no fact about any package. */
export class ParserUnavailableError extends Error {}

/**
 * oxc-parser's `parseSync`, loaded on the first call. The injection analysis and the discovery's declaration reader
 * parse only when there is something to derive — a start from `marmeon build`'s injection lists and an up-to-date discovery
 * manifest never imports oxc-parser (its native binding and ~7 modules). Synchronous on purpose: the load hook
 * (`@marmeon/core/register`) cannot await.
 */
export function parseSync(...args: Parameters<typeof Oxc.parseSync>): ReturnType<typeof Oxc.parseSync> {
  oxc ??= load();

  return oxc.parseSync(...args);
}

function load(): typeof Oxc {
  try {
    return createRequire(import.meta.url)('oxc-parser') as typeof Oxc;
  } catch (cause) {
    const conditions = runtimeConditions();
    const missing = [
      ...(conditions.includes('node-addons')
        ? []
        : ['without native addons (`--no-addons`, or `--permission` without `--allow-addons`)']),
      ...(conditions.includes('module-sync') ? [] : ['without `require()` of ES modules (`--no-require-module`)']),
    ];

    if (missing.length === 0) throw cause;

    // The parser's own message blames the installation, which is not at fault here. No error code: other commands parse too.
    const [flags, them] = missing.length > 1 ? ['the flags', 'them'] : ['the flag', 'it'];

    throw new ParserUnavailableError(
      `The parser Marmeon needs here cannot be loaded: Node runs ${missing.join(' and ')}. Run this command without ${flags}. Before a start with ${them}, run \`marmeon build\` (or \`marmeon discover\`) without ${them}; a start from an up-to-date build does not need the parser.`,
      { cause },
    );
  }
}
