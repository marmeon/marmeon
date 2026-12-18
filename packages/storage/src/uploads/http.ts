import type { Container, Resolver } from '@marmeon/core';
import { HttpError, type ClassResolver, type HttpContext, type RequestDefinition, type StandardSchemaV1 } from '@marmeon/router';
import { buildSchema, FRAMEWORK_ROUTES, isControllerClass } from '@marmeon/router/internal';
import { RejectedUpload, TemporaryUpload } from './temporary-upload.ts';
import { isDimensionMime, MEASURED, uploadFields, type UploadRule } from './rule.ts';
import { uploadError, type TemporaryUploads } from './service.ts';

type Http = typeof import('@marmeon/http');
type Internal = typeof import('@marmeon/http/internal');

/** Where the bytes of a local (or memory) upload go: `PUT /_marmeon/uploads/<id>?expires=…&signature=…`. */
export const UPLOADS_PREFIX = '/_marmeon/uploads';

/** A field path an upload target may name (`avatar`, `profile.photo`). */
const FIELD = /^[\w-]{1,100}(?:\.[\w-]{1,100}){0,9}$/;

/** The session's scope (a hash of its id) — what an upload belongs to; undefined without a session. */
export function sessionScope(internal: Internal, resolve: (key: unknown) => unknown): string | undefined {
  try {
    return (resolve(internal.PageSession) as { scope(): string | undefined }).scope();
  } catch {
    return undefined; // no session in this app (or on this route)
  }
}

/** The body schema of a request definition — built by its factory, when it has one. */
function bodySchema(
  request: RequestDefinition | undefined,
  ctx: HttpContext,
  resolve: ClassResolver,
): Promise<StandardSchemaV1 | undefined> {
  return request ? buildSchema(request, ctx, resolve) : Promise.resolve(undefined);
}

/** The value at `path` in `input`, with the object holding it. */
function locate(input: Record<string, unknown>, path: string): { holder: Record<string, unknown>; key: string } | undefined {
  const segments = path.split('.');
  let holder: unknown = input;

  for (const segment of segments.slice(0, -1)) {
    holder = (holder as Record<string, unknown> | undefined)?.[segment];
    if (typeof holder !== 'object' || holder === null) return undefined;
  }

  return { holder: holder as Record<string, unknown>, key: segments.at(-1)! };
}

/**
 * Wires uploads into the router:
 *
 * 1. **The target** — the form's own route, its method and URL, with `x-marmeon-upload: <field>`: the route's middleware,
 *    bindings and `authorize` run (who may send the form may upload its files, by the same rules), its controller does not;
 *    the field's `upload()` rule decides the limit. No such rule: 404.
 * 2. **The bytes** — `PUT /_marmeon/uploads/<id>` behind a signature, for the session the target was made for.
 * 3. **The submit** — before the body schema runs, every upload field's token is replaced by the verified upload (or why it
 *    is refused), which the `upload()` rule then checks. A list field's tokens each so, in their order.
 */
export function registerUploads(
  http: Http,
  internal: Internal,
  uploadHeader: string,
  container: Container,
  uploads: () => TemporaryUploads,
): void {
  const router = container.make(http.Router);

  // The routes are read now, not at the first submit: a static body schema with an upload no form could send stops the start.
  // A schema built by a factory needs the app's services, so it is read with the request (where `uploadFields` throws the same way).
  router.checkRoutes((route) => {
    if (!isControllerClass(route.action) || !route.action.request?.schema || typeof route.action.request.schema === 'function')
      return;
    uploadFields(route.action.request.schema);
  });

  router.intercept({
    claims: (request) => request.headers.has(uploadHeader) && !new URL(request.url).pathname.startsWith(`${UPLOADS_PREFIX}/`),
    answer: async (ctx: HttpContext, request, resolve) => {
      const field = ctx.request.headers.get(uploadHeader)!;
      const method = ctx.request.method;
      const route = ctx.route.routeName;
      const rule =
        FIELD.test(field) && method !== 'GET' && method !== 'HEAD' && route
          ? uploadFields(await bodySchema(request, ctx, resolve)).get(field)?.rule
          : undefined;

      if (!rule || !route) throw new HttpError(404);
      const session = sessionScope(internal, resolve as (key: unknown) => unknown);

      // A guest's page that lets them upload keeps its session (`session.persist()` in its controller): an upload belongs to one.
      if (!session) throw new HttpError(419, 'Page Expired', {}, { key: 'marmeon.status.419' });
      const input = await ctx.input();
      const { name, size } = input;

      if (typeof name !== 'string' || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
        throw new HttpError(400, 'An upload target needs the file’s name and size: { name, size }.');
      }

      const target = await uploads().target({ route, field, rule, session, name, size });

      return Response.json(target, { headers: { 'cache-control': 'no-store' } });
    },
  });

  router.beforeValidation(async (input, { ctx, schema, resolve }) => {
    const fields = uploadFields(schema);

    if (fields.size === 0) return;
    const route = ctx.route.routeName;
    const session = sessionScope(internal, resolve as (key: unknown) => unknown);

    // One token: the verified upload, or why it is refused. The header is read here, before any rule or controller sees the
    // file; `upload()` judges the result. Only the types the rule measures: a PDF of a mixed rule is not read.
    const verify = async (value: unknown, field: string, rule: UploadRule, path: string) => {
      if (value === null || value === undefined || value === '') return value; // nothing chosen: the rule says "required"
      const found =
        typeof value === 'string' && route !== undefined && session !== undefined
          ? await uploads().resolve(value, { session, route, field, path })
          : new RejectedUpload('invalid'); // a file in the body, a list, an object: never an upload

      if (rule.dimensions && found instanceof TemporaryUpload && isDimensionMime(found.mime))
        MEASURED.set(found, (await found.dimensions()) ?? null);

      return found;
    };

    for (const [field, found] of fields) {
      const place = locate(input, field);

      if (!place || !Object.hasOwn(place.holder, place.key)) continue;
      const value = place.holder[place.key];
      const { rule } = found;

      if (!found.list) {
        place.holder[place.key] = await verify(value, field, rule, field);
        continue;
      }

      // Anything but a list, and a list its own `.min()`/`.max()` refuses, is left as it is: the list's rule refuses it before
      // its items, and `upload()` refuses every item that is no verified upload. No token of it is looked up.
      if (!Array.isArray(value) || !found.fits(value.length)) continue;

      // A session holds at most this many open uploads: a longer list cannot be valid, and is refused before any token is looked up.
      const max = uploads().maxOpen;

      if (value.length > max)
        throw uploadError(field, 'marmeon.validation.upload.count', 'At most {max} files can be sent at once.', { max });

      const seen = new Set<unknown>();
      const verified: unknown[] = [];

      for (const [index, item] of value.entries()) {
        // The same token twice would be one file stored twice, or a submit that fails half way: the second is refused. (A token
        // has one spelling: `resolve()` refuses a signature that is not written canonically.)
        if (typeof item === 'string' && item !== '' && seen.has(item)) {
          verified.push(new RejectedUpload('invalid'));
          continue;
        }

        seen.add(item);
        verified.push(await verify(item, field, rule, `${field}.${index}`));
      }

      place.holder[place.key] = verified;
    }
  });

  class ReceiveUploadController {
    readonly #session: () => string | undefined;

    constructor(session: () => string | undefined) {
      this.#session = session;
    }

    async handle(ctx: HttpContext<{}, { id: string }>): Promise<Response> {
      const session = this.#session();

      // A guest's page that lets them upload keeps its session (`session.persist()` in its controller): an upload belongs to one.
      if (!session) throw new HttpError(419, 'Page Expired', {}, { key: 'marmeon.status.419' });
      const length = ctx.request.headers.get('content-length');
      const declared = length !== null && /^\d{1,16}$/.test(length) ? Number(length) : undefined;
      const size = await uploads().receive(ctx.params.id, session, ctx.request.body, declared);

      return Response.json({ size }, { headers: { 'cache-control': 'no-store' } });
    }
  }
  container.scoped(
    ReceiveUploadController,
    (scope: Resolver) => new ReceiveUploadController(() => sessionScope(internal, (key) => scope.make(key as never))),
  );

  router.load(
    { group: 'web', framework: FRAMEWORK_ROUTES },
    http.defineRoutes((Route) => {
      Route.middleware(http.signed()).put(`${UPLOADS_PREFIX}/:id`, ReceiveUploadController);
    }),
  );
}
