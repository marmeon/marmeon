import type { ActionMethod, ConfirmAnswer, ConfirmRequest } from '@marmeon/http/client';
import { loadHistoryFallback } from '@marmeon/http/client/adapter';
import type {
  ActionConflictOf,
  ActionConflicts,
  ActionDataOf,
  ActionRedirects,
  BrowserRouteName,
  FlashMessage,
  RouteManifest,
} from '@marmeon/http/page';
import type { PageObject } from '@marmeon/http/protocol';
import type { Catalog } from '@marmeon/i18n/messages';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { MarmeonApp } from './app.tsx';
import type { ResolvePage } from './pages.ts';
import { refusal, testWindow } from './testing-server.ts';
import type { ActionErrorKey } from './use-action.ts';

// The History fallback: a test window has no Navigation API, and the navigator warns in every test without it.
const HISTORY = [await loadHistoryFallback()];

/**
 * The page a component renders on in a test — what `usePage()` returns. See
 * docs/testing-pages.md#components-that-use-the-router.
 */
export interface TestPage {
  /** A path of this site, with its query. Default `/`. */
  readonly url?: string;
  /** The page's component name. Default `test/Page`. */
  readonly component?: string;
  /** The page's props. Default none. */
  readonly props?: Readonly<Record<string, unknown>>;
  /** The name of the route that answered. */
  readonly route?: string;
  /** The page's locale: needed for `catalog`. */
  readonly locale?: string;
  /** The IANA time zone dates are shown in. */
  readonly timeZone?: string;
  /** The page's parsed query. */
  readonly query?: Readonly<Record<string, unknown>>;
  /** The flash messages the page delivers. */
  readonly flash?: readonly FlashMessage[];
}

/**
 * What the server answers an action of route `N` with in a test — the `result` the component's `submit()` then gets. `data`,
 * `redirect` and `conflict` exist only when the controller can answer so. See docs/testing-pages.md#actions-in-a-component-test.
 */
export type TestActionAnswer<N extends string> =
  | ([ActionDataOf<N>] extends [never]
      ? never
      : undefined extends ActionDataOf<N>
        ? {
            readonly kind: 'data';
            readonly data?: ActionDataOf<N>;
            readonly status?: number;
            readonly flash?: readonly FlashMessage[];
          }
        : {
            readonly kind: 'data';
            readonly data: ActionDataOf<N>;
            readonly status?: number;
            readonly flash?: readonly FlashMessage[];
          })
  | (ActionRedirects<N> extends true
      ? { readonly kind: 'redirect'; readonly redirect: string; readonly flash?: readonly FlashMessage[] }
      : never)
  | {
      readonly kind: 'invalid';
      readonly errors: Partial<Record<ActionErrorKey<N>, string | readonly string[]>>;
      readonly message?: string;
    }
  | (ActionConflicts<N> extends true
      ? { readonly kind: 'conflict'; readonly current: ActionConflictOf<N>; readonly message: string }
      : never)
  | {
      readonly kind: 'exception';
      readonly exception:
        | { readonly type: 'server'; readonly status: number; readonly message?: string }
        | { readonly type: 'network' };
    };

/** One request of an action as the server receives it — what an answer function is called with. */
export interface TestActionCall {
  /** Path and query, as sent. */
  readonly url: string;
  readonly method: ActionMethod;
  /** The JSON body parsed, the `FormData` of a request with files, `undefined` for a GET. */
  readonly body: unknown;
}

/**
 * The answers by route name: a fixed answer, or a function of the call (a promise holds the call pending until it settles).
 * See docs/testing-pages.md#actions-in-a-component-test.
 */
export type TestActions = {
  readonly [N in BrowserRouteName]?:
    | TestActionAnswer<N>
    | ((call: TestActionCall) => TestActionAnswer<N> | Promise<TestActionAnswer<N>>);
};

/** What a reload of the page asks for: the props it names (`only`), or all but some (`except`); neither: all of them. */
export interface TestReloadRequest {
  readonly only?: readonly string[];
  readonly except?: readonly string[];
}

/**
 * The props the server sends for a reload of the page on screen — an action's `reload` and `router.reload()`. The page keeps its
 * other fields, except its flash. Of a partial reload (`only`, `except`) only the props it names land. Not modelled: `always()` props
 * and the shared `errors`, which the server sends anyway, and `optional` and `defer` props, which it leaves out of a plain reload.
 * See docs/testing-pages.md#actions-in-a-component-test.
 */
export type TestReload = (
  request: TestReloadRequest,
) => Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>;

interface TestRouterBase {
  readonly children?: ReactNode;
  /** What the user answers a `confirm`; without it, or when it throws, a component that confirms fails the test. */
  readonly confirm?: (request: ConfirmRequest) => ConfirmAnswer | Promise<ConfirmAnswer>;
  /** What the server sends for a reload of the page on screen, read on each request; without it, a component that reloads fails the test. */
  readonly reload?: TestReload;
}

/**
 * The props of {@link TestRouter}. `actions` needs `routes` (an answer is found by the route its request matches), and `catalog`
 * needs `page.locale` (the messages are those of the page's language).
 */
export type TestRouterProps = TestRouterBase & {
  /** The page the children render on; read once, when `TestRouter` mounts. Default: `/`, no props. */
  readonly page?: TestPage;
  /** The routes the browser knows: `routes` of `virtual:marmeon/routes`, or the test's own. Default: none. */
  readonly routes?: RouteManifest;
} & (
    | {
        /** The server's answer for each action the component sends, by route name; read on each request. */
        readonly actions?: undefined;
      }
    | {
        /** The server's answer for each action the component sends, by route name; read on each request. */
        readonly actions: TestActions;
        readonly routes: RouteManifest;
      }
  ) &
  (
    | {
        /** The messages of `page.locale`, for `useTranslation()`. */
        readonly catalog?: undefined;
      }
    | {
        /** The messages of `page.locale`, for `useTranslation()`. */
        readonly catalog: Catalog | undefined;
        readonly page: TestPage & { readonly locale: string };
      }
  );

const TestChildren = createContext<ReactNode>(null);

/** The page component of every test: what `<TestRouter>` was given. */
function TestPageView(): ReactNode {
  return useContext(TestChildren);
}

const DEFAULT_COMPONENT = 'test/Page';

/** An unhandled rejection is what the test runner counts; React only reports an error thrown outside act() to `window`. */
function raise(error: Error): void {
  void Promise.reject(error);
}

/** A path of this site: starts with one slash, holds no control character or backslash, and resolves to the same origin. */
function isPathOfThisSite(url: string): boolean {
  if (!url.startsWith('/') || url.startsWith('//')) return false;
  for (const char of url) {
    const code = char.charCodeAt(0);

    if (code < 0x20 || code === 0x7f || char === '\\') return false;
  }

  try {
    return new URL(url, 'http://localhost').origin === 'http://localhost';
  } catch {
    return false;
  }
}

function checkSetup({ page, routes, catalog, actions }: TestRouterProps): void {
  const url = page?.url;

  if (url !== undefined && !isPathOfThisSite(url))
    throw refusal('R23', `TestRouter's page.url must be a path of this site such as "/users/1", not ${JSON.stringify(url)}.`);
  for (const name of Object.keys(actions ?? {})) {
    if (!routes || !Object.hasOwn(routes, name))
      throw refusal(
        'R23',
        `TestRouter has an answer for '${name}', which is no route of its \`routes\`: pass \`routes\` (from 'virtual:marmeon/routes', or a literal) with it.`,
      );
  }

  if (catalog !== undefined && page?.locale === undefined)
    throw refusal('R23', "TestRouter's catalog needs page.locale: the messages are those of the page's language.");
}

/**
 * The app around a component under test: the real navigator and page, over an in-memory server that answers each action with
 * the answer `actions` holds for its route, and the page's reloads when `reload` is passed. Anything else the component asks of the server fails the test with
 * `[marmeon:R22]`, and a wrong setup throws `[marmeon:R23]` while it renders. Without `page` the page is `/` with no props; without
 * `routes` the browser knows none. Experimental. See docs/testing-pages.md#components-that-use-the-router.
 */
export function TestRouter(props: TestRouterProps): ReactElement {
  checkSetup(props);
  const { children, page, routes, catalog, actions, confirm, reload } = props;
  const [failure, setFailure] = useState<Error | null>(null);
  const first = useRef<Error | null>(null);
  // Whether `first` reached the test: thrown by a render (act rejects, or React reports it to `window`), or raised.
  const delivered = useRef(false);
  const latest = useRef({ actions, confirm, reload });

  const mounted = useRef(false);
  const listening = useRef(new Set<() => void>());

  latest.current = { actions, confirm, reload };
  useEffect(() => {
    mounted.current = true;

    // The listeners of refusals that were reported outside act() are gone by now; those of act() are no longer needed.
    const pending = listening.current;

    return () => {
      mounted.current = false;
      // Unmounted after `fail` ran but before a render threw its error: nothing would report it any more.
      if (first.current && !delivered.current) {
        delivered.current = true;
        raise(first.current);
      }

      for (const stop of pending) stop();
      pending.clear();
    };
  }, []);
  // The page's catalog again for every later render of the page (an optimistic patch renders it anew): there is one language.
  const messages = useMemo(
    () => (catalog ? { fallback: page?.locale ?? 'en', load: async () => catalog } : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the locale is read once, with the page
    [catalog],
  );

  if (failure) {
    delivered.current = true;
    throw failure;
  }

  const [setup] = useState(() => {
    const fail = (error: Error) => {
      if (first.current) return;
      first.current = error;
      // Not mounted (a timer after the test unmounted, or after another error tore the root down): nothing would render it.
      if (!mounted.current) {
        delivered.current = true;

        return raise(error);
      }

      // Inside act() the error is thrown by the next render and act rejects with it. Outside act() React reports it to `window`
      // instead: this listener sees it there (by the error object itself), and raises it so that the run fails.
      if (typeof globalThis.window !== 'undefined') {
        const stop = () => {
          globalThis.window.removeEventListener('error', onError);
          listening.current.delete(stop);
        };
        const onError = (event: Event) => {
          if ((event as ErrorEvent).error !== error) return;
          stop();
          event.preventDefault();
          raise(error);
        };

        globalThis.window.addEventListener('error', onError);
        listening.current.add(stop);
      }

      setFailure(error);
    };
    const component = page?.component ?? DEFAULT_COMPONENT;
    const url = page?.url ?? '/';
    const initialPage: PageObject = {
      component,
      props: { ...page?.props },
      url,
      version: null,
      ...(page?.route !== undefined ? { route: page.route } : {}),
      ...(page?.locale !== undefined ? { locale: page.locale } : {}),
      ...(page?.timeZone !== undefined ? { timeZone: page.timeZone } : {}),
      ...(page?.query !== undefined ? { query: { ...page.query } } : {}),
      ...(page?.flash !== undefined ? { flash: [...page.flash] } : {}),
    };
    const resolve: ResolvePage = async (name) => {
      if (name === component) return TestPageView;
      const error = refusal(
        'R22',
        `TestRouter renders one page; ${name} would be another page — a visit. See docs/testing-pages.md#what-fails.`,
      );

      fail(error);
      throw error;
    };
    const window = testWindow({
      url,
      routes,
      actions: () => latest.current.actions,
      page: initialPage,
      reload: () => latest.current.reload,
      fail,
    });
    const ask = async (request: ConfirmRequest): Promise<ConfirmAnswer> => {
      const handler = latest.current.confirm;

      if (handler) {
        try {
          const answer: unknown = await handler(request);

          if (typeof answer === 'boolean' || typeof answer === 'string') return answer;
          fail(
            refusal(
              'R22',
              `The confirm function returned no answer (${answer === null ? 'null' : typeof answer}): return true, false or the text to type. See docs/testing-pages.md#what-fails.`,
            ),
          );

          return false;
        } catch (error) {
          // The core reads a rejected `confirm` as a no: a test whose own assertion failed in it would stay green.
          fail(
            refusal(
              'R22',
              `The confirm function threw: ${error instanceof Error ? error.message : String(error)}. See docs/testing-pages.md#what-fails.`,
              error,
            ),
          );

          return false;
        }
      }

      fail(
        refusal(
          'R22',
          `The component asked to confirm '${request.message}' and TestRouter has no \`confirm\`: pass confirm={() => true} (or the text to type) to TestRouter. See docs/testing-pages.md#what-fails.`,
        ),
      );

      return false;
    };

    return { initialPage, resolve, window, ask, component };
  });

  return (
    <TestChildren.Provider value={children}>
      <MarmeonApp
        initialPage={setup.initialPage}
        initialComponent={TestPageView}
        resolve={setup.resolve}
        routes={routes ?? {}}
        {...(catalog ? { initialCatalog: catalog, messages } : {})}
        features={HISTORY}
        harness={{ window: setup.window, confirm: setup.ask }}
      />
    </TestChildren.Provider>
  );
}
