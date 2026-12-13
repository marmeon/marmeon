// @vitest-environment happy-dom
// @vitest-environment-options { "url": "https://app.test/notes/new" }
import { loadHistoryFallback } from '@marmeon/http/client/adapter';
import type { RouteManifest } from '@marmeon/http/page';
import { PAGE_HEADER, type PageObject, PROTOCOL_VERSION, VALIDATED_HEADER } from '@marmeon/http/protocol';
import { act, Activity, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarmeonApp } from './app.tsx';
import { Form } from './form.tsx';
import { resolveModulePages, type PageComponent } from './pages.ts';
import { until } from './test-helpers/settle.ts';

const HISTORY = [await loadHistoryFallback()];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Api = { field(name: string): object; error(name: string): string | undefined };

/** Every marked control comes from `form.field()`: the marks exist only in the commit after the errors are set. */
function Fields({ form }: { form: Api }) {
  return (
    <>
      <input type="hidden" {...form.field('ref')} data-testid="ref" />
      <input {...form.field('locked')} disabled data-testid="locked" />
      <input name="title" data-testid="title" />
      <input type="checkbox" {...form.field('abilities[]')} value="read" data-testid="read" />
      <input type="checkbox" {...form.field('abilities[]')} value="write" data-testid="write" />
      <input {...form.field('name')} data-testid="name" />
      <button type="submit" data-testid="save" />
    </>
  );
}

function Focusing() {
  return (
    <>
      <Form route="notes.update" focusFirstError data-testid="form">
        {(form) => <Fields form={form as never as Api} />}
      </Form>
      <input data-testid="outside" />
    </>
  );
}

/** The submit button lives outside the form: `<button form="…">`. */
function Detached() {
  return (
    <>
      <Form route="notes.update" focusFirstError id="detached" data-testid="form">
        {(form) => <input {...(form as never as Api).field('name')} data-testid="name" />}
      </Form>
      <button type="submit" form="detached" data-testid="outside-submit" />
      <input data-testid="outside" />
    </>
  );
}

/** A submit from the render state (`form.submit()`), as an autosave or a hotkey sends it. */
function Scripted() {
  return (
    <>
      <Form route="notes.update" focusFirstError data-testid="form">
        {(form) => (
          <>
            <input {...(form as never as Api).field('name')} data-testid="name" />
            <button type="button" data-testid="script" onClick={() => form.submit()} />
          </>
        )}
      </Form>
      <input data-testid="outside" />
    </>
  );
}

function Plain() {
  return (
    <Form route="notes.update" data-testid="form">
      {(form) => <Fields form={form as never as Api} />}
    </Form>
  );
}

function Group() {
  return (
    <Form route="notes.update" focusFirstError data-testid="form">
      {(form) => (
        <fieldset {...(form as never as Api).field('choice')} data-testid="group">
          <input type="radio" name="choice" value="a" disabled data-testid="a" />
          <input type="radio" name="choice" value="b" data-testid="b" />
        </fieldset>
      )}
    </Form>
  );
}

function Mounted() {
  return (
    <Form route="notes.update" focusFirstError data-testid="form">
      {(form) => <input {...(form as never as Api).field('name')} data-testid="name" />}
    </Form>
  );
}

/** A field marked by hand: only a rejection that `focusFirstError` answers may focus it. */
function Manual() {
  return (
    <Form route="notes.update" focusFirstError data-testid="form">
      <input name="manual" aria-invalid="true" data-testid="manual" />
    </Form>
  );
}

function Live() {
  return (
    <Form route="notes.update" focusFirstError validate data-testid="form">
      {(form) => <input {...(form as never as Api).field('name')} defaultValue="" data-testid="name" />}
    </Form>
  );
}

/** Marked controls the focus must pass over, in document order: disabled, hidden, one whose focus() does nothing, then a good one. */
const refused = { disabled: vi.fn(), hidden: vi.fn(), inert: vi.fn() };

function Skipping() {
  return (
    <Form route="notes.update" focusFirstError data-testid="form">
      {(form) => (
        <>
          <input {...(form as never as Api).field('locked')} disabled ref={(el) => void (el && (el.focus = refused.disabled))} />
          <input type="hidden" {...(form as never as Api).field('ref')} ref={(el) => void (el && (el.focus = refused.hidden))} />
          <input {...(form as never as Api).field('title')} ref={(el) => void (el && (el.focus = refused.inert))} />
          <input {...(form as never as Api).field('name')} data-testid="name" />
        </>
      )}
    </Form>
  );
}

function Renewed() {
  return (
    <Form route="notes.update" focusFirstError preserveState={false} data-testid="form">
      {(form) => <input {...(form as never as Api).field('name')} data-testid="name" />}
    </Form>
  );
}

function Hideable() {
  const [mode, setMode] = useState<'visible' | 'hidden'>('visible');

  return (
    <>
      <button type="button" data-testid="toggle" onClick={() => setMode((now) => (now === 'visible' ? 'hidden' : 'visible'))} />
      <Activity mode={mode}>
        <Form route="notes.update" focusFirstError data-testid="form">
          {(form) => <input {...(form as never as Api).field('name')} data-testid="name" />}
        </Form>
      </Activity>
    </>
  );
}

const resolve = resolveModulePages(
  Object.fromEntries(
    Object.entries({ Focusing, Detached, Scripted, Plain, Group, Mounted, Manual, Live, Skipping, Renewed, Hideable }).map(
      ([name, view]) => [`/modules/app/views/${name}.tsx`, async () => ({ default: view as PageComponent })],
    ),
  ),
);
const routes: RouteManifest = { 'notes.update': { method: 'put', path: '/notes/1' } };
const page = (name: string, props: Record<string, unknown> = {}): PageObject => ({
  component: `app/${name}`,
  props,
  url: '/notes/new',
  version: null,
});
const json = (body: object) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', [PAGE_HEADER]: PROTOCOL_VERSION } });
const REJECTED = {
  errors: { ref: ['Bad.'], locked: ['Bad.'], abilities: ['Pick one.'], name: ['Taken.'] },
};

let server: () => Response | Promise<Response>;
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  history.replaceState(null, '', '/notes/new');
  container = document.createElement('div');
  document.body.replaceChildren(container);
  vi.spyOn(window, 'fetch').mockImplementation(async () => server());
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
      <MarmeonApp features={HISTORY} initialPage={initial} initialComponent={Component} resolve={resolve} routes={routes} />,
    ),
  );
}

const $ = (id: string) => container.querySelector(`[data-testid="${id}"]`)! as HTMLElement;
const submit = () => act(async () => ($('form') as HTMLFormElement).requestSubmit());

describe('<Form focusFirstError>', () => {
  it('focuses the first marked field in document order — the first box of a checkbox group', async () => {
    server = () => json(page('Focusing', REJECTED));
    await mount(page('Focusing'));
    await submit();
    await until(() => expect($('name').getAttribute('aria-invalid')).toBe('true'));
    expect(document.activeElement).toBe($('read'));
  });

  it('without the option the focus stays', async () => {
    server = () => json(page('Plain', REJECTED));
    await mount(page('Plain'));
    await submit();
    await until(() => expect($('name').getAttribute('aria-invalid')).toBe('true'));
    expect(document.activeElement).toBe(document.body);
  });

  it('a marked group that cannot take the focus hands it to its first enabled control', async () => {
    server = () => json(page('Group', { errors: { choice: ['Pick one.'] } }));
    await mount(page('Group'));
    await submit();
    await until(() => expect($('group').getAttribute('aria-invalid')).toBe('true'));
    expect(document.activeElement).toBe($('b'));
  });

  it('each rejection focuses again', async () => {
    server = () => json(page('Focusing', REJECTED));
    await mount(page('Focusing'));
    await submit();
    await until(() => expect(document.activeElement).toBe($('read')));
    await act(async () => $('title').focus());
    expect(document.activeElement).toBe($('title'));
    await submit();
    await until(() => expect(document.activeElement).toBe($('read')));
  });

  it('leaves the focus where the user went during the request', async () => {
    let release!: (response: Response) => void;

    server = () => new Promise<Response>((done) => (release = done));
    await mount(page('Focusing'));
    await submit();
    await act(async () => $('outside').focus());
    await act(async () => release(json(page('Focusing', REJECTED))));
    await until(() => expect($('name').getAttribute('aria-invalid')).toBe('true'));
    expect(document.activeElement).toBe($('outside'));
  });

  it('focuses the field when the submit button outside the form had the focus', async () => {
    server = () => json(page('Detached', { errors: { name: ['Taken.'] } }));
    await mount(page('Detached'));
    await act(async () => $('outside-submit').focus());
    await act(async () => $('outside-submit').click());
    await until(() => expect($('name').getAttribute('aria-invalid')).toBe('true'));
    expect(document.activeElement).toBe($('name'));
  });

  it('keeps the focus on the outside button the user went to during a scripted submit that named it', async () => {
    let release!: (response: Response) => void;

    server = () => new Promise<Response>((done) => (release = done));
    await mount(page('Detached'));
    await act(async () => $('outside').focus());
    await act(async () => ($('form') as HTMLFormElement).requestSubmit($('outside-submit') as HTMLButtonElement));
    await act(async () => $('outside-submit').focus());
    await act(async () => release(json(page('Detached', { errors: { name: ['Taken.'] } }))));
    await until(() => expect($('name').getAttribute('aria-invalid')).toBe('true'));
    expect(document.activeElement).toBe($('outside-submit'));
  });

  it('leaves the focus in a field outside the form when a script submits it', async () => {
    server = () => json(page('Scripted', { errors: { name: ['Taken.'] } }));
    await mount(page('Scripted'));
    await act(async () => $('outside').focus());
    await act(async () => $('script').click());
    await until(() => expect($('name').getAttribute('aria-invalid')).toBe('true'));
    expect(document.activeElement).toBe($('outside'));
  });

  it('does nothing when no field is marked', async () => {
    server = () => json(page('Focusing', { errors: { _: ['Try again.'] } }));
    await mount(page('Focusing'));
    await act(async () => $('title').focus());
    await submit();
    await until(() => expect(document.activeElement).toBe($('title')));
    expect(container.querySelector('[aria-invalid="true"]')).toBeNull();
  });

  it('never on mount', async () => {
    await mount(page('Mounted', { errors: { name: ['Taken.'] } }));
    await act(async () => {});
    expect($('name').getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(document.body);
  });

  it('not after a success or a conflict — a field marked by hand stays unfocused', async () => {
    server = () => json(page('Manual'));
    await mount(page('Manual'));
    await submit();
    await act(async () => {});
    expect(document.activeElement).toBe(document.body);
    server = () => json(page('Manual', { _conflict: { message: 'Edited.', current: {} } }));
    await submit();
    await act(async () => {});
    expect(document.activeElement).toBe(document.body);
  });

  it('not after a live check that finds an error', async () => {
    server = () =>
      new Response(JSON.stringify({ message: 'Invalid.', errors: { name: ['Too short.'] } }), {
        status: 422,
        headers: { 'content-type': 'application/json', [VALIDATED_HEADER]: 'name' },
      });
    await mount(page('Live'));
    const name = $('name') as HTMLInputElement;

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'A');
      name.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => void name.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    await until(() => expect(name.getAttribute('aria-invalid')).toBe('true'));
    expect(document.activeElement).toBe(document.body);
  });

  it('skips a marked disabled or hidden control and one that does not take the focus', async () => {
    server = () => json(page('Skipping', { errors: { locked: ['Bad.'], ref: ['Bad.'], title: ['Bad.'], name: ['Taken.'] } }));
    await mount(page('Skipping'));
    await submit();
    await until(() => expect(document.activeElement).toBe($('name')));
    expect(refused.disabled).not.toHaveBeenCalled();
    expect(refused.hidden).not.toHaveBeenCalled();
    expect(refused.inert).toHaveBeenCalledTimes(1);
  });

  it('focuses nothing when preserveState={false} renders the page anew', async () => {
    server = () => json(page('Renewed', { errors: { name: ['Taken.'] } }));
    await mount(page('Renewed'));
    await submit();
    await until(() => expect($('name').getAttribute('aria-invalid')).toBe('true'));
    expect(document.activeElement).toBe(document.body);
  });

  it('uses a rejection once: showing a hidden <Activity> again does not focus', async () => {
    server = () => json(page('Hideable', { errors: { name: ['Taken.'] } }));
    await mount(page('Hideable'));
    await submit();
    await until(() => expect(document.activeElement).toBe($('name')));
    await act(async () => $('name').blur());
    expect(document.activeElement).toBe(document.body);
    await act(async () => $('toggle').click());
    await act(async () => $('toggle').click());
    expect(document.activeElement).toBe(document.body);
  });
});
