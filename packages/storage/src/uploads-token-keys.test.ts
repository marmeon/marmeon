import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { Clock, createApplication } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { afterAll, describe, expect, it } from 'vitest';
import { freshDirectory, removeDirectories } from './__fixtures__/disks.ts';
import { defineStorage } from './config.ts';
import { StorageServiceProvider, UPLOADS_TABLE } from './index.ts';
import { TemporaryUploads } from './uploads/service.ts';

afterAll(removeDirectories);

const OLD = 7;
const NEW = 9;
const OTHER = 5;
const appKey = (fill: number) => `base64:${Buffer.alloc(32, fill).toString('base64')}`;

const UPLOAD_ID = '0b9d1f6e-3c52-4a7e-8f10-2d4c6b8a9e01';
// Computed outside this code. A changed value ends what apps have signed: a new format, never an update of the literal.
const OLD_SIGNATURE = 'AthTScbhZ0CqDPtsvFumKLZjzdvAblF7Zb2JMBrfD-A';
const NEW_SIGNATURE = '6r6gsnVCw8vsqGLn7qgdO3nThysYm-CNZe9YFSMN_rM';
const OLD_UPLOAD_KEY = '26f4eecad405c267b79c3bd0c806c2f370465ea36c91cf12b7f7f0c8806160a6';
const NEW_UPLOAD_KEY = '8462f37ac47e6e33e1f609c87cc92532c335bdcc47a2e4a65af69bb19ff0a45d';

const tokenOf = (id: string, signature: string) => ['tu', [id, signature].join('.')].join('_');
const signatureUnder = (key: string, id: string) =>
  createHmac('sha256', Buffer.from(key, 'hex')).update(`upload:${id}`).digest('base64url');
const scope = { session: 'a', route: 'avatar.update', field: 'avatar' };

/** An app booted with these keys, from the environment: the storage provider derives the upload keys. */
async function boot(key: number, previous: readonly number[] = []) {
  const base = freshDirectory();
  const clock = new TestClock();

  clock.freeze();
  const app = await createApplication(
    {
      root: base,
      discover: false,
      config: [defineStorage({ default: 'uploads', disks: { uploads: { driver: 'local', root: join(base, 'uploads') } } })],
      providers: [EncryptionServiceProvider, DatabaseServiceProvider, HttpServiceProvider, StorageServiceProvider],
    },
    {
      env: {
        APP_KEY: appKey(key),
        APP_PREVIOUS_KEYS: previous.map(appKey).join(','),
        LOG_LEVEL: 'silent',
        DB_MANAGED: 'false',
        DB_DRIVER: 'sqlite',
        DB_DATABASE: ':memory:',
        UPLOADS_CONNECTION: 'default',
      },
      override: (container) => container.instance(Clock, clock),
    },
  );
  const db = app.container.make(Connections).get();

  await sql`
    create table ${sql.table(UPLOADS_TABLE)} (
      id varchar(36) primary key, session varchar(64) not null, route varchar(200) not null, field varchar(200) not null,
      disk varchar(100) not null, key varchar(255) not null, name varchar(255) not null, max_bytes bigint not null, size bigint,
      created_at bigint not null, expires_at bigint not null, started_at bigint, uploaded_at bigint, consumed_at bigint
    )
  `.execute(db);
  const uploads = app.container.make(TemporaryUploads);
  const target = () => uploads.target({ ...scope, rule: { maxBytes: 1024, mime: undefined }, name: 'a.png', size: 10 });
  // A used row under the fixed id. `resolve()` checks the signature before it reads the row, so `used` says the signature was
  // accepted and `invalid` that it was not.
  const seedUsed = async () => {
    await target();
    await sql`update ${sql.table(UPLOADS_TABLE)} set id = ${UPLOAD_ID}, consumed_at = ${clock.now()}`.execute(db);
  };
  const problemOf = async (signature: string) => {
    const resolved = await uploads.resolve(tokenOf(UPLOAD_ID, signature), scope);

    return 'problem' in resolved ? resolved.problem : undefined;
  };

  return { app, target, seedUsed, problemOf };
}

describe('upload tokens under APP_KEY and a previous key', () => {
  it.each([
    { name: 'APP_KEY alone', key: OLD, previous: [], signingKey: OLD_UPLOAD_KEY },
    { name: 'rotated', key: NEW, previous: [OTHER, OLD], signingKey: NEW_UPLOAD_KEY },
    { name: 'the new key alone', key: NEW, previous: [], signingKey: NEW_UPLOAD_KEY },
  ])('signs with the current key, byte for byte ($name)', async ({ key, previous, signingKey }) => {
    const { app, target } = await boot(key, previous);
    const { token } = await target();
    const id = token.slice('tu_'.length, token.indexOf('.'));

    expect(token).toBe(tokenOf(id, signatureUnder(signingKey, id)));
    await app.shutdown();
  });

  it.each([
    { name: 'APP_KEY alone', key: OLD, previous: [], old: 'used', renewed: 'invalid' },
    { name: 'rotated', key: NEW, previous: [OTHER, OLD], old: 'used', renewed: 'used' },
    { name: 'the new key alone', key: NEW, previous: [], old: 'invalid', renewed: 'used' },
  ])('accepts a token of the current or a previous key only ($name)', async ({ key, previous, old, renewed }) => {
    const { app, seedUsed, problemOf } = await boot(key, previous);

    await seedUsed();
    expect(await problemOf(OLD_SIGNATURE), 'the OLD value').toBe(old);
    expect(await problemOf(NEW_SIGNATURE), 'the NEW value').toBe(renewed);
    await app.shutdown();
  });
});
