import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { ConfigError, env, resolveConfig } from '@marmeon/core';
import { DatabaseConfig, defineConnection, describeConnection } from './config.ts';

describe('defineConnection: a driver that is not exactly sqlite, pgsql or mysql', () => {
  it.each(['sqlite3', 'MySQL', 'mariadb', 'pgsql ', 'postgres', ''])(
    'refuses %j (D29) and does not make it a Postgres connection',
    (driver) => {
      const connection = defineConnection('reporting', {
        env: env({}),
        resolve: () => ({ driver, url: 'postgres://u:p@127.0.0.1/db' }) as never,
      });

      expect(() => connection.resolve({})).toThrow(
        new ConfigError(
          '[marmeon:D29] The connection "reporting" names a driver that Marmeon does not know; use sqlite, pgsql or mysql.',
        ),
      );
    },
  );
});

describe('describeConnection: a password with @ or /', () => {
  it.each([
    ['postgres://app:p@ss/w0rd@db/shop', 'pgsql postgres://app:***@db/shop'],
    ['postgres://app:pa/ss@db:5433/shop', 'pgsql (invalid URL)'],
    ['postgres://app:p%40ss%2Fw0rd@db/shop', 'pgsql postgres://app:***@db/shop'],
    [
      'postgres://app:a@b@c@[::1]:5432/shop?password=x9&sslmode=require',
      'pgsql postgres://app:***@[::1]:5432/shop?sslmode=require',
    ],
    ['postgres://token_svc:pw@pass-db:5432/shop', 'pgsql postgres://token_svc:***@pass-db:5432/shop'],
    ['postgres://:p@ss@db/shop', 'pgsql postgres://:***@db/shop'],
  ])('masks the password of %s whole', (url, expected) => {
    expect(describeConnection({ driver: 'pgsql', url })).toBe(expected);
  });
});

describe('describeConnection: a URL that is not scheme://host/…', () => {
  // `postgres:app:pw@h/db` has an opaque path and no host: it parses, and the password stays in the text a masking would see.
  it.each([
    'postgres:app:hunter2x@127.0.0.1/app',
    'postgres:///app?password=hunter2x',
    'mysql:app:hunter2x@127.0.0.1/app',
    'app:hunter2x@tcp(127.0.0.1)/app',
    'mysql://app:hunter2x@127.0.0.1/app',
  ])('says nothing of %s for the driver whose scheme it lacks', (url) => {
    for (const driver of ['pgsql', 'mysql'] as const) {
      const text = describeConnection({ driver, url });

      expect(text, `${driver} ${url}`).not.toContain('hunter2x');
    }
  });

  it.each([
    ['pgsql', 'postgres:app:hunter2x@127.0.0.1/app'],
    ['pgsql', 'app:hunter2x@tcp(127.0.0.1)/app'],
    ['pgsql', 'mysql://app:hunter2x@127.0.0.1/app'],
    ['mysql', 'mysql:app:hunter2x@127.0.0.1/app'],
    ['mysql', 'app:hunter2x@tcp(127.0.0.1)/app'],
    ['mysql', 'postgres://app:hunter2x@127.0.0.1/app'],
  ] as const)('is %s (invalid URL) for %s', (driver, url) => {
    expect(describeConnection({ driver, url })).toBe(`${driver} (invalid URL)`);
  });

  it.each(['postgres:///app?host=/var/run/postgresql', 'postgresql:///app?host=/var/run/postgresql'])(
    'keeps the libpq socket form %s, which has no host',
    (url) => {
      const text = describeConnection({ driver: 'pgsql', url });

      expect(text).toBe(`pgsql ${new URL(url).href.replace('%2F', '/')}`.replaceAll('%2F', '/'));
      expect(text).not.toContain('invalid');
    },
  );

  it('keeps the socket form with a password in the query string masked out', () => {
    expect(
      describeConnection({ driver: 'pgsql', url: 'postgres:///app?host=/var/run/postgresql&password=hunter2x' }),
    ).not.toContain('hunter2x');
  });

  it.each(['postgres:///app:hunter2x@h/db', 'postgres:///app@h/db?host=/tmp', 'postgres:///app?host=socket'])(
    'refuses %s as no URL of a server, and shows no password',
    (url) => {
      const text = describeConnection({ driver: 'pgsql', url });

      expect(text).toBe('pgsql (invalid URL)');
    },
  );

  it.each([
    'postgres:///app%3Ahunter2x%40h/db?host=/tmp',
    'postgres:///app%3ahunter2x%40h/db?host=/tmp',
    'postgres:///app%3Ahunter2x%40h/db',
    'postgres://us/er:hunter2x@db/shop',
    'postgres://us/er%3Ahunter2x%40db/shop',
    'postgres:///app:hunter2x/db?host=/tmp',
    'postgres://db/app:hunter2x',
    'postgres://db/%E0%A4%A?host=/tmp',
    'postgres://a:b@db/x%3Ahunter2x%40h',
    'postgres://a:b@db/x%3ahunter2x%40h',
  ])('refuses %s: `@` or `:` in the decoded path, or a path that does not decode, hides userinfo', (url) => {
    expect(describeConnection({ driver: 'pgsql', url })).toBe('pgsql (invalid URL)');
    expect(describeConnection({ driver: 'mysql', url: url.replace('postgres:', 'mysql:') })).toBe('mysql (invalid URL)');
  });

  it.each([
    ['postgres://app@[::1]:5432/shop', 'pgsql postgres://app@[::1]:5432/shop'],
    ['postgres://db/shop%20two', undefined],
  ])('still shows %s', (url, expected) => {
    const text = describeConnection({ driver: 'pgsql', url });

    expect(text).not.toContain('invalid');
    if (expected) expect(text).toBe(expected);
  });

  it('says nothing of a password that a raw ? cut into the host and a query string — whatever parameter it falls on', () => {
    expect(describeConnection({ driver: 'mysql', url: 'mysql://app:12?socket=secret/part@db/app' })).toBe('mysql (invalid URL)');
    expect(describeConnection({ driver: 'mysql', url: 'mysql://app:12?ssl-mode=secret@db/app' })).toBe('mysql (invalid URL)');
    expect(describeConnection({ driver: 'pgsql', url: 'postgres://app:12?host=secret/part@db/app' })).toBe('pgsql (invalid URL)');
    expect(describeConnection({ driver: 'mysql', url: 'mysql://app:12#frag@db/app' })).toBe('mysql (invalid URL)');
  });

  it('says nothing of a password that has an @ of its own and a raw ? after it', () => {
    expect(describeConnection({ driver: 'mysql', url: 'mysql://app:foo@bar:12?socket=secret@db/app' })).toBe(
      'mysql (invalid URL)',
    );
    expect(describeConnection({ driver: 'pgsql', url: 'postgres://app:foo@bar:12?host=secret@db/app' })).toBe(
      'pgsql (invalid URL)',
    );
    expect(describeConnection({ driver: 'pgsql', url: 'postgres://app:foo@bar:12?application_name=secret@db/app' })).toBe(
      'pgsql (invalid URL)',
    );
    expect(describeConnection({ driver: 'mysql', url: 'mysql://app:foo@bar:12#secret@db/app' })).toBe('mysql (invalid URL)');
  });

  it('keeps a socket path and a parameter with an encoded @ (%40), and calls a raw @ in a parameter invalid', () => {
    expect(describeConnection({ driver: 'mysql', url: 'mysql://app:pw@db/app?socket=%2Fhome%2Fme%40work%2Fmysqld.sock' })).toBe(
      'mysql mysql://app:***@db/app?socket=%2Fhome%2Fme%40work%2Fmysqld.sock',
    );
    expect(describeConnection({ driver: 'pgsql', url: 'postgres://app:pw@db/app?application_name=me%40work' })).toBe(
      'pgsql postgres://app:***@db/app?application_name=me%40work',
    );
    expect(describeConnection({ driver: 'pgsql', url: 'postgres://app:pw@db/app?application_name=me@work' })).toBe(
      'pgsql (invalid URL)',
    );
  });

  it('masks the password of a mysql URL like that of a Postgres one, and keeps only ssl-mode and socket of its query string', () => {
    expect(
      describeConnection({
        driver: 'mysql',
        url: 'mysql://app:hunter2x@db:3307/shop?password=x9&sslmode=required&ssl-mode=VERIFY_CA&ssl-key=/keys/a.pem',
      }),
    ).toBe('mysql mysql://app:***@db:3307/shop?ssl-mode=VERIFY_CA');
    expect(
      describeConnection({
        driver: 'mysql',
        url: 'mysql://app:hunter2x@localhost/shop?socket=%2Fvar%2Frun%2Fmysqld%2Fmysqld.sock&connect_timeout=5',
      }),
    ).toBe('mysql mysql://app:***@localhost/shop?socket=%2Fvar%2Frun%2Fmysqld%2Fmysqld.sock');
  });
});

describe('describeConnection', () => {
  it('shows host, port, database and user, masks the password and shows only the harmless parameters of the query string', () => {
    const text = describeConnection({
      driver: 'pgsql',
      url: 'postgres://app:p4ss@db.internal:5433/shop?password=x9&sslmode=require&sslkey=/keys/a.pem#frag',
    });

    expect(text).toBe('pgsql postgres://app:***@db.internal:5433/shop?sslmode=require');
    expect(text).not.toMatch(/p4ss|x9|keys/);
  });

  it('keeps the parameters that say where the server is, so a socket connection stays readable', () => {
    const text = describeConnection({
      driver: 'pgsql',
      url: 'postgres://app:p4ss@localhost/shop?host=/var/run/postgresql&sslmode=require&application_name=web&sslpassword=zz&options=-c%20x',
    });

    expect(text).toContain('host=%2Fvar%2Frun%2Fpostgresql');
    expect(text).toContain('sslmode=require');
    expect(text).toContain('application_name=web');
    expect(text).not.toMatch(/p4ss|zz|options/);
  });

  it('compares the parameter names exactly, like pg does: Host is no host', () => {
    expect(describeConnection({ driver: 'pgsql', url: 'postgres://app@db/shop?Host=x&SSLMODE=require&sslmode=require' })).toBe(
      'pgsql postgres://app@db/shop?sslmode=require',
    );
  });

  it('describes a URL without a password and a SQLite file as they are', () => {
    expect(describeConnection({ driver: 'pgsql', url: 'postgres://app@db/shop' })).toBe('pgsql postgres://app@db/shop');
    expect(describeConnection({ driver: 'sqlite', database: 'storage/app.db' })).toBe('sqlite storage/app.db');
  });
});

describe('DatabaseConfig: DB_DRIVER', () => {
  const resolve = (env: Record<string, string>) => resolveConfig([DatabaseConfig], env);

  it('selects the driver by its name', async () => {
    const resolved = await resolve({ DB_DRIVER: 'pgsql', DB_URL: 'postgres://app:pw@db/shop' });

    expect(resolved.get(DatabaseConfig)).toMatchObject({ default: { driver: 'pgsql' } });
  });

  it('stops the start when DB_CONNECTION is set, instead of starting on SQLite', async () => {
    const error = await resolve({ DB_CONNECTION: 'pgsql' }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).message).toContain('DB_CONNECTION was renamed DB_DRIVER');
  });
});

describe('DatabaseConfig: the Postgres database has no default name', () => {
  const resolve = (env: Record<string, string>) => resolveConfig([DatabaseConfig], { DB_DRIVER: 'pgsql', ...env });
  const message = async (env: Record<string, string>) => {
    const error = await resolve(env).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ConfigError);

    return (error as ConfigError).message;
  };

  it('stops the start with neither DB_URL nor DB_DATABASE, and never picks "marmeon"', async () => {
    expect(await message({})).toContain("DB_DATABASE — set DB_DATABASE, or DB_URL with the database's name in its path");
    expect(await message({ DB_HOST: 'db.internal', DB_USERNAME: 'app' })).toContain('docs/database.md#configuration');
    expect(await message({ DB_DATABASE: '' })).toContain('K6');
  });

  it("refuses DB_DATABASE=:memory:, which is SQLite's, unless DB_URL names the database", async () => {
    const text = await message({ DB_DATABASE: ':memory:' });

    expect(text).toContain("DB_DATABASE=:memory: is SQLite's");
    expect(text).toContain('.env.test');
    expect(text).toContain('K6');
    expect((await resolve({ DB_DATABASE: ':memory:', DB_URL: 'postgres://app@db/shop' })).get(DatabaseConfig)).toMatchObject({
      default: { url: 'postgres://app@db/shop' },
    });
    expect((await resolveConfig([DatabaseConfig], { DB_DATABASE: ':memory:' })).get(DatabaseConfig)).toMatchObject({
      default: { driver: 'sqlite', database: ':memory:' },
    });
  });

  it('refuses a DB_URL without the database in its path, which pg would fill from PGDATABASE or the user name', async () => {
    for (const DB_URL of ['postgres://app:pw@db:5432', 'postgres://app:pw@db/', 'postgres://app:pw@db:5432/?sslmode=require']) {
      const text = await message({ DB_URL, DB_DATABASE: 'shop' });

      expect(text).toContain("DB_URL with the database's name in its path");
      expect(text).not.toContain('pw@');
    }
  });

  it('refuses a named connection without a database name, as an empty one or a URL without a path', () => {
    const connection = (e: { database?: string; url?: string }) =>
      defineConnection('reporting', { env: env({}), resolve: () => ({ driver: 'pgsql', ...e }) }).resolve({});

    expect(() => connection({ database: '' })).toThrow('The Postgres connection "reporting" needs a url or a database.');
    expect(() => connection({ url: 'postgres://app:pw@db:5432' })).toThrow(
      "needs a database: the name in its url's path, or database.",
    );
    expect(() => connection({ url: 'postgres://app:pw@db/' })).toThrow(
      "needs a database: the name in its url's path, or database.",
    );
    expect(connection({ url: 'postgres://app@db/shop' })).toMatchObject({ url: 'postgres://app@db/shop' });
  });

  it('takes the name from DB_DATABASE alone or from DB_URL alone', async () => {
    expect((await resolve({ DB_DATABASE: 'notes' })).get(DatabaseConfig)).toMatchObject({
      default: { url: 'postgres://postgres@127.0.0.1:5432/notes' },
    });
    expect((await resolve({ DB_URL: 'postgres://app:pw@db/shop' })).get(DatabaseConfig)).toMatchObject({
      default: { url: 'postgres://app:pw@db/shop' },
    });
  });

  const urlOf = async (e: Record<string, string>) =>
    ((await resolve(e)).get(DatabaseConfig) as { default: { url: string } }).default.url;

  it('makes a valid URL of an IPv6 host, bracketed or not', async () => {
    for (const DB_HOST of ['::1', '[::1]', '2001:db8::5']) {
      const url = await urlOf({ DB_DATABASE: 'notes', DB_HOST, DB_PORT: '5433' });

      expect(URL.parse(url)?.hostname).toBe(`[${DB_HOST.replace(/^\[|\]$/g, '')}]`);
      expect(URL.parse(url)?.port).toBe('5433');
    }
  });

  it("points a socket directory in DB_HOST at the socket, not at pg's own default host", async () => {
    const parsed = new URL(
      await urlOf({
        DB_DATABASE: 'notes',
        DB_HOST: '/var/run/postgresql',
        DB_PORT: '5433',
        DB_USERNAME: 'app',
        DB_PASSWORD: 'p@ss',
      }),
    );

    expect(parsed.searchParams.get('host')).toBe('/var/run/postgresql');
    expect(parsed.port).toBe('5433');
    expect(parsed.pathname).toBe('/notes');
    expect(parsed.username).toBe('app');
    expect(decodeURIComponent(parsed.password)).toBe('p@ss');
  });

  it.each(['100%', '%41', 'p@ss/w%rd', ''])(
    'hands pg the password %j as written, with a socket host and with a TCP host',
    async (DB_PASSWORD) => {
      // pg's own parser, resolved from pg (a dependency of pg, not of this package)
      const { parse } = createRequire(createRequire(import.meta.url).resolve('pg'))('pg-connection-string') as {
        parse(url: string): { host: string; user: string; password: string };
      };

      for (const DB_HOST of ['/var/run/postgresql', 'db.internal']) {
        const parameters = parse(await urlOf({ DB_DATABASE: 'notes', DB_HOST, DB_USERNAME: 'a%b', DB_PASSWORD }));

        expect(parameters.password).toBe(DB_PASSWORD);
        expect(parameters.user).toBe('a%b');
        expect(parameters.host).toBe(DB_HOST);
      }
    },
  );

  // pg-connection-string reads the database with decodeURI: a `#` or `?` written as %23 or %3F would arrive as the text "%23", another database.
  it.each(['a#b', 'a?b', 'a#', '?x'])('refuses the database %j, which pg would read as another name', async (DB_DATABASE) => {
    await expect(resolve({ DB_DATABASE })).rejects.toThrow('that do not make one url');
    const connection = () =>
      defineConnection('reporting', { env: env({}), resolve: () => ({ driver: 'pgsql', database: DB_DATABASE }) }).resolve({});

    expect(connection).toThrow(
      new ConfigError(
        'The Postgres connection "reporting" has parts (host, port, username, password or database) that do not make one url.',
      ),
    );
  });

  it.each(['shop', 'my shop', '100%', 'a%41', 'a%23b', 'caf\u00e9'])(
    'hands pg the database %j as the same name',
    async (DB_DATABASE) => {
      const { parse } = createRequire(createRequire(import.meta.url).resolve('pg'))('pg-connection-string') as {
        parse(url: string): { database: string };
      };

      expect(parse(await urlOf({ DB_DATABASE })).database).toBe(DB_DATABASE);
      const viaDefinition = defineConnection('reporting', {
        env: env({}),
        resolve: () => ({ driver: 'pgsql', database: DB_DATABASE }),
      }).resolve({}) as { url: string };

      expect(parse(viaDefinition.url).database).toBe(DB_DATABASE);
    },
  );

  it('refuses a connect_timeout in DB_URL that is not whole seconds a timer can wait', async () => {
    for (const value of ['nope', '30s', '-1', '1.5', '', '2147484']) {
      expect(await message({ DB_URL: `postgres://app@db/shop?connect_timeout=${value}` })).toContain('connect_timeout in DB_URL');
    }

    for (const value of ['0', '30', '2147483']) await resolve({ DB_URL: `postgres://app@db/shop?connect_timeout=${value}` });
    const connection = (url: string) =>
      defineConnection('reporting', { env: env({}), resolve: () => ({ driver: 'pgsql', url }) }).resolve({});

    expect(() => connection('postgres://app@db/shop?connect_timeout=soon')).toThrow('"reporting" has a connect_timeout');
  });

  it('takes a host name with a trailing dot, and one outside ASCII as its ASCII form', async () => {
    expect(await urlOf({ DB_DATABASE: 'shop', DB_HOST: 'db.default.svc.cluster.local.' })).toBe(
      'postgres://postgres@db.default.svc.cluster.local.:5432/shop',
    );
    expect(await urlOf({ DB_DATABASE: 'shop', DB_HOST: 'b\u00fccher.example' })).toBe(
      'postgres://postgres@xn--bcher-kva.example:5432/shop',
    );
  });

  it('takes the same host forms in a definition', () => {
    const connection = (host: string) =>
      defineConnection('reporting', { env: env({}), resolve: () => ({ driver: 'pgsql', host, database: 'shop' }) }).resolve({});

    expect(connection('db.internal.')).toMatchObject({ url: 'postgres://postgres@db.internal.:5432/shop' });
    expect(connection('b\u00fccher.example')).toMatchObject({ url: 'postgres://postgres@xn--bcher-kva.example:5432/shop' });
  });

  // The server in parts must say what it says: a host with a `?`, `#` or `@` would change the parameters, the port or the user.
  it.each(['db.internal?host=/tmp&sslmode=disable#', 'db#', 'x@db', 'db?sslmode=disable#'])(
    'refuses DB_HOST=%j, which is no host name, address or socket directory',
    async (DB_HOST) => {
      const text = await message({ DB_DATABASE: 'shop', DB_HOST, DB_PORT: '5433', DB_PASSWORD: 'hunter2x' });

      expect(text).toContain('K6');
      expect(text).toContain('DB_HOST must be a host name');
      expect(text).not.toContain('hunter2x');
    },
  );

  it.each(['db.internal?host=/tmp&sslmode=disable#', 'db#', 'x@db'])(
    'refuses the host %j of a definition without quoting it',
    (host) => {
      const connection = () =>
        defineConnection('reporting', {
          env: env({}),
          resolve: () => ({ driver: 'pgsql', host, database: 'shop', port: 5433 }),
        }).resolve({});

      expect(connection).toThrow(
        new ConfigError(
          'The Postgres connection "reporting" has a host that is no host name, IP address or absolute socket path.',
        ),
      );
    },
  );

  it("keeps a Postgres definition's URL as before: a libpq socket URL resolves, and only a mysql:// URL is the mix-up", () => {
    const connection = (url: string) =>
      defineConnection('reporting', { env: env({}), resolve: () => ({ driver: 'pgsql', url }) }).resolve({});

    expect(connection('socket:/var/run/postgresql?db=reports')).toMatchObject({
      driver: 'pgsql',
      url: 'socket:/var/run/postgresql?db=reports',
    });
    expect(() => connection('mysql://app@db/shop')).toThrow('needs a postgres:// or postgresql:// url');
  });

  it('leaves SQLite its file, with no name asked for', async () => {
    expect((await resolveConfig([DatabaseConfig], {})).get(DatabaseConfig)).toMatchObject({
      default: { driver: 'sqlite', database: 'storage/database.sqlite' },
    });
  });
});

describe('DatabaseConfig: DB_PORT and DB_USERNAME default per driver', () => {
  const urlOf = async (e: Record<string, string>) =>
    ((await resolveConfig([DatabaseConfig], e)).get(DatabaseConfig) as { default: { url: string } }).default.url;

  it('gives pgsql 5432 and postgres without them', async () => {
    expect(await urlOf({ DB_DRIVER: 'pgsql', DB_DATABASE: 'app' })).toBe('postgres://postgres@127.0.0.1:5432/app');
  });

  it('gives mysql 3306 and root without them', async () => {
    expect(await urlOf({ DB_DRIVER: 'mysql', DB_DATABASE: 'app' })).toBe('mysql://root@127.0.0.1:3306/app');
  });

  it('takes the port and the account when they are set', async () => {
    expect(await urlOf({ DB_DRIVER: 'mysql', DB_DATABASE: 'app', DB_PORT: '3307', DB_USERNAME: 'shop', DB_PASSWORD: 'pw' })).toBe(
      'mysql://shop:pw@127.0.0.1:3307/app',
    );
  });
});

describe('DatabaseConfig: DB_DRIVER=mysql', () => {
  const resolve = (env: Record<string, string>) => resolveConfig([DatabaseConfig], { DB_DRIVER: 'mysql', ...env });
  const message = async (env: Record<string, string>) => {
    const error = await resolve(env).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ConfigError);

    return (error as ConfigError).message;
  };
  const urlOf = async (e: Record<string, string>) =>
    ((await resolve(e)).get(DatabaseConfig) as { default: { driver: string; url: string } }).default.url;

  it('makes the URL of the parts', async () => {
    expect((await resolve({ DB_DATABASE: 'app' })).get(DatabaseConfig)).toMatchObject({
      default: { driver: 'mysql', url: 'mysql://root@127.0.0.1:3306/app' },
    });
  });

  it('takes a mysql:// DB_URL, which wins over the parts', async () => {
    expect(
      (await resolve({ DB_URL: 'mysql://app:pw@db.internal:3307/shop', DB_DATABASE: 'other', DB_HOST: 'elsewhere' })).get(
        DatabaseConfig,
      ),
    ).toMatchObject({ default: { driver: 'mysql', url: 'mysql://app:pw@db.internal:3307/shop' } });
  });

  it('names the database in the URL it makes, encoded, so a name with % arrives as written', async () => {
    expect(await urlOf({ DB_DATABASE: 'a%41' })).toBe('mysql://root@127.0.0.1:3306/a%2541');
  });

  it('makes a valid URL of an IPv6 host and puts a socket file in the socket parameter', async () => {
    expect(URL.parse(await urlOf({ DB_DATABASE: 'app', DB_HOST: '::1' }))?.hostname).toBe('[::1]');
    const parsed = new URL(
      await urlOf({ DB_DATABASE: 'app', DB_HOST: '/var/run/mysqld/mysqld.sock', DB_USERNAME: 'app', DB_PASSWORD: 'p@ss' }),
    );

    expect(parsed.searchParams.get('socket')).toBe('/var/run/mysqld/mysqld.sock');
    expect(parsed.hostname).toBe('localhost');
    expect(decodeURIComponent(parsed.password)).toBe('p@ss');
  });

  it('stops the start without a database name', async () => {
    expect(await message({})).toContain("DB_DATABASE — set DB_DATABASE, or DB_URL with the database's name in its path");
    const text = await message({ DB_URL: 'mysql://app:pw@db:3306/' });

    expect(text).toContain("DB_URL with the database's name in its path");
    expect(text).not.toContain('pw@');
  });

  it("refuses DB_DATABASE=:memory:, which is SQLite's, unless DB_URL names the database", async () => {
    expect(await message({ DB_DATABASE: ':memory:' })).toContain("DB_DATABASE=:memory: is SQLite's");
    expect((await resolve({ DB_DATABASE: ':memory:', DB_URL: 'mysql://app@db/shop' })).get(DatabaseConfig)).toMatchObject({
      default: { url: 'mysql://app@db/shop' },
    });
  });

  it.each(['postgres://app@db/shop', 'postgresql://app@db/shop'])('refuses the Postgres URL %s', async (DB_URL) => {
    expect(await message({ DB_URL })).toContain('DB_DRIVER=mysql a mysql:// URL');
  });

  it('refuses a mysql:// URL for pgsql', async () => {
    const error = await resolveConfig([DatabaseConfig], { DB_DRIVER: 'pgsql', DB_URL: 'mysql://app@db/shop' }).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).message).toContain('DB_DRIVER=pgsql takes a postgres:// URL');
  });

  it('leaves SQLite ignoring a DB_URL of either kind', async () => {
    for (const DB_URL of ['mysql://app@db/shop', 'postgres://app@db/shop']) {
      expect((await resolveConfig([DatabaseConfig], { DB_URL })).get(DatabaseConfig)).toMatchObject({
        default: { driver: 'sqlite' },
      });
    }
  });

  // Client flags through the URL: mysql2 takes every query parameter as an option.
  it.each(['multipleStatements=true', 'flags=%2BLOCAL_FILES', 'localInfile=true', 'charset=latin1', 'ssl-mode=REQUIRED&flags=x'])(
    'refuses the query parameter in ?%s',
    async (query) => {
      const text = await message({ DB_URL: `mysql://app:hunter2x@db/shop?${query}` });

      expect(text).toContain('DB_URL cannot be opened');
      expect(text).toContain('does not pass on');
      expect(text).not.toContain('hunter2x');
    },
  );

  // Boot refuses exactly what opening a connection refuses: the same parser.
  it.each([
    ['no host', 'mysql:///shop?socket=%2Ftmp%2Fmysqld.sock', 'needs a mysql:// URL with a host'],
    ['connect_timeout twice', 'mysql://app@db/shop?connect_timeout=5&connect_timeout=6', 'names connect_timeout more than once'],
    ['socket twice', 'mysql://app@localhost/shop?socket=%2Fa.sock&socket=%2Fb.sock', 'names socket more than once'],
    ['an unknown ssl-mode', 'mysql://app@db/shop?ssl-mode=bogus', 'ssl-mode in the URL of a MySQL connection is one of'],
    ['ssl-ca without a mode', 'mysql://app@db/shop?ssl-ca=%2Fca.pem', 'has ssl-ca but no ssl-mode that uses it'],
    [
      'VERIFY_IDENTITY with an IP address',
      'mysql://app@10.0.0.5/shop?ssl-mode=VERIFY_IDENTITY',
      'VERIFY_IDENTITY with an IP address',
    ],
  ])('refuses at the start a DB_URL with %s', async (_what, DB_URL, reason) => {
    const text = await message({ DB_URL });

    expect(text).toContain('DB_URL cannot be opened');
    expect(text).toContain(reason);
  });

  // The server in parts must say what it says: no part reaches into another one.
  it.each([
    'db?multipleStatements=true#',
    'db?ssl-mode=DISABLED#',
    'db#',
    'x@db',
    'db.internal?socket=/tmp/other.sock#',
    'db:3307',
    'db/x',
    'db name',
    '[::1',
    'fe80::1%eth0',
  ])('refuses DB_HOST=%j, which is no host name, address or socket path', async (DB_HOST) => {
    const text = await message({ DB_DATABASE: 'shop', DB_HOST, DB_PORT: '3307', DB_PASSWORD: 'hunter2x' });

    expect(text).toContain('K6');
    expect(text).toContain('DB_HOST must be a host name');
    expect(text).not.toContain('hunter2x');
    expect(text).not.toContain('multipleStatements');
  });

  it('takes a host name, an IPv4 address, an IPv6 literal with or without brackets, and a socket path as DB_HOST', async () => {
    for (const DB_HOST of [
      'db',
      'db.internal',
      'my_db-1.example.com',
      '10.0.0.5',
      '::1',
      '[::1]',
      '/var/run/mysqld/mysqld.sock',
    ]) {
      await resolve({ DB_DATABASE: 'shop', DB_HOST });
    }

    expect(await urlOf({ DB_DATABASE: 'shop', DB_HOST: 'db', DB_PORT: '3307' })).toBe('mysql://root@db:3307/shop');
    expect(URL.parse(await urlOf({ DB_DATABASE: 'shop', DB_HOST: '[::1]' }))?.hostname).toBe('[::1]');
  });

  it('takes a host name with a trailing dot, and one outside ASCII as its ASCII form', async () => {
    expect(await urlOf({ DB_DATABASE: 'shop', DB_HOST: 'db.default.svc.cluster.local.' })).toBe(
      'mysql://root@db.default.svc.cluster.local.:3306/shop',
    );
    expect(await urlOf({ DB_DATABASE: 'shop', DB_HOST: 'b\u00fccher.example' })).toBe(
      'mysql://root@xn--bcher-kva.example:3306/shop',
    );
    for (const DB_HOST of ['..', 'db..local', '.db', 'b\u00fc#.example'])
      expect(await message({ DB_DATABASE: 'shop', DB_HOST }), DB_HOST).toContain('DB_HOST must be a host name');
  });

  it('does not read DB_HOST when DB_URL is given', async () => {
    await resolve({ DB_URL: 'mysql://app@db/shop', DB_HOST: 'db#?x' });
  });

  it('takes the parameters Marmeon passes on', async () => {
    await resolve({ DB_URL: 'mysql://app@db/shop?ssl-mode=VERIFY_CA&ssl-ca=%2Fca.pem&connect_timeout=5' });
    await resolve({ DB_URL: 'mysql://app@localhost/shop?socket=%2Fvar%2Frun%2Fmysqld%2Fmysqld.sock' });
  });

  it('refuses a connect_timeout that is not whole seconds a timer can wait', async () => {
    for (const value of ['nope', '-1', '1.5', '', '2147484'])
      expect(await message({ DB_URL: `mysql://app@db/shop?connect_timeout=${value}` })).toContain(
        'The connect_timeout in the URL of a MySQL connection is not whole seconds',
      );
    for (const value of ['0', '30', '2147483']) await resolve({ DB_URL: `mysql://app@db/shop?connect_timeout=${value}` });
  });
});

describe('defineConnection: a MySQL server', () => {
  const connection = (e: Record<string, unknown>) =>
    defineConnection('reporting', { env: env({}), resolve: () => ({ driver: 'mysql', ...e }) as never }).resolve({});

  it('takes the server in parts, with 3306 and root as defaults', () => {
    expect(connection({ database: 'shop' })).toEqual({ driver: 'mysql', url: 'mysql://root@127.0.0.1:3306/shop' });
    expect(
      connection({
        host: 'db',
        port: 3307,
        database: 'shop',
        username: 'app',
        password: 'p@ss',
        poolMax: 5,
        infrastructurePoolMax: 2,
        managed: false,
      }),
    ).toEqual({
      driver: 'mysql',
      url: 'mysql://app:p%40ss@db:3307/shop',
      poolMax: 5,
      infrastructurePoolMax: 2,
      managed: false,
    });
  });

  it('takes a URL, which wins over the parts', () => {
    expect(connection({ url: 'mysql://app:pw@db/shop', database: 'other', host: 'elsewhere' })).toEqual({
      driver: 'mysql',
      url: 'mysql://app:pw@db/shop',
    });
  });

  it('brackets an IPv6 host and puts a socket path in the socket parameter', () => {
    expect(connection({ host: '::1', database: 'shop' })).toMatchObject({ url: 'mysql://root@[::1]:3306/shop' });
    expect(
      new URL((connection({ host: '/run/mysqld.sock', database: 'shop' }) as { url: string }).url).searchParams.get('socket'),
    ).toBe('/run/mysqld.sock');
  });

  it('refuses a missing database, a Postgres URL, an unknown query parameter and a bad connect_timeout', () => {
    expect(() => connection({})).toThrow('The MySQL connection "reporting" needs a url or a database.');
    expect(() => connection({ url: 'mysql://app@db' })).toThrow("needs a database: the name in its url's path, or database.");
    expect(() => connection({ url: 'postgres://app@db/shop' })).toThrow('needs a mysql:// url');
    expect(() => connection({ url: 'mysql://app@db/shop?multipleStatements=true' })).toThrow(
      'has a query parameter "multipleStatements" that Marmeon does not pass on',
    );
    expect(() => connection({ url: 'mysql://app@db/shop?flags=x' })).toThrow(
      'has a query parameter "flags" that Marmeon does not pass on',
    );
    expect(() => connection({ url: 'mysql://app@db/shop?connect_timeout=soon' })).toThrow(
      'connect_timeout in the URL of a MySQL connection is not whole seconds',
    );
  });

  // The same parser as opening a connection.
  it.each([
    ['no host', 'mysql:///shop?socket=%2Ftmp%2Fmysqld.sock', 'needs a mysql:// URL with a host'],
    ['connect_timeout twice', 'mysql://app@db/shop?connect_timeout=5&connect_timeout=6', 'names connect_timeout more than once'],
    ['socket twice', 'mysql://app@localhost/shop?socket=%2Fa.sock&socket=%2Fb.sock', 'names socket more than once'],
    ['an unknown ssl-mode', 'mysql://app@db/shop?ssl-mode=bogus', 'ssl-mode in the URL of a MySQL connection is one of'],
    ['ssl-ca without a mode', 'mysql://app@db/shop?ssl-ca=%2Fca.pem', 'has ssl-ca but no ssl-mode that uses it'],
    [
      'VERIFY_IDENTITY with an IP address',
      'mysql://app@10.0.0.5/shop?ssl-mode=VERIFY_IDENTITY',
      'VERIFY_IDENTITY with an IP address',
    ],
  ])('refuses a definition whose URL has %s', (_what, url, reason) => {
    expect(() => connection({ url })).toThrow(reason);
  });

  it.each(['db?multipleStatements=true#', 'db?ssl-mode=DISABLED#', 'db#', 'x@db', 'db.internal?socket=/tmp/other.sock#'])(
    'refuses the host %j of a definition without quoting it',
    (host) => {
      let error: unknown;

      try {
        connection({ host, database: 'shop', port: 3307, password: 'hunter2x' });
      } catch (caught) {
        error = caught;
      }

      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).toBe(
        'The MySQL connection "reporting" has a host that is no host name, IP address or absolute socket path.',
      );
    },
  );

  it('takes a host name with a trailing dot, and one outside ASCII as its ASCII form', () => {
    expect(connection({ host: 'db.internal.', database: 'shop' })).toMatchObject({ url: 'mysql://root@db.internal.:3306/shop' });
    expect(connection({ host: 'b\u00fccher.example', database: 'shop' })).toMatchObject({
      url: 'mysql://root@xn--bcher-kva.example:3306/shop',
    });
  });

  it('gives a key named like a property of every object the plain unknown-key message', () => {
    for (const key of ['toString', 'constructor', 'hasOwnProperty']) {
      expect(() => connection({ database: 'shop', [key]: undefined }), key).toThrow(
        new ConfigError(
          'The MySQL connection "reporting" has an option that Marmeon does not read; it takes driver, url, host, port, database, username, password, poolMax, infrastructurePoolMax, managed, queryRole.',
        ),
      );
    }
  });

  it('refuses a port that is no port', () => {
    for (const port of [0, 65_536, 3.5, Number.NaN])
      expect(() => connection({ host: 'db', port, database: 'shop' }), String(port)).toThrow(
        'has a port that is not a whole number from 1 to 65535',
      );
  });

  // A key `mysql2` knows and Marmeon does not read would silently not apply.
  it.each([
    [{ user: 'app' }, 'has an option "user" that Marmeon does not read; use username.'],
    [
      { ssl: { rejectUnauthorized: false } },
      `has an option "ssl" that Marmeon does not read; TLS is asked for in the url's ssl-mode.`,
    ],
    [
      { socketPath: '/tmp/mysqld.sock' },
      'has an option "socketPath" that Marmeon does not read; use a host that is an absolute path, or socket in the url.',
    ],
    [{ charset: 'latin1' }, 'has an option "charset" that Marmeon does not read.'],
    [
      { 'hunter2-key': 1 },
      'has an option that Marmeon does not read; it takes driver, url, host, port, database, username, password, poolMax, infrastructurePoolMax, managed, queryRole.',
    ],
  ])('refuses the key in %j, naming only a known key and no value', (extra, text) => {
    let error: unknown;

    try {
      connection({ host: 'db', database: 'shop', password: 'hunter2x', ...extra });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toBe(`The MySQL connection "reporting" ${text}`);
    expect((error as Error).message).not.toContain('hunter2x');
  });

  it('takes every key it reads, also set to undefined, but not an unknown key set to undefined', () => {
    expect(
      connection({
        url: undefined,
        host: undefined,
        port: undefined,
        database: 'shop',
        username: undefined,
        password: undefined,
        poolMax: undefined,
        infrastructurePoolMax: undefined,
        managed: undefined,
        queryRole: undefined,
      }),
    ).toEqual({
      driver: 'mysql',
      url: 'mysql://root@127.0.0.1:3306/shop',
    });
    expect(() => connection({ database: 'shop', user: undefined })).toThrow('has an option "user"');
  });

  it('refuses a mysql:// URL for a Postgres definition', () => {
    expect(() =>
      defineConnection('reporting', { env: env({}), resolve: () => ({ driver: 'pgsql', url: 'mysql://app@db/shop' }) }).resolve(
        {},
      ),
    ).toThrow('needs a postgres:// or postgresql:// url');
  });
});

describe('the role db:query expects', () => {
  const definition = (options: Record<string, unknown>) =>
    defineConnection('reporting', { env: env({}), resolve: () => options as never }).resolve({});
  const drivers = [
    ['sqlite', { driver: 'sqlite', database: 'app.db' }, {}],
    ['pgsql', { driver: 'pgsql', database: 'shop' }, { DB_DRIVER: 'pgsql', DB_DATABASE: 'shop' }],
    ['mysql', { driver: 'mysql', database: 'shop' }, { DB_DRIVER: 'mysql', DB_DATABASE: 'shop' }],
  ] as const;

  it.each(drivers)('takes DB_QUERY_ROLE for the default connection on %s', async (_driver, _options, variables) => {
    const resolved = await resolveConfig([DatabaseConfig], { ...variables, DB_QUERY_ROLE: 'app_reader' });

    expect(resolved.get(DatabaseConfig)).toMatchObject({ default: { queryRole: 'app_reader' } });
  });

  it.each(drivers)('leaves the key out on %s when DB_QUERY_ROLE is unset or empty', async (_driver, _options, variables) => {
    for (const more of [{}, { DB_QUERY_ROLE: '' }]) {
      const resolved = await resolveConfig([DatabaseConfig], { ...variables, ...more });

      expect((resolved.get(DatabaseConfig) as DatabaseConfig).default).not.toHaveProperty('queryRole');
    }
  });

  it.each(drivers)('takes queryRole of a definition on %s', (_driver, options) => {
    expect(definition({ ...options, queryRole: 'app_reader' })).toMatchObject({ queryRole: 'app_reader' });
    expect(Object.keys(definition(options))).not.toContain('queryRole');
  });

  it.each(drivers)('refuses an empty or invalid queryRole on %s', (_driver, options) => {
    for (const queryRole of ['', null, 1, ['app_reader']])
      expect(() => definition({ ...options, queryRole }), String(queryRole)).toThrow(
        new ConfigError('The connection "reporting" has an empty or invalid queryRole: name the role, or leave it out.'),
      );
  });
});

describe('defineConnection: what the start says', () => {
  const start = (resolve: () => unknown) =>
    resolveConfig([defineConnection('reporting', { env: env({}), resolve: resolve as never })], {}).then(
      () => {
        throw new Error('the start went on');
      },
      (error: Error) => error.message,
    );

  it.each([
    [{ driver: 'hunter2-driver' }, 'names a driver that Marmeon does not know; use sqlite, pgsql or mysql.'],
    [{ driver: 'pgsql' }, 'needs a url or a database.'],
    [{ driver: 'pgsql', database: 'shop', queryRole: ['hunter2'] }, 'has an empty or invalid queryRole'],
    [{ driver: 'pgsql', database: 'shop', port: 0 }, 'has a port that is not a whole number'],
    [{ driver: 'pgsql', url: 'mysql://app:hunter2x@db/shop' }, 'needs a postgres:// or postgresql:// url.'],
    [{ driver: 'pgsql', url: 'postgres://app:hunter2x@db' }, "needs a database: the name in its url's path"],
    [{ driver: 'pgsql', url: 'postgres://app@db/shop?connect_timeout=hunter2' }, 'has a connect_timeout in its url'],
    [
      { driver: 'mysql', url: 'mysql://app:hunter2x@db/shop?ssl-mode=hunter2' },
      'ssl-mode in the URL of a MySQL connection is one of',
    ],
    [{ driver: 'mysql', database: 'shop', host: 'hunter2?x' }, 'has a host that is no host name'],
  ])('prints the text about %j, and no value of it', async (options, text) => {
    const message = await start(() => options);

    expect(message).toContain(text);
    expect(message).not.toContain('hunter2');
    expect(message).not.toContain('threw');
  });

  it('hides the text of what the resolve of the app throws, a TypeError too', async () => {
    const message = await start(() => new URL('hunter2-secret'));

    expect(message).toContain('• database.reporting: its env schema or resolve() threw (TypeError).');
    expect(message).not.toContain('hunter2');
  });
});
