# File Storage

## Introduction

`@marmeon/storage` keeps files under keys on *disks*: a directory of the server, an S3 bucket, or memory in tests. Every disk has
the same methods, so code that writes an avatar does not care where it lands. A disk is **public** or **private**. The app serves
the files of a public disk, with headers that keep them from running as pages of your app. A private disk's files leave only
through signed links that expire.

A new app has the package. Otherwise add it with [`marmeon add`](packages.md#introduction), in the version of the app's other framework packages:

```sh
pnpm marmeon add storage
```

`marmeon add` copies the package's migration too, which boots the app, so the `.env` must be valid. Then run `pnpm marmeon migrate`.
Where [`marmeon add`](packages.md#packages-you-add) refuses (yarn, bun, a workspace and the other cases listed there), run
`pnpm add -E @marmeon/storage@<version of your app>`, then `marmeon discover`, `marmeon publish @marmeon/storage` and `marmeon migrate`.

Then inject `Storage` and pick a disk. This controller writes a user's notes to the private `local` disk and sends the browser a
link to the file that works for five minutes:

```ts title="modules/notes/controllers/DownloadMyNotesController.ts"
import type { Authenticated } from '@marmeon/auth';
import { Controller, type HttpContext } from '@marmeon/http';
import { Storage } from '@marmeon/storage';
import { NoteRepository } from '../NoteRepository.ts';

export class DownloadMyNotesController extends Controller {
  readonly #notes: NoteRepository;
  readonly #storage: Storage;

  constructor(notes: NoteRepository, storage: Storage) {
    super();
    this.#notes = notes;
    this.#storage = storage;
  }

  async handle(ctx: HttpContext<Authenticated>) {
    const notes = await this.#notes.query().select(['title', 'body']).where('user_id', '=', ctx.user.id).execute();
    const disk = this.#storage.disk('local');
    const key = `exports/notes-${ctx.user.id}.json`;
    await disk.put(key, JSON.stringify(notes, null, 2));
    return this.redirect(await disk.temporaryUrl(key, { expiresIn: { minutes: 5 }, filename: 'my-notes.json' })).status(303);
  }
}
```

The package also takes **uploads**: a file goes to a private disk ahead of its form, and the form's request checks it. The
[uploads](#uploads) section explains them.

## Configuration

Without any configuration an app has three disks on the local file system:

| Disk | Directory | Visibility |
| --- | --- | --- |
| `local` | `storage/app/private` | Private. The default disk. |
| `public` | `storage/app/public` | Public, served under `/storage`. |
| `uploads` | `storage/app/uploads` | Private. Where uploads wait for their form. |

Disks of your own come from `defineStorage()`, a configuration you list in the app's `config`:

```ts title="config/storage.ts"
import { env } from '@marmeon/core';
import { defineStorage } from '@marmeon/storage';

export const AppStorage = defineStorage({
  env: env({
    S3_BUCKET: env.string().optional(),
    S3_REGION: env.string().optional(),
    S3_ENDPOINT: env.url().optional(),
  }),
  default: 'local',
  disks: (e) => ({
    local: { driver: 'local', root: 'storage/app/private' },
    public: { driver: 'local', root: 'storage/app/public', visibility: 'public', url: '/storage' },
    uploads: { driver: 'local', root: 'storage/app/uploads' },
    s3: { driver: 's3', bucket: e.S3_BUCKET, region: e.S3_REGION, endpoint: e.S3_ENDPOINT },
  }),
});

declare module '@marmeon/storage' {
  interface StorageTypes {
    storage: typeof AppStorage;
  }
}
```

List it in `bootstrap/app.ts`, beside the app's other configuration: `config: [AppConfig, AppStorage]`. An app has one
`defineStorage()`. With `StorageTypes` declared, `storage.disk('pubic')` is a compile error that names the disks, and so is
`url()` on a private disk. `disk()` without a name is the default disk. An app with its own disks that takes uploads lists
`uploads` too, or the first upload fails with the line to add.

| Driver | Options, besides `visibility: 'private' \| 'public'` |
| --- | --- |
| `local` | `root`, relative to the app. `url` for a public disk: a path the app serves, such as `/storage`, or the absolute URL of a CDN in front of the directory. It must not lie under `/_marmeon/`: the app does not start (see [the framework's paths](routing.md#the-frameworks-paths)). |
| `s3` | `bucket`, `region`, `endpoint` for an S3-compatible store, `forcePathStyle`, `credentials`, `root` as a prefix in the bucket, `url` for a public disk. |
| `memory` | `url`. The files are gone with the process: for tests. |

A local disk's `root` is resolved as text against the app's directory before anything on disk is looked at: `..` steps back from the path as written, not from where a symlink in it leads.

Disks are private unless they say `visibility: 'public'`. Keep a local disk's `root` under `storage/`: it is the one directory
a production deployment lets the app write, and the [deployment](deployment.md#storage-and-a-read-only-file-system) page shows
how to keep it.

## Using a disk

| Method | What it does |
| --- | --- |
| `put(key, contents, { contentType }?)` | Writes a file, replacing one under the same key. `contents` is text, bytes, a `Blob` or `File`, or a stream. |
| `get(key)` | The file's bytes. |
| `text(key)` | The file as UTF-8 text. |
| `stream(key)` | The file as a stream, for large files. |
| `open(key, { range }?)` | A stream with the file's size, time and content type. With `range`, only those bytes: `{ start }`, `{ start, end }` (both included) or `{ last }` (the last bytes). The S3 disk asks the store for just those bytes. See [opening a range](#opening-a-range). |
| `exists(key)` | Whether there is a file. |
| `delete(key)` | Removes the file, and says whether there was one. |
| `move(from, to)`, `copy(from, to)` | On the same disk, replacing the target. |
| `size(key)`, `mimeType(key)`, `lastModified(key)` | What they say. |
| `list(directory?, { recursive }?)` | The keys in a directory, sorted. |
| `url(key)` | The public URL of a file on a public disk. |
| `temporaryUrl(key, { expiresIn, filename?, base? })` | A signed link that expires. `expiresIn` is seconds, or a [`Duration`](time.md#spans-of-time) such as `{ minutes: 5 }`, and at most seven days on every disk. |

A `Disk` is given to your code by `storage.disk()`; it is not meant to be implemented, and a later release may add a member. A disk of your own implements `DiskDriver` ([disk drivers](#disk-drivers)).

A missing file throws `FileNotFoundError`. A reader never sees half a file: the local driver writes to a temporary file and
renames it into place. The content type comes from the key's extension on a local disk, and from what was stored on S3 and in
memory: `put()`'s `contentType` counts there only.

### Opening a range

`open(key, { range })` opens some of a file's bytes. The result's `size` is always the whole file's, and `range` says which bytes the
`body` holds:

```ts
const file = await disk.open('exports/report.csv', { range: { start: 100, end: 199 } });
// file.range is { start: 100, end: 199 }; file.size is the whole file's size
```

- `{ start }` reads to the end of the file, `{ start, end }` through byte `end` (included), and `{ last: 500 }` reads the last 500
  bytes. An `end` past the file's end is cut to it, and a `last` bigger than the file gives the whole file.
- A range that starts at or after the file's end, or asks for the last 0 bytes, has `range: 'unsatisfiable'` and an empty body.
  A `last` on an empty file gives that file, with no `range`.
- Anything that is not `{ start, end? }` or `{ last }` throws a `RangeError`, and so do a number that is not whole or is below 0,
  an `end` before its `start`, and a `last` together with a `start` or an `end`. The check runs before the file is looked at, on every disk.
- `acceptsRanges: true` says the disk honours the option. The local, memory and S3 disks do. A custom driver that does not
  returns the whole file and no `range`: check `range` before you treat the body as a slice.
- `size`, `lastModified` and the bytes come from one look at the file. A file that `put()` replaces afterwards keeps its old bytes
  for a body you hold, and a second `open()` sees the new file, so two reads can come from two versions. Store a changed file under
  a new key instead of replacing it under the same one. A file that grows after the open is read no further than the range's last
  byte. A local file that gets shorter while you read a range of it makes the body fail with a `StorageError`.
- On S3 a range is one `GetObject` with a `Range` header, and only its bytes leave the store. When the store refuses the range, a
  `HeadObject` tells the file's size. That happens when the range starts behind the end, or when `last` asks for bytes of an empty
  file. A second `GetObject` then reads the whole file if the range was not behind its end after all. `{ last: 0 }` sends the
  `HeadObject` alone. A store that ignores `Range` sends the whole file: you get it with no `range`, or an empty body with
  `'unsatisfiable'` when the range starts behind its end. A reply with a `Content-Range` this disk cannot read, or with other bytes
  than you asked for, throws a `StorageError`. A store that names no length and sends more or fewer bytes than the range makes the
  body fail with a `StorageError` while you read it. `serveFile()` on S3 still streams every byte through your app. `temporaryUrl()` does
  not, and S3 answers ranges there itself.

`get()`, `stream()` and `copy()` always take the whole file.

## Public and private files

`url()` is for public disks. `disk('public').url('avatars/7.webp')` is `/storage/avatars/7.webp`, and the app serves it on a
route of its own, outside every middleware group: no session, no cookies. A disk whose `url` is an absolute URL, a CDN, gets no
route.

`url()` gives the path or the CDN's address, whichever the disk has. A mail, a feed or a share card needs the whole address, and `new URL(path, base).href` writes it for both: a base in front of a path, nothing added to a URL that is absolute
already. Take the base from the injected `AppConfig`, which is `APP_URL`, never from the request's `Host` header:

```ts title="modules/notes/CoverUrls.ts"
import { Storage } from '@marmeon/storage';
import { AppConfig } from '../../config/app.ts';

export class CoverUrls {
  readonly #storage: Storage;
  readonly #app: AppConfig;

  constructor(storage: Storage, app: AppConfig) {
    this.#storage = storage;
    this.#app = app;
  }

  absolute(key: string): string {
    return new URL(this.#storage.disk('public').url(key), this.#app.url).href; // https://example.com/storage/covers/q3k.webp
  }
}
```

A private disk has no `url()`: it throws. A private file in a mail gets a `temporaryUrl()` with `base`, which expires.

`temporaryUrl()` works on every disk. For a local disk it is a path of the app,
`/_marmeon/storage/<disk>/<key>?expires=…&signature=…`, signed with a key derived from `APP_KEY`, and the signature covers the
path, the file name and the expiry. A changed or expired link answers 403. `base` makes it absolute, for a mail: pass the `url` of
the injected `AppConfig`, which is `APP_URL`. An S3
disk presigns a link to the bucket instead. A link lasts at most seven days on every disk (the limit of S3's presigned URLs); `expiresIn` beyond that throws a `RangeError`. For a link that lasts, serve the file through a route of your own with `serveFile()`.

Every file the app serves goes out with:

- `X-Content-Type-Options: nosniff`, so the browser never guesses HTML in a picture;
- `Content-Security-Policy: sandbox`, so a file that is shown anyway runs no script and gets no cookies;
- `Content-Disposition: attachment` for everything but PNG, JPEG, GIF, WebP and AVIF images. HTML, SVG, XML, PDF and text are
  downloaded, never shown on your app's origin.

A public file is sent with `Cache-Control: public, max-age=0, must-revalidate` and its `Last-Modified`, a temporary link with
`private, no-store`. No answer of a temporary link's route, a refused signature included, carries `CDN-Cache-Control` or `Surrogate-Control`, also
when a middleware sets them. A missing file and a refused key are the same 404, so nobody learns which files exist. To send a file from a
controller of your own, behind its own policy, use `serveFile()`, which the [responses](responses.md#downloads) page shows.
`serveFile()` announces the disk's size as `Content-Length`, and `startServer()` sends no byte past it. An empty file announces `Content-Length: 0`. A disk of your own reports the file's true size: a size that is too small cuts the file.

The start fails when a private local disk shares a directory with a public one, the same root or one inside the other, also
through a symlink: its files would be served as public. So does a private disk with a `url`, and on S3 a private and a public
disk in one bucket whose prefixes overlap.

### Ranges and video

The routes above answer a `Range` request of a GET, which a browser sends to play or seek in a video or an audio file, and to
resume a download. A request for bytes `2-4` gets `206 Partial Content` with `Content-Range: bytes 2-4/10` and only those bytes.
A range that starts at or after the file's end gets `416` with `Content-Range: bytes */10`, no body and `Cache-Control: no-store`,
and so does `bytes=-0`. A file that supports ranges announces `Accept-Ranges: bytes`, also on a plain `200`, on `304` and on
`HEAD`. `HEAD` ignores `Range`.

With `ranges: true`, `serveFile()` understands one range of the unit `bytes`: `bytes=2-4`, `bytes=2-` or `bytes=-4`, the last four bytes. Any other
`Range` header gets the whole file with `200`: another unit, a malformed value, an end before its start, or several ranges such as
`bytes=0-1,4-5`. An end past the file's last byte is cut to it, and a suffix longer than the file gets the whole file as `206`. A
number beyond `Number.MAX_SAFE_INTEGER` counts as that number. In an empty file every range that names a start gets `416` with
`Content-Range: bytes */0`, and `bytes=-4` gets the empty file with `200`.

- **Every answer keeps the safe headers.** `nosniff`, the sandbox, the disposition and the type are the ones of a whole file. A `206`
  keeps the route's `Cache-Control`, so a public file stays `max-age=0, must-revalidate`.
- **`If-Modified-Since` comes first.** A file that did not change is a `304` before any range is looked at. `If-Range` with the exact
  `Last-Modified` text of a file at least a second old answers the range; any other `If-Range`, an entity tag included, gets the
  whole file. No `ETag` is sent.
- **A failed precondition is a `412`.** No `ETag` is issued, so an `If-Match` other than `*` fails, and so does an
  `If-Unmodified-Since` older than the file's `Last-Modified`. The answer has no body and is not cached. It comes before
  `If-Modified-Since` and holds for `HEAD` too.
- **Only the slice leaves the disk.** The route asks the disk for those bytes alone.
- **Only a disk from `Storage` answers a range.** A disk object of your own, or a wrapper around any disk, one from `Storage` included, gets the whole file. A route
  that changes the bytes `serveFile()` returns leaves `ranges` off. A wrapper that changes no bytes, such as a key prefix or
  logging, is not needed: map the key in the route and pass the disk from `Storage`.
- **A signed link must cover the playback.** Every range request checks the signature and the expiry again, so `expiresIn` has to last
  as long as someone watches, pauses and resumes. A signed link's `206` is `private, no-store`.
- **Replace a file under a new key.** The bytes of two requests come from two looks at the file. A file that `put()` replaces under
  the same key between two requests can reach a player as a mix of two versions, and a replacement within the second of the
  file's `Last-Modified` goes unseen by `If-Range`.
- **A middleware that tests for `status === 200` sees `206` and `416`.** A global middleware or proxy that changes the bytes of
  a response, compresses it say, leaves `206` alone. The framework compresses no disk response. A throttle or a counter sees one
  request per seek, so count a download in your own route, as [responses](responses.md#downloads) shows.
- **A `<video src>` plays, the address bar downloads.** The video element needs ranges and the right type, and both come with the route.
  Opening the URL in a tab still downloads the file, because everything but a raster image goes out as an attachment. The type
  comes from the key's extension on a local disk (`.mp4`, `.webm` and `.ogv` are known, `.mov` and `.m4v` are not): a video under
  a key without one is `application/octet-stream`, and a browser may refuse it.

## Keys

A key is a relative path of `/`-separated segments, such as `avatars/7.webp`. Two measures keep a key inside its disk:

1. **Every key is checked**, on every disk: no `.` or `..` segment, no leading `/` or drive letter, no backslash, no control
   character, no empty segment, at most 1024 bytes. A key that breaks a rule throws `InvalidKeyError`. Nothing is cleaned up,
   so `avatars/../secret.txt` is refused instead of reaching `secret.txt`.
2. **A local disk stays inside its root.** Each path is resolved, symlinks included, and must lie inside the root's real path.
   A symlink that leads out of the root is refused, for reads and for the directory a new file would go into. A symlink at the
   key itself is replaced on write, never written through.

Still, build keys from values you control, such as an id, rather than from a name a user typed.

## S3

An S3 disk needs the AWS SDK, which the app installs itself:

```sh
pnpm add @aws-sdk/client-s3@^3 @aws-sdk/s3-request-presigner@^3
```

When the default disk or the uploads disk is on S3, the start checks that the SDK is installed and fails with this command if it
is not. A disk the app only names somewhere says so when it is first used, and so does a disk without a bucket, such as an unset
`S3_BUCKET`. Without `credentials` the SDK finds them itself: from the environment or the machine's role. With an `endpoint`, the
bucket goes into the path, which most S3-compatible stores expect. When an S3 store sends no `Content-Length`, `open()` without a
range and `size()` report 0, and `serveFile()` sends the file to its end without a `Content-Length`. A range the store answers
with a `Content-Range` reports the size from that header. A range the store answers without a `Content-Range` gives the whole
file with no `range`, unless its length shows that the range lies behind the end. The same happens when the store sends no length
for the size lookup of an unsatisfiable range. A disk that wraps such a disk's body keeps the body it was given, or passes on a size it knows.

A disk's visibility is the disk's, not the object's. A public S3 disk needs a bucket policy that makes its files readable, since
the disk sets no ACLs. `temporaryUrl()` presigns a download that is an attachment unless the file name is a raster image's, with
the content type of the file name's extension.

> [!WARNING]
> Files on S3 are served by the store, not by the app, so the headers of [public and private files](#public-and-private-files)
> do not apply. Keep the bucket on an origin of its own, never your app's domain: an HTML file there would run as a page of your
> app.

A stream of unknown length is read into memory before it is uploaded.

## Disk drivers

A package or an app can bring its own disk driver, for Google Cloud Storage or an FTP server say. Its provider lists it in
`static diskDrivers`, and a disk in `defineStorage()` names it with `driver`. The framework keeps visibility and signed links
for it as for the built-in disks, and gives its `temporaryUrl()` the expiry as `expiresInSeconds`, whole seconds, whatever span the app wrote. The [drivers](drivers.md#disk-drivers) page has the contract and what it guarantees.

## Uploads

A file from a user goes ahead of its form. The browser sends it while the user fills in the rest, with progress, and the form
then sends a token in the file's place:

1. **A target for the field.** The browser asks the form's own route for a target, with the file's name, size and type. The
   route's middleware, bindings and `authorize` run, so whoever may send the form may upload its files, and the field's `upload()`
   rule decides the limit. The controller does not run. A field without the rule is a 404, a file that is too large a 422. A name with a NUL character is a 400. A lone half of a
   surrogate pair in the name is replaced with U+FFFD, and a name longer than 255 characters is cut to 255, counted in Unicode code
   points, so a character that takes two UTF-16 units is never cut in half.
2. **The bytes** stream onto the private `uploads` disk, never into memory, and are cut off at the size the browser announced (never
   above the rule's `maxBytes`), whatever its `Content-Length` says. A file that is cut off leaves nothing behind.
3. **The token in the form.** On submit, before the schema runs, the token is checked: its signature, the session it was made
   for, the route and the field, its expiry, and that it was not used yet. The file's type is read from its first bytes, never
   from its name or the type the browser sent (that one is sent, not trusted), and the rule checks the size and the type.

The controller gets a `TemporaryUpload` and stores it where it belongs. The [requests](requests.md#files) page shows the
controller, the [validation](validation.md#uploads) page the rule, and the [forms](forms.md#uploads) page the browser's side.

- **Once.** `store(disk, directory)` uses the token up and moves the file under a random name with the extension of its real
  type. Of two submits that race, exactly one stores the file, and the other gets a 422 at its field. A submit that fails on
  another field keeps the token usable. A `directory` that makes no valid key with the file name throws `InvalidKeyError`
  before the token is used, so the upload still works. If the disk fails after that, the token stays used; once it is a day
  old and was used at least an hour ago, `uploads:prune` removes what is left of the upload.
- **An image's size.** `await upload.dimensions()` returns the `{ width, height }` of a PNG, JPEG, GIF, WebP or AVIF as a browser
  shows it, with an EXIF turn or an AVIF rotation applied. It reads only the first 256 KB (a ranged read on S3, pinned by the
  ETag like the type check) and decodes nothing; a file that is no image, or whose header is cut off or damaged, gives
  `undefined`. Call it before `store()`, which moves the file (afterwards it throws), and keep the size with the record. See
  [images](images.md#images-from-the-server).
- **A limit on the pixels.** `dimensions: { maxWidth, maxHeight, maxPixels }` on a rule refuses a PNG, JPEG, GIF or WebP by the size in
  its header, read once on submit before the rule and the controller run; one that cannot be read is refused too. A PDF or ZIP of the
  rule passes without a pixel check, and so does an image inside it; a job that runs ffmpeg or a renderer over them sets its own
  limit. Any other type (AVIF, MP4, MP3) is refused in a rule with `dimensions`. See
  [validation](validation.md#uploads).
- **A session.** An upload belongs to the session it was made in, and a request without one gets a 419. A guest's page keeps no
  session by itself, so a guest's page with an upload field calls `persist()` of the injected `Session` in its controller. The
  [session](session.md#when-a-session-is-kept) page explains why.
- **A limit on the route.** The target is a request to the form's own route, so its `throttle()` counts it, and the submit counts
  again: a file costs two requests of the limiter. `Limit.perMinute(60)` lets 30 files a minute through, and a limit of 30 lets 15.
  Size the limit for that. It is also the only count of uploads. On a local `uploads` disk the bytes go to the framework's
  `PUT /_marmeon/uploads/:id`, a route with no limiter of its own, but one that only a signed address from a target request
  reaches, and the rule's `maxBytes` cuts off what it sends. On S3 the browser posts them straight to the bucket with a presigned
  POST that its policy caps at the same size. Put `throttle()` on every route that has an upload field.
  See [rate limiting](rate-limiting.md#applying-limits-to-routes).
- **Never echoed.** A `TemporaryUpload` turns into nothing as JSON: old input after a failed submit, a log line and a JSON answer
  never hold the token or the file.
- **HTML, SVG and XML** are never accepted, whatever the rule's `mime` list says.
- **The types a rule can name** are those known by their first bytes: PNG, JPEG, GIF, WebP and AVIF images, PDF, ZIP, MP4 and MP3.
  Any other type in `mime` throws when the rule is built. A file of another format, such as CSV, counts as
  `application/octet-stream`, which only a rule without `mime` accepts.
- **A HEIF image is no MP4, and an ID3 tag alone is no MP3.** HEIC and AVIF use the container of MP4 and name their format as a
  brand at the start of the file. A file that names a common HEIF brand (`mif1`, `heic` and the like) is never `video/mp4`. It is
  `image/avif` when it names an AVIF brand, otherwise `application/octet-stream`. A file with an ID3 tag is `audio/mpeg` only when
  the header of an MPEG audio frame follows the tag, directly or after fewer than 1 024 zero bytes.
- **MP4 and MP3 can still hold an image.** An image that names only MP4 brands counts as MP4, an MP3 can have a cover, and an image
  can stand behind a frame header. ffmpeg decodes all of them. A job that runs a decoder over uploads sets its own pixel limit.
- **A text file of any format.** `upload({ maxBytes, text: true })` takes a file such as a CSV that passes as text, by its first
  1 024 bytes: no signature known here (image, PDF, ZIP, MP4, MP3), no markup at the start (HTML, SVG, XML, in UTF-8 and UTF-16
  alike), and no `0x00` byte, which is how binary files and executables show. Behind a UTF-16 byte order mark text has NUL bytes, so
  there no 16-bit unit may be zero, and no known format may follow the mark. UTF-8 (with or without a BOM), Windows-1252 and UTF-16
  with a BOM pass; UTF-16 without a BOM does not. A long file that starts with nothing but blanks is refused, and an empty file
  counts as text. A script (shell, JavaScript, PostScript) is text too: the content is data, and it is as safe as the way it leaves
  the app. Serve it through `serveFile()` or `temporaryUrl()` (`nosniff`, `sandbox`, a download; see
  [public and private files](#public-and-private-files)); an app that shows or converts it another way escapes it, or decodes it
  strictly, itself. `text` and `mime` together are a type error: they are two statements about one file. The upload's `mime`
  stays `application/octet-stream` and `store()` names the file `….bin`.
- **One file or a list per field.** A file belongs in a field of its own, in the body or in an object that is always there; the field
  itself may be `upload(…).nullable()`. Several files are a list in a field of its own, `r.array(upload(…))`, which may have
  `.min()`, `.max()` and `.custom()`. The list itself is never optional, nullable or defaulted: an empty list already means no
  file. Each item is a token of its own, checked like a single file, and its errors are shown at its place (`photos.2`). The same
  token twice in one list is refused the second time. A list that its own `.min()` or `.max()` refuses gets that message, and a
  list longer than `UPLOADS_MAX_OPEN` gets one 422 at the field (`marmeon.validation.upload.count`): a session never holds more
  open uploads. In both cases no token is looked up. A list of lists or of objects with a file, an optional list, a
  comma-separated `r.list(upload(…))` (it splits a string only after the tokens are checked), a file inside an optional or
  nullable object, in a union or in `.when()` fields stops the start when the routes load (error S2), and the message names the
  field. (A form without JavaScript is not supported either.)
  A schema built [per request](validation.md#a-schema-built-per-request) is read with the request instead: its unsupported shape answers 500 then.

On S3, the browser sends the file straight to the bucket with a presigned POST that limits its size. The bucket then needs CORS
for your app's origin, and the app one more package: `pnpm add @aws-sdk/s3-presigned-post@^3`.

A presigned POST can be used again until it expires, so a second POST could replace a file after its type was read. The check
therefore pins the object by its ETag: the first bytes are read only if the object still has it, and `store()` copies or reads
the file only if it still has it too. A file that changed in between is refused like one that never arrived (a 422 at its field). The store must honour conditional reads and copies (`If-Match`, `x-amz-copy-source-if-match`); AWS S3
does, and so does the S3-compatible store the tests run against.
Storing does not read the file into memory: on the same S3 store the bucket copies it, elsewhere it is streamed with its length.

### Reading an upload

`await upload.bytes()` returns the file as a `Uint8Array`, and `await upload.text()` as UTF-8 text with a
leading byte order mark removed. Neither uses the upload up: the file stays where it is and `store()` still works, so an import
can read, check and answer without keeping anything, and a corrected form can send the same token again. A second call reads
the file again. At most the checked `size` is read, so a file that grew meanwhile is not buffered, and on S3 the read is pinned by
the ETag like `store()`. A file that is gone, changed, shorter or longer than checked is a 422 at its field ("The file did not arrive"); so is
`text()` of bytes that are no UTF-8. For another encoding take `bytes()`, and for a CSV `readCsv()`
([importing a CSV file](tables.md#importing-a-csv-file)). The bytes sit in memory, so keep the rule's `maxBytes` as low as the
use needs. Like `dimensions()`, both throw after `store()`, which moves the file.

### An upload that answers with its record

A form answers with a redirect, so the page reads the new record on the page it lands on. A picker that selects what it has just
uploaded needs the record in the answer instead: its id and its URL. Send that request with `useAction()` rather than
`form.submit()`. The route answers `this.json(…)`, and the component holds the result.

The upload is the form's: a route form hosts the field and starts the upload when a file is chosen, with `<FileInput>` or
`useUpload()`. The field then holds an `Upload`, which an action sends as its token like a form does. The token belongs to the
route and the field it was made for, so the action must call the same route: `useForm('media.store', …)` for the field,
`useAction('media.store')` for the answer. Throttle the route, as the [limit](#uploads) above says.

```ts title="modules/media/MediaServiceProvider.ts"
import { clientKey, Limit, RateLimiter } from '@marmeon/cache';
import type { Application, ServiceProvider } from '@marmeon/core';

export class MediaServiceProvider implements ServiceProvider {
  boot(app: Application): void {
    // Two requests a file (target and submit): 60 a minute are 30 files.
    app.container.make(RateLimiter).for('media.store', (ctx) => Limit.perMinute(60).by(String(ctx.user?.id ?? clientKey(ctx.ip))));
  }
}
```

```ts title="modules/media/routes.ts"
import { authenticate } from '@marmeon/auth';
import { throttle } from '@marmeon/cache';
import { defineRoutes, everyone } from '@marmeon/http';
import { StoreMediaController } from './controllers/StoreMediaController.ts';

export default defineRoutes((Route) => {
  Route.middleware(authenticate()).middleware(throttle('media.store')).authorize(everyone).post('/media', StoreMediaController).name('media.store');
});
```

The controller refuses an image that is too large (the [pixel limit](images.md#limiting-the-size-in-pixels)), stores the file on
the public disk, inserts the record (a `media` table with `path`, `width` and `height`) and returns what the picker needs. A
failed insert deletes the stored file again, because `store()` cannot be undone and the record would never name it:

```ts title="modules/media/controllers/StoreMediaController.ts"
import { Controller, defineRequest, ValidationError, type ContextOf } from '@marmeon/http';
import { Storage, upload } from '@marmeon/storage';
import { rules as r } from '@marmeon/validation';
import { MediaRepository } from '../MediaRepository.ts';

const MAX_SIDE = 8000;

export const StoreMediaRequest = defineRequest({
  schema: r.object({ file: upload({ maxBytes: 5_000_000, mime: ['image/png', 'image/jpeg', 'image/webp'] }) }),
});

export class StoreMediaController extends Controller {
  static request = StoreMediaRequest;

  readonly #storage: Storage;
  readonly #media: MediaRepository;

  constructor(storage: Storage, media: MediaRepository) {
    super();
    this.#storage = storage;
    this.#media = media;
  }

  async handle(ctx: ContextOf<typeof StoreMediaRequest>) {
    const { file } = ctx.body;
    const size = await file.dimensions(); // before store(), which moves the file
    if (!size || size.width > MAX_SIDE || size.height > MAX_SIDE) {
      await file.discard();
      throw new ValidationError({ file: [`Choose an image of at most ${MAX_SIDE} by ${MAX_SIDE} pixels.`] });
    }
    const disk = this.#storage.disk('public');
    const path = await file.store(disk, 'media');
    const media = await this.#media.insert({ path, width: size.width, height: size.height }).catch(async (error: unknown) => {
      await disk.delete(path).catch(() => false); // store() has no undo: the file would stay without a record
      throw error;
    });
    return this.json({ id: media.id, url: disk.url(path) }, { status: 201 });
  }
}
```

The controller keeps any size in pixels, and `null` for a file whose size it cannot read. A picker that only takes images it can
show refuses both before `store()`, as [limiting the size in pixels](images.md#limiting-the-size-in-pixels) shows.

The component sends the action once the field says `uploaded`. Whatever the answer, the upload is spent: a file that was stored,
discarded or lost to a failed insert cannot be sent again. So the component empties the field with `cancel()` after every call and
lets the user choose a file again:

```tsx title="modules/media/views/MediaUploader.tsx"
import { FileInput, useAction, useForm } from '@marmeon/react';

export function MediaUploader({ onUploaded }: { onUploaded: (media: { id: number; url: string }) => void }) {
  const form = useForm('media.store', { file: null });
  const store = useAction('media.store');
  const file = form.data.file;
  return (
    <div>
      <FileInput field={form.field('file')} accept="image/png,image/jpeg,image/webp" />
      {file?.uploading && <progress value={file.progress} max={1} />}
      {(store.errors.file ?? file?.error) && <p role="alert">{store.errors.file ?? file?.error}</p>}
      {store.exception && <p role="alert">The image could not be saved. Choose it again.</p>}
      <button
        type="button"
        disabled={file?.status !== 'uploaded' || store.pending}
        onClick={async () => {
          if (file?.status !== 'uploaded') return;
          const result = await store.submit({ data: { file } });
          file.cancel(); // the token is spent, whatever the answer: empty the field for the next file
          if (result.ok && result.kind === 'data') onUploaded(result.data);
        }}
      >
        Use this image
      </button>
    </div>
  );
}
```

A 422 from the rule or the controller shows at `store.errors.file`, and a failure such as a 500 at `store.exception`; both stay
until the next call. The [actions](actions.md#the-result) page lists the other outcomes. A page that needs no record
in the answer keeps the form and its redirect.

### An upload over several requests

A flow that spans requests (upload, preview, confirm) can hold the upload in the session instead of keeping a table of its own.
`await upload.keep({ scope: 'products-import', minutes: 30 })` returns the upload's `id`; put it where the next request finds it
(a flash message, a path). The next request injects `StagedUploads` and asks `await uploads.staged(id, 'products-import')`, which
returns the `TemporaryUpload` again (`bytes()`, `text()`, `store()`, `dimensions()` work as before) or `undefined`.

```ts
// the preview: read and show the file, then hold it
const id = await ctx.body.file.keep({ scope: 'products-import', minutes: 30 });
// the confirmation: a path parameter names it, the session decides whether it is this user's
const file = await this.#uploads.staged(ctx.params.import, 'products-import');
if (!file) abort(404);
```

- **Bound as before.** A kept upload still belongs to the session it was made in, and `staged()` takes that session from the
  request, never from the id. Another session, a request without one, another scope, a made-up id, a used or an expired upload
  are all the same `undefined`, so an id tells nobody anything. The scope (letters, digits, `.`, `-`, `_`, at most 100) names the
  flow; the token the form sent stops working once the upload is kept.
- **Not for ever.** `minutes` is 1 to 1 440. Holding an upload again restarts the wait, but never past 24 hours after it was
  made. Once the wait is over `staged()` finds nothing, and `uploads:prune` deletes the file and its row like any other expired
  upload. On S3 the row can [stay a little longer](#the-uploads-table).
- **Counted.** A kept upload is one of the session's open uploads (`UPLOADS_MAX_OPEN` and the byte limits) until it is used up,
  discarded or expired.
- **Pinned.** On S3 a presigned POST can send to the key again until it expires, so `keep()` pins the object the form's check saw
  (its ETag, kept with the scope) and `staged()` returns it only if it is still that object: a file replaced after the check, by
  another type or by anything else, is `undefined`. `staged()` also reads the type from the bytes again, and a file that is HTML,
  SVG or XML, or larger than the field allowed, is not returned. On a local disk the bytes arrive once, so there is nothing to swap.
- **Use it up or drop it.** `store()` uses a kept upload up like any other. `await upload.discard()` makes the upload unusable and
  deletes the file when the flow ends without storing it (`false` when it was used already). On a disk that is not S3 it
  deletes the row at once. On S3 the row stays, marked, until the send window plus an hour has passed since the upload was made: S3
  takes a new send until the send window ends, and a send that started in time can finish later. So schedule `uploads:prune` for
  discarded uploads too. If the file cannot be deleted, `discard()` throws: the upload is unusable already, and the next
  `uploads:prune` deletes the file.
- **A new session id drops it.** Whatever gives the session a new id — signing in or out, confirming the password, a second factor, a
  passkey — starts a new session scope, so a flow does not carry over: the uploads kept before expire on their own.

`keep()` throws a `TypeError` for a scope or minutes out of range and for an upload that was used or has expired.

### The uploads table

Uploads keep their tokens in a table, which the app creates once. The table is `temporary_uploads` (`UPLOADS_TABLE` of `@marmeon/storage`):

```sh
pnpm marmeon make:uploads-table
pnpm marmeon migrate
```

`/up/ready` checks the table's columns once the uploads are set up, which is when storage, http, database and encryption are all
loaded. An app that never made the table, because it uses storage for its disks alone, stays ready; an upload then says which
command makes the table.

`make:uploads-table` writes the migration into the `system` module, or the module `--module` names. It is `marmeon publish
@marmeon/storage`: when your app has the migration already, it writes nothing and ends with exit code 0. Like the cache, the table is
written on a connection of its own and never inside the app's transactions: a rollback after `store()` must not make a used token
usable again. On SQLite give it the cache's own file with `UPLOADS_CONNECTION`, as the
[cache](cache.md#the-database-driver-and-transactions) page explains. Postgres needs nothing.

The table has two indexes for the counts of open uploads. A table created before the limits lacks them, and one more migration
adds them. Name its file with the current timestamp, so it runs after the create migration. A table made by the current
`make:uploads-table` has the indexes already, and the migration then changes nothing:

```ts title="modules/system/migrations/2026_10_16_090000_index_temporary_uploads_table.ts"
import { defineMigration, sql } from '@marmeon/database';
import { uploadsTableConnection } from '@marmeon/storage';

export default defineMigration({
  connection: uploadsTableConnection,
  up: (schema) => {
    schema.raw(sql`create index if not exists temporary_uploads_expires_at_index on temporary_uploads (expires_at)`);
    schema.raw(sql`create index if not exists temporary_uploads_session_expires_at_index on temporary_uploads (session, expires_at)`);
  },
  down: (schema) => {
    schema.raw(sql`drop index if exists temporary_uploads_session_expires_at_index`);
    schema.raw(sql`drop index if exists temporary_uploads_expires_at_index`);
  },
});
```

| Variable | Default | Effect |
| --- | --- | --- |
| `UPLOADS_DISK` | `uploads` | The private disk where uploads wait. A public disk fails the start. |
| `UPLOADS_CONNECTION` | `default` | The database connection of the uploads table. |
| `UPLOADS_LIFETIME_MINUTES` | `120` | Minutes a token works after its target was handed out, at most 1440. |
| `UPLOADS_SEND_WITHIN_MINUTES` | `15` | Minutes the browser has to send the file to its target, at most 1440. |
| `UPLOADS_MAX_OPEN` | `20` | Open uploads one session may hold. |
| `UPLOADS_MAX_OPEN_MB` | `1024` | Megabytes the open uploads of one session may announce together. |
| `UPLOADS_MAX_OPEN_TOTAL_MB` | `10240` | Megabytes the open uploads of all sessions together may announce. `0` turns the limit off. |

An upload is open from its target until the form uses it up or its token expires. A target that would pass one of the three limits
gets a 429 with a `Retry-After` header (seconds until the first open upload that counts expires), and the browser shows the
message at the field. A guest session costs nothing to make, so the limit over all sessions is the one that keeps unsent files
from filling the disk: it turns "disk full" into "uploads refused" while the rest of the app keeps running. The browser announces
each file's size with its target, and the bytes are cut off there (a 413 above it), so the sums stay honest. Forms that take many
or large files in one session raise the first two. Every open upload counts for at least 64 KiB in the sums, so even empty files
run into the limits. A file larger than a limit could ever take gets a 422 with the real maximum, never a 429.

`uploads:prune` deletes every unused upload whose token has expired (`UPLOADS_LIFETIME_MINUTES`) and every upload made more than a day
ago, used or not. It first makes the rows unusable, then deletes each file and only then its row.

On S3 it keeps a row, marked, until the send window (`UPLOADS_SEND_WITHIN_MINUTES`) plus an hour has passed since the upload was made. S3 takes a new send until the send window ends. A send that started in time can finish later, so the row waits one more hour. Every run deletes the file again, and the first run after that time removes the row. The command prints how many rows wait and still ends with exit code 0.

With the default settings, an upload whose token expired is past that time already. A kept upload that expires sooner than that after it was made can wait.

A file that `uploads:prune` cannot delete keeps its row, the command ends with exit code 1, and the next run tries again; a file the uploads disk does not have counts as deleted. Last it lists the root of the uploads disk and deletes each file named like an upload key (a lowercase v4 UUID with no extension) that has no row and was last written more than a day ago, whatever `--hours` says. A file with a row is never touched by this sweep. A disk that cannot be listed keeps all its files, and so does a file whose time or delete fails; the command ends with exit code 1 and the next run tries again. The error of a disk can quote its URL or an access key, so the command masks it with the app's [redactor](logging.md#patterns-of-your-own) before it prints it. Rows on another disk than the one `UPLOADS_DISK` names now are dropped with a warning that names the disk, and their files stay there. With no uploads disk configured, the command fails before it touches a row. `--hours` changes the age, and a value below `UPLOADS_LIFETIME_MINUTES` would delete uploads
whose form is still open, so it needs `--force`. A blank `--hours=` is a wrong call (exit code 2), not 0 hours. An upload kept for a later request is spared while it waits, whatever `--hours` says. An upload that `store()` used less than an hour ago is spared too, because `store()` may still be moving its file. A `store()` that takes longer than an hour can still lose its file. Unsent files stay on the disk until it runs, so schedule it every hour:

```ts title="modules/system/schedule.ts"
import { defineSchedule } from '@marmeon/scheduler';

export const schedule = defineSchedule((s) => {
  s.command('uploads:prune').hourly().withoutOverlapping().onOneServer();
});
```

The root of the uploads disk belongs to uploads: keep your own files off it, or at least never name them like a v4 UUID, because the
sweep deletes such a file a day after it was last written. Give each uploads table an uploads disk of its own. Two apps, or staging
and production, must not share one bucket and root, or each deletes the other's files.

The command skips the sweep, prints a warning that names the reason and the other disk, and still ends with exit code 0 when it
can show that the uploads disk shares its storage: the uploads disk is the default disk (`default` of `defineStorage()`), or another
disk of yours has a local root that is the uploads root or a directory above it (compared by resolved path, by real path, so a link
counts, and by device and inode, so a directory under two names counts), or an S3 disk of the same bucket whose prefix is the uploads
prefix or above it (an S3 disk with an empty root is the whole bucket, so it always counts). The endpoints are not compared: one
store can be written as no endpoint, an AWS URL or a URL with a port. Nothing is skipped when the uploads root is above the other
disk's, because the sweep reads only the files directly in the root. A disk of a custom driver, a bucket that is not set, or a root
the command cannot inspect (an error other than a missing directory) cannot be compared, so the sweep is skipped as well. Two apps
that share a bucket are not seen by this check, and neither are your own UUID-named files directly in the root of a disk that only
uploads use: the sweep deletes them.

On S3 the prune uses the send window that you configure now. After you lower `UPLOADS_SEND_WITHIN_MINUTES`, an older POST can still
create a file whose row is gone. The sweep deletes it a day after it was written. If the sweep is skipped, stop handing out upload
targets and wait for the old window plus an hour before you lower the value, or delete such files by hand afterwards.
In a bucket with versioning every delete of a key that is gone already adds a delete marker, so give the bucket a lifecycle rule that
removes expired markers.

On S3 the sweep lists the root prefix of the disk, so the credentials of the uploads disk need `s3:ListBucket` on the bucket in
addition to the object permissions. Without it the listing fails, the sweep deletes nothing and the command ends with exit code 1.

On several servers, give them one shared uploads disk, such as S3 or a shared volume, and run the command on one server. With a
local uploads disk on each server, schedule it on every server without `onOneServer()` and without `withoutOverlapping()`: with a
shared [cache](cache.md) (`database` or `redis`) every server takes the same lock, so the others would skip:

```ts title="modules/system/schedule.ts"
import { defineSchedule } from '@marmeon/scheduler';

export const schedule = defineSchedule((s) => {
  s.command('uploads:prune').hourly();
});
```

The first prune takes the rows of the other servers' files, and each server deletes those files from its own disk a day after they
were written. Prunes at the same time are safe: every step is one conditional statement, and the sweep deletes only files without
a row. The same holds for a volume that was not mounted during a prune: the prune counts its files as deleted, and the first prune
after the volume is back deletes those of its files that were last written more than a day ago.

#### MySQL

Select MySQL with `DB_DRIVER=mysql` ([MySQL](database.md#mysql)); this is how the uploads table works on it. MariaDB is not supported ([D28](errors.md#server-error-codes)). A target counts and inserts in one
statement outside any transaction. At the server's default isolation level (REPEATABLE READ) InnoDB locks the rows it counts, so several
targets at once can deadlock, and InnoDB rolls one back and writes nothing of it; at READ COMMITTED it does not lock them, and the count after
the insert settles the race. The target treats that like a limit that passed meanwhile: it waits a moment and tries again, a few times, and
then answers 429 like any target over a limit, never a 500. A session never holds more than `UPLOADS_MAX_OPEN` open uploads with a token, and a token is used
up exactly once, however many submits race for it. A target that cannot take its own row back after
repeated deadlocks leaves that row without a token, and the row still counts against the limits, the session's and the one over all sessions, until it expires.

`uploads:prune` and `discard()` work the same way on MySQL as on the other databases: every step is one statement on the uploads connection, which has
no transactions. The prune marks the rows that qualify in one `UPDATE`, deletes each file, and only then deletes the row (on S3 [not before the send window plus an hour has passed](#the-uploads-table)). A file that cannot be deleted
keeps its marked row, which no token resolves, and the next prune takes it; a file that is gone already counts as deleted. A statement that InnoDB picks
as a deadlock victim runs again, three times in all, and any other error ends the prune with the rows it did not finish still marked.

The table must be exactly what the migration of `make:uploads-table` creates: the same columns and types, text columns that compare byte by
byte (the sessions `Ab` and `ab` stay two sessions), one unique index on `id`, the same other indexes, no foreign keys, no triggers (a trigger is
only visible to a role with the `TRIGGER` privilege on the table, see [MySQL](database.md#the-catalog-of-mysql)) and the InnoDB engine. On first
use the service compares them and refuses a table that differs, before it writes anything, with error [D6](errors.md#server-error-codes) that
names the first difference and the statement that fixes it.

### Replacing a file

`store()` returns the key it chose, a random name, so keep that key in the record. Replacing a stored file touches two systems
that cannot commit together, a disk and the database. Order the work so that a failure leaves at most a stray file, never a
record that points at nothing. Only a connection lost during the commit itself can leave the record without its file: the server
may have committed while the app sees an error, and `afterRollback()` then deletes a file the committed row names. To rule that
out, leave the delete out of `afterRollback()` and clear stray files with `list()` from time to time.

1. Store the new file **before** the transaction, so the record never names a file that does not exist yet.
2. Inside the transaction, register `afterRollback()` to delete the new file, then write the new key.
3. Register `afterCommit()` to delete the old file, so it goes only once nothing points at it any more.

```ts title="modules/notes/NoteCovers.ts"
import { afterCommit, afterRollback, Connections } from '@marmeon/database';
import { Storage, type TemporaryUpload } from '@marmeon/storage';
import { NoteRepository } from './NoteRepository.ts';

export class NoteCovers {
  readonly #connections: Connections;
  readonly #notes: NoteRepository;
  readonly #storage: Storage;

  constructor(connections: Connections, notes: NoteRepository, storage: Storage) {
    this.#connections = connections;
    this.#notes = notes;
    this.#storage = storage;
  }

  async replace(noteId: number, upload: TemporaryUpload) {
    const disk = this.#storage.disk('public');
    const key = await upload.store(disk, 'covers');
    return this.#connections.transaction(async () => {
      await afterRollback(() => disk.delete(key).catch(() => false)); // the record never got the new file
      const note = await this.#notes.findOrFail(noteId); // a missing note throws, which rolls back
      await this.#notes.update(noteId, { cover_path: key });
      const old = note.cover_path;
      if (old) await afterCommit(() => disk.delete(old).catch(() => false)); // nothing points at it any more
      return key;
    });
  }
}
```

The `catch` keeps a failed delete from turning a committed replacement into an error: a stray file is all that is left, and
`list()` finds it. Throw, or return an `err()`, rather than returning plainly: a plain return commits, and `afterRollback()` would not delete the
new file (a stray, not a broken record). The [transactions](transactions.md#after-the-commit) page covers
both hooks.

### A file that is private until its record is published

A file on the `public` disk is reachable at `url()` the moment it is stored, and nothing checks who asks. A file that must wait
for its record, such as an attachment of a draft, therefore never goes onto a public disk before the publication. Store it on a
private disk, `local` for example. A private disk has no `url()` and no route but the signed one of `temporaryUrl()`, so the file has no address at all until your app
gives it one, and the start fails when a private disk shares a directory with a public one (see [public and private
files](#public-and-private-files)). Then choose how readers get the file:

- **Through your own route.** Its controller answers with `serveFile()` behind the policy, which lets the author in at any time
  and everyone else only once `published_at` is set. The [responses](responses.md#downloads) page shows the controller.
  Unpublishing only clears the column.
- **Through a signed link.** `temporaryUrl(key, { expiresIn: { minutes: 5 } })` makes a link that expires. Make it per request,
  after the policy said yes, and never store it. Whoever holds the link can use it until it expires, also after the
  note is unpublished.
- **By copying it to the public disk on publication.** The public copy exists from the commit on, so a draft's file is never
  public, and a transaction that rolls back publishes nothing:

```ts title="modules/notes/NotePublishing.ts"
import { afterCommit, Connections } from '@marmeon/database';
import { Storage } from '@marmeon/storage';
import { NoteRepository } from './NoteRepository.ts';

export class NotePublishing {
  readonly #connections: Connections;
  readonly #notes: NoteRepository;
  readonly #storage: Storage;

  constructor(connections: Connections, notes: NoteRepository, storage: Storage) {
    this.#connections = connections;
    this.#notes = notes;
    this.#storage = storage;
  }

  publish(noteId: number) {
    return this.#connections.transaction(async () => {
      const note = await this.#notes.findOrFail(noteId);
      const key = note.attachment_path;
      if (key) {
        const draft = this.#storage.disk('local');
        const live = this.#storage.disk('public');
        await afterCommit(async () => live.put(key, await draft.stream(key)));
      }
      return this.#notes.update(noteId, { published_at: new Date() });
    });
  }
}
```

A disk copies within itself only, so the file is streamed from one disk to the other. If the copy fails, `transaction()` throws
although the note is published; `put()` replaces a file under the same key, so publishing again is safe. Keep the draft's file
on the private disk if you may unpublish later. When the note is unpublished, delete the public copy in `afterCommit()` and do
not catch the error: a failed delete must show, so that the step can be repeated, since a URL somebody has seen stays reachable
until the copy is gone. Deleting such a record has to remove both copies ([files of deleted records](#files-of-deleted-records)).

### Files of deleted records

A file does not follow its record. When rows are deleted by a foreign key's `cascadeOnDelete()`, the database removes the child rows and
none of your code runs, so their files stay on the disk, public ones still reachable. Delete such a record through code that reads
its files' keys first and deletes the files with `afterCommit()`, as the listener of
[unconfirmed accounts](verification.md#unconfirmed-accounts) does for an avatar.

## Mail attachments

`diskAttachment(disk, key, { filename }?)` turns a file of a disk into an attachment for a mail. The [mail](mail.md#attachments)
page shows it.

## Testing

A test app replaces `Storage` with a fake: every configured disk becomes a memory disk with its name, visibility and URL. The
app's routes serve it, and temporary links are signed for real:

```ts title="modules/notes/download.test.ts"
import { createTestApp } from '@marmeon/testing';
import { it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';

it('writes the notes to the private disk', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create();
  await app.actingAs(ada).post('/notes/download').assertRedirect();
  app.storage.disk('local').assertExists(`exports/notes-${ada.id}.json`).assertCount(1);
});
```

`assertMissing(key)` and a check of the file's bytes complete the assertions, and `app.upload()` sends an upload through the real
target. `createTestApp(app, { storage: 'real' })` keeps the configured disks. The [fakes](fakes.md#storage) page covers them. The
fake's disks honour `range` even where a disk driver of your own does not, so test the whole-file answer of such a driver with `storage: 'real'`.
