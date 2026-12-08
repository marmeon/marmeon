import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { CommandArgumentsError, type Container } from '@marmeon/core';
import { withCode } from '@marmeon/core/internal';
import type { Output } from './output.ts';
import { noPrompt, type Prompt } from './prompt.ts';

/**
 * What a command's `handle()` is given. Built by `marmeon` and `app.command()`, not by an app: a later release may add a member.
 * See docs/console.md#writing-commands.
 */
export interface CommandInput {
  /** Positional arguments after the command name. */
  readonly args: readonly string[];
  readonly options: Readonly<Record<string, string | boolean | (string | boolean)[] | undefined>>;
  readonly output: Output;
  /** The directory `marmeon` runs in — the app root. */
  readonly root: string;
  /**
   * Runs another `marmeon` command in a fresh process — one that boots the app anew, e.g. `route:types` after a
   * generator added a module. Its output goes to this console; resolves with its exit code.
   */
  readonly spawn: (...args: string[]) => Promise<number>;
  /**
   * Asks the person at the terminal, where there is one: `prompt.interactive` is false without a terminal, in CI and with
   * `--no-interaction`, and a command then takes its answer from options or fails with what to pass. See docs/console.md#asking-a-question.
   */
  readonly prompt: Prompt;
}

/**
 * A console command: a class with `static command`, `handle()` and constructor injection, like a controller. Returning a
 * number sets the exit code. See docs/console.md#writing-commands.
 */
export interface Command {
  handle(input: CommandInput): void | number | Promise<void | number>;
}

export interface CommandClass {
  new (...args: any[]): Command;
  readonly command: string;
  readonly description: string;
  /** Shown in help, e.g. `<Name> --module=<module>`. */
  readonly usage?: string;
  readonly options?: ParseArgsOptionsConfig;
  /**
   * Whether the application must boot first (default: true). Generators and
   * tooling set this to false, so they work without a valid `.env`. `'build'`: the app as `marmeon build` has it — every
   * provider registered, none booted, no runtime secret needed (`route:types`). Read for the CLI's built-in commands, which it
   * knows before the app boots.
   */
  readonly boots?: boolean | 'build';
  /** Hidden from `marmeon list`. */
  readonly hidden?: boolean;
  /**
   * Whether the command may change in any minor version. `marmeon list` and `--help` say so, and the package's API snapshot
   * lists it apart. See docs/releases.md#experimental.
   */
  readonly experimental?: boolean;
}

/** Names `main.ts` and the launcher (`bin/marmeon.js`) handle before they look anything up. */
const LAUNCHED = new Set(['dev', 'start']);
const RESERVED = new Set(['list', 'help', ...LAUNCHED]);

/** The names marmeon answers itself — a command cannot take them. */
export const RESERVED_COMMANDS: readonly string[] = [...RESERVED];

export const isReservedCommand = (name: string): boolean => RESERVED.has(name);

/** A command name is taken twice, or is one marmeon answers itself (`list`, `help`, `dev`, `start`) — the app cannot tell which command `marmeon <name>` means. */
export class CommandSetupError extends Error {
  override name = 'CommandSetupError';
}

/** All commands the app knows: built-ins, providers' `static commands` and modules' `commands`. */
export class CommandRegistry {
  readonly #commands = new Map<string, { readonly command: CommandClass; readonly source: string }>();

  /**
   * Registers `commands`; adding the same class again is a no-op, a different class under a taken name throws a
   * `CommandSetupError` naming both classes and their `source` (a package or module), so no package silently takes over
   * an app's command. Packages list their commands as `static commands` on their provider; commands added in `boot()` run,
   * but `marmeon build` and `make:command` do not see them. See docs/package-commands.md#commands.
   */
  add(commands: readonly CommandClass[], source = 'a package'): this {
    for (const command of commands) {
      if (isReservedCommand(command.command)) {
        const who = LAUNCHED.has(command.command) ? 'is handled by the launcher' : "is marmeon's own command";

        throw new CommandSetupError(
          withCode('K8', `"${command.command}" ${who} — ${command.name} (${source}) cannot use it. Rename it.`),
        );
      }

      if (command.options && 'no-interaction' in command.options) {
        throw new CommandSetupError(
          withCode(
            'K8',
            `${command.name} (${source}) declares the option "no-interaction", which every command has: marmeon takes it before the command sees it. Rename the option.`,
          ),
        );
      }

      const taken = this.#commands.get(command.command);

      if (!taken) {
        this.#commands.set(command.command, { command, source });
      } else if (taken.command !== command) {
        throw new CommandSetupError(
          withCode(
            'K8',
            `Two commands are named "${command.command}": ${taken.command.name} (${taken.source}) and ${command.name} (${source}). Rename one — its static command is how marmeon finds it.`,
          ),
        );
      }
    }

    return this;
  }

  get(name: string): CommandClass | undefined {
    return this.#commands.get(name)?.command;
  }

  /** Which command has `name`, and where it comes from — what `make:command` checks a new name against. */
  owner(name: string): { readonly command: CommandClass; readonly source: string } | undefined {
    return this.#commands.get(name);
  }

  all(): CommandClass[] {
    return [...this.#commands.values()].map((entry) => entry.command).sort((a, b) => a.command.localeCompare(b.command));
  }
}

/** The arguments do not fit the command — the message says what, and how the command is used. `marmeon` exits with 2 for it, thrown by `handle()` as well as by the option parser. */
export { CommandArgumentsError };

/**
 * Whether `argv` asks for the command's help: `--help` or `-h` before a `--`, unless the command declares an option of that name itself.
 * Without `Command`, a built-in the CLI knows before the app boots is not at hand yet — any `--help`/`-h` counts.
 */
export function wantsHelp(argv: readonly string[], Command?: CommandClass): boolean {
  const end = argv.indexOf('--');
  const flags = end === -1 ? argv : argv.slice(0, end);
  const options = Object.entries(Command?.options ?? {});
  const own = (flag: string) => options.some(([name, option]) => (flag === '--help' ? name === 'help' : option.short === 'h'));

  return flags.some((flag) => (flag === '--help' || flag === '-h') && !own(flag));
}

/** Splits `argv` into positionals and the options `Command` declares (unknown options are an error). */
export function parseCommandArgs(
  Command: CommandClass,
  argv: readonly string[],
  name = Command.command,
): Pick<CommandInput, 'args' | 'options'> {
  try {
    const parsed = parseArgs({ args: [...argv], options: Command.options ?? {}, allowPositionals: true, strict: true });

    return { args: parsed.positionals, options: parsed.values };
  } catch (error) {
    // Only the caller's mistakes: a broken option definition is the command's own bug and stays what it is.
    const code = (error as { code?: unknown }).code;

    if (typeof code !== 'string' || !code.startsWith('ERR_PARSE_ARGS_')) throw error;
    throw new CommandArgumentsError(`${(error as Error).message}\nUsage: marmeon ${name} ${Command.usage ?? ''}`.trimEnd());
  }
}

/**
 * Runs `Command` with `argv` — built through `container` (constructor injection), as `marmeon <command>` does: the
 * scheduler runs `s.command(…)` tasks this way, each in a scope of its own. Without a `prompt` nothing is asked. Resolves with the exit code.
 */
export async function runCommand(
  container: Container,
  Command: CommandClass,
  argv: readonly string[],
  context: Pick<CommandInput, 'output' | 'root' | 'spawn'> & { readonly prompt?: Prompt },
): Promise<number> {
  const input = parseCommandArgs(Command, argv);
  const command = container.make(Command as never) as Command;
  const code = await command.handle({ prompt: noPrompt, ...input, ...context });

  return typeof code === 'number' ? code : 0;
}
