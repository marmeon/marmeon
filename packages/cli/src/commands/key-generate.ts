import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateKey } from '@marmeon/encryption';
import type { CommandInput } from '../command.ts';
import { leavesProject } from '../write-guard.ts';

/**
 * Writes a new `APP_KEY` into `.env`. Runs without
 * booting the app — a missing key is exactly why it cannot boot.
 *
 * `--force` replaces a key that is set — and moves the old one to the front of `APP_PREVIOUS_KEYS`, so what it encrypted
 * or signed stays valid: the session cookie, encrypted session data (`SESSION_ENCRYPT`), other encrypted cookies, signed links
 * already sent. Remove old keys from `APP_PREVIOUS_KEYS` once nothing needs them.
 */
export class KeyGenerateCommand {
  static command = 'key:generate';
  static description = 'Set the application key (APP_KEY) in .env';
  static usage = '[--show] [--force]';
  static options = { show: { type: 'boolean' }, force: { type: 'boolean' } } as const;
  static boots = false;

  handle(input: CommandInput): number {
    const { options, output, root } = input;
    const key = generateKey();

    if (options.show === true) {
      output.line(key);

      return 0;
    }

    const file = join(root, '.env');

    if (leavesProject(input, [file])) return 1;
    const example = join(root, '.env.example');
    // A new file starts as a copy of the example's text — not of its mode.
    const existed = existsSync(file);
    const exposed = existed && process.platform !== 'win32' && (statSync(file).mode & 0o077) !== 0;
    const env = existed ? readFileSync(file, 'utf8') : existsSync(example) ? readFileSync(example, 'utf8') : '';
    const line = /^APP_KEY=(.*)$/m.exec(env);

    if (line && line[1]!.trim() !== '' && options.force !== true) {
      output.error(
        'APP_KEY is already set. --force replaces it and moves the old key to APP_PREVIOUS_KEYS, so sessions, encrypted cookies and signed links stay valid.',
      );

      return 1;
    }

    let next = line
      ? env.replace(/^APP_KEY=.*$/m, `APP_KEY=${key}`)
      : `${env}${env === '' || env.endsWith('\n') ? '' : '\n'}APP_KEY=${key}\n`;
    const old = line ? unquote(line[1]!) : '';

    if (old !== '') {
      // Rotation: the old key keeps decrypting what it encrypted.
      const previous = /^APP_PREVIOUS_KEYS=(.*)$/m.exec(next);
      const keys = [
        old,
        ...(previous
          ? unquote(previous[1]!)
              .split(',')
              .map((value) => value.trim())
          : []),
      ].filter((value, index, all) => value !== '' && all.indexOf(value) === index);

      next = previous
        ? next.replace(/^APP_PREVIOUS_KEYS=.*$/m, `APP_PREVIOUS_KEYS=${keys.join(',')}`)
        : next.replace(/^APP_KEY=.*$/m, (current) => `${current}\nAPP_PREVIOUS_KEYS=${keys.join(',')}`);
    }

    // The key signs sessions and cookies: `.env` is for its owner only (Windows has no such mode). An existing file is
    // tightened before the key goes in, so the key is never written into a readable file.
    if (!existed) {
      try {
        writeFileSync(file, next, { flag: 'wx', mode: 0o600 });
      } catch (error) {
        // Created by someone else in the meantime: start over on the existing file.
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return this.handle(input);
        throw error;
      }
    } else {
      if (exposed) {
        try {
          chmodSync(file, 0o600);
        } catch (error) {
          output.error(
            `.env is readable by others and could not be made private (${(error as Error).message}). Fix its mode or owner, then run the command again.`,
          );

          return 1;
        }

        output.line('Made .env readable by its owner only.');
      }

      writeFileSync(file, next);
    }

    output.success('Application key set in .env.');
    if (old !== '')
      output.line(
        'The old key moved to APP_PREVIOUS_KEYS: sessions, encrypted cookies and signed links stay valid. Set both on every server.',
      );

    return 0;
  }
}

/** A `.env` value without its quotes. */
function unquote(value: string): string {
  const trimmed = value.trim();

  return /^(['"]).*\1$/.test(trimmed) ? trimmed.slice(1, -1) : trimmed;
}
