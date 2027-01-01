// @vitest-environment happy-dom
// @vitest-environment-options { "url": "https://app.test/users/1/edit" }
import { loadHistoryFallback } from '@marmeon/http/client/adapter';
import type { RouteManifest } from '@marmeon/http/page';
import { PAGE_HEADER, type PageObject, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarmeonApp } from './app.tsx';
import { ConfirmDialog } from './confirm.tsx';
import { Form } from './form.tsx';
import { Link } from './link.tsx';
import { resolveModulePages, type PageComponent } from './pages.ts';
import { useBlocker } from './state.ts';
import { until } from './test-helpers/settle.ts';
import { usePendingSubmissions } from './use-action.ts';
import { useForm } from './use-form.ts';

const HISTORY = [await loadHistoryFallback()];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** What a submit does the same way for `useForm` and `<Form>`: callbacks, guards, failures, what counts as saved. */

const log: string[] = [];

const callbacks = {
  onSuccess: () => log.push('success'),
  onConflict: () => log.push('conflict'),
  onError: () => log.push('error'),
  onFinish: () => log.push('finish'),
};

/** Beside the form: another component's guard, what is under way, and a way to leave. */
function Aside() {
  const [blocking, setBlocking] = useState(false);
  const pending = usePendingSubmissions('profile.update');

  useBlocker({ when: blocking, message: 'Other unsaved changes.' });

  return (
    <>
      <button type="button" data-testid="block" onClick={() => setBlocking(true)} />
      <p data-testid="pending">{pending.map((call) => JSON.stringify(call.input)).join(',') || 'none'}</p>
      <Link href="/people" data-testid="leave">
        People
      </Link>
    </>
  );
}

function Hook({ name }: { name: string }) {
  const form = useForm('profile.update', { name }, { guard: 'Own unsaved changes.' });

  return (
    <>
      <form
        data-testid="form"
        data-dirty={form.isDirty() || undefined}
        onSubmit={(event) => {
          event.preventDefault();
          void form.submit(callbacks);
        }}
      >
        <input data-testid="name" value={String(form.data.name)} onChange={(event) => form.set('name', event.target.value)} />
        <p data-testid="errors">{form.errors.name ?? 'none'}</p>
        <p data-testid="processing">{String(form.processing)}</p>
        <button type="submit" data-testid="save" />
      </form>
      <Aside />
    </>
  );
}

function Tags({ name }: { name: string }) {
  return (
    <>
      <Form route="profile.update" guard="Own unsaved changes." data-testid="form" {...callbacks}>
        {(form) => (
          <>
            <input name="name" defaultValue={name} data-testid="name" />
            <p data-testid="errors">{form.errors.name ?? 'none'}</p>
            <p data-testid="processing">{String(form.processing)}</p>
            <button type="submit" data-testid="save" />
          </>
        )}
      </Form>
      <Aside />
    </>
  );
}

/** Hidden and conditional fields the page's props decide. */
function Versioned({ name, version, note, nickname }: { name: string; version: string; note?: string; nickname?: string }) {
  return (
    <Form route="profile.update" guard data-testid="form" {...callbacks}>
      {(form) => (
        <>
          <input type="hidden" name="version" value={version} data-testid="version" />
          <input name="name" defaultValue={name} data-testid="name" />
          {note !== undefined && <input name="note" defaultValue={note} data-testid="note" />}
          {nickname !== undefined && <input name="nickname" defaultValue={nickname} data-testid="nickname" />}
          <p data-testid="successful">{String(form.wasSuccessful)}</p>
          <button type="submit" data-testid="save" />
        </>
      )}
    </Form>
  );
}

function Create({ name }: { name: string }) {
  return (
    <Form route="profile.update" guard resetOnSuccess data-testid="form" {...callbacks}>
      {(form) => (
        <>
          <input name="name" defaultValue={name} data-testid="name" />
          <p data-testid="successful">{String(form.wasSuccessful)}</p>
          <button type="submit" data-testid="save" />
        </>
      )}
    </Form>
  );
}

function Resettable({ name }: { name: string }) {
  return (
    <Form route="profile.update" guard data-testid="form" {...callbacks}>
      {(form) => (
        <>
          <input name="name" defaultValue={name} data-testid="name" />
          <p data-testid="successful">{String(form.wasSuccessful)}</p>
          <button type="button" data-testid="reset" onClick={() => form.reset()} />
          <button type="submit" data-testid="save" />
        </>
      )}
    </Form>
  );
}

const People = () => <h1 data-testid="people">People</h1>;

const pages: Record<string, PageComponent> = { Hook, Tags, Versioned, Create, Resettable, People };
const resolve = resolveModulePages(
  Object.fromEntries(
    Object.entries(pages).map(([name, view]) => [`/modules/app/views/${name}.tsx`, async () => ({ default: view })]),
  ),
);
const routes: RouteManifest = { 'profile.update': { method: 'put', path: '/users/1' } };
const page = (name: string, props: Record<string, unknown> = {}): PageObject => ({
  component: `app/${name}`,
  props,
  url: '/users/1/edit',
  version: null,
});
const json = (body: object) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', [PAGE_HEADER]: PROTOCOL_VERSION } });

/** The requests under way — the test answers each one by hand. */
const server: { body: unknown; answer: (response: Response) => void; fail: () => void }[] = [];
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  history.replaceState(null, '', '/users/1/edit');
  container = document.createElement('div');
  document.body.replaceChildren(container);
  log.length = 0;
  server.length = 0;
  vi.spyOn(window, 'fetch').mockImplementation(
    (_input, init) =>
      new Promise<Response>((answer, reject) => {
        server.push({
          body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
          answer,
          fail: () => reject(new TypeError('Failed to fetch')),
        });
      }),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
});

async function mount(initial: PageObject) {
  const Component = await resolve(initial.component);

  root = createRoot(container);
  await act(async () =>
    root.render(
      <MarmeonApp
        features={HISTORY}
        initialPage={initial}
        initialComponent={Component}
        resolve={resolve}
        routes={routes}
        confirm={ConfirmDialog}
      />,
    ),
  );
}

const $ = (id: string) => container.querySelector(`[data-testid="${id}"]`)! as HTMLElement;
const value = (id: string) => ($(id) as HTMLInputElement).value;
const click = (id: string) => act(async () => $(id).click());
const type = (id: string, text: string) =>
  act(async () => {
    const element = $(id) as HTMLInputElement;

    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, text);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
const dirty = () => $('form').hasAttribute('data-dirty');

/** Whether closing the tab would get the browser's question. */
const unloadAsks = () => {
  const unload = new Event('beforeunload', { cancelable: true });

  window.dispatchEvent(unload);

  return unload.defaultPrevented;
};

const dialog = () => document.querySelector('[data-marmeon-confirm]');
const stay = () => act(async () => (dialog()!.querySelector('button[type="button"]') as HTMLElement).click());

/** Submits and waits for the request to be on its way. */
const submit = async () => {
  const before = server.length;

  await click('save');
  await until(() => expect(server).toHaveLength(before + 1));
};
const answer = async (response: Response) => {
  await act(async () => server.at(-1)!.answer(response));
  await until(() => expect(log).toContain('finish'));
};

describe.each([
  ['useForm', 'Hook'],
  ['<Form>', 'Tags'],
])('a submit of %s', (_style, view) => {
  const saved = (name: string, props: Record<string, unknown> = {}) => json(page(view, { name, ...props }));
  const open = () => mount(page(view, { name: 'Ada' }));

  it('calls onError, then onFinish, for rejected input', async () => {
    await open();
    await type('name', 'Mine');
    await submit();
    await answer(saved('Ada', { errors: { name: ['Taken.'] } }));
    expect(log).toEqual(['error', 'finish']);
    expect($('errors').textContent).toBe('Taken.');
    expect(value('name')).toBe('Mine');
  });

  it('calls onConflict, then onFinish, for a conflict; the form stays dirty and closing the tab asks', async () => {
    await open();
    await type('name', 'Mine');
    await submit();
    await answer(saved('Ada', { _conflict: { message: 'Edited by Ada.' } }));
    expect(log).toEqual(['conflict', 'finish']);
    expect(value('name')).toBe('Mine');
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
    await click('leave');
    expect(dialog()?.textContent).toContain('Own unsaved changes.');
    await stay();
  });

  it('calls onSuccess, then onFinish, and is clean after a success', async () => {
    await open();
    await type('name', 'Mine');
    expect(dirty()).toBe(true);
    await submit();
    await answer(saved('Mine'));
    expect(log).toEqual(['success', 'finish']);
    expect(value('name')).toBe('Mine');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('is not stopped by its own guard while dirty', async () => {
    await open();
    await type('name', 'Mine');
    expect(unloadAsks()).toBe(true);
    await submit();
    expect(dialog()).toBeNull();
    expect(server[0]!.body).toEqual({ name: 'Mine' });
    await answer(saved('Mine'));
    expect(log).toEqual(['success', 'finish']);
  });

  it("asks for another component's guard; Stay sends nothing, calls only onFinish and keeps errors and input", async () => {
    await open();
    await type('name', 'Mine');
    await submit();
    await answer(saved('Ada', { errors: { name: ['Taken.'] } }));
    log.length = 0;
    await click('block');
    await click('save');
    await until(() => expect(dialog()?.textContent).toContain('Other unsaved changes.'));
    await stay();
    await until(() => expect(log).toEqual(['finish']));
    expect(server).toHaveLength(1);
    expect($('errors').textContent).toBe('Taken.');
    expect(value('name')).toBe('Mine');
    expect($('processing').textContent).toBe('false');
  });

  it('calls only onFinish for a request that fails; the form stays dirty and the guard still asks', async () => {
    await open();
    await type('name', 'Mine');
    await submit();
    expect($('processing').textContent).toBe('true');
    await act(async () => server[0]!.fail());
    await until(() => expect($('processing').textContent).toBe('false'));
    expect(log).toEqual(['finish']);
    expect(value('name')).toBe('Mine');
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
    await click('leave');
    expect(dialog()?.textContent).toContain('Own unsaved changes.');
    await stay();
  });

  it('is listed by usePendingSubmissions under its route name while under way', async () => {
    await open();
    expect($('pending').textContent).toBe('none');
    await type('name', 'Mine');
    await submit();
    expect($('pending').textContent).toBe('{"name":"Mine"}');
    await answer(saved('Mine'));
    await until(() => expect($('pending').textContent).toBe('none'));
  });
});

describe('<Form> while a submit is under way and after it', () => {
  it('sends nothing for a second submit while one runs', async () => {
    await mount(page('Tags', { name: 'Ada' }));
    await type('name', 'Mine');
    await submit();
    await type('name', 'Again');
    await click('save');
    expect(server).toHaveLength(1);
    expect(server[0]!.body).toEqual({ name: 'Mine' });
    await answer(json(page('Tags', { name: 'Mine' })));
    expect(log).toEqual(['success', 'finish']);
    expect(server).toHaveLength(1);
  });

  it('is clean when the page raises a hidden version, adds a field and removes one', async () => {
    await mount(page('Versioned', { name: 'Ada', version: '1', nickname: 'A' }));
    await type('name', 'Mine');
    await submit();
    expect(server[0]!.body).toEqual({ version: '1', name: 'Mine', nickname: 'A' });
    await answer(json(page('Versioned', { name: 'Mine', version: '2', note: 'New' })));
    await until(() => expect(value('version')).toBe('2'));
    expect(value('note')).toBe('New');
    expect($('nickname')).toBeNull();
    expect($('successful').textContent).toBe('true');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
    await act(async () => $('name').dispatchEvent(new Event('input', { bubbles: true })));
    expect(value('name')).toBe('Mine');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('with resetOnSuccess empties what was typed during the request, and is clean', async () => {
    await mount(page('Create', { name: '' }));
    await type('name', 'Sent');
    await submit();
    await type('name', 'Typed later');
    expect(server[0]!.body).toEqual({ name: 'Sent' });
    await answer(json(page('Create', { name: '' })));
    expect($('successful').textContent).toBe('true');
    expect(value('name')).toBe('');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('ends clean after reset() during the request', async () => {
    await mount(page('Resettable', { name: 'Ada' }));
    await type('name', 'Mine');
    await submit();
    await click('reset');
    expect(value('name')).toBe('Ada');
    await answer(json(page('Resettable', { name: 'Ada' })));
    expect(server[0]!.body).toEqual({ name: 'Mine' });
    expect($('successful').textContent).toBe('true');
    expect(value('name')).toBe('Ada');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });
});
