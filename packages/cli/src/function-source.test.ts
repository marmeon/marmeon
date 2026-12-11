import inspector from 'node:inspector';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { definingFiles } from './function-source.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

class Local {}

const KEY = Symbol.for('marmeon.function-source');
const real = (path: string | undefined) => (path === undefined ? undefined : realpathSync.native(path));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('definingFiles', () => {
  it('names the file of a class from an imported module', async () => {
    const dir = tempDir('marmeon-function-source-');
    const file = join(dir, 'thing.mjs');

    writeFileSync(file, 'export class Thing {}\n');
    const { Thing } = (await import(pathToFileURL(file).href)) as { Thing: Function };

    expect(real((await definingFiles([Thing])).get(Thing))).toBe(realpathSync.native(file));
  });

  it('names a file whose path has a space and a percent sign', async () => {
    const file = join(tempDir('marmeon-function-source-'), 'a b%20c.mjs');

    writeFileSync(file, 'export class Odd {}\n');
    const { Odd } = (await import(pathToFileURL(file).href)) as { Odd: Function };

    expect(real((await definingFiles([Odd])).get(Odd))).toBe(realpathSync.native(file));
  });

  it('names the test file for a class declared in it', async () => {
    expect(real((await definingFiles([Local])).get(Local))).toBe(realpathSync.native(fileURLToPath(import.meta.url)));
  });

  it('gives undefined for a built-in, a bound function and one made by new Function', async () => {
    const bound = Local.bind(null);
    const made = new Function('return 1');
    const found = await definingFiles([Map, bound, made]);

    expect(found.get(Map)).toBeUndefined();
    expect(found.get(bound)).toBeUndefined();
    expect(found.get(made)).toBeUndefined();
  });

  it('leaves nothing on globalThis, and still answers', async () => {
    const found = await definingFiles([Local]);

    expect(real(found.get(Local))).toBe(realpathSync.native(fileURLToPath(import.meta.url)));
    expect(Object.getOwnPropertySymbols(globalThis)).not.toContain(KEY);
  });

  it('leaves nothing on globalThis after a value that is no function', async () => {
    await definingFiles([5 as unknown as Function]);

    expect(Object.getOwnPropertySymbols(globalThis)).not.toContain(KEY);
  });

  it('gives undefined, and does not throw, when the global cannot be written', async () => {
    Object.defineProperty(globalThis, KEY, { value: 1, writable: false, configurable: true });
    try {
      expect((await definingFiles([Local])).get(Local)).toBeUndefined();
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
    await definingFiles([Local]);

    expect(posted.slice(0, 2)).toEqual(['Debugger.enable', 'Debugger.setSkipAllPauses']);
    expect(posted.at(-1)).toBe('Debugger.disable');
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
