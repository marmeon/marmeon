import { realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApplication } from '../application.ts';
import { Container } from '../container.ts';
import { ConfigError, defineConfig, loadEnv, resolveConfig, type ConfigOf } from './config.ts';
import { env } from './env.ts';
import type { StandardSchemaV1 } from './standard-schema.ts';
import { tempDir } from '../../../../scripts/test/temp-dir.js';

export const AppConfig = defineConfig('app', {
  env: env({
    APP_NAME: env.string(),
    APP_URL: env.url(),
    PORT: env.integer().default(3000),
  }),
  resolve: (e) => ({ name: e.APP_NAME, url: e.APP_URL, port: e.PORT }),
});
export type AppConfig = ConfigOf<typeof AppConfig>;

const MailConfig = defineConfig('mail', {
  env: env({ MAIL_FROM: env.email() }),
  resolve: (e) => ({ from: e.MAIL_FROM }),
});

// Top-level on purpose: the injection transform derives `inject = [AppConfig]` from the constructor.
export class ShowTitleController {
  readonly #config: AppConfig;
  constructor(config: AppConfig) {
    this.#config = config;
  }

  handle() {
    return `${this.#config.name} on port ${this.#config.port}`;
  }
}

const valid = { APP_NAME: 'Marmeon', APP_URL: 'http://localhost:3000' };

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }

  throw new Error('expected a rejection');
}

describe('configuration', () => {
  it('validates, transforms and resolves typed configuration', async () => {
    const resolved = await resolveConfig([AppConfig], { ...valid, PORT: '8080' });

    expect(resolved.get(AppConfig)).toEqual({ name: 'Marmeon', url: 'http://localhost:3000', port: 8080 });
  });

  it('applies schema defaults', async () => {
    expect((await resolveConfig([AppConfig], valid)).get(AppConfig)).toMatchObject({ port: 3000 });
  });

  it('reports every problem across all definitions at once', async () => {
    const error = await rejection(
      resolveConfig([AppConfig, MailConfig], { APP_URL: 'not a url', PORT: 'eighty', MAIL_FROM: 'nope' }),
    );

    expect(error).toBeInstanceOf(ConfigError);
    expect(error.message.split('\n').filter((line) => line.startsWith('  • '))).toEqual([
      '  • app: APP_NAME — APP_NAME is required.',
      '  • app: APP_URL — APP_URL must be a URL starting with http:// or https://.',
      '  • app: PORT — PORT must be a whole number.',
      '  • mail: MAIL_FROM — MAIL_FROM must be an e-mail address.',
    ]);
  });

  it('accepts any Standard Schema, including async ones', async () => {
    const asyncSchema: StandardSchemaV1<unknown, { TOKEN: string }> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: async (value) => ({ value: { TOKEN: String((value as Record<string, string>).TOKEN) } }),
      },
    };
    const Secrets = defineConfig('secrets', { env: asyncSchema, resolve: (env) => env.TOKEN });

    expect((await resolveConfig([Secrets], { TOKEN: 'abc' })).get(Secrets)).toBe('abc');
  });
});

describe('loadEnv', () => {
  it('layers .env, .env.{mode} and the real environment, without touching process.env', () => {
    const root = realpathSync(tempDir('marmeon-env-'));

    writeFileSync(join(root, '.env'), 'A=from-env\nB=from-env\n# comment\nQUOTED="x y"\n');
    writeFileSync(join(root, '.env.test'), 'B=from-env-test\nC=from-env-test\n');

    const env = loadEnv(root, 'test', { C: 'from-real-environment' });

    expect(env).toEqual({ A: 'from-env', B: 'from-env-test', C: 'from-real-environment', QUOTED: 'x y' });
    expect(process.env.QUOTED).toBeUndefined();
  });
});

describe('createApplication — configuration', () => {
  it('binds configuration as tokens, so it is constructor-injected', async () => {
    const app = await createApplication({ root: tmpdir(), discover: false, config: [AppConfig] }, { env: valid });

    expect(app.container.make(ShowTitleController).handle()).toBe('Marmeon on port 3000');
  });

  it('fails before anything boots, with the full list of problems and no stack noise', async () => {
    let booted = false;

    class Provider {
      boot() {
        booted = true;
      }
    }
    const error = await rejection(
      createApplication({ root: tmpdir(), discover: false, config: [AppConfig], providers: [Provider] }, { env: {} }),
    );

    expect(error).toBeInstanceOf(ConfigError);
    expect(error.stack).toBe(`ConfigError: ${error.message}`);
    expect(booted).toBe(false);
  });
});

// Never called: only the types matter.
export function typeLevelTests(): void {
  const container = new Container();
  const port: number = container.make(AppConfig).port;
  // @ts-expect-error — PORT is read as a number.
  const text: string = container.make(AppConfig).port;

  defineConfig('x', {
    env: env({ FLAG: env.string() }),
    // @ts-expect-error — the schema has no MISSING key.
    resolve: (e) => e.MISSING,
  });
  void port;
  void text;
}

describe('resolveConfig — what is thrown, and the messages of another library', () => {
  const secret = 'hunter2-secret';
  const hidden = (className: string) =>
    `its env schema or resolve() threw (${className}). The error's text is hidden, because it may quote a value; only a ConfigError keeps its text (docs/configuration.md#errors-from-your-own-code).`;
  const schema = (validate: (value: unknown) => unknown, vendor = 'vendor-x') =>
    ({ '~standard': { version: 1, vendor, validate } }) as unknown as StandardSchemaV1<unknown, string>;
  const definition = (validate: (value: unknown) => unknown, vendor?: string) =>
    defineConfig('vendor', { env: schema(validate, vendor), resolve: (e) => e });
  const failure = (config: Parameters<typeof resolveConfig>[0], environment: Record<string, string> = {}) =>
    resolveConfig(config, environment).then(
      () => {
        throw new Error('the start went on');
      },
      (error: unknown) => error as Error,
    );
  const throwing = (): never => {
    throw new SyntaxError(secret, { cause: new Error(secret) });
  };

  it.each([
    ['a schema that throws', definition(throwing)],
    ['a schema that rejects', definition(async () => throwing())],
    [
      'a getter of its answer that throws',
      definition(() => ({
        get issues() {
          return throwing();
        },
      })),
    ],
    [
      'a getter of an issue that throws',
      definition(
        () => ({
          issues: [
            {
              get message() {
                return throwing();
              },
            },
          ],
        }),
        'marmeon',
      ),
    ],
    ['a resolve that throws', defineConfig('vendor', { env: env({}), resolve: throwing })],
  ])('%s is a line of the definition with the class only, next to the other problems', async (_what, config) => {
    const error = await failure([config, MailConfig]);

    expect(error).toBeInstanceOf(ConfigError);
    expect(error.message).toContain(`\n  • vendor: ${hidden('SyntaxError')}\n  • mail: MAIL_FROM — `);
    expect(error.message).not.toContain(secret);
    expect(error.cause).toBeUndefined();
    expect(error.stack).not.toContain(secret);
  });

  it('a thrown ConfigError, of a subclass too, is the error of the start as it is', async () => {
    class OwnError extends ConfigError {}
    const own = new OwnError('the text of the app');
    const fails = (): never => {
      throw own;
    };

    for (const config of [
      definition(fails),
      defineConfig('vendor', { env: env({}), resolve: fails }),
      defineConfig('vendor', { env: env({ A: env.string().optional() }).check(fails, 'bad', 'A'), resolve: (e) => e }),
    ])
      expect(await failure([config])).toBe(own);
  });

  it.each([
    [{ type: 'url', code: 'other' }, 'valibot', 'refused by valibot (url).'],
    [{ code: 'invalid_format' }, 'zod', 'refused by zod (invalid_format).'],
    [{ type: secret + ' x', code: 'too_small' }, 'valibot', 'refused by valibot (too_small).'],
    [{ type: 'a'.repeat(42), code: 7 }, 'valibot', 'refused by valibot.'],
    [{}, 'valibot', 'refused by valibot.'],
    [{ type: 'url' }, 'no name!', 'refused by its schema (url).'],
    [{}, '', 'refused by its schema.'],
  ])('of an issue %j of %j, only the kind of check is shown', async (extra, vendor, text) => {
    const error = await failure([definition(() => ({ issues: [{ message: secret, path: ['ACCOUNT'], ...extra }] }), vendor)]);

    expect(error.message).toContain(
      `\n  • vendor: ACCOUNT — ${text} The library's message is hidden, because it may quote the value (docs/configuration.md#messages-of-another-library).\n`,
    );
    expect(error.message).not.toContain(secret);
  });

  const lineOf = async (path: unknown[], vendor = 'valibot', environment: Record<string, string> = {}) => {
    const config = definition(() => ({ issues: [{ message: 'wrong', path }] }), vendor);
    const error = await resolveConfig([config], environment).then(
      () => undefined,
      (caught: unknown) => caught as Error,
    );

    return error!.message.split('\n')[1]!;
  };

  it('names the variable only, not a key taken from its value', async () => {
    expect(await lineOf(['ACCOUNTS', secret])).toMatch(/^ {2}• vendor: ACCOUNTS — refused by valibot\./);
    expect(await lineOf([{ key: 'ACCOUNTS' }, { key: secret }])).toMatch(/^ {2}• vendor: ACCOUNTS — refused by valibot\./);
  });

  it.each([[[secret]], [[{ key: secret }, 'HOST']], [[0]]])('names no variable for the path %j', async (path) => {
    expect(await lineOf(path)).toMatch(/^ {2}• vendor: refused by valibot\./);
  });

  it('names no unset key that a value holds, even when it is formed like a variable name', async () => {
    const environment = { ACCOUNTS: '{"HUNTER2_SECRET":1}' };

    expect(await lineOf(['HUNTER2_SECRET'], 'valibot', environment)).toMatch(/^ {2}• vendor: refused by valibot\./);
  });

  it('omits the advice to set variables when every line is a definition that threw', async () => {
    const threw = defineConfig('vendor', { env: env({}), resolve: throwing });
    const advice = 'Set or rename these variables in the environment or in .env (see .env.example).';
    const alone = await failure([threw]);

    expect(alone.message).toMatch(/\n {2}• vendor: its env schema or resolve\(\) threw \(SyntaxError\)\..+\)\.$/);
    expect(alone.message).not.toContain(advice);
    expect((await failure([threw, MailConfig])).message.endsWith(`\n${advice}`)).toBe(true);
    const check = defineConfig('vendor', { env: env({ MAIL_FROM: env.string().check(throwing, 'bad') }), resolve: (e) => e });
    const checked = await failure([check], { MAIL_FROM: 'x' });

    expect(checked.message).toContain('• vendor: MAIL_FROM — its check threw (SyntaxError).');
    expect(checked.message.endsWith(`\n${advice}`)).toBe(true);
  });

  it('names a variable that is missing, and a set one whatever its form', async () => {
    expect(await lineOf(['API_KEY'])).toMatch(/^ {2}• vendor: API_KEY — refused/);
    // A JavaScript caller's own `env` may hold more than strings.
    expect(await lineOf(['API_KEY'], 'valibot', { PORT: 3000 } as never)).toMatch(/^ {2}• vendor: API_KEY — refused/);
    expect(await lineOf(['npm_config_key'], 'valibot', { npm_config_key: 'x' })).toMatch(
      /^ {2}• vendor: npm_config_key — refused/,
    );
  });

  it('keeps the whole path of an issue of marmeon', async () => {
    expect(await lineOf(['accounts', 'first'], 'marmeon')).toBe('  • vendor: accounts.first — wrong');
  });

  it('keeps the messages of env()', async () => {
    const config = defineConfig('vendor', { env: env({ A: env.string().required('Set it like this') }), resolve: (e) => e });

    expect((await failure([config])).message).toContain('• vendor: A — Set it like this');
  });
});
