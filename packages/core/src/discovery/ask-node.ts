import { createHash } from 'node:crypto';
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
    // `import.meta.resolve(specifier)` takes no parent, and returns a URL for a missing file or a folder instead of the error, so a hook
    // asks instead. It is the last one registered, so it runs first and `next` is everything else.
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

/** What a manifest keeps of an answer that gave no file to take: the code, `'none'`, or a digest of the URL, never the URL itself. */
export function answerMark(answer: NodeAnswer | undefined): string {
  if (answer === undefined) return 'none';

  return 'code' in answer ? answer.code : createHash('sha256').update(answer.url).digest('hex').slice(0, 16);
}

/** What Node is asked: the folder (absolute) and the specifier. */
export interface Question {
  readonly from: string;
  readonly specifier: string;
}

/**
 * A file discovery took although its own reading refuses the form: on Node's word, or, with `answer` set ({@link answerMark}), as
 * written under a config file when Node named no file to take.
 */
export interface TakenEntry extends Question {
  readonly file: string;
  readonly answer?: string;
}

/** The questions of one generation: each is asked once. */
export interface NodeQuestions {
  question(pkg: PackageInfo, subpath: string): Question;
  answer(question: Question): NodeAnswer | undefined;
  readonly taken: Map<string, TakenEntry>;
}

export function nodeQuestions(from: (pkg: PackageInfo) => string = (pkg) => pkg.dir): NodeQuestions {
  const answers = new Map<string, NodeAnswer | undefined>();

  return {
    taken: new Map(),
    question(pkg, subpath) {
      const folder = from(pkg);
      // A package asked from itself is a self reference, for which Node compares the name the package gives itself.
      const name = folder === pkg.dir ? ((pkg as PackageInfo & { readonly selfName?: string }).selfName ?? pkg.name) : pkg.name;

      return { from: folder, specifier: name + subpath.slice(1) };
    },
    answer({ from: folder, specifier }) {
      const key = `${folder}\0${specifier}`;

      if (!answers.has(key)) answers.set(key, askNode(specifier, folder));

      return answers.get(key);
    },
  };
}
