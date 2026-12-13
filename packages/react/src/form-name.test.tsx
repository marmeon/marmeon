// @vitest-environment happy-dom
// @vitest-environment-options { "url": "https://app.test/users/1/edit" }
import {
  defaultFormEntries,
  formEntries,
  loadHistoryFallback,
  remember,
  restoreFormEntries,
  type Navigator,
  type RegionOwner,
} from '@marmeon/http/client/adapter';
import type { RouteManifest } from '@marmeon/http/page';
import { PAGE_HEADER, type PageObject, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { act, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarmeonApp, RegionOwnerContext, useRouterContext } from './app.tsx';
import { Form } from './form.tsx';
import { resolveModulePages, type PageComponent } from './pages.ts';
import { until } from './test-helpers/settle.ts';

const HISTORY = [await loadHistoryFallback()];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** `<Form formName>`: the name goes along as `_form`, and a named form skips the errors another named form was sent back with. */

const email = (form: { errors: Record<string, string | undefined> }) => (
  <>
    <input name="email" defaultValue="" aria-invalid={form.errors.email === undefined ? undefined : true} />
    <p data-testid="err">{form.errors.email}</p>
  </>
);

function Several() {
  return (
    <>
      <Form route="contact.send" formName="contact" data-testid="contact">
        {email}
      </Form>
      <Form route="newsletter.join" formName="newsletter" data-testid="newsletter">
        {email}
      </Form>
      <Form route="newsletter.join" data-testid="plain">
        {email}
      </Form>
    </>
  );
}

function Unnamed() {
  return (
    <>
      <Form route="contact.send" data-testid="contact">
        {email}
      </Form>
      <Form route="newsletter.join" data-testid="newsletter">
        {email}
      </Form>
    </>
  );
}

function Fields() {
  return (
    <>
      <Form route="profile.update" formName="profile" data-testid="put">
        {() => <input name="name" defaultValue="Ada" />}
      </Form>
      <Form route="search" formName="search" data-testid="get">
        {() => (
          <>
            <input name="q" defaultValue="x" />
            <button type="submit" data-testid="get-save" />
          </>
        )}
      </Form>
      <Form route="contact.send" formName="contact" data-testid="js">
        {(form) => (
          <>
            {email(form)}
            <p data-testid="js-dirty">{String(form.isDirty())}</p>
            <button type="submit" data-testid="js-save" />
          </>
        )}
      </Form>
      <Form route="newsletter.join" formName="newsletter" data-testid="other">
        {email}
      </Form>
    </>
  );
}

let navigator: Navigator | null = null;
let owner: RegionOwner | null = null;

/** Reads what the remember test inspects: the navigator and the region owner (where remembered state lives). */
function Probe() {
  navigator = useRouterContext().navigator();
  owner = useContext(RegionOwnerContext);

  return null;
}

function Dirty() {
  return (
    <>
      <Probe />
      <Form route="newsletter.join" formName="named" data-testid="named">
        {email}
      </Form>
      <Form route="newsletter.join" data-testid="unnamed">
        {email}
      </Form>
    </>
  );
}

function Remembered() {
  return (
    <>
      <Probe />
      <Form route="contact.send" formName="contact" remember data-testid="kept">
        {email}
      </Form>
    </>
  );
}

const pages: Record<string, PageComponent> = { Several, Unnamed, Fields, Dirty, Remembered };
const resolve = resolveModulePages(
  Object.fromEntries(
    Object.entries(pages).map(([name, view]) => [`/modules/app/views/${name}.tsx`, async () => ({ default: view })]),
  ),
);
const routes: RouteManifest = {
  'contact.send': { method: 'post', path: '/contact' },
  'newsletter.join': { method: 'post', path: '/newsletter' },
  'profile.update': { method: 'put', path: '/users/1' },
  search: { method: 'get', path: '/search' },
};
const page = (name: string, props: Record<string, unknown> = {}, csrf: string | null = 'tok'): PageObject => ({
  component: `app/${name}`,
  props,
  url: '/users/1/edit',
  version: null,
  ...(csrf === null ? {} : { csrf }),
});
const json = (body: object) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', [PAGE_HEADER]: PROTOCOL_VERSION } });
const SENT_BACK = { errors: { email: ['Taken.'] }, _form: 'newsletter' };

const bodies: Record<string, unknown>[] = [];
const urls: string[] = [];
let answer: PageObject;
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  history.replaceState(null, '', '/users/1/edit');
  container = document.createElement('div');
  document.body.replaceChildren(container);
  bodies.length = 0;
  urls.length = 0;
  answer = page('Fields', {});
  vi.spyOn(window, 'fetch').mockImplementation(async (_input, init) => {
    urls.push(String(_input));
    bodies.push(JSON.parse(String(init?.body ?? 'null')) as Record<string, unknown>);

    return json(answer);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
});

const tree = (initial: PageObject, view: PageComponent) => (
  <MarmeonApp features={HISTORY} initialPage={initial} initialComponent={view} resolve={resolve} routes={routes} />
);

async function mount(initial: PageObject) {
  const Component = await resolve(initial.component);

  root = createRoot(container);
  await act(async () => root.render(tree(initial, Component)));
}

const form = (id: string) => container.querySelector(`[data-testid="${id}"]`)! as HTMLFormElement;
const shows = (id: string) =>
  form(id).querySelector('[data-testid="err"]')!.textContent === 'Taken.' &&
  form(id).querySelector('[aria-invalid="true"]') !== null;
const typeInto = (id: string, value: string) =>
  act(async () => {
    const input = form(id).querySelector('input[name="email"]') as HTMLInputElement;

    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const hidden = (id: string) =>
  [...form(id).querySelectorAll('input[type="hidden"]')].map((input) => (input as HTMLInputElement).name);

describe('<Form formName> and the errors a page was sent back with', () => {
  it('skips the errors another named form was sent back with, and keeps them in the form they belong to and in an unnamed one', async () => {
    await mount(page('Several', SENT_BACK));
    expect(form('contact').querySelector('[data-testid="err"]')!.textContent).toBe('');
    expect(form('contact').querySelector('[aria-invalid]')).toBeNull();
    expect(shows('newsletter')).toBe(true);
    expect(shows('plain')).toBe(true);
  });

  it('shows the errors in every form when the page names none (`_form` null) — and in forms without a name', async () => {
    await mount(page('Several', { errors: { email: ['Taken.'] }, _form: null }));
    expect(['contact', 'newsletter', 'plain'].map(shows)).toEqual([true, true, true]);
    await act(async () => root.unmount());
    await mount(page('Unnamed', SENT_BACK));
    expect(['contact', 'newsletter'].map(shows)).toEqual([true, true]);
    expect(container.querySelector('[name="_form"]')).toBeNull();
  });

  it('shows the errors in every form when the page names an invalid form', async () => {
    await mount(page('Several', { errors: { email: ['Taken.'] }, _form: 42 }));
    expect(['contact', 'newsletter', 'plain'].map(shows)).toEqual([true, true, true]);
  });

  it('renders the hidden fields of a PUT form in the order `_method`, `_token`, `_form`, and none for a GET form', async () => {
    await mount(page('Fields'));
    expect(hidden('put')).toEqual(['_method', '_token', '_form']);
    expect((form('put').querySelector('[name="_form"]') as HTMLInputElement).value).toBe('profile');
    expect(form('get').querySelector('[name="_form"]')).toBeNull();
  });

  it('sends `_form` in the body of a JavaScript submit, and no `_token`', async () => {
    await mount(page('Fields', { errors: { email: ['Taken.'] }, _form: 'newsletter' }));
    expect(shows('other')).toBe(true);
    await act(async () => (container.querySelector('[data-testid="js-save"]') as HTMLButtonElement).click());
    await until(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ email: '', _form: 'contact' });
    expect(bodies[0]).not.toHaveProperty('_token');
  });

  it('shows the errors of a refused JavaScript submit in the form that sent it, and the other form keeps its state', async () => {
    answer = page('Fields', { errors: { email: ['Taken.'] }, _form: 'contact' });
    await mount(page('Fields'));
    expect(form('js').querySelector('[aria-invalid]')).toBeNull();
    await act(async () => (container.querySelector('[data-testid="js-save"]') as HTMLButtonElement).click());
    await until(() => expect(shows('js')).toBe(true));
    expect(form('other').querySelector('[data-testid="err"]')!.textContent).toBe('');
    expect(form('other').querySelector('[aria-invalid]')).toBeNull();
  });

  it('sends no `_form` in the query of a named GET form', async () => {
    await mount(page('Fields'));
    await act(async () => (container.querySelector('[data-testid="get-save"]') as HTMLButtonElement).click());
    await until(() => expect(urls).toHaveLength(1));
    expect(urls[0]).toContain('q=x');
    expect(urls[0]).not.toContain('_form');
  });

  it('never remembers `_form`: a remembered entry cannot overwrite the name a form renders now', async () => {
    await mount(page('Fields'));
    const put = form('put');
    const hiddenName = put.querySelector('[name="_form"]') as HTMLInputElement;
    const entries = formEntries(put);

    expect(entries.map(([name]) => name)).toEqual(['name']);
    // The form was remembered as "profile", and now renders as another.
    hiddenName.value = 'settings';
    restoreFormEntries(
      put,
      entries,
      entries.map(([name]) => name),
    );
    expect(hiddenName.value).toBe('settings');
  });

  it('leaves the `_back` field an app sets out of the entries, so it is never dirty, remembered or restored', () => {
    const plain = document.createElement('form');

    plain.innerHTML =
      '<input name="_back" value="/notes/7"><input name="_form" value="a"><input name="_token" value="t"><input name="title" value="x">';
    const back = plain.querySelector('[name="_back"]') as HTMLInputElement;

    expect(formEntries(plain)).toEqual([['title', 'x']]);
    expect(defaultFormEntries(plain)).toEqual([['title', 'x']]);
    const remembered = formEntries(plain);

    back.value = '/notes/8';
    restoreFormEntries(
      plain,
      remembered,
      remembered.map(([name]) => name),
    );
    expect(back.value).toBe('/notes/8');
  });

  describe.each([
    ['a named form without a CSRF token', null, 'named'],
    ['an unnamed form with a CSRF token', 'tok', 'unnamed'],
    ['a named form with a CSRF token', 'tok', 'named'],
  ] as const)('%s', (_label, csrf, id) => {
    it('is dirty only while a field differs: typing a value and taking it back clears data-dirty', async () => {
      await mount(page('Dirty', {}, csrf));
      expect(form(id).querySelector('[name="_token"]') === null).toBe(csrf === null);
      expect(form(id).hasAttribute('data-dirty')).toBe(false);
      await typeInto(id, 'a@b.test');
      expect(form(id).hasAttribute('data-dirty')).toBe(true);
      await typeInto(id, '');
      expect(form(id).hasAttribute('data-dirty')).toBe(false);
    });
  });

  it('remembers nothing until something is typed, and never the `_form` entry', async () => {
    await mount(page('Remembered'));
    const kept = () => navigator!.use(remember).of(owner!.entry!);

    expect(kept().keys()).toEqual([]);
    await typeInto('kept', 'a@b.test');
    expect(kept().keys()).toHaveLength(1);
    const entries = (kept().get(kept().keys()[0]!) as { entries: [string, string][] }).entries;

    expect(entries).toEqual([['email', 'a@b.test']]);
    await typeInto('kept', '');
    expect(kept().keys()).toEqual([]);
  });

  it('throws a TypeError for a name that is empty, too long, or changed by a form encoding', () => {
    for (const name of ['', 'x'.repeat(129), 'a\nb', 'a\rb', 'x\ud800y', 'a\u0000b']) {
      const Named = () => (
        <Form route="contact.send" formName={name}>
          {() => null}
        </Form>
      );

      expect(() => renderToString(tree(page('Several'), Named))).toThrow(
        new TypeError('<Form formName> takes a name of 1 to 128 UTF-16 units, without NUL, line breaks or unpaired surrogates.'),
      );
    }
  });

  it('renders on the server the error text in the newsletter and the unnamed form, and not in the contact form', () => {
    const html = renderToString(tree(page('Several', SENT_BACK), Several));
    const [, contact = '', newsletter = '', plain = ''] = html.split(/<form /);

    expect(html.match(/Taken\./g)).toHaveLength(2);
    expect(contact).toContain('name="email"');
    expect(contact).not.toContain('Taken.');
    expect(newsletter).toContain('Taken.');
    expect(plain).toContain('Taken.');
  });
});
