// @vitest-environment happy-dom
import type { RouteManifest } from '@marmeon/http/page';
import { Catalog } from '@marmeon/i18n/messages';
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Link } from './link.tsx';
import { useRouter, usePage } from './app.tsx';
import { useTranslation } from './i18n.tsx';
import { TestRouter, type TestActions, type TestPage, type TestReload, type TestRouterProps } from './testing.tsx';
import { until } from './test-helpers/settle.ts';
import { useAction, usePendingSubmissions } from './use-action.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Row = { id: number; label: string };

const routes: RouteManifest = {
  'links.store': { method: 'post', path: '/links' },
  'links.twin': { method: 'post', path: '/links' },
  'links.destroy': { method: 'delete', path: '/links/:link' },
  people: { method: 'get', path: '/people' },
};

/** A list with an action to add a row, one to remove it (optimistic, with its confirmations) and buttons for what else a test needs. */
function Links({ redirectVisit = false }: { redirectVisit?: boolean }) {
  const router = useRouter();
  const { props, url, flash } = usePage<{ links: Row[] }>();
  const store = useAction('links.store');
  const destroy = useAction('links.destroy');
  const adding = usePendingSubmissions('links.store');
  const [outcome, setOutcome] = useState('');
  const remove = (id: number, confirm?: Parameters<typeof destroy.submit>[0] extends infer O ? O : never) =>
    void destroy
      .submit({
        params: { link: id },
        ...(confirm as object),
        optimistic: router.optimistic((current) => ({
          links: (current.links as Row[]).filter((row) => row.id !== id),
        })),
      })
      .then((result) => setOutcome(result.kind));

  return (
    <main>
      <ul data-testid="links">
        {props.links.map((row) => (
          <li key={row.id}>{row.label}</li>
        ))}
        {adding.map((call) => (
          <li key={`ghost-${call.id}`} data-testid="ghost">
            {(call.input as { label: string }).label}
          </li>
        ))}
      </ul>
      <button
        type="button"
        data-testid="add"
        onClick={() =>
          void store
            .submit({ data: { label: 'Blog' }, ...(redirectVisit ? { onRedirect: 'visit' as const } : {}) })
            .then((result) => setOutcome(result.kind))
        }
      >
        add
      </button>
      <button type="button" data-testid="remove" onClick={() => remove(1)}>
        remove
      </button>
      <button type="button" data-testid="remove-sure" onClick={() => remove(1, { confirm: 'Sure?' } as never)}>
        remove with a question
      </button>
      <button
        type="button"
        data-testid="remove-typed"
        onClick={() => remove(1, { confirm: { message: 'Type it', prompt: 'Notes' } } as never)}
      >
        remove by typing
      </button>
      <button type="button" data-testid="cancel" onClick={() => destroy.cancel()}>
        cancel
      </button>
      <p data-testid="pending">{String(destroy.pending)}</p>
      <p data-testid="outcome">{outcome}</p>
      <p data-testid="url">{url}</p>
      <p data-testid="page-flash">{JSON.stringify(flash ?? null)}</p>
      <p data-testid="result-flash">{JSON.stringify(store.result && 'flash' in store.result ? store.result.flash : null)}</p>
      <p data-testid="data">{JSON.stringify(store.data ?? null)}</p>
      <p data-testid="errors">{JSON.stringify(store.errors)}</p>
      <p data-testid="exception">{JSON.stringify(destroy.exception ?? null)}</p>
      <p data-testid="conflict">{JSON.stringify(destroy.conflict ?? null)}</p>
      <Link href="/people" data-testid="to-people">
        People
      </Link>
    </main>
  );
}

const rows: Row[] = [
  { id: 1, label: 'Notes' },
  { id: 2, label: 'Blog' },
];
const page = { url: '/users/1', props: { links: rows } };

let root: Root;
let container: HTMLElement;
let nativeFetch: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  container = document.createElement('div');
  document.body.replaceChildren(container);
  nativeFetch = vi.spyOn(window, 'fetch');
});

afterEach(async () => {
  try {
    await act(async () => root.unmount());
    // Whatever the component asked for went to the harness: never to the network.
    expect(nativeFetch).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});

function mount(ui: ReactNode) {
  root = createRoot(container);

  return act(async () => root.render(ui));
}

const $ = (testId: string) => container.querySelector(`[data-testid="${testId}"]`)!;
const text = (testId: string) => $(testId).textContent;
const click = (testId: string) => act(async () => ($(testId) as HTMLElement).click());
const labels = () => [...$('links').querySelectorAll('li:not([data-testid="ghost"])')].map((item) => item.textContent);
const router = (
  props: { page?: TestPage; routes?: RouteManifest; actions?: TestActions; confirm?: TestRouterProps['confirm'] } = {},
  view: ReactNode = <Links />,
) =>
  mount(
    <TestRouter page={page} routes={routes} {...(props as object)}>
      {view}
    </TestRouter>,
  );
/** Renders what throws and keeps React's own log of it out of the output. */
const quietly = async <T,>(run: () => Promise<T>) => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  try {
    return await run();
  } finally {
    log.mockRestore();
  }
};

describe('TestRouter', () => {
  it('a data answer reaches submit(), result and data', async () => {
    await router({ actions: { 'links.store': { kind: 'data', data: { id: 3 } } } });
    await click('add');
    await until(() => expect(text('outcome')).toBe('data'));
    expect(text('data')).toBe('{"id":3}');
  });

  it('an answer function holds the call: pending, the ghost row and the optimistic patch show until it resolves', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const calls: unknown[] = [];

    await router({
      actions: {
        'links.store': async (call) => {
          calls.push({ method: call.method, body: call.body });
          await gate;

          return { kind: 'data', data: { id: 3 } };
        },
        'links.destroy': async () => {
          await gate;

          return { kind: 'data', data: { removed: 1 } };
        },
      },
    });
    await click('add');
    await click('remove');
    expect(text('pending')).toBe('true');
    expect(text('ghost')).toBe('Blog');
    expect(labels()).toEqual(['Blog']);
    expect(calls).toEqual([{ method: 'post', body: { label: 'Blog' } }]);
    await act(async () => open());
    await until(() => expect(text('pending')).toBe('false'));
    expect(container.querySelectorAll('[data-testid="ghost"]')).toHaveLength(0);
    expect(labels()).toEqual(['Blog']);
    expect(calls).toHaveLength(1);
  });

  it('a 422 answer brings the first message per field and rolls the patch back', async () => {
    await router({
      actions: {
        'links.store': { kind: 'invalid', errors: { label: ['Taken.', 'Too short.'] } },
        'links.destroy': { kind: 'invalid', errors: { link: 'Gone.' } },
      },
    });
    await click('add');
    await until(() => expect(text('errors')).toBe('{"label":"Taken."}'));
    await click('remove');
    await until(() => expect(text('outcome')).toBe('invalid'));
    expect(labels()).toEqual(['Notes', 'Blog']);
  });

  it('a conflict answer sets conflict; a server exception its status; a network answer ends offline', async () => {
    const answer = { current: { kind: 'conflict', current: { version: 3 }, message: 'Changed.' } as never };

    await router({ actions: { 'links.destroy': () => answer.current } });
    await click('remove');
    await until(() => expect(text('conflict')).toBe('{"version":3}'));
    expect(labels()).toEqual(['Notes', 'Blog']);

    answer.current = { kind: 'exception', exception: { type: 'server', status: 423, message: 'Locked.' } } as never;
    await click('remove');
    await until(() => expect(text('exception')).toContain('"status":423'));
    expect(text('conflict')).toBe('null');
    expect(labels()).toEqual(['Notes', 'Blog']);

    answer.current = { kind: 'exception', exception: { type: 'network' } } as never;
    await click('remove');
    await until(() => expect(text('exception')).toContain('"type":"network"'));
    expect(labels()).toEqual(['Notes', 'Blog']);
  });

  it('a redirect answer is reported, not followed', async () => {
    const calls: string[] = [];

    await router({
      actions: {
        'links.store': (call) => {
          calls.push(call.url);

          return { kind: 'redirect', redirect: '/people' };
        },
      },
    });
    await click('add');
    await until(() => expect(text('outcome')).toBe('redirect'));
    expect(calls).toEqual(['/links']);
    expect(text('url')).toBe('/users/1');
  });

  it('cancel() while an answer waits ends the call cancelled and rolls the patch back', async () => {
    const never = new Promise<never>(() => undefined);
    let started = 0;

    await router({
      actions: {
        'links.destroy': () => {
          started++;

          return never;
        },
      },
    });
    await click('remove');
    expect(labels()).toEqual(['Blog']);
    expect(started).toBe(1);
    await click('cancel');
    await until(() => expect(text('outcome')).toBe('cancelled'));
    expect(labels()).toEqual(['Notes', 'Blog']);
    expect(text('pending')).toBe('false');
  });

  it('confirm: a no sends nothing, a typed text must match the prompt', async () => {
    let calls = 0;
    const answers: unknown[] = [false, 'wrong', 'Notes'];
    const asked: string[] = [];

    await router({
      confirm: (request) => {
        asked.push(request.message);

        return answers.shift() as never;
      },
      actions: {
        'links.destroy': () => {
          calls++;

          return { kind: 'data', data: { removed: 1 } };
        },
      },
    });
    await click('remove-sure');
    await until(() => expect(text('outcome')).toBe('cancelled'));
    expect(calls).toBe(0);
    await click('remove-typed');
    await until(() => expect(asked).toEqual(['Sure?', 'Type it']));
    expect(calls).toBe(0);
    answers.unshift('Notes');
    await click('remove-typed');
    await until(() => expect(calls).toBe(1));
  });

  it('an action without an answer fails the test with R22 naming the route — never a silent success', async () => {
    await router({ actions: { 'links.store': { kind: 'data', data: { id: 3 } } } });
    await quietly(() => expect(click('remove')).rejects.toThrow(/\[marmeon:R22\].*links\.destroy/));
  });

  it('a confirm without a handler fails with R22 and sends nothing', async () => {
    let calls = 0;

    await router({
      actions: {
        'links.destroy': () => {
          calls++;

          return { kind: 'data', data: { removed: 1 } };
        },
      },
    });
    await quietly(() => expect(click('remove-sure')).rejects.toThrow(/\[marmeon:R22\].*Sure\?.*confirm/));
    expect(calls).toBe(0);
  });

  const boom = new Error('unexpected message');

  it.each([
    [
      'throws',
      () => {
        throw boom;
      },
      'unexpected message',
      boom,
    ],
    [
      'rejects',
      async () => {
        throw boom;
      },
      'unexpected message',
      boom,
    ],
    [
      'throws a text',
      () => {
        // eslint-disable-next-line no-throw-literal -- a thrown non-Error is the case
        throw 'no';
      },
      'no',
      'no',
    ],
  ])(
    'a confirm function that %s fails with R22 with its message and its cause, and sends nothing — never a silent no',
    async (_how, confirm, message, cause) => {
      let calls = 0;

      await router({
        confirm: confirm as never,
        actions: {
          'links.destroy': () => {
            calls++;

            return { kind: 'data', data: { removed: 1 } };
          },
        },
      });
      const failure = await quietly(async () => {
        try {
          await click('remove-sure');
        } catch (error) {
          return error;
        }

        return undefined;
      });

      expect((failure as Error).message).toMatch(new RegExp(`\\[marmeon:R22\\] The confirm function threw: ${message}\\.`));
      expect((failure as Error).cause).toBe(cause);
      expect(calls).toBe(0);
    },
  );

  it.each([
    ['undefined', undefined, 'undefined'],
    ['null', null, 'null'],
    ['a number', 1, 'number'],
  ])('a confirm function that returns %s fails with R22 and sends nothing', async (_what, answer, shown) => {
    let calls = 0;

    await router({
      confirm: (() => answer) as never,
      actions: {
        'links.destroy': () => {
          calls++;

          return { kind: 'data', data: { removed: 1 } };
        },
      },
    });
    await quietly(() =>
      expect(click('remove-sure')).rejects.toThrow(
        new RegExp(`\\[marmeon:R22\\] The confirm function returned no answer \\(${shown}\\)`),
      ),
    );
    expect(calls).toBe(0);
  });

  it('a request that is no action fails with R22: a link’s visit, and an action’s onRedirect: visit', async () => {
    await router({ actions: { 'links.store': { kind: 'data', data: {} } } });
    await quietly(() => expect(click('to-people')).rejects.toThrow(/\[marmeon:R22\].*a visit/));
    await act(async () => root.unmount());
    await router({ actions: { 'links.store': { kind: 'redirect', redirect: '/people' } } }, <Links redirectVisit />);
    await quietly(() => expect(click('add')).rejects.toThrow(/\[marmeon:R22\].*a visit/));
  });

  it('an answer matching two routes fails as ambiguous', async () => {
    await router({
      actions: { 'links.store': { kind: 'data', data: {} }, 'links.twin': { kind: 'data', data: {} } },
    });
    await quietly(() => expect(click('add')).rejects.toThrow(/\[marmeon:R22\].*ambiguous.*links\.store.*links\.twin/));
  });

  it('a render error of the component reaches the test', async () => {
    function Broken(): never {
      throw new Error('boom-test-router');
    }

    root = createRoot(container);
    await quietly(() =>
      expect(
        act(async () =>
          root.render(
            <TestRouter routes={routes}>
              <Broken />
            </TestRouter>,
          ),
        ),
      ).rejects.toThrow('boom-test-router'),
    );
  });

  it.each([
    [
      'an answer for a route routes lacks',
      { routes, actions: { 'links.nope': { kind: 'data', data: {} } } },
      /\[marmeon:R23\].*links\.nope/,
    ],
    ['an answer without any routes', { actions: { 'links.store': { kind: 'data', data: {} } } }, /\[marmeon:R23\].*links\.store/],
    ['a catalog without page.locale', { catalog: new Catalog({ fallback: 'en' }) }, /\[marmeon:R23\].*page\.locale/],
    ['a url that is no path', { page: { url: 'https://other.test/' } }, /\[marmeon:R23\].*page\.url/],
    ['a url that is another host', { page: { url: '//other.test/' } }, /\[marmeon:R23\].*page\.url/],
    ['a url with a tab the parser drops', { page: { url: '/\t/evil.example/x' } }, /\[marmeon:R23\].*page\.url/],
    ['a url with a backslash', { page: { url: '/\\evil.test' } }, /\[marmeon:R23\].*page\.url/],
    [
      'an answer named like an Object.prototype member',
      { routes, actions: { toString: { kind: 'data', data: {} } } },
      /\[marmeon:R23\].*'toString'/,
    ],
  ] as const)('R23: %s — the render throws', async (_name, props, message) => {
    root = createRoot(container);
    await quietly(() =>
      expect(act(async () => root.render(<TestRouter {...(props as unknown as TestRouterProps)}>x</TestRouter>))).rejects.toThrow(
        message,
      ),
    );
  });

  it('usePage returns the page given; useTranslation uses the catalog', async () => {
    const catalog = new Catalog({ fallback: 'en' }).add('en', 'app', { hello: 'Hello {name}' });

    function Greeting() {
      const info = usePage<{ name: string }>();
      const t = useTranslation('app' as never) as unknown as (key: string, params: object) => string;

      return (
        <p data-testid="greeting">
          {info.url}|{info.route}|{info.locale}|{t('hello', { name: info.props.name })}
        </p>
      );
    }

    await mount(
      <TestRouter page={{ url: '/users/1?tab=a', route: 'users.show', locale: 'en', props: { name: 'Ada' } }} catalog={catalog}>
        <Greeting />
      </TestRouter>,
    );
    expect(text('greeting')).toBe('/users/1?tab=a|users.show|en|Hello Ada');
  });

  it('the first refusal is the one the test sees: a later one in the same batch does not replace it', async () => {
    function Twice() {
      const destroy = useAction('links.destroy');
      const store = useAction('links.store');

      return (
        <button
          type="button"
          data-testid="twice"
          onClick={() => {
            // Neither has an answer: both are refused before React renders again.
            void destroy.submit({ params: { link: 1 } });
            void store.submit({ data: { label: 'x' } });
          }}
        >
          twice
        </button>
      );
    }

    await router({}, <Twice />);
    await quietly(() => expect(click('twice')).rejects.toThrow(/\[marmeon:R22\].*links\.destroy/));
  });

  it('an answer function that throws an offline error of its own fails the test instead of ending offline', async () => {
    await router({
      actions: {
        'links.store': () => {
          throw new TypeError('Failed to fetch');
        },
      },
    });
    await quietly(() => expect(click('add')).rejects.toThrow(/\[marmeon:R22\].*'links\.store' threw: Failed to fetch/));
  });

  it('new actions and a new confirm of a re-render are the ones used from then on', async () => {
    const answers: unknown[] = [];

    await router({ confirm: () => false, actions: { 'links.destroy': { kind: 'data', data: { removed: 1 } } } });
    await click('remove-sure');
    await until(() => expect(text('outcome')).toBe('cancelled'));
    await act(async () =>
      root.render(
        <TestRouter
          page={page}
          routes={routes}
          confirm={() => true}
          actions={{ 'links.destroy': (call) => (answers.push(call.url), { kind: 'invalid', errors: { link: 'Gone.' } }) }}
        >
          <Links />
        </TestRouter>,
      ),
    );
    await click('remove-sure');
    await until(() => expect(text('outcome')).toBe('invalid'));
    expect(answers).toEqual(['/links/1']);
  });

  it('the flash of the page is what usePage() returns, and the flash of an answer reaches the result', async () => {
    const message = { id: 'a1', key: 'toast' as const, data: { message: 'Saved.' } };

    await router({
      page: { ...page, flash: [message] },
      actions: { 'links.store': { kind: 'data', data: { id: 3 }, flash: [{ ...message, id: 'a2' }] } },
    });
    expect(text('page-flash')).toBe(JSON.stringify([message]));
    expect(text('result-flash')).toBe('null');
    await click('add');
    await until(() => expect(text('result-flash')).toBe(JSON.stringify([{ ...message, id: 'a2' }])));
  });

  it('the query of the page reaches usePage(), and its time zone the dates a catalog formats', async () => {
    const catalog = new Catalog({ fallback: 'en' }).add('en', 'app', { when: 'x' });

    function Shown() {
      const info = usePage();
      const t = useTranslation('app' as never) as unknown as { format: { date(value: string, options: object): string } };

      return (
        <p data-testid="shown">
          {JSON.stringify(info.query)}|
          {t.format.date('2026-01-01T20:00:00Z', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}
        </p>
      );
    }

    await mount(
      <TestRouter page={{ locale: 'en', timeZone: 'Asia/Tokyo', query: { tab: 'a' } }} catalog={catalog}>
        <Shown />
      </TestRouter>,
    );
    expect(text('shown')).toBe('{"tab":"a"}|05:00');
  });
});

/** A list and a counter that reload: an action that reloads the page after it saved, and a partial reload by hand. */
function Reloading({ seen }: { seen?: string[] }) {
  const router = useRouter();
  const { props } = usePage<{ links: Row[]; stats: number }>();

  seen?.push(`${props.stats}:${props.links.length}`);
  const store = useAction('links.store');
  const adding = usePendingSubmissions('links.store');

  return (
    <main>
      <ul data-testid="links">
        {props.links.map((row) => (
          <li key={row.id}>{row.label}</li>
        ))}
        {adding.map((call) => (
          <li key={`ghost-${call.id}`} data-testid="ghost">
            {(call.input as { label: string }).label}
          </li>
        ))}
      </ul>
      <p data-testid="stats">{props.stats}</p>
      <button
        type="button"
        data-testid="save"
        onClick={() => void store.submit({ data: { label: 'Blog' }, reload: router.reloading() })}
      >
        save
      </button>
      <button
        type="button"
        data-testid="reload-stats"
        onClick={() => void router.reload({ only: ['stats'] }).catch(() => undefined)}
      >
        reload stats
      </button>
      <Link href="/users/1" data-testid="to-self">
        this page
      </Link>
      <button
        type="button"
        data-testid="reload-except"
        onClick={() => void router.reload({ except: ['stats'] }).catch(() => undefined)}
      >
        reload but stats
      </button>
    </main>
  );
}

describe('TestRouter reload', () => {
  const reloadPage = { url: '/users/1', props: { links: rows, stats: 1 } };
  const showReloading = (props: Partial<TestRouterProps> = {}, seen?: string[]) =>
    mount(
      <TestRouter page={reloadPage} routes={routes} {...(props as object)}>
        <Reloading {...(seen ? { seen } : {})} />
      </TestRouter>,
    );

  it("an action's reload asks for its props and lands them: the ghost row stays until they land", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const requests: unknown[] = [];

    await showReloading({
      actions: { 'links.store': { kind: 'data', data: { id: 3 } } },
      reload: async (request: unknown) => {
        requests.push(request);
        await gate;

        return { links: [...rows, { id: 3, label: 'Blog' }], stats: 3 };
      },
    });
    await click('save');
    await until(() => expect(requests).toEqual([{}]));
    expect(text('ghost')).toBe('Blog');
    expect(labels()).toEqual(['Notes', 'Blog']);
    expect(text('stats')).toBe('1');
    await act(async () => open());
    await until(() => expect(text('stats')).toBe('3'));
    expect(container.querySelectorAll('[data-testid="ghost"]')).toHaveLength(0);
    expect(labels()).toEqual(['Notes', 'Blog', 'Blog']);
    expect(requests).toHaveLength(1);
  });

  it("router.reload({ only: ['stats'] }) asks with only, and lands only those props, whatever the function returns", async () => {
    const requests: unknown[] = [];

    await showReloading({
      reload: (request: unknown) => {
        requests.push(request);

        return { stats: 7, links: [] };
      },
    });
    await click('reload-stats');
    await until(() => expect(text('stats')).toBe('7'));
    expect(requests).toEqual([{ only: ['stats'] }]);
    expect(labels()).toEqual(['Notes', 'Blog']);
  });

  it('a reload with except asks with except', async () => {
    const requests: unknown[] = [];

    await showReloading({
      reload: (request: unknown) => {
        requests.push(request);

        return { links: [{ id: 9, label: 'New' }], stats: 99 };
      },
    });
    await click('reload-except');
    await until(() => expect(labels()).toEqual(['New']));
    expect(requests).toEqual([{ except: ['stats'] }]);
    expect(text('stats')).toBe('1');
  });

  it('a reload without a reload answer fails with R22 naming the reload prop', async () => {
    await showReloading({ actions: { 'links.store': { kind: 'data', data: {} } } });
    await quietly(() => expect(click('reload-stats')).rejects.toThrow(/\[marmeon:R22\].*no `reload`.*reload=\{/));
  });

  it('a reload that throws fails with R22 and its message — never an offline or cancelled reload', async () => {
    await showReloading({
      reload: () => {
        throw new TypeError('Failed to fetch');
      },
    });
    await quietly(() =>
      expect(click('reload-stats')).rejects.toThrow(/\[marmeon:R22\].*The `reload` function threw: Failed to fetch/),
    );
  });

  it.each([
    ['a number', 5],
    ['null', null],
    ['an array', [{ stats: 2 }]],
    ['a string', 'stats'],
  ])('a reload answer that is %s, no props object, fails with R22 and lands nothing', async (_what, answer) => {
    const seen: string[] = [];

    await showReloading({ reload: (() => answer) as never }, seen);
    await quietly(() => expect(click('reload-stats')).rejects.toThrow(/\[marmeon:R22\].*no props object/));
    // The component rendered the page it started with and never another one.
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(['1:2']));
  });

  it('a second reload lands while the first never answers, and nothing fails', async () => {
    let calls = 0;

    await showReloading({
      reload: () => {
        calls++;

        // The first call never answers: only the second reload's request may end it, by aborting it.
        return calls === 1 ? new Promise<never>(() => undefined) : { stats: 7 };
      },
    });
    await click('reload-stats');
    await until(() => expect(calls).toBe(1));
    await click('reload-stats');
    await until(() => expect(text('stats')).toBe('7'));
    expect(calls).toBe(2);
  });

  it('a TestRouter rendered again with another reload uses the new one from then on', async () => {
    const view = (reload: TestReload) => (
      <TestRouter page={reloadPage} routes={routes} reload={reload}>
        <Reloading />
      </TestRouter>
    );

    await mount(view(() => ({ stats: 5 })));
    await click('reload-stats');
    await until(() => expect(text('stats')).toBe('5'));
    await act(async () => root.render(view(() => ({ stats: 6 }))));
    await click('reload-stats');
    await until(() => expect(text('stats')).toBe('6'));
  });

  it('a link to the page’s own URL is answered by reload, as the server answers a visit of it', async () => {
    const requests: unknown[] = [];

    await showReloading({
      reload: (request: unknown) => {
        requests.push(request);

        return { links: rows, stats: 8 };
      },
    });
    await click('to-self');
    await until(() => expect(text('stats')).toBe('8'));
    expect(requests).toEqual([{}]);
  });

  it('a reload that is no function fails with R22', async () => {
    await showReloading({ reload: 5 as never });
    await quietly(() => expect(click('reload-stats')).rejects.toThrow(/\[marmeon:R22\].*`reload` function threw/));
  });
});

describe('a refusal outside act()', () => {
  /** The unhandled rejections while `run` goes on — the ones the test runner would count — with the runner's own listeners put back. */
  async function unhandledRejections(run: () => Promise<void>): Promise<unknown[]> {
    const saved = process.listeners('unhandledRejection');
    const reasons: unknown[] = [];
    const own = (reason: unknown) => void reasons.push(reason);

    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', own);
    try {
      await run();
      // The whole wait, every time: the report of React and the rejection need a few turns, and a second raise of the same error
      // would come later still.
      // The limit: a duplicate within these 40 ms fails the test; a later one still fails the run, in a later test.
      for (let turn = 0; turn < 8; turn++) await new Promise((done) => setTimeout(done, 5));

      return reasons;
    } finally {
      process.removeListener('unhandledRejection', own);
      for (const listener of saved) process.on('unhandledRejection', listener as never);
    }
  }

  /** What the `later` button holds back: the test calls it by hand, so no timer decides when it runs. */
  let later: (() => void) | undefined;

  /** An action that is answered by a gate, then asks for another — and one that is asked for when the test says so. */
  function Timed() {
    const store = useAction('links.store');
    const destroy = useAction('links.destroy');

    return (
      <>
        <button
          type="button"
          data-testid="chain"
          onClick={() => void store.submit({ data: { label: 'x' } }).then(() => destroy.submit({ params: { link: 1 } }))}
        >
          chain
        </button>
        <button
          type="button"
          data-testid="later"
          onClick={() => void (later = () => void destroy.submit({ params: { link: 1 } }))}
        >
          later
        </button>
      </>
    );
  }

  const reasonsOf = (reasons: unknown[]) => reasons.map((reason) => (reason as Error).message);

  it('a refusal outside act() fails the run: an unhandled rejection with the R22, once — and React does not log it again', async () => {
    const seen: Event[] = [];
    const watch = (event: Event) => void seen.push(event);

    window.addEventListener('error', watch);
    await router({ actions: { 'links.store': { kind: 'data', data: {} } } });
    try {
      const reasons = await quietly(() =>
        unhandledRejections(async () => void setTimeout(() => ($('remove') as HTMLElement).click(), 0)),
      );

      expect(reasonsOf(reasons)).toEqual([expect.stringMatching(/\[marmeon:R22\].*links\.destroy/)]);
    } finally {
      window.removeEventListener('error', watch);
    }

    expect(seen).toHaveLength(1);
    expect(seen[0]!.defaultPrevented).toBe(true);
  });

  it('an answer gate opened outside act(): a later unanswered request still fails the run', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));

    await router(
      {
        actions: {
          'links.store': async () => {
            await gate;

            return { kind: 'data', data: {} };
          },
        },
      },
      <Timed />,
    );
    await click('chain');
    const reasons = await quietly(() => unhandledRejections(async () => open()));

    expect(reasonsOf(reasons)).toEqual([expect.stringMatching(/\[marmeon:R22\].*links\.destroy/)]);
  });

  it('a refusal inside act() is reported only there: act rejects and nothing is raised', async () => {
    await router({ actions: { 'links.store': { kind: 'data', data: {} } } });
    const reasons = await quietly(() =>
      unhandledRejections(() => expect(click('remove')).rejects.toThrow(/\[marmeon:R22\].*links\.destroy/)),
    );

    expect(reasons).toEqual([]);
  });

  it('a refusal after TestRouter unmounted is raised at once', async () => {
    await router({}, <Timed />);
    const reasons = await quietly(() =>
      unhandledRejections(async () => {
        await click('later');
        await act(async () => root.unmount());
        later!();
      }),
    );

    expect(reasonsOf(reasons)).toEqual([expect.stringMatching(/\[marmeon:R22\].*links\.destroy/)]);
  });

  it('TestRouter unmounted after a refusal outside act() and before React rendered it: the refusal is raised, once', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));

    await router(
      {
        actions: {
          'links.store': async () => {
            await gate;

            return { kind: 'data', data: {} };
          },
        },
      },
      <Timed />,
    );
    await click('chain');
    // A plain wrapper (a vi.spyOn on `addEventListener` swallows the rejection): it counts the listeners for `error`.
    const add = window.addEventListener.bind(window);
    let errorListeners = 0;

    window.addEventListener = ((type: string, ...rest: unknown[]) => {
      if (type === 'error') errorListeners++;

      return (add as (...args: unknown[]) => void)(type, ...rest);
    }) as typeof window.addEventListener;
    let seen = 0;
    let reasons: unknown[];

    try {
      reasons = await quietly(() =>
        unhandledRejections(async () => {
          open();
          // The answer arrives, the chained request is refused and `fail` stores the error and listens for React's report of it:
          // the listener is there before React has rendered it, and only then is the unmount the one this test is about.
          for (let turn = 0; turn < 200 && errorListeners < 1; turn++) await Promise.resolve();
          seen = errorListeners;
          await act(async () => root.unmount());
        }),
      );
    } finally {
      window.addEventListener = add;
    }

    expect(seen).toBe(1);
    expect(reasonsOf(reasons)).toEqual([expect.stringMatching(/\[marmeon:R22\].*links\.destroy/)]);
  });

  it('another error on window is not taken for a refusal', async () => {
    await router({ actions: { 'links.store': { kind: 'data', data: {} } } });
    const foreign = new ErrorEvent('error', { error: new Error('not ours'), cancelable: true });
    // Registered before the refusal's own listener, so it runs first and sends the foreign error while that one waits.
    let sent = false;
    const sendForeign = () => {
      if (sent) return;
      sent = true;
      window.dispatchEvent(foreign);
    };

    window.addEventListener('error', sendForeign);
    try {
      const reasons = await quietly(() =>
        unhandledRejections(async () => void setTimeout(() => ($('remove') as HTMLElement).click(), 0)),
      );

      expect(reasonsOf(reasons)).toEqual([expect.stringMatching(/\[marmeon:R22\].*links\.destroy/)]);
    } finally {
      window.removeEventListener('error', sendForeign);
    }

    expect(foreign.defaultPrevented).toBe(false);
  });

  it('no error listener stays on window once the refused TestRouter is gone', async () => {
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const add = window.addEventListener.bind(window);
    const remove = window.removeEventListener.bind(window);

    vi.spyOn(window, 'addEventListener').mockImplementation(
      (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
        if (type === 'error') added.push(listener);

        return add(type, listener, options);
      },
    );
    vi.spyOn(window, 'removeEventListener').mockImplementation(
      (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
        if (type === 'error') removed.push(listener);

        return remove(type, listener, options);
      },
    );
    await router({ actions: { 'links.store': { kind: 'data', data: {} } } });
    await quietly(() => expect(click('remove')).rejects.toThrow(/R22/));
    await act(async () => root.unmount());
    expect(added.length).toBeGreaterThan(0);
    expect(removed).toEqual(expect.arrayContaining(added));
  });
});
