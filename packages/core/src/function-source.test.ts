import inspector from 'node:inspector';
import { realpathSync, writeFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { definingLocations } from './function-source.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

class Local {}

const KEY = Symbol.for('marmeon.function-source');
const real = (location: { file: string } | undefined) =>
  location === undefined ? undefined : realpathSync.native(location.file);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('definingLocations', () => {
  it('names the file of a class from an imported module', async () => {
    const dir = tempDir('marmeon-function-source-');
    const file = join(dir, 'thing.mjs');

    writeFileSync(file, 'export class Thing {}\n');
    const { Thing } = (await import(pathToFileURL(file).href)) as { Thing: Function };

    expect(real((await definingLocations([Thing])).get(Thing))).toBe(realpathSync.native(file));
  });

  it("gives V8's 1-based line: a class's own, a constructor's for a class with one, a function's", async () => {
    // Run from source with a file: URL, so no loader shifts a line.
    const source = '({ A: class A {}, B: class B {\n  x = 1;\n\n  constructor() {}\n}, f: function f() {} })';
    const { A, B, f } = runInThisContext(source, {
      filename: pathToFileURL(join(tempDir('marmeon-function-source-'), 'lines.js')).href,
    }) as {
      A: Function;
      B: Function;
      f: Function;
    };
    const found = await definingLocations([A, B, f]);

    expect([A, B, f].map((fn) => found.get(fn)?.line)).toEqual([1, 4, 5]);
  });

  it('gives a location for a script named by a file: URL, and undefined when only a plain path names it, as Vite names its scripts', async () => {
    const file = join(tempDir('marmeon-function-source-'), 'plain.ts');
    const source = '(class Run { handle() {} })';
    const named = runInThisContext(source, { filename: pathToFileURL(file).href }) as Function;
    const plain = runInThisContext(`${source}\n//# sourceURL=${file}`) as Function;
    const found = await definingLocations([named, plain]);

    expect(found.get(named)?.line, 'the control: a file: URL is a location').toBe(1);
    expect(found.get(plain)).toBeUndefined();
  });

  it('gives undefined when V8 names no whole non-negative line', async () => {
    const post = inspector.Session.prototype.post;
    let lineNumber: unknown;

    vi.spyOn(inspector.Session.prototype, 'post').mockImplementation(function (this: inspector.Session, ...args: unknown[]) {
      const [method, params, callback] = args as [string, unknown, (error: Error | null, value: any) => void];

      if (method !== 'Runtime.getProperties') return (post as (...a: unknown[]) => void).apply(this, args);

      return (post as (...a: unknown[]) => void).call(this, method, params, (error: Error | null, value: any) => {
        const property = value?.internalProperties?.find((entry: { name: string }) => entry.name === '[[FunctionLocation]]');

        if (property) property.value.value.lineNumber = lineNumber;
        callback(error, value);
      });
    } as never);

    for (const bad of [undefined, '3', -1, 1.5, Number.NaN, null]) {
      lineNumber = bad;
      expect((await definingLocations([Local])).get(Local), `lineNumber ${String(bad)}`).toBeUndefined();
    }

    lineNumber = 0;
    expect((await definingLocations([Local])).get(Local)?.line, 'lineNumber 0 is line 1').toBe(1);
  });

  it('names a file whose path has a space and a percent sign', async () => {
    const file = join(tempDir('marmeon-function-source-'), 'a b%20c.mjs');

    writeFileSync(file, 'export class Odd {}\n');
    const { Odd } = (await import(pathToFileURL(file).href)) as { Odd: Function };

    expect(real((await definingLocations([Odd])).get(Odd))).toBe(realpathSync.native(file));
  });

  it('names the test file for a class declared in it', async () => {
    expect(real((await definingLocations([Local])).get(Local))).toBe(realpathSync.native(fileURLToPath(import.meta.url)));
  });

  it('gives undefined for a built-in, a bound function and one made by new Function', async () => {
    const bound = Local.bind(null);
    const made = new Function('return 1');
    const found = await definingLocations([Map, bound, made]);

    expect(found.get(Map)).toBeUndefined();
    expect(found.get(bound)).toBeUndefined();
    expect(found.get(made)).toBeUndefined();
  });

  it('leaves nothing on globalThis, and still answers', async () => {
    const found = await definingLocations([Local]);

    expect(real(found.get(Local))).toBe(realpathSync.native(fileURLToPath(import.meta.url)));
    expect(Object.getOwnPropertySymbols(globalThis)).not.toContain(KEY);
  });

  it('leaves nothing on globalThis after a value that is no function', async () => {
    await definingLocations([5 as unknown as Function]);

    expect(Object.getOwnPropertySymbols(globalThis)).not.toContain(KEY);
  });

  it('gives undefined, and does not throw, when the global cannot be written', async () => {
    Object.defineProperty(globalThis, KEY, { value: 1, writable: false, configurable: true });
    try {
      expect((await definingLocations([Local])).get(Local)).toBeUndefined();
    } finally {
      delete (globalThis as Record<symbol, unknown>)[KEY];
    }
  });

  it('ignores every pause while the debugger is on, and turns it off and disconnects afterwards', async () => {
    const posted: string[] = [];
    const post = inspector.Session.prototype.post;
    const disconnect = vi.spyOn(inspector.Session.prototype, 'disconnect');

    vi.spyOn(inspector.Session.prototype, 'post').mockImplementation(function (this: inspector.Session, ...args: unknown[]) {
      posted.push(String(args[0]));

      return (post as (...a: unknown[]) => void).apply(this, args);
    } as never);
    await definingLocations([Local]);

    expect(posted.slice(0, 2)).toEqual(['Debugger.enable', 'Debugger.setSkipAllPauses']);
    expect(posted.at(-1)).toBe('Debugger.disable');
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
