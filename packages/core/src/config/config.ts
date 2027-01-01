import { withCode } from '../error-codes.ts';
import { join } from 'node:path';
import { readEnvFile } from '../env-file.ts';
import { ConfigError } from '../environment.ts';
import type { Token } from '../token.ts';
import { DEFINITION_THREW, hiddenThrow, isConfigError, isThrownIssue, VARIABLE_NAME } from './env.ts';
import { issuePath, type InferOutput, type StandardIssue, type StandardSchemaV1 } from './standard-schema.ts';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * A validated, typed piece of configuration — also a container token, so with a same-named type
 * (`export type AppConfig = ConfigOf<typeof AppConfig>`) it is injected like any service.
 * See docs/configuration.md#defining-configuration.
 */
export interface ConfigDefinition<T> extends Token<T> {
  readonly env: StandardSchemaV1;
  readonly resolve: (env: any) => T;
}

export type ConfigOf<Definition> = Definition extends ConfigDefinition<infer T> ? T : never;

/**
 * Defines a validated, typed piece of configuration: `env` names the variables, `resolve` builds the value — a container
 * token, injected like any service. See docs/configuration.md#defining-configuration.
 */
export function defineConfig<const Schema extends StandardSchemaV1, T>(
  name: string,
  definition: { env: Schema; resolve: (env: InferOutput<Schema>) => T },
): ConfigDefinition<T> {
  return Object.freeze({ key: Symbol(`config:${name}`), name, env: definition.env, resolve: definition.resolve });
}

// The start's error lives beside `NODE_ENV`'s check (an unknown `NODE_ENV` fails with it too).
export { ConfigError };

/**
 * Reads `.env`, then `.env.{mode}` on top (e.g. `.env.test`); variables from the real environment win over both.
 * Parsed with `util.parseEnv`, so `process.env` itself is never modified.
 *
 * `NODE_ENV` follows the one resolution of `@marmeon/core/environment`: the real environment's, else the base
 * `.env`'s — which is also what picks `.env.{mode}` when `mode` is not given. `.env.{mode}` never sets `NODE_ENV`.
 */
export function loadEnv(root: string, mode?: string, environment: Env = process.env): Env {
  const base = readEnvFile(join(root, '.env'));
  const chosen = mode ?? (environment.NODE_ENV || base.NODE_ENV || undefined);
  const { NODE_ENV: _ignored, ...overlay } = chosen ? readEnvFile(join(root, `.env.${chosen}`)) : {};

  return { ...base, ...overlay, ...environment };
}

/**
 * Validates every definition against `env` and resolves it. Collects *all*
 * problems across all definitions before failing, so one start shows everything
 * that needs fixing instead of one variable at a time.
 */
export async function resolveConfig(
  definitions: readonly ConfigDefinition<unknown>[],
  env: Env,
): Promise<Map<ConfigDefinition<unknown>, unknown>> {
  const { resolved, problems } = await validateConfig(definitions, env);

  if (problems.size > 0) throw invalidConfiguration(problems);

  return resolved;
}

// Issues the framework's own packages write around a schema of another library: their texts quote no value.
const OWN_ISSUES = new WeakSet<StandardIssue>();

/** @internal An issue whose `message` the start prints, whichever library's schema it is added to. */
export function ownIssue(message: string): StandardIssue {
  const issue: StandardIssue = { message };

  OWN_ISSUES.add(issue);

  return issue;
}

// A vendor or a kind of check is printed only when it looks like a name, never like a value.
const NAME = /^[a-z][a-z0-9_-]{0,40}$/i;
const isName = (text: unknown): text is string => typeof text === 'string' && NAME.test(text);

/** What replaces the message of another library, which may quote the value. */
function refusal(vendor: unknown, issue: StandardIssue): string {
  const { type, code } = issue as { readonly type?: unknown; readonly code?: unknown };
  const kind = [type, code].find(isName);
  const by = isName(vendor) ? vendor : 'its schema';

  return `refused by ${by}${kind === undefined ? '' : ` (${kind})`}. The library's message is hidden, because it may quote the value (docs/configuration.md#messages-of-another-library).`;
}

/**
 * The variable an issue of another library is about. Keys below it can come from the value (a record in parsed JSON), and
 * so can a first key that is not set: it is named only when it is formed like a variable's name and no value holds it.
 */
function variableOf(issue: StandardIssue, env: Env): string {
  const segment = issue.path?.[0];
  const key = typeof segment === 'object' ? segment.key : segment;

  if (typeof key !== 'string') return '';
  if (Object.hasOwn(env, key)) return key;

  return VARIABLE_NAME.test(key) && !Object.values(env).some((value) => typeof value === 'string' && value.includes(key))
    ? key
    : '';
}

/**
 * Validates every definition against `env` without failing: the resolved values, the problems of every definition that
 * did not validate (`  • name: VARIABLE — message` per issue), and in `thrown` those of them that come from a throw.
 * `createApplication` in the build phase binds the valid ones and leaves the others unavailable — the build needs no runtime
 * secrets — unless something threw. A thrown `ConfigError` goes on as it is.
 */
export async function validateConfig(
  definitions: readonly ConfigDefinition<unknown>[],
  env: Env,
): Promise<{
  resolved: Map<ConfigDefinition<unknown>, unknown>;
  problems: Map<ConfigDefinition<unknown>, string[]>;
  thrown: Map<ConfigDefinition<unknown>, string[]>;
}> {
  const resolved = new Map<ConfigDefinition<unknown>, unknown>();
  const problems = new Map<ConfigDefinition<unknown>, string[]>();
  const thrown = new Map<ConfigDefinition<unknown>, string[]>();

  for (const definition of definitions) {
    try {
      const schema = definition.env['~standard'];
      const result = await schema.validate(env);

      if (!result.issues) {
        resolved.set(definition, definition.resolve(result.value));
        continue;
      }

      const lines: string[] = [];
      const threw: string[] = [];

      for (const issue of result.issues) {
        const trusted = schema.vendor === 'marmeon' || OWN_ISSUES.has(issue);
        const path = trusted ? issuePath(issue) : variableOf(issue, env);
        const message = trusted ? issue.message : refusal(schema.vendor, issue);
        const line = `  • ${definition.name}: ${path ? `${path} — ` : ''}${message}`;

        lines.push(line);
        if (isThrownIssue(issue)) threw.push(line);
      }

      problems.set(definition, lines);
      if (threw.length > 0) thrown.set(definition, threw);
    } catch (error) {
      if (isConfigError(error)) throw error;
      const line = `  • ${definition.name}: ${hiddenThrow('definition', error)}`;

      problems.set(definition, [line]);
      thrown.set(definition, [line]);
    }
  }

  return { resolved, problems, thrown };
}

/** The error a start fails with: every problem of every definition at once. */
export function invalidConfiguration(problems: ReadonlyMap<ConfigDefinition<unknown>, readonly string[]>): ConfigError {
  const lines = [...problems.values()].flat();
  // A definition that threw names no variable, so with nothing else listed there is none to set.
  const advice = lines.every((line) => line.includes(DEFINITION_THREW))
    ? ''
    : '\nSet or rename these variables in the environment or in .env (see .env.example).';
  const error = new ConfigError(
    withCode('K6', `Invalid configuration — the application cannot start:\n${lines.join('\n')}${advice}`),
  );

  error.stack = `${error.name}: ${error.message}`; // the location of the throw is noise here

  return error;
}
