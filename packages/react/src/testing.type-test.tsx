// Type guarantees of `<TestRouter>` — checked by `tsc` (pnpm build / typecheck), never run. Each `@ts-expect-error` is a mistake
// a test author makes; the comment above it is the message they get (read with the directive removed). There are no generated
// routes in this package, so a route name is any string and its data is not known.
import type { RouteManifest } from '@marmeon/http/page';
import type { Catalog } from '@marmeon/i18n/messages';
import { TestRouter } from './testing.tsx';

declare const routes: RouteManifest;
declare const catalog: Catalog;
declare const maybeCatalog: Catalog | undefined;

export function Answers() {
  return (
    <>
      <TestRouter
        routes={routes}
        actions={{
          'links.store': { kind: 'data', data: { id: 1 } },
          // An answer without data is a 204: a controller with nothing to send needs no `data`.
          'links.clear': { kind: 'data' },
          'links.destroy': { kind: 'invalid', errors: { label: ['Taken.', 'Too short.'] }, message: 'Invalid.' },
          'links.rename': { kind: 'exception', exception: { type: 'server', status: 423 } },
          'links.twin': { kind: 'exception', exception: { type: 'network' } },
          'links.merge': { kind: 'conflict', current: { version: 1 }, message: 'Changed.' },
          // An answer function, awaited before the response is built: a promise holds the call.
          'links.slow': async (call) => ({ kind: 'data', data: { url: call.url, method: call.method } }),
        }}
      />
      {/* A call that was cancelled is no answer of a server: Type '"cancelled"' is not assignable to type '"data" | "invalid" | "conflict" | "exception"'. */}
      {/* @ts-expect-error */}
      <TestRouter routes={routes} actions={{ 'links.store': { kind: 'cancelled' } }} />
      {/* A server exception names its status: Property 'status' is missing in type '{ type: "server"; }'. */}
      {/* @ts-expect-error */}
      <TestRouter routes={routes} actions={{ 'links.store': { kind: 'exception', exception: { type: 'server' } } }} />
      {/* The page's props are an object: Type 'number' is not assignable to type 'Readonly<Record<string, unknown>>'. */}
      {/* @ts-expect-error */}
      <TestRouter page={{ props: 1 }} />
    </>
  );
}

export function Reloads() {
  return (
    <>
      {/* A reload answer is the page's props, also from a promise and asking for only or except. */}
      <TestRouter reload={() => ({ stats: 1 })} />
      <TestRouter reload={async ({ only, except }) => ({ stats: only?.length ?? except?.length ?? 0 })} />
      {/* A reload brings props, an object: Type 'number' is not assignable to type 'Readonly<Record<string, unknown>>'. */}
      {/* @ts-expect-error */}
      <TestRouter reload={() => 1} />
      {/* @ts-expect-error */}
      <TestRouter reload={async () => 1} />
      {/* The props are one object, not a list of them: Type '{ stats: number; }[]' is not assignable to type 'Readonly<Record<string, unknown>>'. */}
      {/* @ts-expect-error */}
      <TestRouter reload={() => [{ stats: 1 }]} />
    </>
  );
}

export function Setups() {
  return (
    <>
      <TestRouter page={{ locale: 'en' }} catalog={catalog} />
      {/* A catalog that may be missing is fine with a locale: it is then the page's language with no messages. */}
      <TestRouter page={{ locale: 'en' }} catalog={maybeCatalog} />
      {/* An answer is found by the route its request matches: Property 'routes' is missing. */}
      {/* @ts-expect-error */}
      <TestRouter actions={{ 'links.store': { kind: 'data', data: {} } }} />
      {/* The messages are those of the page's language: Property 'page' is missing. */}
      {/* @ts-expect-error */}
      <TestRouter catalog={catalog} />
      {/* @ts-expect-error */}
      <TestRouter page={{ url: '/' }} catalog={catalog} />
      {/* @ts-expect-error */}
      <TestRouter catalog={maybeCatalog} />
    </>
  );
}
