// @vitest-environment happy-dom
// @vitest-environment-options { "url": "https://app.test/avatar" }
import type { RouteManifest, Upload } from '@marmeon/http/page';
import { PAGE_HEADER, UPLOAD_HEADER, type PageObject, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarmeonApp } from './app.tsx';
import { FileInput } from './file-input.tsx';
import { resolveModulePages, type PageComponent } from './pages.ts';
import { until } from './test-helpers/settle.ts';
import { useAction } from './use-action.ts';
import { useForm } from './use-form.ts';
import { loadHistoryFallback } from '@marmeon/http/client/adapter';

// happy-dom has no Navigation API: the History fallback — as createMarmeonApp loads it in such a browser.
const HISTORY = [await loadHistoryFallback()];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** `<FileInput>`: a file chosen is uploaded at once, the field holds the upload, the form sends its token. */

function Avatar() {
  // A route form (the route manifest below; untyped here — the web app's type tests check the typed one).
  const form = useForm('avatar', { avatar: null, name: 'Ada' });
  const avatar = form.data.avatar as Upload | null;
  const action = useAction('avatar');

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void form.submit();
      }}
    >
      <FileInput data-testid="file" field={form.field('avatar')} accept="image/png" onChange={(file) => chosen.push(file.name)} />
      <span data-testid="status">{avatar ? `${avatar.status} ${avatar.progress}` : 'empty'}</span>
      <span data-testid="preview">{avatar?.preview ?? ''}</span>
      <button type="button" data-testid="cancel" onClick={() => avatar?.cancel()}>
        Cancel
      </button>
      <button data-testid="save">Save</button>
      <button
        type="button"
        data-testid="act"
        onClick={() => void action.submit({ data: { avatar: form.data.avatar, name: 'Ada' } })}
      >
        Act
      </button>
    </form>
  );
}

/** A list field: `r.array(upload(…))` on the server, `[]` here — one upload per file. */
function Photos() {
  const form = useForm('photos', { photos: [] as Upload[] });
  const photos = form.data.photos as Upload[]; // untyped here, as in Avatar

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void form.submit();
      }}
    >
      <FileInput
        data-testid="file"
        field={form.field('photos')}
        multiple
        accept="image/png"
        onChange={(file) => chosen.push(file.name)}
      />
      <ul data-testid="list">
        {photos.map((photo, index) => (
          <li key={index}>
            {photo.name} {photo.status}
            <button type="button" data-testid={`cancel-${photo.name}`} onClick={() => photo.cancel()}>
              Cancel
            </button>
          </li>
        ))}
      </ul>
      <button type="button" data-testid="reset" onClick={() => form.reset()}>
        Reset
      </button>
      <button data-testid="save">Save</button>
    </form>
  );
}

/** `multiple` on a field that holds one file: a mistake the page shows at once. */
function WrongMultiple() {
  const form = useForm('avatar', { avatar: null });

  return <FileInput field={form.field('avatar')} multiple />;
}

const pages: Record<string, PageComponent> = { Avatar, Photos, WrongMultiple };
const resolve = resolveModulePages(
  Object.fromEntries(
    Object.entries(pages).map(([name, page]) => [`/modules/app/views/${name}.tsx`, async () => ({ default: page })]),
  ),
);
const routes: RouteManifest = { avatar: { method: 'put', path: '/avatar' }, photos: { method: 'post', path: '/photos' } };
let component = 'app/Avatar';
const page = (): PageObject => ({ component, props: {}, url: '/avatar', version: null });
const TOKEN = `tu_00000000-0000-4000-8000-000000000000.${'b'.repeat(43)}`;
/** The token of the n-th file of a list (from 1). */
const listToken = (n: number) => `tu_00000000-0000-4000-8000-${String(n).padStart(12, '0')}.${'b'.repeat(43)}`;

let root: Root;
/** The files `onChange` was called with, by name. */
let chosen: string[];
/** What the page set the input's `value` to. */
let valueSets: string[];
let container: HTMLElement;
let submitted: unknown[];
let xhrs: { url: string; aborted: boolean; finish(): void }[];

beforeEach(() => {
  history.replaceState(null, '', '/avatar');
  container = document.createElement('div');
  document.body.replaceChildren(container);
  component = 'app/Avatar';
  chosen = [];
  valueSets = [];
  submitted = [];
  xhrs = [];
  let targets = 0;

  vi.spyOn(window, 'fetch').mockImplementation(async (_input, init = {}) => {
    const headers = new Headers(init.headers as Record<string, string>);

    if (headers.get(UPLOAD_HEADER) === 'avatar')
      return Response.json({ token: TOKEN, upload: { method: 'PUT', url: '/_marmeon/uploads/1?signature=x' } });
    if (headers.get(UPLOAD_HEADER) === 'photos') {
      targets++;

      return Response.json({ token: listToken(targets), upload: { method: 'PUT', url: `/_marmeon/uploads/${targets}?s=x` } });
    }

    submitted.push(JSON.parse(String(init.body)));

    return new Response(JSON.stringify(page()), {
      headers: { 'content-type': 'application/json', [PAGE_HEADER]: PROTOCOL_VERSION },
    });
  });
  // The bytes go over XHR (progress): one that answers when the test says so.
  class FakeXhr extends EventTarget {
    readonly upload = new EventTarget();
    status = 0;
    statusText = '';
    responseText = '';
    responseURL = '';
    #index = -1;

    open(_method: string, url: string) {
      const xhr = this;

      this.#index = xhrs.length;
      xhrs.push({
        url,
        aborted: false,
        finish() {
          Object.assign(xhr, { status: 200, responseText: '{"size":4}' });
          xhr.dispatchEvent(new Event('load'));
        },
      });
    }

    setRequestHeader() {}
    getAllResponseHeaders() {
      return '';
    }

    send() {
      this.upload.dispatchEvent(Object.assign(new Event('progress'), { lengthComputable: true, loaded: 2, total: 4 }));
    }

    abort() {
      xhrs[this.#index]!.aborted = true;
      this.dispatchEvent(new Event('abort'));
    }
  }
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount() {
  const initial = page();
  const Component = await resolve(initial.component);

  root = createRoot(container);
  await act(async () =>
    root.render(
      <MarmeonApp features={HISTORY} initialPage={initial} initialComponent={Component} resolve={resolve} routes={routes} />,
    ),
  );
}

const $ = (testId: string) => container.querySelector(`[data-testid="${testId}"]`)! as HTMLInputElement;
const wait = (ms = 20) => act(async () => void (await new Promise((resolve) => setTimeout(resolve, ms))));
const choose = (...files: File[]) =>
  act(async () => {
    Object.defineProperty($('file'), 'files', { value: files, configurable: true });
    // A real input shows the chosen files' names as its value; what the page sets it to is recorded.
    Object.defineProperty($('file'), 'value', {
      get: () => files[0]?.name ?? '',
      set: (value: string) => {
        valueSets.push(value);
      },
      configurable: true,
    });
    $('file').dispatchEvent(new Event('change', { bubbles: true }));
  });
const png = (name: string) => new File(['png!'], name, { type: 'image/png' });
const items = () => [...container.querySelectorAll('li')].map((item) => item.textContent!.replace('Cancel', '').trim());

describe('<FileInput> — an upload field', () => {
  it('uploads the chosen file at once (progress, a preview); the form then sends the token — never the file', async () => {
    await mount();
    expect($('file').type).toBe('file');
    await choose(new File(['png!'], 'me.png', { type: 'image/png' }));
    await wait();
    expect($('status').textContent).toBe('uploading 0.5');
    expect($('preview').textContent).toMatch(/^blob:/);
    await act(async () => xhrs[0]!.finish());
    await wait();
    expect($('status').textContent).toBe('uploaded 1');
    await act(async () => $('save').click());
    await wait();
    expect(submitted).toEqual([{ avatar: TOKEN, name: 'Ada' }]);
  });

  it('cancel(): the upload stops, the field is empty again — and the form sends nothing for it', async () => {
    await mount();
    await choose(new File(['png!'], 'me.png', { type: 'image/png' }));
    await wait();
    await act(async () => $('cancel').click());
    expect(xhrs[0]!.aborted).toBe(true);
    expect($('status').textContent).toBe('empty');
    await act(async () => $('save').click());
    await wait();
    expect(submitted).toEqual([{ avatar: null, name: 'Ada' }]);
  });

  it('takes the first file only and calls onChange once, should the browser hand over several', async () => {
    await mount();
    await choose(png('a.png'), png('b.png'));
    await until(() => expect(xhrs).toHaveLength(1));
    await wait();
    expect(xhrs).toHaveLength(1);
    expect(chosen).toEqual(['a.png']);
    // The input keeps showing its file: a single field forgets it only once it is empty again.
    expect(valueSets).toEqual([]);
  });

  it('a second file replaces the first — which is aborted', async () => {
    await mount();
    await choose(new File(['one'], 'one.png', { type: 'image/png' }));
    await wait();
    await choose(new File(['two'], 'two.png', { type: 'image/png' }));
    await wait();
    expect(xhrs.map((xhr) => xhr.aborted)).toEqual([true, false]);
    await act(async () => xhrs[1]!.finish());
    await wait();
    expect($('status').textContent).toBe('uploaded 1');
  });

  it('an upload still on its way when the input goes is cancelled', async () => {
    await mount();
    await choose(new File(['png!'], 'me.png', { type: 'image/png' }));
    await wait();
    await act(async () => root.render(<p>gone</p>));
    expect(xhrs[0]!.aborted).toBe(true);
  });

  it('an action of the same route sends the token of the field the form holds', async () => {
    await mount();
    await choose(new File(['png!'], 'me.png', { type: 'image/png' }));
    await until(() => expect(xhrs).toHaveLength(1)); // the upload code loads lazily
    await act(async () => xhrs[0]!.finish());
    await until(() => expect($('status').textContent).toBe('uploaded 1'));
    await act(async () => $('act').click());
    await until(() => expect(submitted).toEqual([{ avatar: TOKEN, name: 'Ada' }]));
  });
});

describe('<FileInput multiple> — a list field', () => {
  beforeEach(() => {
    component = 'app/Photos';
  });

  it('uploads each chosen file on its own; the form sends their tokens as a list, in order', async () => {
    await mount();
    expect($('file').multiple).toBe(true);
    await choose(png('a.png'), png('b.png'));
    await until(() => expect(xhrs).toHaveLength(2));
    expect(items()).toEqual(['a.png uploading', 'b.png uploading']);
    expect(chosen).toEqual(['a.png', 'b.png']);
    // The second arrives first: each change lands on its own item, the order stays.
    await act(async () => xhrs[1]!.finish());
    await until(() => expect(items()).toEqual(['a.png uploading', 'b.png uploaded']));
    await act(async () => xhrs[0]!.finish());
    await until(() => expect(items()).toEqual(['a.png uploaded', 'b.png uploaded']));
    await act(async () => $('save').click());
    await until(() => expect(submitted).toEqual([{ photos: [listToken(1), listToken(2)] }]));
  });

  it('a file chosen later is added, not swapped in — the input forgets its files, so the same one can be added again', async () => {
    await mount();
    await choose(png('a.png'));
    await until(() => expect(xhrs).toHaveLength(1));
    expect(valueSets).toEqual(['']);
    await choose(png('a.png'));
    await until(() => expect(xhrs).toHaveLength(2));
    expect(xhrs.map((xhr) => xhr.aborted)).toEqual([false, false]);
    expect(items()).toEqual(['a.png uploading', 'a.png uploading']);
  });

  it('cancel() aborts that upload and takes it out of the list; the others go on', async () => {
    await mount();
    await choose(png('a.png'), png('b.png'), png('c.png'));
    await until(() => expect(xhrs).toHaveLength(3));
    await act(async () => $('cancel-b.png').click());
    expect(xhrs.map((xhr) => xhr.aborted)).toEqual([false, true, false]);
    expect(items()).toEqual(['a.png uploading', 'c.png uploading']);
    await act(async () => xhrs[2]!.finish());
    await act(async () => xhrs[0]!.finish());
    await until(() => expect(items()).toEqual(['a.png uploaded', 'c.png uploaded']));
    await act(async () => $('save').click());
    await until(() => expect(submitted).toEqual([{ photos: [listToken(1), listToken(3)] }]));
  });

  it('an upload a reset took out of the list stops at its next change, and does not come back', async () => {
    const revoked = vi.spyOn(URL, 'revokeObjectURL');

    await mount();
    await choose(png('a.png'));
    await until(() => expect(xhrs).toHaveLength(1));
    await act(async () => $('reset').click());
    expect(items()).toEqual([]);
    expect(revoked).not.toHaveBeenCalled();
    await act(async () => xhrs[0]!.finish());
    await wait();
    expect(items()).toEqual([]);
    // Cancelled: its preview is revoked and its token forgotten (the slot no longer holds it).
    expect(revoked).toHaveBeenCalledWith(expect.stringMatching(/^blob:/));
    await act(async () => $('save').click());
    await until(() => expect(submitted).toEqual([{ photos: [] }]));
  });

  it('every upload still on its way when the input goes is cancelled', async () => {
    await mount();
    await choose(png('a.png'), png('b.png'));
    await until(() => expect(xhrs).toHaveLength(2));
    await act(async () => xhrs[0]!.finish());
    await until(() => expect(items()).toEqual(['a.png uploaded', 'b.png uploading']));
    await act(async () => root.render(<p>gone</p>));
    expect(xhrs.map((xhr) => xhr.aborted)).toEqual([false, true]);
  });

  it('multiple on a field that holds one file throws, naming the field', async () => {
    component = 'app/WrongMultiple';
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await mount();
    expect($('file')).toBeNull(); // the page did not render
    expect(logged.mock.calls.flat().map(String).join('\n')).toContain('<FileInput multiple> needs a list field: give "avatar"');
  });
});
