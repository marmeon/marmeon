// @vitest-environment happy-dom
// @vitest-environment-options { "url": "https://app.test/tokens/create" }
import { loadHistoryFallback } from '@marmeon/http/client/adapter';
import type { RouteManifest } from '@marmeon/http/page';
import { PAGE_HEADER, type PageObject, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarmeonApp } from './app.tsx';
import { Form } from './form.tsx';
import { resolveModulePages, type PageComponent } from './pages.ts';
import { createSsrRenderer } from './server.tsx';
import { until } from './test-helpers/settle.ts';

const HISTORY = [await loadHistoryFallback()];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Old = { old(name: string): string | readonly string[] | undefined; error(name: string): string | undefined };

/** A form that refills its fields from the input it was sent back with, else from the record. */
function Create({ resetOnSuccess = false }: { resetOnSuccess?: boolean }) {
  return (
    <Form route="tokens.store" data-testid="form" resetOnSuccess={resetOnSuccess}>
      {(state) => {
        const form = state as never as Old & { isDirty(name?: string): boolean; reset(): void };
        const abilities = (form.old('abilities[]') as readonly string[] | undefined) ?? ['users:read'];

        return (
          <>
            <input data-testid="name" name="name" defaultValue={(form.old('name') as string | undefined) ?? 'Deploy'} />
            <textarea data-testid="note" name="note" defaultValue={(form.old('note') as string | undefined) ?? ''} />
            {['users:read', 'users:write'].map((ability) => (
              <input
                key={ability}
                type="checkbox"
                data-testid={ability}
                name="abilities[]"
                value={ability}
                defaultChecked={abilities.includes(ability)}
              />
            ))}
            <input data-testid="password" type="password" name="password" defaultValue={(form.old('password') as string) ?? ''} />
            <small data-testid="error">{form.error('name') ?? ''}</small>
            <span data-testid="dirty">{String(form.isDirty())}</span>
            <span data-testid="dirty-name">{String(form.isDirty('name'))}</span>
            <span data-testid="dirty-password">{String(form.isDirty('password'))}</span>
            <button type="button" data-testid="reset" onClick={() => form.reset()} />
          </>
        );
      }}
    </Form>
  );
}

/** Rows of one route: a form per note, each with a `title` — the input of one row's submit is not another row's. */
function Rows() {
  return (
    <>
      {[1, 2].map((id) => (
        <Form key={id} route="notes.update" params={{ note: id }}>
          {(state) => (
            <input name="title" defaultValue={((state as never as Old).old('title') as string | undefined) ?? `Note ${id}`} />
          )}
        </Form>
      ))}
      <Form route="tokens.store">
        {(state) => <input name="name" defaultValue={((state as never as Old).old('name') as string | undefined) ?? 'Token'} />}
      </Form>
    </>
  );
}

function Done() {
  return <p data-testid="done">Created.</p>;
}

/** A reply form per comment: all send to `POST /comments`, told apart by their name. */
function Replies() {
  return (
    <>
      {[1, 2].map((id) => (
        <Form key={id} route="comments.store" formName={`reply-${id}`} data-testid={`reply-${id}`}>
          {(state) => (
            <>
              <input type="hidden" name="parent_id" value={id} />
              <textarea
                data-testid={`body-${id}`}
                name="body"
                defaultValue={((state as never as Old).old('body') as string | undefined) ?? ''}
              />
            </>
          )}
        </Form>
      ))}
    </>
  );
}

/** Another submit's form at first; the refused one's form only after a click (a dialog). */
function Later() {
  const [open, setOpen] = useState(false);

  return (
    <>
      <Form route="notes.update" params={{ note: 2 }}>
        {(state) => (
          <input
            data-testid="title"
            name="title"
            defaultValue={((state as never as Old).old('title') as string | undefined) ?? 'Note 2'}
          />
        )}
      </Form>
      <button type="button" data-testid="open" onClick={() => setOpen(true)} />
      {open && (
        <Form route="tokens.store">
          {(state) => (
            <input
              data-testid="later-name"
              name="name"
              defaultValue={((state as never as Old).old('name') as string | undefined) ?? 'Token'}
            />
          )}
        </Form>
      )}
    </>
  );
}

const pages: Record<string, PageComponent> = { Create, Rows, Done, Replies, Later };
const resolve = resolveModulePages(
  Object.fromEntries(
    Object.entries(pages).map(([name, view]) => [`/modules/app/views/${name}.tsx`, async () => ({ default: view })]),
  ),
);
const routes: RouteManifest = {
  'tokens.store': { method: 'post', path: '/tokens' },
  'notes.update': { method: 'put', path: '/notes/:note' },
  'comments.store': { method: 'post', path: '/comments' },
};
// A page object of its own each time, as each answer is: a form takes the `_old` of one page object (see `TAKEN` in form.tsx).
const page = (props: Record<string, unknown> = {}): PageObject => ({
  component: 'app/Create',
  props: structuredClone(props),
  url: '/tokens/create',
  version: null,
});
/** What the server shares after a form posted without JavaScript failed: the errors and the input (the session left the password out). */
const SENT_BACK = {
  errors: { name: ['Taken.'] },
  _old: { action: 'POST /tokens', input: { name: 'CI <deploy>', note: 'A long text.', abilities: ['users:write'] } },
};
const markupOf = async (props: Record<string, unknown>, component = 'app/Create') => {
  const result = await createSsrRenderer(resolve, { routes })({ ...page(props), component });

  return typeof result.html === 'string' ? result.html : new Response(result.html).text();
};

describe('<Form> sent back without JavaScript', () => {
  it('renders the input it was sent back with into the markup: texts, a textarea, the ticked boxes — a field the input lacks keeps its default', async () => {
    const html = await markupOf(SENT_BACK);

    expect(html).toContain('name="name" value="CI &lt;deploy&gt;"');
    expect(html).toContain('>A long text.</textarea>');
    expect(html).toMatch(/checked="" value="users:write"/);
    expect(html).not.toMatch(/checked="" value="users:read"/);
    expect(html).toContain('type="password" name="password" value=""');
    expect(html).toContain('Taken.');
  });

  it('renders the record’s values when the page has no input to refill from', async () => {
    const html = await markupOf({ errors: {}, _old: null });

    expect(html).toContain('name="name" value="Deploy"');
    expect(html).toMatch(/checked="" value="users:read"/);
    expect(html).not.toMatch(/checked="" value="users:write"/);
  });

  it('refills only the form of the submit that was refused: not another row of the same route, not another route', async () => {
    const html = await markupOf(
      { errors: {}, _old: { action: 'PUT /notes/1', input: { title: 'Mine', name: 'Mine' } } },
      'app/Rows',
    );

    expect(html).toContain(
      'action="/notes/1" method="post"><input type="hidden" name="_method" value="PUT"/><input name="title" value="Mine"/>',
    );
    expect(html).toContain(
      'action="/notes/2" method="post"><input type="hidden" name="_method" value="PUT"/><input name="title" value="Note 2"/>',
    );
    expect(html).toContain('<input name="name" value="Token"/>');
  });

  it('tells forms of one submit apart by their name: only the reply form of the name it was sent back from refills', async () => {
    const html = await markupOf(
      { errors: {}, _old: { action: 'POST /comments', form: 'reply-1', input: { parent_id: '1', body: 'Reply to one' } } },
      'app/Replies',
    );

    expect(html).toContain('<input type="hidden" name="_form" value="reply-1"/>');
    expect(html).toContain('name="body">Reply to one</textarea>');
    expect(html).toContain(
      '<input type="hidden" name="_form" value="reply-2"/><input type="hidden" name="parent_id" value="2"/><textarea data-testid="body-2" name="body"></textarea>',
    );
  });

  it('refills no form from input that names no submit', async () => {
    const html = await markupOf({ errors: {}, _old: { name: 'CI', note: 'Text.' } });

    expect(html).toContain('name="name" value="Deploy"');
  });
});

describe('<Form> in the browser', () => {
  let root: Root;
  let container: HTMLElement;
  let server: () => Response | Promise<Response>;
  const sent: unknown[] = [];

  beforeEach(() => {
    history.replaceState(null, '', '/tokens/create');
    container = document.createElement('div');
    document.body.replaceChildren(container);
    sent.length = 0;
    vi.spyOn(window, 'fetch').mockImplementation(async (_input, init) => {
      sent.push(typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body);

      return server();
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  });

  async function mount(initial: PageObject) {
    root = createRoot(container);
    const Component = await resolve(initial.component);

    await act(async () =>
      root.render(
        <MarmeonApp features={HISTORY} initialPage={initial} initialComponent={Component} resolve={resolve} routes={routes} />,
      ),
    );
  }

  const $ = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLInputElement;

  const answer = (props: Record<string, unknown>) =>
    new Response(JSON.stringify(page(props)), {
      headers: { 'content-type': 'application/json', [PAGE_HEADER]: PROTOCOL_VERSION },
    });

  it('a form mounted later on the page refills when it is the refused submit’s — another form on screen took nothing', async () => {
    await mount({ ...page({ errors: {}, _old: { action: 'POST /tokens', input: { name: 'CI' } } }), component: 'app/Later' });
    expect($('title').value).toBe('Note 2');
    await act(async () => $('open').click());
    expect($('later-name').value).toBe('CI');
  });

  it('sends its name with the form: the record of a refused submit names the form', async () => {
    server = () => answer({ errors: {}, _old: null });
    await mount({ ...page({ errors: {}, _old: null }), component: 'app/Replies' });
    await act(async () => ($('reply-2') as unknown as HTMLFormElement).requestSubmit());
    await until(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ _form: 'reply-2', parent_id: '2', body: '' });
  });

  it('starts from the input of the page it mounted with — dirty, as it holds input that was not saved', async () => {
    await mount(page(SENT_BACK));
    expect([$('name').value, $('note').value, $('users:read').checked, $('users:write').checked]).toEqual([
      'CI <deploy>',
      'A long text.',
      false,
      true,
    ]);
    expect([$('dirty').textContent, $('dirty-name').textContent, $('dirty-password').textContent]).toEqual([
      'true',
      'true',
      'false',
    ]);
    expect($('form').hasAttribute('data-dirty')).toBe(true);
  });

  it('reset() goes back to the page’s own values, not to the input it was sent back with — and is clean', async () => {
    await mount(page(SENT_BACK));
    await act(async () => $('reset').click());
    expect([$('name').value, $('note').value, $('users:read').checked, $('users:write').checked]).toEqual([
      'Deploy',
      '',
      true,
      false,
    ]);
    expect($('dirty').textContent).toBe('false');
  });

  it('a success empties a `resetOnSuccess` form to the page’s own values, and is clean', async () => {
    root = createRoot(container);
    await act(async () =>
      root.render(
        <MarmeonApp
          features={HISTORY}
          initialPage={page({ ...SENT_BACK, resetOnSuccess: true })}
          initialComponent={Create}
          resolve={resolve}
          routes={routes}
        />,
      ),
    );
    server = () => answer({ errors: {}, _old: null, resetOnSuccess: true });
    await act(async () => ($('form') as unknown as HTMLFormElement).requestSubmit());
    await until(() => expect($('name').value).toBe('Deploy'));
    expect([$('note').value, $('users:read').checked, $('users:write').checked]).toEqual(['', true, false]);
    expect($('dirty').textContent).toBe('false');
  });

  const done = () =>
    new Response(JSON.stringify({ component: 'app/Done', props: { errors: {}, _old: null }, url: '/tokens', version: null }), {
      headers: { 'content-type': 'application/json', [PAGE_HEADER]: PROTOCOL_VERSION },
    });
  const typeName = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call($('name'), value);
      $('name').dispatchEvent(new Event('input', { bubbles: true }));
    });

  it('refills no more when its page comes back from memory (Back), after a success — as the server, whose record was taken', async () => {
    await mount(page({ errors: {}, _old: null }));
    await typeName('Refused');
    server = () =>
      answer({
        errors: { name: ['Taken.'] },
        _old: { action: 'POST /tokens', input: { name: 'Refused', abilities: ['users:write'] } },
      });
    await act(async () => ($('form') as unknown as HTMLFormElement).requestSubmit());
    await until(() => expect($('error').textContent).toBe('Taken.'));
    await typeName('Saved');
    server = done;
    await act(async () => ($('form') as unknown as HTMLFormElement).requestSubmit());
    await until(() => expect($('done')).not.toBeNull());
    await act(async () => history.back());
    await until(() => expect($('name')).not.toBeNull());
    expect([$('name').value, $('users:read').checked, $('users:write').checked]).toEqual(['Deploy', true, false]);
    expect($('dirty').textContent).toBe('false');
  });

  it('refills no more on Back when it mounted refilled (a form posted before the app started)', async () => {
    await mount(page(SENT_BACK));
    expect($('name').value).toBe('CI <deploy>');
    server = done;
    await act(async () => ($('form') as unknown as HTMLFormElement).requestSubmit());
    await until(() => expect($('done')).not.toBeNull());
    await act(async () => history.back());
    await until(() => expect($('name')).not.toBeNull());
    expect($('name').value).toBe('Deploy');
    expect($('dirty').textContent).toBe('false');
  });

  it('a success without `resetOnSuccess` keeps what was sent, and is clean', async () => {
    await mount(page(SENT_BACK));
    server = () => answer({ errors: {}, _old: null });
    await act(async () => ($('form') as unknown as HTMLFormElement).requestSubmit());
    await until(() => expect($('dirty').textContent).toBe('false'));
    expect($('name').value).toBe('CI <deploy>');
  });

  it('keeps where it started after a submit is sent back: the answer’s input does not move the defaults, the form stays dirty', async () => {
    await mount(page({ errors: {}, _old: null }));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call($('name'), 'Typed');
      $('name').dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect($('dirty').textContent).toBe('true');
    server = () =>
      answer({
        errors: { name: ['Taken.'] },
        _old: { action: 'POST /tokens', input: { name: 'Typed', abilities: ['users:read'] } },
      });
    await act(async () => ($('form') as unknown as HTMLFormElement).requestSubmit());
    await until(() => expect($('error').textContent).toBe('Taken.'));
    expect($('name').value).toBe('Typed');
    expect($('name').defaultValue, 'the markup’s default').toBe('Deploy');
    expect($('dirty').textContent).toBe('true');
  });
});
