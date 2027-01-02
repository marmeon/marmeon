/**
 * Arguments are masked one by one, then the joined line as text. The command word stays out: `auth:prune-tokens` reads
 * like a sensitive name with its value. After a sensitive flag the next argument is always masked, since a secret may
 * start with `-`. See docs/scheduling.md#running-the-scheduler.
 */
import type { CommandClass } from 'marmeon';
import { REDACTED, type Redactor } from '@marmeon/core';
import type { JobClass } from '@marmeon/queue';
import type { CallableTaskClass, TaskDefinition } from './task.ts';

const COMMAND_NAME = /^\w[\w.-]*(?::\w[\w.-]*)*$/;
const NAMED = /^-*(\w[\w.[\]-]*)\s*[=:]\s*/; // `--name=rest`, `NAME=rest`, `Header: rest`
const FLAG = /^-+(\w[\w.[\]-]*)$/;
// Nothing with a letter or digit came yet: the value is still awaited.
const NO_VALUE = /^[^\p{L}\p{N}]*(?:(?:Bearer|Basic)\s*)?$/iu;

const NOT_LETTER_OR_DIGIT = /^[^\p{L}\p{N}]$/u;
const NAME_CHARACTER = /^[\w.[\]-]$/;
const SCHEME = /(?:Bearer|Basic)$/i;
const NAME_PUNCTUATION = /^[_.\]-]$/;
// The redactor's own patterns read 64 characters on each side of a sensitive word.
const LONGEST_NAME = 160;
const PROBE = 'next';

/**
 * Whether a masked argument ends in what announces a value: `Bearer`, or a sensitive name, whatever stands after it. The
 * line no longer holds it, so the text masking of the line cannot see it. Read from the end by character, so that no input
 * makes it slow.
 */
function announces(argument: string, redactor: Redactor): boolean {
  let end = argument.length;

  while (end > 0 && NOT_LETTER_OR_DIGIT.test(argument[end - 1]!)) end--;
  if (SCHEME.test(argument.slice(Math.max(0, end - 6), end))) return true;
  // An added name may end in punctuation (`x_key_`).
  let punctuated = end;

  while (punctuated - end < LONGEST_NAME && NAME_PUNCTUATION.test(argument[punctuated] ?? '')) punctuated++;

  for (let start = end - 1; start >= 0 && end - start <= LONGEST_NAME && NAME_CHARACTER.test(argument[start]!); start--) {
    const startsName = start === 0 || !/\w/.test(argument[start - 1]!);

    if (startsName && [end, punctuated].some((to) => redactor.isSensitive(argument.slice(start, to)))) return true;
  }

  return false;
}

/**
 * Whether a quote may stand open, so that the text masking would take what follows: an escaped quote, an odd number of one
 * kind, or a word put after the argument that the redactor hides (nested quotes).
 */
function leavesQuoteOpen(argument: string, redactor: Redactor): boolean {
  if (!/["']/.test(argument)) return false;
  if (/\\["']/.test(argument) || [`"`, `'`].some((quote) => argument.split(quote).length % 2 === 0)) return true;

  return !redactor.text(`${argument} ${PROBE}`).endsWith(PROBE);
}

/** What one argument shows; `next`: the following argument is its value. */
function read(argument: string, redactor: Redactor): { shown: string; next: boolean } {
  const flag = FLAG.exec(argument);

  if (flag) return { shown: argument, next: redactor.isSensitive(flag[1]!) };
  let prefix = '';
  let value = argument;

  for (let match = NAMED.exec(value); match; match = NAMED.exec(value)) {
    prefix += match[0];
    value = value.slice(match[0].length);
    if (redactor.isSensitive(match[1]!)) return { shown: value === '' ? prefix : prefix + REDACTED, next: NO_VALUE.test(value) };
  }

  return { shown: argument, next: false };
}

function maskArguments(args: readonly string[], redactor: Redactor): string {
  const shown: string[] = [];
  let isValue = false;
  let keyBegun = false;

  for (const argument of args) {
    const own = read(argument, redactor);

    const masked: boolean = isValue || own.shown !== argument;

    shown.push(isValue ? REDACTED : own.shown);
    keyBegun ||= argument.includes('-----BEGIN');
    // Everything after an open quote or the start of a PEM key is still the value.
    if (masked && (keyBegun || leavesQuoteOpen(argument, redactor))) break;
    isValue = own.next || (isValue && NO_VALUE.test(argument)) || (masked && announces(argument, redactor));
  }

  return redactor.text(shown.join(' '));
}

/** A command line as it may be shown. A `command` given with arguments in it is split at whitespace. */
export function displayCommand(command: string, args: readonly string[], redactor: Redactor): string {
  const [word = '', ...rest] = command.trim().split(/\s+/);

  if (!COMMAND_NAME.test(word)) return maskArguments([word, ...rest, ...args], redactor);
  const others = [...rest, ...args];

  return others.length === 0 ? word : `${word} ${maskArguments(others, redactor)}`;
}

const commandOf = (definition: TaskDefinition): string =>
  typeof definition.target === 'string' ? definition.target : (definition.target as CommandClass).command;

/** A hand-written name is free text; job and class names come from code and are shown as they are. */
export function displayNameOf(definition: TaskDefinition, redactor: Redactor): string {
  if (definition.name) return redactor.text(definition.name);
  switch (definition.kind) {
    case 'job':
      return (definition.target as JobClass).job;
    case 'command':
      return displayCommand(commandOf(definition), definition.args, redactor);
    case 'call':
      return (definition.target as CallableTaskClass).name;
  }
}

/** A task's summary as it may be shown: the payload of a `static encrypted` job never. */
export function displaySummaryOf(definition: TaskDefinition, redactor: Redactor): string {
  switch (definition.kind) {
    case 'job': {
      const job = definition.target as JobClass;
      const { payload } = definition;

      if (!payload || Object.keys(payload).length === 0) return `job ${job.job}`;
      const shown = job.encrypted ? String(redactor.payload(payload, true)) : redactor.text(JSON.stringify(payload));

      return `job ${job.job} ${shown}`;
    }

    case 'command':
      return `command ${displayCommand(commandOf(definition), definition.args, redactor)}`;
    case 'call':
      return `call ${(definition.target as CallableTaskClass).name}`;
  }
}
