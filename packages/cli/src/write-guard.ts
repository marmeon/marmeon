import { refusedOverwrite, refusedWrite } from '@marmeon/core/internal';
import type { CommandInput } from './command.ts';

/**
 * Says so and returns `true` when writing any of `files` would go through a link out of the project (a cloned repository can
 * carry one) or one of the files is a link to nothing: the caller writes nothing then. Checked for all files before the first write.
 */
export function leavesProject(input: Pick<CommandInput, 'root' | 'output'>, files: readonly string[]): boolean {
  return says(input, refusedWrite(input.root, files));
}

/**
 * Says so and returns `true` when one of `files` exists and is a link, has other hard links or is no regular file, and `--force`
 * would overwrite it: a link at the name is not followed, and a hard link has no path to check. Call it with `--force` only, for
 * the files the command overwrites, before the first write.
 */
export function refusesOverwrite(input: Pick<CommandInput, 'root' | 'output'>, files: readonly string[]): boolean {
  return says(input, refusedOverwrite(input.root, files));
}

function says(input: Pick<CommandInput, 'output'>, message: string | undefined): boolean {
  if (message === undefined) return false;
  input.output.error(message);

  return true;
}
