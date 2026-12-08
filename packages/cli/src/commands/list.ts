import type { CommandClass, CommandInput } from '../command.ts';
import { style } from '../output.ts';

/** `marmeon` without arguments: every command, grouped by namespace. */
export function printCommandList({ output }: Pick<CommandInput, 'output'>, commands: readonly CommandClass[]): void {
  output.line(`${style('bold', 'Marmeon')}  ${style('dim', 'usage: marmeon <command> [arguments] [--options]')}`);
  const visible = [...LAUNCHER, ...commands.filter((command) => !command.hidden && !launcher.has(command.command))];
  const width = Math.max(...visible.map((command) => command.command.length));
  let group: string | undefined;

  for (const command of visible.sort((a, b) => namespace(a).localeCompare(namespace(b)) || a.command.localeCompare(b.command))) {
    if (namespace(command) !== group) {
      group = namespace(command);
      output.line();
      output.line(style('yellow', group || 'Available commands'));
    }

    output.line(`  ${style('green', command.command.padEnd(width))}  ${command.description}${marker(command)}`);
  }

  output.line();
  output.line(style('yellow', 'Options for every command'));
  output.line(`  ${style('green', '--no-interaction')}  ${NO_INTERACTION}`);
}

const NO_INTERACTION = 'Ask no questions, as in CI or without a terminal';

const marker = (command: Pick<CommandClass, 'experimental'>) =>
  command.experimental === true ? ` ${style('dim', '(experimental)')}` : '';

function namespace(command: Pick<CommandClass, 'command'>): string {
  return command.command.includes(':') ? command.command.split(':')[0]! : '';
}

/** Handled by the launcher (bin/marmeon.js), listed for completeness. */
const LAUNCHER = [
  { command: 'dev', description: 'Start the development server (restarts on changes, HMR for views)' },
  { command: 'start', description: 'Start the production server (after marmeon build)' },
] as unknown as CommandClass[];

const launcher = new Set(LAUNCHER.map((command) => command.command));

/**
 * `marmeon list --json`: the commands `printCommandList` shows, with their options. `complete` is false when the app did not
 * load and only the built-ins are known; why is in `warnings`.
 */
export function printCommandListJson(
  { output }: Pick<CommandInput, 'output'>,
  commands: readonly CommandClass[],
  complete = true,
  warnings: readonly string[] = [],
): void {
  const visible = [...LAUNCHER, ...commands.filter((command) => !command.hidden && !launcher.has(command.command))];

  output.json({
    format: 1,
    complete,
    commands: visible
      .sort((a, b) => a.command.localeCompare(b.command))
      .map((command) => ({
        name: command.command,
        description: command.description,
        usage: command.usage ?? null,
        options: Object.entries(command.options ?? {}).map(([name, option]) => ({
          name,
          type: option.type,
          short: option.short ?? null,
          multiple: option.multiple === true,
          default: option.default ?? null,
        })),
        experimental: command.experimental === true,
        launcher: launcher.has(command.command),
      })),
    warnings,
  });
}

/** `marmeon <command> --help`: what the command does, its usage line and its options. */
export function printCommandHelp({ output }: Pick<CommandInput, 'output'>, command: CommandClass): void {
  output.line(`${command.description}${marker(command)}`);
  output.line();
  output.line(`Usage: marmeon ${command.command} ${command.usage ?? ''}`.trimEnd());
  output.line();
  output.line('Options:');
  const rows = Object.entries(command.options ?? {}).map(([name, option]) => {
    const flag = `${option.short ? `-${option.short}, ` : ''}--${name}${option.type === 'string' ? '=<value>' : ''}`;
    const notes = [
      option.multiple ? 'repeatable' : '',
      option.default !== undefined ? `default: ${JSON.stringify(option.default)}` : '',
    ].filter(Boolean);

    return [flag, notes.join(', ')] as const;
  });

  rows.push(['--no-interaction', NO_INTERACTION], ['-h, --help', 'Show this help']);
  const width = Math.max(...rows.map(([flag]) => flag.length));

  for (const [flag, note] of rows) output.line(`  ${note ? `${flag.padEnd(width)}  ${note}` : flag}`);
}
