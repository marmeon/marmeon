import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PackageInfo } from './resolve.ts';

/** What Node says a specifier resolves to: the URL, or the code of the error. */
export type NodeAnswer = { readonly url: string } | { readonly code: string };

const MARKER = 'marmeon:question';
let count = 0;

/**
 * What Node in this process resolves `specifier` to for a module in the folder `from`, with its conditions and module hooks; only
 * resolves, no package code runs. `undefined` when Node cannot be asked.
 */
export function askNode(specifier: string, from: string): NodeAnswer | undefined {
  let answer: NodeAnswer | undefined;

  try {
    // `import.meta.resolve(specifier)` takes no parent and hides what a hook does, so a hook asks instead. It is the last one registered,
    // so it runs first and `next` is everything else.
    const hook = registerHooks({
      resolve(asked, context, next) {
        if (asked !== MARKER) return next(asked, context);

        try {
          // A new parent each time: Node caches by specifier and parent, and the conditions and hooks are not part of the key.
          const parentURL = pathToFileURL(join(from, `marmeon-question-${++count}.js`)).href;

          answer = { url: next(specifier, { ...context, parentURL }).url };
        } catch (error) {
          answer = { code: String((error as { code?: unknown } | undefined)?.code) };
        }

        return { url: 'node:module', shortCircuit: true };
      },
    });

    try {
      import.meta.resolve(MARKER);
    } finally {
      hook.deregister();
    }
  } catch {
    return undefined;
  }

  return answer;
}

/** A file discovery took on Node's word, with the folder and specifier Node was asked for (absolute paths). */
export interface TakenEntry {
  readonly from: string;
  readonly specifier: string;
  readonly file: string;
}

/** The questions of one generation: each is asked once. */
export interface NodeQuestions {
  answer(pkg: PackageInfo, subpath: string): NodeAnswer | undefined;
  readonly taken: Map<string, TakenEntry>;
  /** The folder the question for `pkg` is asked from. */
  from(pkg: PackageInfo): string;
}

export function nodeQuestions(from: (pkg: PackageInfo) => string = (pkg) => pkg.dir): NodeQuestions {
  const answers = new Map<string, NodeAnswer | undefined>();

  return {
    from,
    taken: new Map(),
    answer(pkg, subpath) {
      const folder = from(pkg);
      const specifier = pkg.name + subpath.slice(1);
      const key = `${folder}\0${specifier}`;

      if (!answers.has(key)) answers.set(key, askNode(specifier, folder));

      return answers.get(key);
    },
  };
}
