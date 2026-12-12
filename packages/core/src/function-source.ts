import { fileURLToPath } from 'node:url';

const KEY = Symbol.for('marmeon.function-source');

/** Where V8 says a function was defined: the absolute path of the file and the 1-based line. */
export interface FunctionLocation {
  readonly file: string;
  readonly line: number;
}

/**
 * The file and line each function was defined at, read from V8's own record through an in-process inspector session;
 * `undefined` where V8 names no `file:` script (Vite's module runner, `vm` with a relative filename and `new Function` give
 * none). The file is the name V8 keeps for the script, not a proof of origin: code that names itself a `file:` URL
 * (`//# sourceURL=`, `vm` with such a filename) is placed there. The line is V8's: for a class with a constructor, the
 * constructor's line. The session runs synchronously, so no
 * app code runs while the debugger is on: a `debugger;` statement there would pause the main thread with nobody to resume it.
 */
export async function definingLocations(fns: readonly Function[]): Promise<Map<Function, FunctionLocation | undefined>> {
  const result = new Map<Function, FunctionLocation | undefined>(fns.map((fn) => [fn, undefined]));
  let inspector: typeof import('node:inspector');

  try {
    inspector = await import('node:inspector');
  } catch {
    return result; // a Node built without the inspector
  }

  // Nothing below awaits: the session is closed before any other code runs.
  const session = new inspector.Session();
  const scripts = new Map<string, string>();

  try {
    session.connect();
  } catch {
    return result;
  }

  const post = (method: string, params?: object): any => {
    let answer: { error: Error | null; value: unknown } | undefined;

    session.post(method, params, (error, value) => {
      answer = { error, value };
    });

    return answer === undefined || answer.error ? undefined : answer.value;
  };

  try {
    session.on('Debugger.scriptParsed', ({ params }) => scripts.set(params.scriptId, params.url));
    post('Debugger.enable');
    post('Debugger.setSkipAllPauses', { skip: true });

    for (const fn of fns) {
      try {
        (globalThis as Record<symbol, unknown>)[KEY] = fn;
        const evaluated = post('Runtime.evaluate', { expression: "globalThis[Symbol.for('marmeon.function-source')]" });
        const objectId: unknown = evaluated?.result?.objectId;

        if (typeof objectId !== 'string') continue;
        const properties = post('Runtime.getProperties', { objectId, ownProperties: true });
        const location = properties?.internalProperties?.find(
          (property: { name: string }) => property.name === '[[FunctionLocation]]',
        );
        const url = scripts.get(location?.value?.value?.scriptId);
        const lineNumber = location?.value?.value?.lineNumber;

        if (url?.startsWith('file:') && Number.isInteger(lineNumber) && lineNumber >= 0) {
          result.set(fn, { file: fileURLToPath(url), line: lineNumber + 1 });
        }
      } catch {
        // no location for this function
      }
    }
  } catch {
    // keep what was found
  } finally {
    try {
      post('Debugger.disable');
    } catch {
      // disconnecting below ends the session anyway
    } finally {
      session.disconnect();
      try {
        delete (globalThis as Record<symbol, unknown>)[KEY];
      } catch {
        // not configurable: nothing more to clean
      }
    }
  }

  return result;
}
