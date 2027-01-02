// @vitest-environment happy-dom
// @vitest-environment-options { "url": "https://app.test/" }
import { loadHistoryFallback, type Navigator } from '@marmeon/http/client/adapter';
import { ERROR_HEADER, PAGE_HEADER, PAGE_SCRIPT_ID, PROTOCOL_VERSION, type PageObject } from '@marmeon/http/protocol';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarmeonApp, useRouterContext } from './app.tsx';
import { ConfirmDialog } from './confirm.tsx';
import { createMarmeonApp } from './client.tsx';
import { ServerFailure } from './failure.tsx';
import { Head } from './head.tsx';
import { Link } from './link.tsx';
import { resolveModulePages } from './pages.ts';
import { createSsrRenderer } from './server.tsx';
import { useBlocker } from './state.ts';
import { until } from './test-helpers/settle.ts';

const HISTORY = [await loadHistoryFallback()];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NotFound = () => <p data-view="404">Nothing here</p>;
const Generic = () => <p data-view="Error">Something is wrong</p>;

const views = (names: Record<string, () => React.JSX.Element>) =>
  resolveModulePages(
    Object.fromEntries(
      Object.entries(names).map(([name, view]) => [`/modules/system/views/errors/${name}.tsx`, async () => ({ default: view })]),
    ),
  );

const both = views({ '404': NotFound, Error: Generic });
const generic = views({ Error: Generic });
const neither = views({});

/** An error page as the server sends it: always `system/errors/Error` on the wire. */
const errorPage = (status: unknown): PageObject => ({
  component: 'system/errors/Error',
  props: { status, title: 'Title', message: 'Message', exception: null },
  url: '/missing',
  version: null,
});

async function ssr(resolve: ReturnType<typeof views>, page: PageObject): Promise<string> {
  return new Response((await createSsrRenderer(resolve)(page, { complete: true })).html).text();
}

afterEach(() => vi.restoreAllMocks());

describe('system/errors/<status>', () => {
  it('renders the view of the exact status on the server when the app has one, else system/errors/Error, else the built-in page', async () => {
    expect(await ssr(both, errorPage(404))).toContain('data-view="404"');
    expect(await ssr(both, errorPage(500))).toContain('data-view="Error"');
    expect(await ssr(both, errorPage('404'))).toContain('data-view="Error"'); // no pattern, no coercion
    expect(await ssr(generic, errorPage(404))).toContain('data-view="Error"');
    expect(await ssr(neither, errorPage(404))).not.toContain('data-view');
    expect(await ssr(neither, errorPage(404))).toContain('Message');
  });

  it('no longer picks a view in the former place of the error pages', async () => {
    const former = resolveModulePages({
      '/modules/errors/views/404.tsx': async () => ({ default: NotFound }),
      '/modules/errors/views/Error.tsx': async () => ({ default: Generic }),
    });

    expect(await ssr(former, errorPage(404))).not.toContain('data-view');
  });

  it('hydrates the same view in the browser', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sent = errorPage(404);

    document.head.innerHTML = `<script type="application/json" id="${PAGE_SCRIPT_ID}">${JSON.stringify(sent)}</script>`;
    document.body.innerHTML = `<div id="app">${await ssr(both, sent)}</div>`;
    await act(async () => {
      await createMarmeonApp({ resolve: both });
      await new Promise((done) => setTimeout(done, 20));
    });
    expect(document.querySelector('[data-view="404"]')!.textContent).toBe('Nothing here');
    expect(errors.mock.calls.filter(([message]) => !String(message).includes('multiple renderers'))).toEqual([]);
  });

  it('renders it for a visit the server answers with a 404 page object', async () => {
    let navigator: Navigator | null = null;

    function Start() {
      navigator = useRouterContext().navigator();

      return <p data-view="start">Start</p>;
    }

    const resolve = resolveModulePages({
      '/modules/app/views/Start.tsx': async () => ({ default: Start }),
      '/modules/system/views/errors/404.tsx': async () => ({ default: NotFound }),
      '/modules/system/views/errors/Error.tsx': async () => ({ default: Generic }),
    });

    vi.spyOn(window, 'fetch').mockImplementation(
      async () => new Response(JSON.stringify(errorPage(404)), { status: 404, headers: { [PAGE_HEADER]: PROTOCOL_VERSION } }),
    );
    history.replaceState(null, '', '/');
    const container = document.createElement('div');

    document.body.replaceChildren(container);
    const start: PageObject = { component: 'app/Start', props: {}, url: '/', version: null };
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <MarmeonApp features={HISTORY} initialPage={start} initialComponent={await resolve('app/Start')} resolve={resolve} />,
      );
    });
    await act(async () => {
      void navigator!.visit('/missing');
      await new Promise((done) => setTimeout(done, 30));
    });
    expect(container.querySelector('[data-view="404"]')).not.toBeNull();
    await act(async () => root.unmount());
  });

  it('shows the view of the status in the dialog over a page after a 5xx', async () => {
    const Broken = () => <p data-view="500">Our fault</p>;
    const resolve = views({ '500': Broken, Error: Generic });
    const container = document.createElement('div');

    document.body.replaceChildren(container);
    const root = createRoot(container);
    const failure = { type: 'server' as const, status: 500, page: errorPage(500), html: null } as unknown as Parameters<
      typeof ServerFailure
    >[0]['failure'];

    await act(async () => {
      root.render(<ServerFailure failure={failure} resolve={resolve} onDismiss={() => {}} />);
      await new Promise((done) => setTimeout(done, 20));
    });
    expect(container.querySelector('dialog [data-view="500"]')).not.toBeNull();
    expect(container.querySelector('dialog')!.getAttribute('aria-label')).toBe('Server error 500');
    await act(async () => root.unmount());
  });

  it.each([
    [413, 'Error 413', 'Request failed'],
    [502, 'Server error 502', 'Server Error'],
  ])('says for an answer of %i with neither a page nor HTML what failed', async (status, label, text) => {
    const container = document.createElement('div');

    document.body.replaceChildren(container);
    const root = createRoot(container);
    const failure = { type: 'server' as const, status, page: undefined, html: undefined } as unknown as Parameters<
      typeof ServerFailure
    >[0]['failure'];

    await act(async () => root.render(<ServerFailure failure={failure} resolve={neither} onDismiss={() => {}} />));
    const dialog = container.querySelector('dialog')!;

    expect(dialog.getAttribute('aria-label')).toBe(label);
    expect(dialog.querySelector('h1')!.textContent).toBe(text);
    expect(dialog.textContent).toContain(text);
    expect(dialog.textContent!.includes('Server Error')).toBe(status >= 500);
    await act(async () => root.unmount());
  });

  it('labels a failure below 500 as an error, its dialog and the frame of plain HTML', async () => {
    const container = document.createElement('div');

    document.body.replaceChildren(container);
    const root = createRoot(container);
    const failure = { type: 'server' as const, status: 413, page: undefined, html: '<p>Too large</p>' } as unknown as Parameters<
      typeof ServerFailure
    >[0]['failure'];

    await act(async () => root.render(<ServerFailure failure={failure} resolve={neither} onDismiss={() => {}} />));
    expect(container.querySelector('dialog')!.getAttribute('aria-label')).toBe('Error 413');
    expect(container.querySelector('iframe')!.title).toBe('Error 413');
    await act(async () => root.unmount());
  });
});

describe('the server’s error page for a refused write', () => {
  const Start = () => {
    navigator = useRouterContext().navigator();
    const [dirty, setDirty] = useState(false);

    useBlocker({ when: dirty, message: 'Unsaved changes.' });

    return (
      <>
        <Head title="Start" />
        <p data-view="start">Start</p>
        <button type="button" data-testid="edit" onClick={() => setDirty(true)} />
      </>
    );
  };
  const Missing = () => (
    <>
      <Head title="Gone" />
      <p data-view="404">Nothing here</p>
      <Link href="/elsewhere" data-testid="out">
        Out
      </Link>
    </>
  );
  const resolve = resolveModulePages({
    '/modules/app/views/Start.tsx': async () => ({ default: Start }),
    '/modules/system/views/errors/404.tsx': async () => ({ default: Missing }),
  });
  let navigator: Navigator | null = null;
  /** What the answer for `/elsewhere` waits for. */
  let elsewhere: Promise<void> | undefined;

  async function open() {
    history.replaceState(null, '', '/');
    vi.spyOn(window, 'fetch').mockImplementation(async (input, init = {}) => {
      if (String(input).endsWith('/elsewhere')) await elsewhere;
      const headers: Record<string, string> = { [PAGE_HEADER]: PROTOCOL_VERSION };

      if (init.method === 'POST') headers[ERROR_HEADER] = '1';

      return new Response(JSON.stringify(errorPage(404)), { status: 404, headers });
    });
    const container = document.createElement('div');

    document.body.replaceChildren(container);
    const start: PageObject = { component: 'app/Start', props: {}, url: '/', version: null };
    const root = createRoot(container);

    await act(async () =>
      root.render(
        <MarmeonApp
          features={HISTORY}
          initialPage={start}
          initialComponent={await resolve('app/Start')}
          resolve={resolve}
          confirm={ConfirmDialog}
        />,
      ),
    );
    const dialog = () => container.querySelector('dialog[data-marmeon-failure="server"]');
    const post = async () => {
      await act(async () => void navigator!.visit('/missing', { method: 'post' }));
      await until(() => expect(dialog()?.querySelector('[data-view="404"]')).toBeTruthy());
    };

    return { container, root, dialog, post };
  }

  it('shows the view of the status in the dialog, and gives the title back when it closes; a GET shows it as the page', async () => {
    const { container, root, dialog, post } = await open();

    await until(() => expect(document.title).toBe('Start'));
    await post();
    expect(container.querySelector('[data-view="start"]')).not.toBeNull();
    expect(dialog()!.getAttribute('aria-label')).toBe('Error 404');
    await until(() => expect(document.title).toBe('Gone'));

    await act(async () => (dialog()!.querySelector('button[aria-label="Close"]') as HTMLElement).click());
    await until(() => expect(document.title).toBe('Start'));

    await act(async () => void navigator!.visit('/missing'));
    await until(() => expect(container.querySelector('[data-view="404"]')).not.toBeNull());
    expect(container.querySelector('[data-view="start"]')).toBeNull();
    expect(dialog()).toBeNull();
    await act(async () => root.unmount());
  });

  it('asks the guard for a link inside the error page while the page is dirty, and closes once the visit starts', async () => {
    const { container, root, dialog, post } = await open();

    await post();
    // Typed into after the refusal: before it, the POST itself would ask.
    await act(async () => (container.querySelector('[data-testid="edit"]') as HTMLElement).click());
    const follow = () => act(async () => (dialog()!.querySelector('[data-testid="out"]') as HTMLElement).click());
    const question = () => document.querySelector('[data-marmeon-confirm]');
    const pick = (label: string) =>
      act(async () => [...question()!.querySelectorAll('button')].find((button) => button.textContent === label)!.click());

    await follow();
    await until(() => expect(question()?.textContent).toContain('Unsaved changes.'));
    await pick('Stay');
    expect(question()).toBeNull();
    expect(dialog()).not.toBeNull();

    let release!: () => void;

    elsewhere = new Promise((done) => (release = done));
    await follow();
    await until(() => expect(question()).not.toBeNull());
    await pick('Leave');
    // Gone while the answer is still out.
    await until(() => expect(dialog()).toBeNull());
    await act(async () => release());
    await act(async () => root.unmount());
    elsewhere = undefined;
  });
});
