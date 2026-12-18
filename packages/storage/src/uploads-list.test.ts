import { join } from 'node:path';
import { createApplication, defineModule } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, defineRequest, HttpServiceProvider, type ContextOf } from '@marmeon/http';
import { PageSession } from '@marmeon/http/internal';
import { PAGE_HEADER, PROTOCOL_VERSION, UPLOAD_HEADER } from '@marmeon/http/protocol';
import { defineRoutes, everyone } from '@marmeon/router';
import { createHttpKernel } from '@marmeon/server';
import { rules as r } from '@marmeon/validation';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { freshDirectory, removeDirectories } from './__fixtures__/disks.ts';
import { defineStorage } from './config.ts';
import { Storage, StorageServiceProvider, UPLOADS_TABLE, upload } from './index.ts';
import { TemporaryUploads } from './uploads/service.ts';

afterAll(removeDirectories);
afterEach(() => vi.restoreAllMocks());

/** A list of files: `photos: r.array(upload(…))` — one upload per file, each checked by the item's rule. */

const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
/** 33 bytes: a PNG signature and an IHDR that states `width` × `height`. */
const png = (width: number, height: number) =>
  Uint8Array.from([
    ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    ...be32(13),
    ...[0x49, 0x48, 0x44, 0x52],
    ...be32(width),
    ...be32(height),
    ...[8, 6, 0, 0, 0],
    ...be32(0),
  ]);

const GalleryRequest = defineRequest({
  schema: r.object({
    photos: r.array(upload({ maxBytes: 1000, mime: ['image/png'], dimensions: { maxPixels: 10_000 } })).max(4),
    cover: upload({ maxBytes: 1000 }).nullable(),
  }),
  authorize: everyone,
});

/** What each submit's controller got: the fields of its uploads and the keys they were stored under. */
const ran: { fields: string[]; keys: string[] }[] = [];

class GalleryController extends Controller {
  static request = GalleryRequest;

  readonly #storage: Storage;

  constructor(storage: Storage) {
    super();
    this.#storage = storage;
  }

  async handle(ctx: ContextOf<typeof GalleryRequest>) {
    const disk = this.#storage.disk('public');
    const keys: string[] = [];

    for (const photo of ctx.body.photos) keys.push(await photo.store(disk, 'gallery'));
    ran.push({ fields: ctx.body.photos.map((photo) => photo.field), keys });

    return 'saved';
  }
}

/** A list in an object, with nullable items: `album.pages`. */
const AlbumRequest = defineRequest({
  schema: r.object({ album: r.object({ pages: r.array(upload({ maxBytes: 1000 }).nullable()).min(2) }) }),
  authorize: everyone,
});

class AlbumController extends Controller {
  static request = AlbumRequest;

  handle(ctx: ContextOf<typeof AlbumRequest>) {
    ran.push({ fields: ctx.body.album.pages.map((page) => page?.field ?? 'null'), keys: [] });

    return 'saved';
  }
}

/** `token` as another string that decodes to the same bytes: base64url ignores the spare bits of the last character. */
function respelled(token: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

  return token.slice(0, -1) + alphabet[alphabet.indexOf(token.at(-1)!) ^ 1];
}

async function boot() {
  const base = freshDirectory();
  const app = await createApplication(
    {
      root: base,
      discover: false,
      config: [
        defineStorage({
          default: 'uploads',
          disks: {
            uploads: { driver: 'local', root: join(base, 'uploads') },
            public: { driver: 'local', root: join(base, 'public') },
          },
        }),
      ],
      providers: [EncryptionServiceProvider, DatabaseServiceProvider, HttpServiceProvider, StorageServiceProvider],
      modules: [
        defineModule({
          name: 'forms',
          routes: defineRoutes((Route) => {
            Route.authorize(everyone).post('/gallery', GalleryController).name('gallery');
            Route.authorize(everyone).post('/album', AlbumController).name('album');
          }),
        }),
      ],
    },
    {
      env: {
        APP_KEY: generateKey(),
        LOG_LEVEL: 'silent',
        DB_MANAGED: 'false',
        DB_DRIVER: 'sqlite',
        DB_DATABASE: ':memory:',
        UPLOADS_CONNECTION: 'default',
        UPLOADS_MAX_OPEN: '3',
      },
    },
  );

  app.container.scoped(PageSession, () => ({
    started: () => true,
    csrfToken: () => undefined,
    scope: () => 'a-session',
    generation: () => undefined,
    readAt: () => undefined,
  }));
  await sql`
    create table ${sql.table(UPLOADS_TABLE)} (
      id varchar(36) primary key, session varchar(64) not null, route varchar(200) not null, field varchar(200) not null,
      disk varchar(100) not null, key varchar(255) not null, name varchar(255) not null, max_bytes bigint not null, size bigint,
      created_at bigint not null, expires_at bigint not null, started_at bigint, uploaded_at bigint, consumed_at bigint
    )
  `.execute(app.container.make(Connections).get('default'));
  const kernel = createHttpKernel(app);
  const json = { 'content-type': 'application/json', accept: 'application/json', [PAGE_HEADER]: PROTOCOL_VERSION };

  /** The target for `field`, then the bytes — the token the form sends. */
  async function send(contents: Uint8Array, field = 'photos', path = '/gallery'): Promise<string> {
    const target = await kernel.request(path, {
      method: 'POST',
      headers: { ...json, [UPLOAD_HEADER]: field },
      body: JSON.stringify({ name: 'a.png', size: contents.byteLength }),
    });

    expect(target.status).toBe(200);
    const { token, upload: where } = (await target.json()) as { token: string; upload: { url: string } };
    const put = await kernel.request(where.url, {
      method: 'PUT',
      headers: { ...json, [UPLOAD_HEADER]: 'bytes', 'content-type': 'application/octet-stream' },
      body: contents,
    });

    expect(put.status).toBe(200);

    return token;
  }

  const target = (field: string) =>
    kernel.request('/gallery', {
      method: 'POST',
      headers: { ...json, [UPLOAD_HEADER]: field },
      body: JSON.stringify({ name: 'a.png', size: 33 }),
    });
  const submit = (photos: unknown, cover: unknown = null) =>
    kernel.request('/gallery', { method: 'POST', headers: json, body: JSON.stringify({ photos, cover }) });
  const post = (path: string, body: unknown) =>
    kernel.request(path, { method: 'POST', headers: json, body: JSON.stringify(body) });

  return { send, target, submit, post };
}

/** The 422 of a submit: its errors by field path. */
async function refused(answer: Response): Promise<Record<string, string[]>> {
  expect(answer.status).toBe(422);

  return ((await answer.json()) as { errors: Record<string, string[]> }).errors;
}

describe('a list of files: r.array(upload(…))', () => {
  it('each file has a target of the list field; the controller gets the verified uploads in order, each stored', async () => {
    const { send, submit } = await boot();
    const tokens = [await send(png(10, 10)), await send(png(20, 20))];

    ran.length = 0;
    expect((await submit(tokens)).status).toBe(200);
    expect(ran).toHaveLength(1);
    expect(ran[0]!.fields).toEqual(['photos.0', 'photos.1']);
    expect(ran[0]!.keys).toHaveLength(2);
    expect(new Set(ran[0]!.keys).size).toBe(2);
    // Used up: the same tokens again are refused, each in its place.
    expect(await refused(await submit(tokens))).toEqual({
      'photos.0': ['This file was saved already — choose it again.'],
      'photos.1': ['This file was saved already — choose it again.'],
    });
  });

  it('an empty list passes; the item rule refuses an item in its place, and the controller does not run', async () => {
    const { send, submit } = await boot();

    ran.length = 0;
    expect((await submit([])).status).toBe(200);
    // The second item's header states more pixels than the rule allows: it is measured like a field of its own.
    const errors = await refused(await submit([await send(png(10, 10)), await send(png(1000, 1000)), '']));

    expect(errors).toEqual({
      'photos.1': ['The image may have at most 10000 pixels.'],
      'photos.2': ['Choose a file.'],
    });
    expect(ran).toEqual([{ fields: [], keys: [] }]);
  });

  it('the same token twice is refused the second time — and the first stays usable', async () => {
    const { send, submit } = await boot();
    const token = await send(png(10, 10));

    ran.length = 0;
    expect(await refused(await submit([token, token]))).toEqual({
      'photos.1': ['The file did not arrive — choose it again.'],
    });
    expect(ran).toEqual([]);
    expect((await submit([token])).status).toBe(200);
    expect(ran[0]!.fields).toEqual(['photos.0']);
  });

  it('a token has one spelling: the same bytes written another way are refused, so a list cannot hold one upload twice', async () => {
    const { send, submit } = await boot();
    const token = await send(png(10, 10));

    expect(respelled(token)).not.toBe(token);
    expect(Buffer.from(respelled(token).split('.')[1]!, 'base64url')).toEqual(Buffer.from(token.split('.')[1]!, 'base64url'));
    ran.length = 0;
    expect(await refused(await submit([token, respelled(token)]))).toEqual({
      'photos.1': ['The file did not arrive — choose it again.'],
    });
    expect(await refused(await submit([respelled(token)]))).toEqual({
      'photos.0': ['The file did not arrive — choose it again.'],
    });
    expect(ran).toEqual([]);
    expect((await submit([token])).status).toBe(200);
  });

  it('a list longer than its own .max() gets the list rule’s message, and no token is looked up', async () => {
    const { send, submit } = await boot();
    const token = await send(png(10, 10));
    const resolve = vi.spyOn(TemporaryUploads.prototype, 'resolve');

    ran.length = 0;
    const errors = await refused(await submit([token, token, token, token, token]));

    expect(errors).toEqual({ photos: ['The photos field must not have more than 4 items.'] });
    expect(resolve).not.toHaveBeenCalled();
    expect(ran).toEqual([]);
  });

  it('a list shorter than its own .min() gets the list rule’s message, and no token is looked up', async () => {
    const { send, post } = await boot();
    const page = await send(png(10, 10), 'album.pages', '/album');
    const resolve = vi.spyOn(TemporaryUploads.prototype, 'resolve');

    ran.length = 0;
    expect(await refused(await post('/album', { album: { pages: [page] } }))).toEqual({
      'album.pages': ['The album.pages field must have at least 2 items.'],
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(ran).toEqual([]);
  });

  it('a list longer than UPLOADS_MAX_OPEN is refused before any token is looked up', async () => {
    const { send, submit } = await boot();
    const tokens = [await send(png(10, 10)), await send(png(10, 10)), await send(png(10, 10))];
    const resolve = vi.spyOn(TemporaryUploads.prototype, 'resolve');

    ran.length = 0;
    expect(await refused(await submit([...tokens, tokens[0]]))).toEqual({
      photos: ['At most 3 files can be sent at once.'],
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(ran).toEqual([]);
    // Exactly the limit is fine.
    expect((await submit(tokens)).status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it('a token holds for its own field only: a list token in a single field, and the other way round, are refused', async () => {
    const { send, submit } = await boot();
    const listed = await send(png(10, 10));
    const single = await send(png(10, 10), 'cover');

    ran.length = 0;
    expect(await refused(await submit([single], listed))).toEqual({
      'photos.0': ['The file did not arrive — choose it again.'],
      cover: ['The file did not arrive — choose it again.'],
    });
    expect(ran).toEqual([]);
  });

  it('a token, an object, null or nothing in place of the list is never resolved — the list rule refuses it', async () => {
    const { send, submit } = await boot();
    const token = await send(png(10, 10));
    const resolve = vi.spyOn(TemporaryUploads.prototype, 'resolve');

    ran.length = 0;
    for (const value of [token, { 0: token }, 'tu_x,tu_y', null, undefined]) {
      const errors = await refused(await submit(value));

      expect(Object.keys(errors)).toEqual(['photos']);
    }

    expect(resolve).not.toHaveBeenCalled();
    expect(ran).toEqual([]);
  });

  it('a list in an object is found by its path; a null item of a nullable rule passes as null', async () => {
    const { send, post } = await boot();
    const page = await send(png(10, 10), 'album.pages', '/album');

    ran.length = 0;
    expect((await post('/album', { album: { pages: [null, page] } })).status).toBe(200);
    expect(ran).toEqual([{ fields: ['null', 'album.pages.1'], keys: [] }]);
    expect(await refused(await post('/album', { album: { pages: [page, 'tu_forged'] } }))).toEqual({
      'album.pages.1': ['The file did not arrive — choose it again.'],
    });
  });

  it('the target is the list field’s; an item’s path is no field of its own', async () => {
    const { target } = await boot();

    expect((await target('photos')).status).toBe(200);
    expect((await target('photos.0')).status).toBe(404);
  });
});
