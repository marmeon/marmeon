import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FlashMessage } from '../page.ts';
import {
  ACTION_HEADER,
  ACTION_REDIRECT_HEADER,
  FLASH_HEADER,
  FLASH_WAITING_HEADER,
  LAYER_CLOSE_HEADER,
  LOCATION_HEADER,
  MAX_LAYER_DEPTH,
  PAGE_HEADER,
  REGION_HEADER,
  RELOAD_HEADER,
  type PageObject,
  PROTOCOL_VERSION,
} from '../protocol.ts';
import type { ConfirmRequest } from './confirm.ts';
import type { Visit } from './events.ts';
import { dirtyPaths, isDirtyPath } from './forms.ts';
import { isCurrentLink } from './links.ts';
import { boot, FakeWindow, historyFeatures, ORIGIN, page, pageResponse, PATHS, settle, withActions } from './test-window.ts';
import { Navigator } from './navigation.ts';
import { actionHost } from './action-host.ts';
import { defineFeature } from './feature.ts';
import { prefetch } from './features/prefetch.ts';
import { guard } from './features/guard.ts';
import { hooks } from './features/hooks.ts';

/** Flash, state attributes, the navigation guard and confirm in the client core. */

const toast = (id: string, message = 'Saved.'): FlashMessage =>
  ({ id, key: 'toast', data: { kind: 'success', message } }) as unknown as FlashMessage;
const withFlash = (body: PageObject, ...flash: FlashMessage[]): PageObject => ({ ...body, flash });

/** A tab whose navigator records every flash message it fires. */
function tab(initial: PageObject, url = `${ORIGIN}${initial.url}`, options: Parameters<typeof boot>[2] = {}) {
  const win = new FakeWindow(url);
  const fired: string[] = [];
  const booted = boot(win, initial, options);

  booted.navigator.on('flash', (message) => fired.push(`${message.id} ${(message.data as { message: string }).message}`));

  return { win, fired, ...booted };
}

describe('flash messages in the core', () => {
  it('fires the first page’s messages once the app listens — never keeps them with the page', async () => {
    const { fired, navigator } = tab(withFlash(page('/users/1'), toast('a')));

    expect(fired).toEqual(['a Saved.']);
    expect(navigator.page.flash).toBeUndefined();
  });

  it('fires a visit’s messages after its page is on screen — and Back/Forward from memory fires nothing again', async () => {
    const { win, fired, navigator, visible } = tab(page('/users/1/edit'));

    win.handler = () => pageResponse(withFlash(page('/users/1'), toast('saved')));
    await navigator.visit('/users/1/edit', { method: 'put', data: {} });
    expect(fired).toEqual(['saved Saved.']);
    expect(visible().flash).toBeUndefined();
    win.handler = () => pageResponse(page('/people'));
    await navigator.visit('/people');
    win.back();
    await settle();
    win.forward();
    await settle();
    expect(fired).toEqual(['saved Saved.']);
  });

  it('the same message delivered twice (a race of two requests) fires once — by its id', async () => {
    const { win, fired, navigator } = tab(page('/users/1'));

    win.handler = () => pageResponse(withFlash(page('/users/1'), toast('same')));
    await navigator.reload({ only: ['activity'] });
    await navigator.reload({ only: ['activity'] });
    expect(fired).toEqual(['same Saved.']);
  });

  it('two saves with the same message fire twice (two ids) — no "only when it changed"', async () => {
    const { win, fired, navigator } = tab(page('/users/1'));
    let id = 0;

    win.handler = () => pageResponse(withFlash(page('/users/1'), toast(`save-${++id}`)));
    await navigator.visit('/users/1', { method: 'put', data: {} });
    await navigator.visit('/users/1', { method: 'put', data: {} });
    expect(fired).toEqual(['save-1 Saved.', 'save-2 Saved.']);
  });

  it('fires what a partial reload, an action and a layer’s close deliver — wherever on screen it lands', async () => {
    const { win, fired, navigator } = tab(page('/users/1'));

    win.handler = (url, init) => {
      const headers = init.headers as Record<string, string>;

      if (headers[ACTION_HEADER])
        return new Response(null, {
          status: 204,
          headers: {
            [ACTION_REDIRECT_HEADER]: '/users/1',
            [FLASH_HEADER]: encodeURIComponent(JSON.stringify([toast('action', 'Link removed.')])),
          },
        });
      if (headers[REGION_HEADER] === 'layer' && init.method === 'PUT') {
        return new Response(JSON.stringify({ close: { layers: 1 }, flash: [toast('close', 'Profile saved.')] }), {
          headers: { 'content-type': 'application/json', [LAYER_CLOSE_HEADER]: 'true' },
        });
      }

      if (headers[REGION_HEADER] === 'layer')
        return pageResponse({ ...page('/users/1/edit', {}, 'user-profile/Edit'), layer: { key: 'edit', base: '/users/1' } });

      return pageResponse(withFlash(page('/users/1'), toast(`reload-${url.length}`, 'Reloaded.')));
    };

    const outcome = await withActions(navigator).action('/users/1/links/2', { method: 'delete' });

    expect(outcome).toMatchObject({ kind: 'redirect', flash: [{ id: 'action' }] });
    await navigator.visit('/users/1/edit', { layer: true });
    await navigator.layers[0]!.visit('/users/1', { method: 'put', data: {} });
    expect(fired).toEqual(['action Link removed.', 'close Profile saved.']);
  });

  it('a prefetch that says messages wait is not shown — the click asks, and its answer brings them (the toast is not lost)', async () => {
    const { win, fired, navigator, visible } = tab(page('/users/1'));
    let asked = 0;

    win.handler = (_url, init) => {
      const prefetch = (init.headers as Record<string, string>).purpose === 'prefetch';

      if (prefetch)
        return new Response(JSON.stringify(page('/people', { people: 'prefetched' })), {
          headers: { [PAGE_HEADER]: PROTOCOL_VERSION, 'content-type': 'application/json', [FLASH_WAITING_HEADER]: 'true' },
        });
      asked++;

      return pageResponse(withFlash(page('/people', { people: 'fresh' }), toast('waiting', 'From the other tab.')));
    };

    await navigator.use(prefetch).prefetch('/people');
    await navigator.visit('/people');
    expect(asked).toBe(1);
    expect(visible().props).toEqual({ people: 'fresh' });
    expect(fired).toEqual(['waiting From the other tab.']);
  });

  it('a listener added later gets what nobody heard yet — once; one key at a time', async () => {
    const win = new FakeWindow(`${ORIGIN}/users/1`);
    const { navigator } = boot(
      win,
      withFlash(page('/users/1'), toast('early'), { id: 'n', key: 'notice', data: 'x' } as unknown as FlashMessage),
    );
    const toasts: string[] = [];
    const notices: string[] = [];

    navigator.onFlash('toast', (message) => toasts.push(message.id));
    navigator.onFlash('toast', (message) => toasts.push(`second ${message.id}`));
    navigator.onFlash('notice' as never, (message) => notices.push(message.id));
    expect(toasts).toEqual(['early']);
    expect(notices).toEqual(['n']);
  });

  describe('an action that visits its redirect', () => {
    const MESSAGE = 'Link removed.';
    const answer = (to: string) =>
      new Response(null, {
        status: 204,
        headers: {
          [ACTION_REDIRECT_HEADER]: to,
          [FLASH_HEADER]: encodeURIComponent(JSON.stringify([toast('action', MESSAGE)])),
        },
      });
    const isAction = (init: RequestInit) => Boolean((init.headers as Record<string, string>)[ACTION_HEADER]);
    const gate = <T>() => {
      let open!: (value: T) => void;
      const promise = new Promise<T>((resolve) => (open = resolve));

      return { promise, open };
    };
    const visits = { onRedirect: 'visit', method: 'delete' } as const;

    it('fires once the page it visits is on screen: a layout the visit mounts anew hears it, once', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1/edit`);
      const heard: string[] = [];
      let mount = 0;
      let unsubscribe = (): void => undefined;
      const listen = () => {
        const n = mount;

        unsubscribe = navigator.onFlash('toast', (message) => {
          heard.push(`mount ${n} ${message.id}`);
          win.log.push(`flash ${message.id}`);
        });
      };
      const navigator: Navigator = new Navigator({
        initialPage: page('/users/1/edit'),
        window: win,
        features: historyFeatures(win),
        render: async (next) => {
          win.log.push(`render ${next.url}`);
          unsubscribe();
          mount++;
          listen();
        },
      });

      navigator.start();
      listen();
      win.handler = (url, init) => (isAction(init) ? answer('/users/1') : pageResponse(page(new URL(url).pathname)));
      await withActions(navigator).action('/users/1/links/2', visits);
      await settle();
      expect(heard).toEqual(['mount 1 action']);
      expect(win.log.filter((entry) => entry === 'render /users/1' || entry === 'flash action')).toEqual([
        'render /users/1',
        'flash action',
      ]);
    });

    it('the guard refuses the visit: it fires at once on the page that stays — once', async () => {
      const { win, fired, navigator } = tab(page('/users/1/edit'), undefined, { confirm: () => false });

      navigator.use(guard).add({ message: 'Unsaved.', active: () => true });
      win.handler = () => answer('/users/1');
      await withActions(navigator).action('/users/1/links/2', visits);
      expect(win.requests).toHaveLength(1);
      expect(fired).toEqual([`action ${MESSAGE}`]);
      win.handler = () => pageResponse(page('/people'));
      await navigator.visit('/people', { ignoreGuards: true });
      expect(fired).toEqual([`action ${MESSAGE}`]);
    });

    it('a redirect that is no page (javascript:) visits nothing — the message fires at once, once', async () => {
      const { win, fired, navigator } = tab(page('/users/1/edit'));

      win.handler = () => answer('javascript:alert(1)');
      await withActions(navigator).action('/users/1/links/2', visits);
      expect(win.requests).toHaveLength(1);
      expect(win.loads).toEqual([]);
      expect(navigator.page.url).toBe('/users/1/edit');
      expect(fired).toEqual([`action ${MESSAGE}`]);
    });

    it('a newer visit overtakes it: the message fires with the newer page, not when the first is cancelled', async () => {
      const { win, fired, navigator } = tab(page('/users/1/edit'));
      const first = gate<Response>();
      const second = gate<Response>();
      const arrived = gate<void>();

      win.handler = (url, init) => {
        if (isAction(init)) return answer('/users/1');
        if (new URL(url).pathname === '/users/1') arrived.open();

        // As a real fetch does: an aborted request rejects at once.
        const held = new URL(url).pathname === '/users/1' ? first.promise : second.promise;

        return Promise.race([
          held,
          new Promise<never>((_resolve, reject) =>
            init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))),
          ),
        ]);
      };

      const running = withActions(navigator).action('/users/1/links/2', visits);

      await arrived.promise;
      const newer = navigator.visit('/people');

      await running;
      expect(fired).toEqual([]);
      second.open(pageResponse(page('/people')));
      await newer;
      expect(fired).toEqual([`action ${MESSAGE}`]);
      expect(navigator.page.url).toBe('/people');
      expect(win.log.indexOf('render /people')).toBeGreaterThanOrEqual(0);
      await settle();
      expect(win.log).not.toContain('render /users/1');
      expect(fired).toEqual([`action ${MESSAGE}`]);
    });

    it('the visit fails (offline): the message fires once on the page that stays', async () => {
      const { win, fired, navigator } = tab(page('/users/1/edit'));

      win.handler = (_url, init) => {
        if (isAction(init)) return answer('/users/1');
        throw new TypeError('offline');
      };

      await withActions(navigator).action('/users/1/links/2', visits);
      expect(win.requests).toHaveLength(2);
      expect(fired).toEqual([`action ${MESSAGE}`]);
      expect(navigator.page.url).toBe('/users/1/edit');
    });

    it('the document is left on the way (a 409 with a location): nothing fires — not now, not for a later listener', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1/edit`);
      const { navigator } = boot(win, page('/users/1/edit'));

      win.handler = (_url, init) =>
        isAction(init) ? answer('/users/1') : new Response(null, { status: 409, headers: { [LOCATION_HEADER]: '/login' } });
      await withActions(navigator).action('/users/1/links/2', visits);
      expect(win.loads.some((load) => load.endsWith('/login'))).toBe(true);
      // A listener that comes only now would get whatever waits for it.
      const later: string[] = [];

      navigator.on('flash', (message) => later.push(message.id));
      expect(later).toEqual([]);
    });

    it('a message that arrives after the document is left is never held — a later flush fires nothing', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1/edit`);
      const { navigator } = boot(win, page('/users/1/edit'));
      const core = navigator.use(defineFeature('test-core', (host) => host));
      const host = actionHost(core);
      const later: string[] = [];

      win.handler = () => new Response(null, { status: 409, headers: { [LOCATION_HEADER]: '/login' } });
      await navigator.visit('/people');
      expect(host.left).toBe(true);
      host.flash([toast('late', MESSAGE)]);
      expect(core.held).toEqual([]);
      core.flushFlashWhenIdle();
      navigator.on('flash', (message) => later.push(message.id));
      expect(later).toEqual([]);
    });

    it('a message that arrives while a page is drawing (Back, nothing in flight) waits until the render is done', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1/edit`);
      const held = gate<void>();
      let hold = false;
      const fired: string[] = [];
      const navigator: Navigator = new Navigator({
        initialPage: page('/users/1/edit'),
        window: win,
        features: historyFeatures(win),
        render: async (next) => {
          if (hold) await held.promise;
          win.log.push(`render ${next.url}`);
        },
      });

      navigator.start();
      navigator.on('flash', (message) => {
        fired.push(message.id);
        win.log.push(`flash ${message.id}`);
      });
      win.handler = (url, init) =>
        isAction(init)
          ? new Response(null, {
              status: 204,
              headers: { [FLASH_HEADER]: encodeURIComponent(JSON.stringify([toast('action', MESSAGE)])) },
            })
          : pageResponse(page(new URL(url).pathname));
      await navigator.visit('/people');
      hold = true;
      win.back();
      await settle();
      await withActions(navigator).action('/users/1/links/2', { method: 'delete' });
      expect(fired).toEqual([]);
      held.open();
      await settle();
      expect(fired).toEqual(['action']);
      expect(win.log.indexOf('render /users/1/edit')).toBeLessThan(win.log.indexOf('flash action'));
    });

    it('a message that arrives after a page’s render flushed, before its draw ends (Back from memory), fires then — not with the next navigation', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1/edit`);
      const { navigator } = boot(win, page('/users/1/edit'));
      const host = actionHost(navigator.use(defineFeature('test-core', (core) => core)));
      const fired: string[] = [];

      navigator.on('flash', (message) => fired.push(message.id));
      win.handler = (url) => pageResponse(page(new URL(url).pathname));
      await navigator.visit('/people');
      // The scroll restore of a traversal runs after the render's flush, with the draw still open.
      win.scrollTo = () => host.flash([toast('late', MESSAGE)]);
      win.back();
      await settle();
      expect(navigator.page.url).toBe('/users/1/edit');
      expect(fired).toEqual(['late']);
    });

    it('a message waiting for a visit survives the render of a background reload — it fires with the visit’s page', async () => {
      const { win, fired, navigator } = tab(page('/a'));
      const held = gate<Response>();

      win.handler = (url, init) => {
        if (isAction(init))
          return new Response(null, {
            status: 204,
            headers: { [FLASH_HEADER]: encodeURIComponent(JSON.stringify([toast('action', MESSAGE)])) },
          });

        return new URL(url).pathname === '/b' ? held.promise : pageResponse(page('/a'));
      };

      const visiting = navigator.visit('/b');

      await withActions(navigator).action('/a/links/2', { method: 'delete' });
      await navigator.reload({ async: true, only: ['x'] });
      expect(navigator.page.url).toBe('/a');
      expect(fired).toEqual([]);
      held.open(pageResponse(page('/b')));
      await visiting;
      expect(fired).toEqual([`action ${MESSAGE}`]);
      expect(navigator.page.url).toBe('/b');
    });

    it('the page that lands and the action both bring a message: the page’s fires first, then the action’s', async () => {
      const { win, fired, navigator } = tab(page('/users/1/edit'));

      win.handler = (url, init) =>
        isAction(init) ? answer('/users/1') : pageResponse(withFlash(page(new URL(url).pathname), toast('page', 'Page.')));
      await withActions(navigator).action('/users/1/links/2', visits);
      expect(fired).toEqual(['page Page.', `action ${MESSAGE}`]);
    });

    it('an action without onRedirect that ends while a visit is under way: its message waits for that visit’s page', async () => {
      const { win, fired, navigator } = tab(page('/users/1/edit'));
      const held = gate<Response>();

      win.handler = (_url, init) =>
        isAction(init)
          ? new Response(null, {
              status: 204,
              headers: { [FLASH_HEADER]: encodeURIComponent(JSON.stringify([toast('action', MESSAGE)])) },
            })
          : held.promise;
      const visiting = navigator.visit('/people');

      await withActions(navigator).action('/users/1/links/2', { method: 'delete' });
      expect(fired).toEqual([]);
      held.open(pageResponse(page('/people')));
      await visiting;
      expect(fired).toEqual([`action ${MESSAGE}`]);
      expect(win.log).toContain('render /people');
    });
  });
});

describe('state attributes in the core', () => {
  it('knows the visit under way — by URL, method and route name — and lists nothing in the background', async () => {
    const { win, navigator } = tab(page('/users/1'));
    let open!: (response: Response) => void;

    win.handler = () => new Promise((resolve) => (open = resolve));
    const seen: (string | undefined)[] = [];

    navigator.subscribeVisiting(() => seen.push(navigator.visiting?.url));
    const visiting = navigator.visit('/people', { name: 'user-profile.people' });

    expect(navigator.visiting).toMatchObject({ url: '/people', method: 'get', name: 'user-profile.people' });
    expect(navigator.isPending('user-profile.people')).toBe(true);
    open(pageResponse(page('/people')));
    await visiting;
    expect(navigator.visiting).toBeUndefined();
    expect(seen).toEqual(['/people', undefined]);
    void navigator.reload({ async: true, only: ['x'] });
    expect(navigator.visiting).toBeUndefined();
  });

  it('an action of a route is pending too — what the actions feature has under way — and who follows `visiting` hears it', async () => {
    const { win, navigator } = tab(page('/users/1'));
    let open!: (response: Response) => void;

    win.handler = () => new Promise((resolve) => (open = resolve));
    expect(navigator.isPending('links.destroy')).toBe(false); // no feature has anything under way
    const { action } = withActions(navigator);
    let heard = 0;

    navigator.subscribeVisiting(() => heard++);
    const removing = action('/users/1/links/1', { method: 'delete', name: 'links.destroy' });

    expect(navigator.isPending('links.destroy')).toBe(true);
    expect(navigator.visiting).toBeUndefined(); // an action is no visit
    expect(heard).toBe(1);
    open(new Response(null, { status: 204 }));
    await removing;
    expect(navigator.isPending('links.destroy')).toBe(false);
    expect(heard).toBe(2);
  });

  it('a link is current for the same URL — or for the routes `activeMatch` names', () => {
    const people = { url: '/people?sort=-name&q=a', route: 'user-profile.people' };

    expect(isCurrentLink(people, '/people?q=a&sort=-name')).toBe(true);
    expect(isCurrentLink(people, '/people?q=a')).toBe(false); // another order
    expect(isCurrentLink(people, '/people')).toBe(false);
    expect(isCurrentLink(people, '/people', 'user-profile.people')).toBe(true);
    expect(isCurrentLink(people, '/users/me', 'user-profile.*')).toBe(true);
    expect(isCurrentLink(people, '/users/me', ['auth.*', 'dashboard.show'])).toBe(false);
    expect(isCurrentLink({ url: '/users/1' }, '/users/1#links')).toBe(true);
  });

  it('a link with `activeMatch` params is current when the name matches and every param equals the page’s, as text', () => {
    const entry = {
      url: '/collections/posts/entries/3',
      route: 'cms.entries.edit',
      routeParams: { collection: 'posts', entry: '3' },
    };
    const match = (activeMatch: unknown) => isCurrentLink(entry, '/elsewhere', activeMatch as never);

    expect(match({ name: 'cms.entries.*', params: { collection: 'posts' } })).toBe(true);
    expect(match({ name: 'cms.entries.*', params: { collection: 'pages' } })).toBe(false);
    expect(match({ name: 'cms.entries.*', params: { collection: 'posts', entry: 3 } })).toBe(true); // a number is its text
    expect(match({ name: 'cms.entries.*', params: { locale: 'de' } })).toBe(false); // the page has none
    expect(match({ name: 'cms.collections.*', params: { collection: 'posts' } })).toBe(false); // the name decides first
    expect(match({ name: 'cms.entries.*', params: {} })).toBe(true);
    expect(match({ name: 'cms.entries.*' })).toBe(true);
    expect(match({ name: 'cms.entries.*', params: { collection: undefined } })).toBe(true); // no constraint
    expect(match({ name: 'cms.entries.*', params: { collection: undefined, entry: '4' } })).toBe(false);
    // The URL decides first: a pattern that fails on its params does not take a link to the page's own URL away.
    expect(
      isCurrentLink({ url: '/users/2/edit', route: 'profile.edit', routeParams: { user: '2' } }, '/users/2/edit', {
        name: 'profile.*',
        params: { user: 1 },
      }),
    ).toBe(true);
    expect(match(['auth.*', { name: 'cms.entries.edit', params: { entry: '3' } }])).toBe(true);
    expect(match(['auth.*', { name: 'cms.entries.edit', params: { entry: '4' } }])).toBe(false);
    expect(
      isCurrentLink({ url: '/x', route: 'cms.entries.edit' }, '/elsewhere', { name: 'cms.*', params: { collection: 'posts' } }),
    ).toBe(false);
    expect(isCurrentLink({ url: '/x', route: 'cms.entries.edit' }, '/elsewhere', { name: 'cms.*', params: {} })).toBe(true);
  });

  it('a page that names no route is current by its URL only', () => {
    const unnamed = { url: '/admin/users' };

    for (const activeMatch of ['*', 'admin.*', { name: 'admin.users.index', params: {} }]) {
      expect(isCurrentLink(unnamed, '/admin/users/7', activeMatch)).toBe(false);
      expect(isCurrentLink(unnamed, '/admin/users', activeMatch)).toBe(true);
    }
  });

  it('`activeMatch` of a JS caller that is no pattern matches nothing — and never throws', () => {
    const entry = { url: '/a', route: 'cms.entries.edit', routeParams: {} as Record<string, string> };
    const match = (activeMatch: unknown) => isCurrentLink(entry, '/elsewhere', activeMatch as never);

    expect(match({ name: 7 })).toBe(false);
    expect(match({ params: { collection: 'posts' } })).toBe(false);
    expect(match([null, 7, undefined])).toBe(false);
    expect(match({ name: 'cms.*', params: { collection: {} } })).toBe(false);
    expect(match({ name: 'cms.*', params: null })).toBe(true);
    expect(match({ name: 'cms.*', params: 'x' })).toBe(false);

    // Only text or a number: a value that merely prints as the page's text is no match.
    const posts = (activeMatch: unknown) =>
      isCurrentLink({ ...entry, routeParams: { collection: 'posts' } }, '/elsewhere', activeMatch as never);

    expect(posts({ name: 'cms.*', params: { collection: 'posts' } })).toBe(true);
    expect(posts({ name: 'cms.*', params: { collection: ['posts'] } })).toBe(false);
    expect(posts({ name: 'cms.*', params: { collection: { toString: () => 'posts' } } })).toBe(false);
  });

  it('dirty paths: the leaves that differ, typed paths in and out', () => {
    const initial = { name: 'Ada', bio: '', links: [{ url: 'a' }], tags: ['x'] };
    const dirty = dirtyPaths(initial, { name: 'Ada', bio: 'Math.', links: [{ url: 'b' }], tags: ['x', 'y'] });

    expect(dirty).toEqual(['bio', 'links.0.url', 'tags', 'tags.1']);
    expect(isDirtyPath(dirty, 'links')).toBe(true);
    expect(isDirtyPath(dirty, 'name')).toBe(false);
    expect(isDirtyPath(dirtyPaths(initial, structuredClone(initial)))).toBe(false);
  });
});

describe.each(PATHS)('the guard on the %s path', (path) => {
  beforeEach(() => void (FakeWindow.path = path));
  afterEach(() => void (FakeWindow.path = 'navigation'));

  describe('the navigation guard', () => {
    const asking = (answers: boolean[]) => {
      const asked: ConfirmRequest[] = [];

      return { asked, confirm: (request: ConfirmRequest) => (asked.push(request), answers.shift() ?? false) };
    };

    it('blocks a visit while dirty — Stay sends nothing, Leave goes; after saving it lets the visit through', async () => {
      const { asked, confirm } = asking([false, true]);
      const { win, navigator, visible } = tab(page('/users/1/edit'), undefined, { confirm });

      win.handler = (url) => pageResponse(page(new URL(url).pathname));
      let dirty = true;

      navigator.use(guard).add({ message: 'Unsaved changes.', active: () => dirty });
      expect(await navigator.visit('/people')).toBeUndefined();
      expect(win.requests).toEqual([]);
      expect(asked).toEqual([{ kind: 'leave', message: 'Unsaved changes.' }]);
      await navigator.visit('/people');
      expect(visible().url).toBe('/people');
      win.handler = () => pageResponse(page('/users/1/edit'));
      await navigator.visit('/users/1/edit', { ignoreGuards: true });
      dirty = false; // saved
      await navigator.visit('/dashboard');
      expect(asked).toHaveLength(2);
    });

    it('a form’s own submit passes its guard — a partial reload, a poll, a reload of the page ask nothing', async () => {
      const { asked, confirm } = asking([]);
      const { win, navigator } = tab(page('/users/1/edit'), undefined, { confirm });

      win.handler = () => pageResponse(page('/users/1/edit'));
      const own = { message: 'Unsaved.' };

      navigator.use(guard).add(own);
      await navigator.visit('/users/1/edit', { method: 'put', data: {}, ignoreGuards: [own] });
      await navigator.reload({ only: ['profile'] });
      await navigator.reload();
      await navigator.visit('/users/1/edit', { async: true, only: ['x'] });
      expect(asked).toEqual([]);
      expect(win.requests).toHaveLength(4);
    });

    it('Back while dirty — the core goes forward again, asks, and Leave does the Back after all', async () => {
      const { asked, confirm } = asking([false, true]);
      const { win, navigator, visible } = tab(page('/users/1'), undefined, { confirm });

      win.handler = () => pageResponse(page('/users/1/edit', {}, 'user-profile/Edit'));
      await navigator.visit('/users/1/edit');
      const stop = navigator.use(guard).add({ message: 'Unsaved.' });

      win.back();
      await settle();
      await settle();
      // Stay: back where it was — in the history too.
      expect(asked, 'Back was not asked about').toHaveLength(1);
      expect(win.current.url).toBe(`${ORIGIN}/users/1/edit`);
      expect(visible().url).toBe('/users/1/edit');
      win.back();
      await settle();
      await settle();
      await settle();
      expect(asked).toHaveLength(2);
      expect(win.current.url).toBe(`${ORIGIN}/users/1`);
      expect(visible().url).toBe('/users/1');
      stop();
    });

    it('a guard in a layer asks when the layer closes (Escape, Back) — not when a link elsewhere on the page opens another layer over it', async () => {
      const { asked, confirm } = asking([false]);
      const { win, navigator } = tab(page('/users/1'), undefined, { confirm });

      win.handler = (url) =>
        pageResponse({
          ...page(new URL(url).pathname, {}, 'user-profile/Edit'),
          layer: { key: new URL(url).pathname, base: '/users/1' },
        });
      await navigator.visit('/users/1/edit', { layer: true });
      const layer = navigator.layers[0]!;

      navigator.use(guard).add({ message: 'Unsaved.', layer });
      await layer.close();
      expect(asked).toHaveLength(1);
      expect(navigator.layers).toHaveLength(1);
      // Stay — and it can still be closed afterwards (no stuck "closing").
      await navigator.layers[0]!.visit('/users/1/links/1/remove', { layer: true });
      expect(navigator.layers).toHaveLength(2);
      expect(asked).toHaveLength(1);
    });

    describe('an answer that takes more off the screen than the visit asked about', () => {
      const edit = () => page('/users/1/edit', { title: 'Draft' }, 'user-profile/Edit');
      const dialog = (url: string) => ({
        ...page(url, {}, 'user-profile/Edit'),
        layer: { key: url, base: '/users/1' },
      });

      it('a partial reload answered with another page — back() without a Referer lands on / — asks first: Stay keeps the page, Leave shows it', async () => {
        const { asked, confirm } = asking([false, true]);
        const { win, fired, navigator, visible } = tab(edit(), undefined, {
          confirm,
        });

        win.handler = () => pageResponse(withFlash(page('/', {}, 'Home'), toast('m1', 'Stored.')));
        navigator.use(guard).add({ message: 'Unsaved changes.' });
        const entries = win.entries.length;
        const index = win.index;
        const result = await navigator.visit('/media', {
          method: 'post',
          data: {},
          only: [],
          preserveState: true,
        });

        expect(result).toBeUndefined();
        expect(asked).toEqual([{ kind: 'leave', message: 'Unsaved changes.' }]);
        expect(visible().url).toBe('/users/1/edit');
        expect(visible().component).toBe('user-profile/Edit');
        expect(visible().props).toEqual({ title: 'Draft' });
        expect(win.current.url).toBe(`${ORIGIN}/users/1/edit`);
        expect(win.entries).toHaveLength(entries);
        expect(win.index).toBe(index);
        expect(fired).toEqual(['m1 Stored.']);

        await navigator.visit('/media', {
          method: 'post',
          data: {},
          only: [],
          preserveState: true,
        });
        expect(asked).toHaveLength(2);
        expect(visible().url).toBe('/');
        expect(visible().component).toBe('Home');
      });

      it('a form’s own guard passes, another still asks — only after the answer is in', async () => {
        const { asked, confirm } = asking([false]);
        const { win, navigator, visible } = tab(edit(), undefined, { confirm });

        win.handler = () => {
          expect(asked, 'asked before the answer').toEqual([]);

          return pageResponse(page('/', {}, 'Home'));
        };

        const own = { message: 'Own.' };

        navigator.use(guard).add(own);
        navigator.use(guard).add({ message: 'Other.' });
        await navigator.visit('/media', {
          method: 'post',
          data: {},
          only: [],
          preserveState: true,
          ignoreGuards: [own],
        });
        expect(win.requests).toHaveLength(1);
        expect(asked).toEqual([{ kind: 'leave', message: 'Other.' }]);
        expect(visible().url).toBe('/users/1/edit');
      });

      it('a visit that asked before it went does not ask again about the page it replaces', async () => {
        const { asked, confirm } = asking([true]);
        const { win, navigator, visible } = tab(edit(), undefined, { confirm });

        win.handler = () => pageResponse(page('/elsewhere', {}, 'Home'));
        navigator.use(guard).add({ message: 'Unsaved.' });
        await navigator.visit('/media');
        expect(asked).toHaveLength(1);
        expect(visible().url).toBe('/elsewhere');
      });

      it('a dialog that closed while its request was out gets no question — the page answer lands unasked', async () => {
        const { asked, confirm } = asking([]);
        const { win, navigator, visible } = tab(page('/users/1'), undefined, {
          confirm,
        });
        let release: (response: Response) => void = () => undefined;

        win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        await navigator.visit('/users/1/edit', { layer: true });
        navigator.use(guard).add({ message: 'Unsaved.' });
        win.handler = () => new Promise<Response>((resolve) => (release = resolve)) as unknown as Response;
        const sent = navigator.layers[0]!.visit('/users/1/links', {
          method: 'post',
          data: {},
        });

        await settle();
        await navigator.layers[0]!.close();
        release(pageResponse(page('/', {}, 'Home')));
        await sent;
        expect(asked).toEqual([]);
        expect(visible().url).toBe('/users/1');
      });

      it('the same page under another address — a normalising redirect — asks', async () => {
        const { asked, confirm } = asking([false]);
        const { win, navigator, visible } = tab(page('/users?page=2', {}, 'users/Index'), undefined, { confirm });

        win.handler = () => pageResponse(page('/users', {}, 'users/Index'));
        navigator.use(guard).add({ message: 'Unsaved.' });
        await navigator.visit('/people?page=9', {
          only: ['users'],
          preserveState: true,
        });
        expect(asked).toHaveLength(1);
        expect(visible().url).toBe('/users?page=2');
      });

      it('the same page at the same address under open dialogs asks unless it reloads in place', async () => {
        const { asked, confirm } = asking([false]);
        const { win, navigator } = tab(page('/users/1'), undefined, {
          confirm,
        });

        win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        await navigator.visit('/users/1/edit', { layer: true });
        navigator.use(guard).add({ message: 'Unsaved.', layer: navigator.layers[0]! });
        win.handler = () => pageResponse(page('/users/1'));
        await navigator.visit('/users/1', {
          method: 'post',
          data: {},
          preserveState: true,
        });
        expect(asked).toHaveLength(1);
        expect(navigator.layers).toHaveLength(1);
        await navigator.visit('/users/1', { only: ['x'] });
        expect(asked).toHaveLength(1);
        expect(navigator.layers).toHaveLength(1);
      });

      it('a layer’s partial reload answered in place with another address or another component asks about that layer', async () => {
        const { asked, confirm } = asking([false, false]);
        const { win, navigator } = tab(page('/users/1'), undefined, {
          confirm,
        });

        win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        await navigator.visit('/users/1/edit', { layer: true });
        const layer = navigator.layers[0]!;

        navigator.use(guard).add({ message: 'Layer.', layer });
        // The same layer at another address.
        win.handler = () =>
          pageResponse({
            ...dialog('/users/1/other'),
            layer: { key: '/users/1/edit', base: '/users/1' },
          });
        const sent = win.requests.length;

        await layer.visit('/users/1/edit', { only: ['x'], preserveState: true });
        expect(asked).toHaveLength(1);
        // Another component at the address the visit asked for.
        win.handler = () =>
          pageResponse({
            ...page('/users/1/edit', {}, 'other/Page'),
            layer: dialog('/users/1/edit').layer,
          });
        await layer.visit('/users/1/edit', { only: ['x'], preserveState: true });
        expect(asked).toHaveLength(2);
        expect(win.requests).toHaveLength(sent + 2);
      });

      it('a layer’s partial reload answered with another key of the same component is still in place — it asks about that layer', async () => {
        const { asked, confirm } = asking([false]);
        const { win, navigator } = tab(page('/users/1'), undefined, {
          confirm,
        });

        win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        await navigator.visit('/users/1/edit', { layer: true });
        const layer = navigator.layers[0]!;

        navigator.use(guard).add({ message: 'Layer.', layer });
        win.handler = () => pageResponse(dialog('/users/1/other'));
        const sent = win.requests.length;

        await layer.visit('/users/1/edit', { only: ['x'], preserveState: true });
        expect(win.requests).toHaveLength(sent + 1);
        expect(asked).toEqual([{ kind: 'leave', message: 'Layer.' }]);
      });

      it('a dialog’s request answered with a page of the dialog’s own component and address still asks about the page beneath', async () => {
        const { asked, confirm } = asking([false]);
        const { win, navigator } = tab(page('/users/1'), undefined, {
          confirm,
        });

        win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        await navigator.visit('/users/1/edit', { layer: true });
        navigator.use(guard).add({ message: 'Unsaved.' });
        win.handler = () => pageResponse(page('/users/1/edit', {}, 'user-profile/Edit'));
        await navigator.layers[0]!.visit('/users/1/edit', { only: ['x'] });
        expect(asked).toHaveLength(1);
      });

      it('a request from the deepest dialog answered with another dialog is shown as a page — it asks about every level', async () => {
        const { asked, confirm } = asking([false]);
        const { win, navigator } = tab(page('/users/1'), undefined, {
          confirm,
        });

        win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        for (let depth = 1; depth <= MAX_LAYER_DEPTH; depth++) {
          await (navigator.layers.at(-1)?.visit(`/d/${depth}`) ?? navigator.visit(`/d/${depth}`, { layer: true }));
        }

        expect(navigator.layers).toHaveLength(MAX_LAYER_DEPTH);
        navigator.use(guard).add({ message: 'Unsaved.' });
        win.handler = () => pageResponse(dialog('/d/over'));
        await navigator.layers.at(-1)!.visit('/d/over', { method: 'post', data: {} });
        expect(asked).toHaveLength(1);
      });

      it('a partial reload answered at the address the visit asked for is the kept view, though the page is elsewhere now', async () => {
        const { asked, confirm } = asking([]);
        const { win, navigator } = tab(page('/users', {}, 'users/Index'), undefined, { confirm });

        navigator.use(guard).add({ message: 'Unsaved.' });
        win.handler = () => pageResponse(page('/users?page=2', {}, 'users/Index'));
        await navigator.visit('/users?page=2', {
          only: ['users'],
          preserveState: true,
        });
        expect(asked).toEqual([]);
      });

      it('a layer’s answer that is another layer over it asks about what is above it only; a page asks about the layers beneath too', async () => {
        const { asked, confirm } = asking([false, false]);
        const { win, navigator } = tab(page('/users/1'), undefined, {
          confirm,
        });

        win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        await navigator.visit('/users/1/edit', { layer: true });
        await navigator.layers[0]!.visit('/users/1/links');
        const [first, second] = navigator.layers;

        navigator.use(guard).add({ message: 'Page.' });
        navigator.use(guard).add({ message: 'First.', layer: first! });
        navigator.use(guard).add({ message: 'Second.', layer: second! });
        const sent = win.requests.length;

        // A partial reload of the first layer keeps it, so nothing is asked before it goes. Answered with another layer, it
        // opens over the first and dismisses the second: only that one is asked.
        win.handler = () =>
          pageResponse({ ...page('/users/1/other', {}, 'other/Page'), layer: { key: '/users/1/other', base: '/users/1' } });
        await first!.visit('/users/1/edit', { only: ['x'], preserveState: true });
        expect(win.requests.length, 'the request did not run').toBe(sent + 1);
        expect(asked).toEqual([{ kind: 'leave', message: 'Second.' }]);
        expect(navigator.layers).toHaveLength(2);
        // Answered with a page: every level goes, the page's guard first.
        win.handler = () => pageResponse(page('/', {}, 'Home'));
        await first!.visit('/users/1/edit', { only: ['x'], preserveState: true });
        expect(win.requests.length, 'the request did not run').toBe(sent + 2);
        expect(asked).toEqual([
          { kind: 'leave', message: 'Second.' },
          { kind: 'leave', message: 'Page.' },
        ]);
        expect(navigator.layers).toHaveLength(2);
      });

      it('a request in the background answered with another page is dropped while a guard holds — nothing asked, nothing lands', async () => {
        const { asked, confirm } = asking([]);
        const { win, navigator, visible } = tab(edit(), undefined, { confirm });
        let dirty = true;

        win.handler = () => pageResponse(page('/', {}, 'Home'));
        navigator.use(guard).add({ message: 'Unsaved.', active: () => dirty });
        await navigator.visit('/users/1/edit', { async: true, only: ['x'] });
        expect(asked).toEqual([]);
        expect(visible().url).toBe('/users/1/edit');
        dirty = false;
        await navigator.visit('/users/1/edit', { async: true, only: ['x'] });
        expect(visible().url).toBe('/');
      });

      it('a dialog’s request answered with a page asks about the page beneath', async () => {
        const { asked, confirm } = asking([false]);
        const { win, navigator, visible } = tab(page('/users/1'), undefined, {
          confirm,
        });

        win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        await navigator.visit('/users/1/edit', { layer: true });
        expect(navigator.layers).toHaveLength(1);
        navigator.use(guard).add({ message: 'Unsaved.' });
        win.handler = () => pageResponse(page('/', {}, 'Home'));
        await navigator.layers[0]!.visit('/users/1/links', {
          method: 'post',
          data: {},
        });
        expect(asked).toEqual([{ kind: 'leave', message: 'Unsaved.' }]);
        expect(navigator.layers).toHaveLength(1);
        expect(visible().url).toBe('/users/1');
      });

      it('an answer that is the view the visit kept asks nothing', async () => {
        const { asked, confirm } = asking([]);
        const { win, navigator, visible } = tab(page('/users', { users: [1] }, 'users/Index'), undefined, { confirm });

        navigator.use(guard).add({ message: 'Unsaved.' });
        win.handler = () => pageResponse(page('/users', { users: [2] }, 'users/Index'));
        await navigator.visit('/users', {
          only: ['users'],
          preserveState: true,
        });
        win.handler = () => pageResponse(page('/users?page=2', { users: [3] }, 'users/Index'));
        await navigator.visit('/users?page=2', {
          only: ['users'],
          preserveState: true,
        });
        win.handler = () => pageResponse(page('/users?page=3', { users: [4] }, 'users/Index'));
        await navigator.visit('/users?page=3', {
          preserveUrl: true,
          preserveState: true,
          only: ['users'],
        });
        expect(asked).toEqual([]);
        expect(visible().component).toBe('users/Index');

        win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        await navigator.visit('/users/1/edit', {
          layer: true,
          ignoreGuards: true,
        });
        win.handler = () => pageResponse(dialog('/users/1/edit'));
        await navigator.layers[0]!.visit('/users/1/edit', {
          method: 'post',
          data: {},
        });
        expect(navigator.layers).toHaveLength(1);
        expect(asked).toEqual([]);
        // Opening another layer over it dismisses nothing the visit did not ask about.
        win.handler = () => pageResponse(dialog('/users/1/links'));
        await navigator.layers[0]!.visit('/users/1/links');
        expect(asked).toEqual([]);
      });

      it('a dialog reloaded in place answered with itself takes the dialogs over it — a guard there asks, in the background it drops the answer', async () => {
        const { asked, confirm } = asking([false]);
        const { win, navigator } = tab(page('/users/1'), undefined, { confirm });

        win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        await navigator.visit('/users/1/edit', { layer: true });
        await navigator.layers[0]!.visit('/users/1/links');
        expect(navigator.layers).toHaveLength(2);
        navigator.use(guard).add({ message: 'Nested.', layer: navigator.layers[1]! });
        win.handler = () => pageResponse(dialog('/users/1/edit'));
        const sent = win.requests.length;

        await navigator.layers[0]!.visit('/users/1/edit', { async: true, only: ['x'], preserveState: true });
        expect(asked).toEqual([]);
        expect(navigator.layers).toHaveLength(2);
        await navigator.layers[0]!.visit('/users/1/edit', { only: ['x'], preserveState: true });
        expect(win.requests).toHaveLength(sent + 2);
        expect(asked).toEqual([{ kind: 'leave', message: 'Nested.' }]);
        expect(navigator.layers).toHaveLength(2);
      });

      it('the page under open dialogs reloading in place at another address takes the page only — a guard on a dialog does not ask, one on the page does', async () => {
        const { asked, confirm } = asking([false]);
        const { win, navigator, visible } = tab(page('/users?page=1', {}, 'users/Index'), undefined, { confirm });

        win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        await navigator.visit('/users/1/edit', { layer: true });
        navigator.use(guard).add({ message: 'Dialog.', layer: navigator.layers[0]! });
        win.handler = () => pageResponse(page('/users?page=2', {}, 'users/Index'));
        await navigator.visit('/users?page=1', { only: ['users'], preserveState: true });
        expect(asked).toEqual([]);
        expect(navigator.layers).toHaveLength(1);
        expect(visible().url).toBe('/users?page=2');
        navigator.use(guard).add({ message: 'Page.' });
        win.handler = () => pageResponse(page('/users?page=3', {}, 'users/Index'));
        await navigator.visit('/users?page=2', { only: ['users'], preserveState: true });
        expect(asked).toEqual([{ kind: 'leave', message: 'Page.' }]);
        expect(navigator.layers).toHaveLength(1);
      });

      it('the page under an open dialog reloaded partially and answered with another page asks about the dialog — Stay keeps it', async () => {
        const { asked, confirm } = asking([false]);
        const { win, navigator, visible } = tab(page('/users?page=1', {}, 'users/Index'), undefined, { confirm });

        win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        await navigator.visit('/users/1/edit', { layer: true });
        navigator.use(guard).add({ message: 'Layer.', layer: navigator.layers[0]! });
        win.handler = () => pageResponse(page('/', {}, 'Home'));
        await navigator.visit('/users?page=1', { only: ['users'], preserveState: true });
        expect(asked).toEqual([{ kind: 'leave', message: 'Layer.' }]);
        expect(navigator.layers).toHaveLength(1);
        expect(visible().url).toBe('/users?page=1');
      });

      it('a partial POST answered with back() to the page itself asks nothing — the new props show', async () => {
        const { asked, confirm } = asking([]);
        const { win, navigator, visible } = tab(edit(), undefined, { confirm });

        win.handler = () => pageResponse(page('/users/1/edit', { title: 'Saved' }, 'user-profile/Edit'));
        navigator.use(guard).add({ message: 'Unsaved.' });
        await navigator.visit('/media', { method: 'post', data: {}, only: [], preserveState: true });
        expect(asked).toEqual([]);
        expect(visible().props).toEqual({ title: 'Saved' });
      });

      it('a poll in the background answered with the same page lands with a guard active — nothing asked', async () => {
        const { asked, confirm } = asking([]);
        const { win, navigator, visible } = tab(edit(), undefined, { confirm });

        win.handler = () => pageResponse(page('/users/1/edit', { title: 'Polled' }, 'user-profile/Edit'));
        navigator.use(guard).add({ message: 'Unsaved.' });
        await navigator.visit('/users/1/edit', { async: true, only: ['title'], preserveState: true });
        expect(asked).toEqual([]);
        expect(visible().props).toEqual({ title: 'Polled' });
      });

      it('a dialog form’s validation re-render — its own dialog at the same address — asks nothing with a guard on that dialog', async () => {
        const { asked, confirm } = asking([]);
        const { win, navigator } = tab(page('/users/1'), undefined, { confirm });

        win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        await navigator.visit('/users/1/edit', { layer: true });
        navigator.use(guard).add({ message: 'Dialog.', layer: navigator.layers[0]! });
        await navigator.layers[0]!.visit('/users/1/edit', { method: 'post', data: {} });
        expect(asked).toEqual([]);
        expect(navigator.layers).toHaveLength(1);
      });

      it('under open dialogs, replace and preserveUrl reload the page in place — the dialogs stay, nothing asked', async () => {
        const { asked, confirm } = asking([]);
        const { win, navigator } = tab(page('/users/1'), undefined, { confirm });

        win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        await navigator.visit('/users/1/edit', { layer: true });
        navigator.use(guard).add({ message: 'Dialog.', layer: navigator.layers[0]! });
        win.handler = () => pageResponse(page('/users/1'));
        await navigator.visit('/users/1', { replace: true, preserveState: true });
        expect(asked).toEqual([]);
        expect(navigator.layers).toHaveLength(1);
        await navigator.visit('/users/1', { preserveUrl: true });
        expect(asked).toEqual([]);
        expect(navigator.layers).toHaveLength(1);
      });

      it('a dialog that closes while the question is open gets no answer landed', async () => {
        let answer: (leave: boolean) => void = () => undefined;
        const { win, navigator, visible } = tab(page('/users/1'), undefined, {
          confirm: () => new Promise<boolean>((resolve) => (answer = resolve)),
        });

        win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        await navigator.visit('/users/1/edit', { layer: true });
        navigator.use(guard).add({ message: 'Unsaved.' });
        win.handler = () => pageResponse(page('/', {}, 'Home'));
        const sent = navigator.layers[0]!.visit('/users/1/links', { method: 'post', data: {} });

        await settle();
        await navigator.layers[0]!.close();
        answer(true);
        expect(await sent).toBeUndefined();
        expect(visible().url).toBe('/users/1');
      });

      it('a form’s own guard passes a request in the background too — the only guard, the answer lands', async () => {
        const { asked, confirm } = asking([]);
        const { win, navigator, visible } = tab(edit(), undefined, { confirm });
        const own = { message: 'Own.' };

        win.handler = () => pageResponse(page('/', {}, 'Home'));
        navigator.use(guard).add(own);
        await navigator.visit('/users/1/edit', { async: true, only: ['x'], ignoreGuards: [own] });
        expect(asked).toEqual([]);
        expect(visible().url).toBe('/');
      });

      it('the exception ignoreGuards: true — it passes every guard, so an answer elsewhere asks nothing and lands', async () => {
        const { asked, confirm } = asking([]);
        const { win, navigator, visible } = tab(edit(), undefined, { confirm });

        win.handler = () => pageResponse(page('/', {}, 'Home'));
        navigator.use(guard).add({ message: 'Unsaved.' });
        await navigator.visit('/media', {
          method: 'post',
          data: {},
          only: [],
          ignoreGuards: true,
        });
        expect(asked).toEqual([]);
        expect(visible().url).toBe('/');
      });

      it('a newer visit while the question is open wins — answering Leave afterwards lands nothing of the old answer', async () => {
        let answer: (leave: boolean) => void = () => undefined;
        const { win, navigator, visible } = tab(edit(), undefined, {
          confirm: () => new Promise<boolean>((resolve) => (answer = resolve)),
        });

        win.handler = (url) => pageResponse(page(new URL(url).pathname === '/media' ? '/' : '/people', {}, 'Home'));
        navigator.use(guard).add({ message: 'Unsaved.' });
        const old = navigator.visit('/media', {
          method: 'post',
          data: {},
          only: [],
        });

        await settle();
        await navigator.visit('/people', { ignoreGuards: true });
        answer(true);
        expect(await old).toBeUndefined();
        expect(visible().url).toBe('/people');
      });
    });

    describe('an answer that closes dialogs (closeLayer)', () => {
      const dialog = (url: string) => ({
        ...page(url, {}, 'user-profile/Edit'),
        layer: { key: url, base: '/users/1' },
      });
      const closing = (layers: number, ...flash: FlashMessage[]) =>
        new Response(JSON.stringify({ close: { layers }, flash }), {
          headers: { 'content-type': 'application/json', [LAYER_CLOSE_HEADER]: 'true' },
        });
      /** The page with two dialogs over it — the handler answers a dialog's GET with the dialog. */
      const stacked = async (confirm: (request: ConfirmRequest) => boolean | Promise<boolean>) => {
        const opened = tab(page('/users/1'), undefined, { confirm });

        opened.win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
        await opened.navigator.visit('/users/1/edit', { layer: true });
        await opened.navigator.layers[0]!.visit('/users/1/links');
        expect(opened.navigator.layers).toHaveLength(2);

        return opened;
      };

      it('closing the dialog beneath too asks about its unsaved changes — Stay keeps both open, Leave closes them', async () => {
        const { asked, confirm } = asking([false, true]);
        const { win, fired, navigator } = await stacked(confirm);
        const [first, second] = navigator.layers;

        navigator.use(guard).add({ message: 'First.', layer: first! });
        win.handler = () => closing(2, toast('close', 'Links saved.'));
        const sent = win.requests.length;

        expect(await second!.visit('/users/1/links', { method: 'put', data: {} })).toBeUndefined();
        expect(win.requests.length, 'the request ran').toBe(sent + 1);
        expect(asked).toEqual([{ kind: 'leave', message: 'First.' }]);
        expect(navigator.layers).toHaveLength(2);
        expect(fired).toEqual(['close Links saved.']);

        await second!.visit('/users/1/links', { method: 'put', data: {} });
        await settle();
        expect(asked).toHaveLength(2);
        expect(navigator.layers).toHaveLength(0);
      });

      it('the dialog the visit asked about before it went is not asked about again', async () => {
        const { asked, confirm } = asking([true]);
        const { win, navigator } = await stacked(confirm);
        const second = navigator.layers[1]!;

        navigator.use(guard).add({ message: 'Second.', layer: second });
        win.handler = () => closing(1);
        await second.visit('/users/1/other', { method: 'put', data: {} });
        await settle();
        expect(asked).toEqual([{ kind: 'leave', message: 'Second.' }]);
        expect(navigator.layers).toHaveLength(1);
      });

      it('a form’s own guard passes its dialog’s close — no question', async () => {
        const { asked, confirm } = asking([]);
        const { win, navigator } = await stacked(confirm);
        const second = navigator.layers[1]!;
        const own = { message: 'Own.', layer: second };

        navigator.use(guard).add(own);
        win.handler = () => closing(1);
        await second.visit('/users/1/links', { method: 'put', data: {}, ignoreGuards: [own] });
        await settle();
        expect(asked).toEqual([]);
        expect(navigator.layers).toHaveLength(1);
      });

      it('a partial reload that kept the dialog asks about it when the answer closes it', async () => {
        const { asked, confirm } = asking([false]);
        const { win, navigator } = await stacked(confirm);
        const second = navigator.layers[1]!;

        navigator.use(guard).add({ message: 'Second.', layer: second });
        win.handler = () => closing(1);
        const sent = win.requests.length;

        await second.visit('/users/1/links', { only: ['x'], preserveState: true });
        expect(win.requests).toHaveLength(sent + 1);
        expect(asked).toEqual([{ kind: 'leave', message: 'Second.' }]);
        expect(navigator.layers).toHaveLength(2);
      });

      it('in the background the close is dropped while a guard holds a dialog it closes — nothing asked', async () => {
        const { asked, confirm } = asking([]);
        const { win, navigator } = await stacked(confirm);
        const [first, second] = navigator.layers;
        let dirty = true;

        navigator.use(guard).add({ message: 'First.', layer: first!, active: () => dirty });
        win.handler = () => closing(2);
        await second!.visit('/users/1/links', { async: true, only: ['x'] });
        expect(asked).toEqual([]);
        expect(navigator.layers).toHaveLength(2);
        dirty = false;
        await second!.visit('/users/1/links', { async: true, only: ['x'] });
        await settle();
        expect(navigator.layers).toHaveLength(0);
      });

      it('more layers than are open close the dialogs only — a guard on the page is not asked', async () => {
        const { asked, confirm } = asking([]);
        const { win, navigator, visible } = await stacked(confirm);

        navigator.use(guard).add({ message: 'Page.' });
        win.handler = () => closing(5);
        await navigator.layers[1]!.visit('/users/1/links', { method: 'put', data: {} });
        await settle();
        expect(asked).toEqual([]);
        expect(navigator.layers).toHaveLength(0);
        expect(visible().url).toBe('/users/1');
      });

      it('ignoreGuards: true closes unasked', async () => {
        const { asked, confirm } = asking([]);
        const { win, navigator } = await stacked(confirm);

        navigator.use(guard).add({ message: 'First.', layer: navigator.layers[0]! });
        win.handler = () => closing(2);
        await navigator.layers[1]!.visit('/users/1/links', { only: ['x'], ignoreGuards: true });
        await settle();
        expect(asked).toEqual([]);
        expect(navigator.layers).toHaveLength(0);
      });

      it('a dialog that closes while the question is open closes nothing more when Leave comes', async () => {
        let answer: (leave: boolean) => void = () => undefined;
        const { win, navigator } = await stacked(() => new Promise<boolean>((resolve) => (answer = resolve)));
        const [first, second] = navigator.layers;

        navigator.use(guard).add({ message: 'First.', layer: first! });
        win.handler = () => closing(2);
        const sent = second!.visit('/users/1/links', { method: 'put', data: {} });

        await settle();
        await navigator.layers[1]!.close();
        answer(true);
        expect(await sent).toBeUndefined();
        await settle();
        expect(navigator.layers).toHaveLength(1);
      });
    });

    describe('an answer that leaves the app or is no page', () => {
      const edit = () => page('/users/1/edit', { title: 'Draft' }, 'user-profile/Edit');
      /** The server's answer to a redirect to another site: a full load of it — leaving the app, not signing in or out. */
      const foreign = () =>
        new Response(null, {
          status: 409,
          headers: { [LOCATION_HEADER]: 'https://other.example/x', [RELOAD_HEADER]: 'foreign' },
        });
      /** A redirect to another site that `fetch` followed (a proxy's, not the server's). */
      const followed = () => {
        const response = pageResponse(page('/x', {}, 'Elsewhere'));

        Object.defineProperty(response, 'url', { value: 'https://other.example/x' });

        return response;
      };
      const unauthorized = () =>
        new Response(JSON.stringify({ message: 'Unauthenticated.' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      const upload = { method: 'post', data: {}, only: [], preserveState: true } as const;

      it('a partial reload answered with a redirect to another site asks first: Stay keeps the page and loads nothing, Leave goes', async () => {
        const { asked, confirm } = asking([false, true]);
        const { win, navigator, visible } = tab(edit(), undefined, { confirm });

        win.handler = foreign;
        navigator.use(guard).add({ message: 'Unsaved changes.' });
        expect(await navigator.visit('/media', upload)).toBeUndefined();
        expect(asked).toEqual([{ kind: 'leave', message: 'Unsaved changes.' }]);
        expect(win.loads).toEqual([]);
        expect(visible().url).toBe('/users/1/edit');
        expect(visible().props).toEqual({ title: 'Draft' });
        expect(win.current.url).toBe(`${ORIGIN}/users/1/edit`);
        await navigator.visit('/media', upload);
        expect(asked).toHaveLength(2);
        expect(win.loads).toEqual(['assign https://other.example/x']);
      });

      it('a redirect to another site that fetch followed asks the same way', async () => {
        const { asked, confirm } = asking([false]);
        const { win, navigator, visible } = tab(edit(), undefined, { confirm });

        win.handler = followed;
        navigator.use(guard).add({ message: 'Unsaved.' });
        expect(await navigator.reload({ only: ['title'] })).toBeUndefined();
        expect(asked).toHaveLength(1);
        expect(win.loads).toEqual([]);
        expect(visible().component).toBe('user-profile/Edit');
      });

      it('a partial reload answered with no page — a JSON 401 — asks: Stay loads nothing', async () => {
        const { asked, confirm } = asking([false, true]);
        const { win, navigator, visible } = tab(edit(), undefined, { confirm });

        win.handler = unauthorized;
        navigator.use(guard).add({ message: 'Unsaved.' });
        expect(await navigator.reload({ only: ['title'] })).toBeUndefined();
        expect(asked).toHaveLength(1);
        expect(win.loads).toEqual([]);
        expect(visible().url).toBe('/users/1/edit');
        await navigator.reload({ only: ['title'] });
        expect(asked).toHaveLength(2);
        expect(win.loads).toHaveLength(1);
      });

      it('a dialog’s request answered with a redirect to another site asks about the page beneath', async () => {
        const { asked, confirm } = asking([false]);
        const { win, navigator, visible } = tab(page('/users/1'), undefined, { confirm });

        win.handler = (url) =>
          pageResponse({ ...page(new URL(url).pathname, {}, 'user-profile/Edit'), layer: { key: 'edit', base: '/users/1' } });
        await navigator.visit('/users/1/edit', { layer: true });
        navigator.use(guard).add({ message: 'Page.' });
        win.handler = foreign;
        expect(await navigator.layers[0]!.visit('/users/1/links', { method: 'post', data: {} })).toBeUndefined();
        expect(asked).toEqual([{ kind: 'leave', message: 'Page.' }]);
        expect(win.loads).toEqual([]);
        expect(navigator.layers).toHaveLength(1);
        expect(visible().url).toBe('/users/1');
      });

      it('a dialog that closes while the question is open loads nothing — answering Leave afterwards', async () => {
        let answer: (leave: boolean) => void = () => undefined;
        const { win, navigator, visible } = tab(page('/users/1'), undefined, {
          confirm: () => new Promise<boolean>((resolve) => (answer = resolve)),
        });

        win.handler = (url) =>
          pageResponse({ ...page(new URL(url).pathname, {}, 'user-profile/Edit'), layer: { key: 'edit', base: '/users/1' } });
        await navigator.visit('/users/1/edit', { layer: true });
        navigator.use(guard).add({ message: 'Page.' });
        win.handler = foreign;
        const sent = navigator.layers[0]!.visit('/users/1/links', { method: 'post', data: {} });

        await settle();
        await navigator.layers[0]!.close();
        answer(true);
        expect(await sent).toBeUndefined();
        expect(win.loads).toEqual([]);
        expect(visible().url).toBe('/users/1');
      });

      it('a dialog that closed while its request was out asks nothing and loads nothing', async () => {
        const { asked, confirm } = asking([true]);
        const { win, navigator, visible } = tab(page('/users/1'), undefined, { confirm });
        let respond: (response: Response) => void = () => undefined;

        win.handler = (url) =>
          pageResponse({ ...page(new URL(url).pathname, {}, 'user-profile/Edit'), layer: { key: 'edit', base: '/users/1' } });
        await navigator.visit('/users/1/edit', { layer: true });
        navigator.use(guard).add({ message: 'Page.' });
        win.handler = () => new Promise<Response>((resolve) => (respond = resolve));
        const sent = navigator.layers[0]!.visit('/users/1/links', { method: 'post', data: {} });

        await settle();
        await navigator.layers[0]!.close();
        respond(foreign());
        expect(await sent).toBeUndefined();
        expect(asked).toEqual([]);
        expect(win.loads).toEqual([]);
        expect(visible().url).toBe('/users/1');
      });

      it('a request in the background is dropped while a guard holds — nothing asked, nothing loaded', async () => {
        const { asked, confirm } = asking([]);
        const { win, navigator, visible } = tab(edit(), undefined, { confirm });
        let dirty = true;

        win.handler = foreign;
        navigator.use(guard).add({ message: 'Unsaved.', active: () => dirty });
        await navigator.visit('/users/1/edit', { async: true, only: ['x'] });
        expect(asked).toEqual([]);
        expect(win.loads).toEqual([]);
        expect(visible().url).toBe('/users/1/edit');
        dirty = false;
        await navigator.visit('/users/1/edit', { async: true, only: ['x'] });
        expect(win.loads).toEqual(['assign https://other.example/x']);
      });

      it('a plain page visit asked before it went — its answer elsewhere asks no second time; ignoreGuards: true never asks', async () => {
        const { asked, confirm } = asking([true]);
        const { win, navigator } = tab(edit(), undefined, { confirm });

        win.handler = foreign;
        navigator.use(guard).add({ message: 'Unsaved.' });
        await navigator.visit('/elsewhere');
        expect(asked).toHaveLength(1);
        expect(win.loads).toEqual(['assign https://other.example/x']);

        const second = tab(edit(), undefined, { confirm });

        second.win.handler = unauthorized;
        second.navigator.use(guard).add({ message: 'Unsaved.' });
        await second.navigator.reload({ only: ['title'], ignoreGuards: true });
        expect(asked).toHaveLength(1);
        expect(second.win.loads).toHaveLength(1);
      });

      it('a newer visit while the question is open wins — answering Leave afterwards loads nothing', async () => {
        let answer: (leave: boolean) => void = () => undefined;
        const { win, navigator, visible } = tab(edit(), undefined, {
          confirm: () => new Promise<boolean>((resolve) => (answer = resolve)),
        });

        win.handler = (url) => (new URL(url).pathname === '/media' ? foreign() : pageResponse(page('/people', {}, 'Home')));
        navigator.use(guard).add({ message: 'Unsaved.' });
        const old = navigator.visit('/media', upload);

        await settle();
        await navigator.visit('/people', { ignoreGuards: true });
        answer(true);
        expect(await old).toBeUndefined();
        expect(win.loads).toEqual([]);
        expect(visible().url).toBe('/people');
      });
    });

    it('closing the tab or reloading while dirty gets the browser’s question — never after a 409 (signed out, a new build): the server wins', async () => {
      const { asked, confirm } = asking([]);
      const { win, navigator } = tab(page('/users/1/edit'), undefined, { confirm });

      expect(win.unload()).toBe(false);
      navigator.use(guard).add({ message: 'Unsaved.' });
      expect(win.unload()).toBe(true);
      // Signed out in another tab: the next request is a 409 — the document goes, unasked, and leaving is not stopped.
      win.handler = () => new Response(null, { status: 409, headers: { [LOCATION_HEADER]: '/login' } });
      await navigator.reload({ only: ['profile'] });
      expect(win.loads).toEqual(['replace https://app.test/login']);
      expect(asked).toEqual([]);
      expect(win.unload()).toBe(false);
    });
  });

  describe('a visit that rebuilds the view asks before it goes', () => {
    const asking = (answers: boolean[]) => {
      const asked: ConfirmRequest[] = [];

      return { asked, confirm: (request: ConfirmRequest) => (asked.push(request), answers.shift() ?? false) };
    };
    const list = (url = '/users', title = 'Old') => page(url, { title }, 'users/Index');
    const dialog = (url: string, title = 'Old') => ({
      ...page(url, { title }, 'user-profile/Edit'),
      layer: { key: url.split('?')[0]!, base: '/users' },
    });
    const VISITS = [
      { name: 'only', url: '/users?page=2', options: { only: ['title'] } },
      { name: 'except', url: '/users?page=2', options: { except: ['x'] } },
      { name: 'preserveUrl', url: '/users?page=2', options: { preserveUrl: true } },
      {
        name: 'a partial POST without state',
        url: '/media',
        options: { method: 'post', data: {}, only: [], preserveState: false },
      },
    ] as const;
    const answering = (url: string) => {
      const { pathname, search } = new URL(url);

      return pageResponse(list(pathname === '/media' ? '/users' : pathname + search, 'New'));
    };
    /** The page with one dialog over it. */
    const opened = async (confirm: (request: ConfirmRequest) => boolean) => {
      const it = tab(list(), undefined, { confirm });

      it.win.handler = (url) => pageResponse(dialog(new URL(url).pathname));
      await it.navigator.visit('/users/1/edit', { layer: true });

      return it;
    };

    it.each(VISITS)('$name: Stay sends nothing, Leave sends the request and asks no second time', async ({ url, options }) => {
      const { asked, confirm } = asking([false, true]);
      const { win, navigator, visible } = tab(list(), undefined, { confirm });

      win.handler = answering;
      navigator.use(guard).add({ message: 'Unsaved.' });
      expect(await navigator.visit(url, options)).toBeUndefined();
      expect(asked).toEqual([{ kind: 'leave', message: 'Unsaved.' }]);
      expect(win.requests).toEqual([]);
      await navigator.visit(url, options);
      expect(win.requests).toHaveLength(1);
      expect(asked).toHaveLength(2);
      expect(visible().props).toEqual({ title: 'New' });
    });

    it.each(VISITS)('$name with preserveState: true asks nothing and lands', async ({ url, options }) => {
      const { asked, confirm } = asking([]);
      const { win, navigator, visible } = tab(list(), undefined, { confirm });

      win.handler = answering;
      navigator.use(guard).add({ message: 'Unsaved.' });
      await navigator.visit(url, { ...options, preserveState: true });
      expect(asked).toEqual([]);
      expect(win.requests).toHaveLength(1);
      expect(visible().props).toEqual({ title: 'New' });
    });

    it.each(VISITS)('$name with an inactive guard asks nothing and sends the request', async ({ url, options }) => {
      const { asked, confirm } = asking([]);
      const { win, navigator, visible } = tab(list(), undefined, { confirm });

      win.handler = answering;
      navigator.use(guard).add({ message: 'Unsaved.', active: () => false });
      await navigator.visit(url, options);
      expect(asked).toEqual([]);
      expect(win.requests).toHaveLength(1);
      expect(visible().props).toEqual({ title: 'New' });
    });

    it('the visit’s own guard passes and another one asks; ignoreGuards: true asks nothing', async () => {
      const { asked, confirm } = asking([false]);
      const { win, navigator } = tab(list(), undefined, { confirm });
      const own = { message: 'Own.' };

      win.handler = answering;
      navigator.use(guard).add(own);
      navigator.use(guard).add({ message: 'Other.' });
      await navigator.visit('/users?page=2', { only: ['title'], ignoreGuards: [own] });
      expect(asked).toEqual([{ kind: 'leave', message: 'Other.' }]);
      expect(win.requests).toEqual([]);
      await navigator.visit('/users?page=2', { only: ['title'], ignoreGuards: true });
      expect(asked).toHaveLength(1);
      expect(win.requests).toHaveLength(1);
    });

    it.each([
      { name: 'only', options: { only: ['title'] } },
      { name: 'plain', options: {} },
    ])('in the background, $name: nothing asked, the answer is dropped while the guard holds', async ({ options }) => {
      const { asked, confirm } = asking([]);
      const { win, navigator, visible } = tab(list(), undefined, { confirm });
      let dirty = true;

      win.handler = () => pageResponse(list('/users', 'New'));
      navigator.use(guard).add({ message: 'Unsaved.', active: () => dirty });
      await navigator.visit('/users', { ...options, async: true });
      expect(asked).toEqual([]);
      expect(win.requests).toHaveLength(1);
      expect(visible().props).toEqual({ title: 'Old' });
      dirty = false;
      await navigator.visit('/users', { ...options, async: true });
      expect(visible().props).toEqual({ title: 'New' });
    });

    it('a background reload() of some props lands with a guard active — on the page and in a dialog, which stays the same', async () => {
      const { asked, confirm } = asking([]);
      const { win, navigator, visible } = tab(list(), undefined, { confirm });

      navigator.use(guard).add({ message: 'Page.' });
      win.handler = () => pageResponse(list('/users', 'New'));
      await navigator.reload({ only: ['title'], async: true });
      expect(visible().props).toEqual({ title: 'New' });
      win.handler = () => pageResponse(dialog('/users/1/edit'));
      await navigator.visit('/users/1/edit', { layer: true });
      const layer = navigator.layers[0]!;

      navigator.use(guard).add({ message: 'Dialog.', layer });
      win.handler = () => pageResponse(dialog('/users/1/edit', 'New'));
      await layer.reload({ only: ['title'], async: true });
      expect(asked).toEqual([]);
      expect(navigator.layers[0]).toBe(layer);
      expect(layer.page.props).toEqual({ title: 'New' });
    });

    it.each([
      { name: 'only', options: { only: ['title'] } },
      { name: 'preserveUrl', options: { preserveUrl: true } },
      { name: 'its own address with preserveState', options: { preserveState: true } },
    ])('a dialog, $name: asks before the request — Stay keeps the dialog, Leave asks once', async ({ options }) => {
      const { asked, confirm } = asking([false, true]);
      const { win, navigator } = await opened(confirm);
      const layer = navigator.layers[0]!;
      const sent = win.requests.length;

      navigator.use(guard).add({ message: 'Dialog.', layer });
      win.handler = () => pageResponse(dialog('/users/1/edit', 'New'));
      await layer.visit('/users/1/edit', options);
      expect(asked).toEqual([{ kind: 'leave', message: 'Dialog.' }]);
      expect(win.requests).toHaveLength(sent);
      expect(navigator.layers[0]).toBe(layer);
      await layer.visit('/users/1/edit', options);
      expect(asked).toHaveLength(2);
      expect(win.requests).toHaveLength(sent + 1);
    });

    it('a dialog’s own address with preserveState and replace asks nothing and keeps the dialog', async () => {
      const { asked, confirm } = asking([]);
      const { win, navigator } = await opened(confirm);
      const layer = navigator.layers[0]!;

      navigator.use(guard).add({ message: 'Dialog.', layer });
      win.handler = () => pageResponse(dialog('/users/1/edit', 'New'));
      await layer.visit('/users/1/edit', { preserveState: true, replace: true });
      expect(asked).toEqual([]);
      expect(navigator.layers[0]).toBe(layer);
      expect(layer.page.props).toEqual({ title: 'New' });
    });

    it('a dialog in the background with only: the answer is dropped while the guard holds', async () => {
      const { asked, confirm } = asking([]);
      const { win, navigator } = await opened(confirm);
      const layer = navigator.layers[0]!;
      const sent = win.requests.length;

      navigator.use(guard).add({ message: 'Dialog.', layer });
      win.handler = () => pageResponse(dialog('/users/1/edit', 'New'));
      await layer.visit('/users/1/edit', { only: ['title'], async: true });
      expect(asked).toEqual([]);
      expect(win.requests).toHaveLength(sent + 1);
      expect(navigator.layers[0]).toBe(layer);
    });

    it('the page under a dialog, only, answered with another page: the page’s guard asks before, the dialog’s for the answer', async () => {
      const { asked, confirm } = asking([true, false]);
      const { win, navigator, visible } = await opened(confirm);
      let askedAtRequest: ConfirmRequest[] = [];

      navigator.use(guard).add({ message: 'Page.' });
      navigator.use(guard).add({ message: 'Dialog.', layer: navigator.layers[0]! });
      win.handler = () => {
        askedAtRequest = [...asked];

        return pageResponse(page('/', {}, 'Home'));
      };

      await navigator.visit('/users', { only: ['title'] });
      expect(askedAtRequest).toEqual([{ kind: 'leave', message: 'Page.' }]);
      expect(asked).toEqual([
        { kind: 'leave', message: 'Page.' },
        { kind: 'leave', message: 'Dialog.' },
      ]);
      expect(visible().url).toBe('/users');
      expect(navigator.layers).toHaveLength(1);
    });

    it('a lower dialog’s only visit asks about the dialog over it before the request', async () => {
      const { asked, confirm } = asking([false]);
      const { win, navigator } = await opened(confirm);

      await navigator.layers[0]!.visit('/users/1/links');
      const [first, second] = navigator.layers;
      const sent = win.requests.length;

      navigator.use(guard).add({ message: 'Upper.', layer: second! });
      win.handler = () => pageResponse(dialog('/users/1/edit', 'New'));
      await first!.visit('/users/1/edit', { only: ['title'] });
      expect(win.requests).toHaveLength(sent);
      expect(asked).toEqual([{ kind: 'leave', message: 'Upper.' }]);
      expect(navigator.layers).toHaveLength(2);
    });

    it('reload({ preserveState: false }) under a dialog asks nothing about the dialog, which stays', async () => {
      const { asked, confirm } = asking([]);
      const { win, navigator } = await opened(confirm);
      const layer = navigator.layers[0]!;

      navigator.use(guard).add({ message: 'Dialog.', layer });
      win.handler = () => pageResponse(list('/users', 'New'));
      await navigator.reload({ preserveState: false });
      expect(asked).toEqual([]);
      expect(navigator.layers[0]).toBe(layer);
      expect(navigator.page.props).toEqual({ title: 'New' });
    });

    it('closeLayer answering a dialog’s only visit: asked once, before the request, then it closes', async () => {
      const { asked, confirm } = asking([true]);
      const { win, navigator } = await opened(confirm);
      let askedAtRequest = 0;

      navigator.use(guard).add({ message: 'Dialog.', layer: navigator.layers[0]! });
      win.handler = () => {
        askedAtRequest = asked.length;

        return new Response(JSON.stringify({ close: { layers: 1 } }), {
          headers: { 'content-type': 'application/json', [LAYER_CLOSE_HEADER]: 'true' },
        });
      };

      await navigator.layers[0]!.visit('/users/1/edit', { only: ['title'] });
      await settle();
      expect(askedAtRequest).toBe(1);
      expect(asked).toHaveLength(1);
      expect(navigator.layers).toHaveLength(0);
    });

    const newBuild = () =>
      new Response(null, { status: 409, headers: { [LOCATION_HEADER]: '/users', [RELOAD_HEADER]: 'version' } });
    const noPage = () =>
      new Response(JSON.stringify({ message: 'Unauthenticated.' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });

    it.each([
      { name: 'a new build', answer: newBuild },
      { name: 'another page', answer: () => pageResponse(page('/', {}, 'Home')) },
      { name: 'no page', answer: noPage },
      { name: 'the same page', answer: () => pageResponse(list('/users', 'New')) },
    ])('input typed while a partial reload is out is asked about for $name — Stay keeps the page', async ({ answer }) => {
      const { asked, confirm } = asking([false]);
      const { win, navigator, visible } = tab(list(), undefined, { confirm });
      let dirty = false;

      navigator.use(guard).add({ message: 'Typed.', active: () => dirty });
      win.handler = () => {
        dirty = true;

        return answer();
      };

      await navigator.visit('/users', { only: ['title'] });
      expect(asked).toEqual([{ kind: 'leave', message: 'Typed.' }]);
      expect(win.loads).toEqual([]);
      expect(visible().url).toBe('/users');
      expect(visible().props).toEqual({ title: 'Old' });
    });

    it.each([
      {
        name: 'closeLayer()',
        options: { only: ['title'] },
        url: '/users/1/edit',
        answer: () =>
          new Response(JSON.stringify({ close: { layers: 1 } }), {
            headers: { 'content-type': 'application/json', [LAYER_CLOSE_HEADER]: 'true' },
          }),
      },
      { name: 'a new build', options: {}, url: '/users/1/links', answer: newBuild },
    ])('input typed in a dialog while its request is out is asked about for $name — Stay keeps it', async (it) => {
      const { asked, confirm } = asking([false]);
      const { win, navigator } = await opened(confirm);
      const layer = navigator.layers[0]!;
      let dirty = false;

      navigator.use(guard).add({ message: 'Typed.', layer, active: () => dirty });
      win.handler = () => {
        dirty = true;

        return it.answer();
      };

      await layer.visit(it.url, it.options);
      await settle();
      expect(asked).toEqual([{ kind: 'leave', message: 'Typed.' }]);
      expect(win.loads).toEqual([]);
      expect(navigator.layers[0]).toBe(layer);
    });

    it('input typed while a background partial reload is out: nothing asked, the answer is dropped', async () => {
      const { asked, confirm } = asking([]);
      const { win, navigator, visible } = tab(list(), undefined, { confirm });
      let dirty = false;

      navigator.use(guard).add({ message: 'Typed.', active: () => dirty });
      win.handler = () => {
        dirty = true;

        return pageResponse(list('/users', 'New'));
      };

      await navigator.visit('/users', { only: ['title'], async: true });
      expect(win.requests).toHaveLength(1);
      expect(asked).toEqual([]);
      expect(visible().props).toEqual({ title: 'Old' });
    });

    it('a guard a `before` listener makes clean was not asked about: input typed in flight is asked about at the answer', async () => {
      const { asked, confirm } = asking([false]);
      const { win, navigator, visible } = tab(list(), undefined, { confirm });
      let dirty = true;

      navigator.use(guard).add({ message: 'Typed.', active: () => dirty });
      navigator.use(hooks).on('before', () => void (dirty = false));
      win.handler = () => {
        dirty = true;

        return pageResponse(page('/', {}, 'Home'));
      };

      await navigator.visit('/users', { only: ['title'] });
      expect(win.requests).toHaveLength(1);
      expect(asked).toEqual([{ kind: 'leave', message: 'Typed.' }]);
      expect(visible().url).toBe('/users');
    });

    it('a guard a `before` listener makes dirty is asked about once — not again at the answer', async () => {
      const { asked, confirm } = asking([true]);
      const { win, navigator, visible } = tab(list(), undefined, { confirm });
      let dirty = false;

      navigator.use(guard).add({ message: 'Typed.', active: () => dirty });
      navigator.use(hooks).on('before', () => void (dirty = true));
      win.handler = () => pageResponse(page('/', {}, 'Home'));
      await navigator.visit('/users', { only: ['title'] });
      expect(asked).toEqual([{ kind: 'leave', message: 'Typed.' }]);
      expect(visible().url).toBe('/');
    });

    it('a guard that starts to hold inside the visit’s own confirm is asked about next', async () => {
      const asked: string[] = [];
      let dirty = false;
      const { win, navigator } = tab(list(), undefined, {
        confirm: (request) => {
          asked.push(request.message);
          dirty = true;

          return asked.length === 1;
        },
      });

      navigator.use(guard).add({ message: 'Typed.', active: () => dirty });
      await navigator.visit('/users', { only: ['title'], confirm: 'Sure?' });
      expect(asked).toEqual(['Sure?', 'Typed.']);
      expect(win.requests).toEqual([]);
    });

    it('reload({ preserveState: false }) under a guarded dialog, answered with a new build: asks about the dialog once', async () => {
      const { asked, confirm } = asking([false]);
      const { win, navigator } = await opened(confirm);

      navigator.use(guard).add({ message: 'Dialog.', layer: navigator.layers[0]! });
      win.handler = newBuild;
      await navigator.reload({ preserveState: false });
      expect(asked).toEqual([{ kind: 'leave', message: 'Dialog.' }]);
      expect(win.loads).toEqual([]);
    });

    it('opening a dialog over a guarded page, answered with a new build: asks about the page — Stay loads nothing', async () => {
      const { asked, confirm } = asking([false]);
      const { win, navigator } = tab(list(), undefined, { confirm });

      navigator.use(guard).add({ message: 'Page.' });
      win.handler = newBuild;
      await navigator.visit('/users/1/edit', { layer: true });
      expect(asked).toEqual([{ kind: 'leave', message: 'Page.' }]);
      expect(win.loads).toEqual([]);
    });

    it('input typed while a plain page change is out, answered with a new build: nothing asked, it loads', async () => {
      const { asked, confirm } = asking([]);
      const { win, navigator } = tab(list(), undefined, { confirm });
      let dirty = false;

      navigator.use(guard).add({ message: 'Typed.', active: () => dirty });
      win.handler = () => {
        dirty = true;

        return newBuild();
      };

      await navigator.visit('/people');
      expect(asked).toEqual([]);
      expect(win.loads).toHaveLength(1);
    });

    it('a partial reload the user chose to leave for, answered with no page: one question, one load', async () => {
      const { asked, confirm } = asking([true]);
      const { win, navigator } = tab(list(), undefined, { confirm });

      navigator.use(guard).add({ message: 'Unsaved.' });
      win.handler = noPage;
      await navigator.visit('/users', { only: ['title'] });
      expect(asked).toHaveLength(1);
      expect(win.loads).toHaveLength(1);
    });

    it('input typed while a plain page change is out is not asked about', async () => {
      const { asked, confirm } = asking([]);
      const { win, navigator, visible } = tab(list(), undefined, { confirm });
      let dirty = false;

      navigator.use(guard).add({ message: 'Typed.', active: () => dirty });
      win.handler = () => {
        dirty = true;

        return pageResponse(page('/', {}, 'Home'));
      };

      await navigator.visit('/');
      expect(asked).toEqual([]);
      expect(visible().url).toBe('/');
    });

    it('another site, only with preserveState from a dialog: the guarded page beneath asks — Stay loads nothing', async () => {
      const { asked, confirm } = asking([false, true]);
      const { win, navigator } = await opened(confirm);
      const options = { only: ['title'], preserveState: true } as const;

      navigator.use(guard).add({ message: 'Page.' });
      await navigator.layers[0]!.visit('https://other.example/x', options);
      expect(asked).toEqual([{ kind: 'leave', message: 'Page.' }]);
      expect(win.loads).toEqual([]);
      await navigator.layers[0]!.visit('https://other.example/x', options);
      expect(asked).toHaveLength(2);
      expect(win.loads).toEqual(['assign https://other.example/x']);
    });

    it('another site in the background is dropped while a guard holds — nothing asked, nothing loaded', async () => {
      const { asked, confirm } = asking([]);
      const { win, navigator } = await opened(confirm);

      navigator.use(guard).add({ message: 'Page.' });
      await navigator.layers[0]!.visit('https://other.example/x', { async: true });
      expect(asked).toEqual([]);
      expect(win.loads).toEqual([]);
    });

    it('a plain visit of another site asks once', async () => {
      const { asked, confirm } = asking([true]);
      const { win, navigator } = tab(list(), undefined, { confirm });

      navigator.use(guard).add({ message: 'Unsaved.' });
      await navigator.visit('https://other.example/x');
      expect(asked).toHaveLength(1);
      expect(win.loads).toEqual(['assign https://other.example/x']);
    });

    it.each([
      { name: 'a POST', options: { method: 'post', data: {} } },
      { name: 'a GET with preserveState', options: { preserveState: true } },
    ] as const)('$name to another address asks before the request', async ({ options }) => {
      const { asked, confirm } = asking([false]);
      const { win, navigator } = tab(list(), undefined, { confirm });

      navigator.use(guard).add({ message: 'Unsaved.' });
      await navigator.visit('/people', options);
      expect(asked).toHaveLength(1);
      expect(win.requests).toEqual([]);
    });

    it('replace to another address from the page under a guarded dialog asks before the request', async () => {
      const { asked, confirm } = asking([false]);
      const { win, navigator } = await opened(confirm);
      const sent = win.requests.length;

      navigator.use(guard).add({ message: 'Dialog.', layer: navigator.layers[0]! });
      await navigator.visit('/people', { replace: true });
      expect(asked).toEqual([{ kind: 'leave', message: 'Dialog.' }]);
      expect(win.requests).toHaveLength(sent);
    });
  });

  describe('what changed while the question was open', () => {
    /** An app's own dialog: every question waits until the test answers it. */
    const questions = () => {
      const asked: string[] = [];
      const waiting: ((leave: boolean) => void)[] = [];

      return {
        asked,
        confirm: (request: ConfirmRequest) =>
          new Promise<boolean>((resolve) => {
            asked.push(request.message);
            waiting.push(resolve);
          }),
        answer: async (leave: boolean, at = asked.length - 1) => {
          waiting[at]!(leave);
          await drain();
        },
      };
    };
    const drain = async () => {
      for (let round = 0; round < 6; round++) await settle();
    };
    /** A page of the URL's path, or a dialog for `/edit` and `/top`. */
    const answering = (url: string) => {
      const { pathname } = new URL(url);
      const body = page(pathname, { at: pathname });

      return pageResponse(
        pathname === '/edit' || pathname === '/top' ? { ...body, layer: { key: pathname, base: '/start' } } : body,
      );
    };
    const started = () => {
      const dialogs = questions();
      const app = tab(page('/start'), undefined, { confirm: dialogs.confirm });

      app.win.handler = answering;

      return { ...app, ...dialogs };
    };
    const sent = (win: FakeWindow) => win.requests.map((request) => `${request.method} ${new URL(request.url).pathname}`);
    const eventsFor = (navigator: Navigator, url: string) => {
      const seen: string[] = [];

      const note = (name: string, visit: Visit) => {
        if (visit.url === url) seen.push(name);
      };

      navigator.on('start', (visit) => note('start', visit));
      navigator.on('cancel', (visit) => note('cancel', visit));
      navigator.on('finish', (visit) => note('finish', visit));
      navigator.on('exception', (error) => note('exception', error.visit));

      return seen;
    };

    it('a newer page that landed ends the visit: nothing sent, its guard not asked, no event', async () => {
      const { win, navigator, visible, asked, answer } = started();
      const lift = navigator.use(guard).add({ message: 'old' });
      const events = eventsFor(navigator, '/a');
      const old = navigator.visit('/a');

      await navigator.visit('/b', { ignoreGuards: true });
      lift();
      navigator.use(guard).add({ message: 'new' });
      await answer(true);
      expect(visible().url).toBe('/b');
      expect(await old).toBeUndefined();
      expect(sent(win)).toEqual(['GET /b']);
      expect(asked).toEqual(['old']);
      expect(events).toEqual([]);
    });

    it('a newer page with `replace` ends the visit too', async () => {
      const { win, navigator, visible, answer } = started();

      navigator.use(guard).add({ message: 'old' });
      const old = navigator.visit('/a');

      await navigator.visit('/b', { ignoreGuards: true, replace: true });
      await answer(true);
      expect(visible().url).toBe('/b');
      expect(await old).toBeUndefined();
      expect(sent(win)).toEqual(['GET /b']);
    });

    it('Back to another entry of an equal URL ends the visit', async () => {
      const { win, navigator, visible, answer } = started();

      await navigator.visit('/x');
      await navigator.visit('/x');
      const lift = navigator.use(guard).add({ message: 'old' });
      const old = navigator.visit('/a');

      lift();
      win.back();
      await drain();
      await answer(true);
      expect(visible().url).toBe('/x');
      expect(await old).toBeUndefined();
      expect(sent(win)).toEqual(['GET /x', 'GET /x']);
    });

    it.each([
      { name: 'Stay keeps the page', leave: false, url: '/start', requests: [] },
      { name: 'Leave goes', leave: true, url: '/a', requests: ['GET /a'] },
    ])('a guard that came later is asked about, $name', async ({ leave, url, requests }) => {
      const { win, navigator, visible, asked, answer } = started();

      navigator.use(guard).add({ message: 'old' });
      const visit = navigator.visit('/a');

      navigator.use(guard).add({ message: 'later' });
      await answer(true);
      expect(asked).toEqual(['old', 'later']);
      expect(sent(win)).toEqual([]);
      await answer(leave);
      await visit;
      expect(sent(win)).toEqual(requests);
      expect(visible().url).toBe(url);
    });

    it('a dialog opened on top is asked about', async () => {
      const { navigator, asked, answer } = started();

      navigator.use(guard).add({ message: 'old' });
      void navigator.visit('/a');
      await navigator.visit('/edit', { layer: true, ignoreGuards: true });
      navigator.use(guard).add({ message: 'top', layer: navigator.layers[0]! });
      await answer(true);
      expect(asked).toEqual(['old', 'top']);
    });

    it('the third guard ends the visit', async () => {
      const { win, navigator, visible, asked, answer } = started();

      navigator.use(guard).add({ message: 'g0' });
      const visit = navigator.visit('/a');

      navigator.use(guard).add({ message: 'g1' });
      await answer(true);
      navigator.use(guard).add({ message: 'g2' });
      await answer(true);
      expect(visible().url).toBe('/start');
      expect(await visit).toBeUndefined();
      expect(asked).toEqual(['g0', 'g1']);
      expect(sent(win)).toEqual([]);
    });

    it('the same guard, off and on again with another message, is asked about once', async () => {
      const { navigator, visible, asked, answer } = started();
      let on = true;
      const own = { message: 'old', active: () => on };

      navigator.use(guard).add(own);
      const visit = navigator.visit('/a');

      on = false;
      own.message = 'reworded';
      on = true;
      await answer(true);
      await visit;
      expect(asked).toEqual(['old']);
      expect(visible().url).toBe('/a');
    });

    it.each([
      {
        name: 'a filter that pushed an entry and kept the page',
        meanwhile: (navigator: Navigator) =>
          navigator.visit('/start?q=1', { only: ['at'], preserveState: true, preserveScroll: true }),
      },
      { name: 'a background reload', meanwhile: (navigator: Navigator) => navigator.reload({ only: ['at'], async: true }) },
    ])('$name does not end the visit', async ({ meanwhile }) => {
      const { navigator, visible, answer } = started();

      navigator.use(guard).add({ message: 'old' });
      const visit = navigator.visit('/a');

      await meanwhile(navigator);
      await answer(true);
      await visit;
      expect(visible().url).toBe('/a');
    });

    it('a newer visit still in flight does not end the visit', async () => {
      const { win, navigator, visible, answer } = started();

      navigator.use(guard).add({ message: 'old' });
      const visit = navigator.visit('/a');

      win.handler = (url) => (url.endsWith('/slow') ? new Promise<Response>(() => undefined) : answering(url));
      void navigator.visit('/slow', { ignoreGuards: true });
      await settle();
      await answer(true);
      await visit;
      expect(visible().url).toBe('/a');
    });

    it('an own `confirm` answered after a newer page landed sends nothing', async () => {
      const { win, navigator, visible, answer } = started();
      const remove = navigator.visit('/del', { method: 'delete', confirm: 'Sure?' });

      await navigator.visit('/b');
      await answer(true);
      expect(sent(win)).toEqual(['GET /b']);
      expect(await remove).toBeUndefined();
      expect(visible().url).toBe('/b');
    });

    it('an own `confirm` of a visit in the background still sends after a newer page', async () => {
      const { win, navigator, answer } = started();
      const remove = navigator.visit('/del', { method: 'delete', confirm: 'Sure?', async: true });

      await navigator.visit('/b');
      await answer(true);
      await remove;
      expect(sent(win)).toEqual(['GET /b', 'DELETE /del']);
    });

    it('another site is not loaded when a newer page landed meanwhile', async () => {
      const { win, navigator, visible, answer } = started();
      const lift = navigator.use(guard).add({ message: 'old' });
      const away = navigator.visit('https://other.example/x');

      await navigator.visit('/b', { ignoreGuards: true });
      lift();
      await answer(true);
      await away;
      expect(win.loads).toEqual([]);
      expect(visible().url).toBe('/b');
    });

    it('another site is not loaded before a guard that came later is asked about', async () => {
      const { win, navigator, asked, answer } = started();

      navigator.use(guard).add({ message: 'old' });
      const away = navigator.visit('https://other.example/x');

      navigator.use(guard).add({ message: 'later' });
      await answer(true);
      expect(asked).toEqual(['old', 'later']);
      expect(win.loads).toEqual([]);
      await answer(true);
      await away;
      expect(win.loads).toEqual(['assign https://other.example/x']);
    });

    it('the question after the response asks about a guard that came later', async () => {
      const { win, navigator, visible, asked, answer } = started();

      win.handler = () => pageResponse(page('/a', {}, 'pages/Other'));
      navigator.use(guard).add({ message: 'old' });
      const visit = navigator.visit('/a', { only: ['at'], preserveState: true });

      await drain();
      navigator.use(guard).add({ message: 'later' });
      await answer(true);
      expect(visible().url).toBe('/start');
      expect(asked).toEqual(['old', 'later']);
      await answer(false);
      expect(await visit).toBeUndefined();
      expect(visible().url).toBe('/start');
    });

    it('a guard of the second question is not asked about again by the answer', async () => {
      const { win, navigator, visible, asked, answer } = started();

      win.handler = () => pageResponse(page('/a', {}, 'pages/Other'));
      navigator.use(guard).add({ message: 'old' });
      const visit = navigator.visit('/start', { only: ['at'] });

      navigator.use(guard).add({ message: 'later' });
      await answer(true);
      // The second question, before the request or after its answer.
      await answer(true);
      await visit;
      expect(asked).toEqual(['old', 'later']);
      expect(visible().url).toBe('/a');
    });

    it.each([
      { name: 'the server’s `closeLayer()`', server: true },
      { name: '`layer.close()`', server: false },
    ])('$name asks about a later guard of the dialog', async ({ server }) => {
      const { win, navigator, asked, answer } = started();

      await navigator.visit('/edit', { layer: true });
      const layer = navigator.layers[0]!;

      navigator.use(guard).add({ message: 'old', layer });
      win.handler = () =>
        new Response(JSON.stringify({ close: { layers: 1 } }), {
          headers: { 'content-type': 'application/json', [LAYER_CLOSE_HEADER]: 'true' },
        });
      const closing = server ? layer.visit('/edit', { method: 'post', data: {} }) : layer.close();

      await drain();
      navigator.use(guard).add({ message: 'later', layer });
      await answer(true);
      expect(navigator.layers).toHaveLength(1);
      expect(asked).toEqual(['old', 'later']);
      await answer(false);
      await closing;
      expect(navigator.layers).toHaveLength(1);
    });

    it.each([
      { name: 'the server’s `closeLayer()`', server: true },
      { name: '`layer.close()`', server: false },
    ])('$name asks about a dialog opened on top', async ({ server }) => {
      const { win, navigator, asked, answer } = started();

      await navigator.visit('/edit', { layer: true });
      const layer = navigator.layers[0]!;

      navigator.use(guard).add({ message: 'old', layer });
      win.handler = (url) =>
        url.endsWith('/top')
          ? answering(url)
          : new Response(JSON.stringify({ close: { layers: 1 } }), {
              headers: { 'content-type': 'application/json', [LAYER_CLOSE_HEADER]: 'true' },
            });
      const closing = server ? layer.visit('/edit', { method: 'post', data: {} }) : layer.close();

      await drain();
      await layer.visit('/top', { layer: true, async: true, ignoreGuards: true });
      expect(navigator.layers).toHaveLength(2);
      navigator.use(guard).add({ message: 'top', layer: navigator.layers[1]! });
      await answer(true);
      expect(navigator.layers).toHaveLength(2);
      expect(asked).toEqual(['old', 'top']);
      await answer(false);
      await closing;
      expect(navigator.layers).toHaveLength(2);
    });

    /** On `/one` with `/start` behind it. */
    const second = async () => {
      const app = started();

      await app.navigator.visit('/one');

      return app;
    };

    it('Back answered after a newer page landed goes nowhere', async () => {
      const { win, navigator, visible, answer } = await second();
      const lift = navigator.use(guard).add({ message: 'old' });

      win.back();
      await drain();
      await navigator.visit('/b', { ignoreGuards: true });
      lift();
      await answer(true);
      expect(visible().url).toBe('/b');
      expect(win.current.url).toBe(`${ORIGIN}/b`);
    });

    it('Back asks about a guard that came later — Stay keeps the page and the entry', async () => {
      const { win, navigator, visible, asked, answer } = await second();

      navigator.use(guard).add({ message: 'old' });
      win.back();
      await drain();
      navigator.use(guard).add({ message: 'later' });
      await answer(true);
      expect(visible().url).toBe('/one');
      expect(win.current.url).toBe(`${ORIGIN}/one`);
      expect(asked).toEqual(['old', 'later']);
      await answer(false);
      expect(visible().url).toBe('/one');
      expect(win.current.url).toBe(`${ORIGIN}/one`);
    });

    it('a visit’s and a Back’s question, both answered Leave after the visit landed: the Back does nothing', async () => {
      const { win, navigator, visible, answer } = await second();

      navigator.use(guard).add({ message: 'old' });
      const visit = navigator.visit('/a');

      win.back();
      await drain();
      await answer(true, 0);
      await visit;
      await answer(true, 1);
      expect(visible().url).toBe('/a');
      expect(win.current.url).toBe(`${ORIGIN}/a`);
    });

    /** A tab whose render of `path` waits until `release` — `drawing` runs when it starts. */
    const holding = (path: string, confirm: (request: ConfirmRequest) => boolean | Promise<boolean>, drawing = () => {}) => {
      const win = new FakeWindow(`${ORIGIN}/start`);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const navigator: Navigator = new Navigator({
        initialPage: page('/start'),
        window: win,
        features: historyFeatures(win),
        confirm,
        render: async (next) => {
          if (next.url !== path) return;
          drawing();
          await held;
        },
      });

      navigator.start();
      win.handler = answering;

      return { win, navigator, release };
    };

    it('a draw that was dropped does not end a visit whose page is still on screen', async () => {
      const dialogs = questions();
      const { win, navigator, release } = holding('/a', dialogs.confirm);
      const older = navigator.visit('/a');

      await drain();
      const remove = navigator.visit('/del', { method: 'delete', confirm: 'Sure?' });

      await navigator.visit('/start?q=1', { only: ['at'], preserveState: true });
      release();
      await older;
      await dialogs.answer(true);
      await remove;
      expect(sent(win)).toEqual(['GET /a', 'GET /start', 'DELETE /del']);
    });

    it('a visit a page sends while it is drawn is sent before the draw is done', async () => {
      let remove: Promise<unknown> | undefined;
      const { win, navigator, release } = holding(
        '/one',
        () => true,
        () => void (remove = navigator.visit('/del', { method: 'delete', confirm: 'Sure?' })),
      );
      const visit = navigator.visit('/one');

      await drain();
      release();
      await visit;
      await remove;
      expect(sent(win)).toEqual(['GET /one', 'DELETE /del']);
    });

    it('a page replaced under an open dialog ends the visit sent from the page', async () => {
      const { win, navigator, answer } = started();

      await navigator.visit('/edit', { layer: true });
      const remove = navigator.visit('/del', { method: 'delete', confirm: 'Sure?' });

      await navigator.visit('/users/2', { replace: true });
      expect(navigator.layers).toHaveLength(1);
      expect(navigator.page.url).toBe('/users/2');
      await answer(true);
      expect(await remove).toBeUndefined();
      expect(sent(win)).toEqual(['GET /edit', 'GET /users/2']);
    });

    it('Back answered after the page was replaced in its own entry goes nowhere', async () => {
      const { win, navigator, visible, answer } = await second();
      const lift = navigator.use(guard).add({ message: 'old' });

      win.back();
      await drain();
      await navigator.visit('/b', { ignoreGuards: true, replace: true });
      lift();
      await answer(true);
      expect(visible().url).toBe('/b');
      expect(win.current.url).toBe(`${ORIGIN}/b`);
    });

    it('Back answered after a dialog opened on top goes nowhere', async () => {
      const { win, navigator, visible, answer } = await second();

      navigator.use(guard).add({ message: 'old' });
      win.back();
      await drain();
      await navigator.visit('/edit', { layer: true, ignoreGuards: true });
      await answer(true);
      expect(navigator.layers).toHaveLength(1);
      expect(visible().url).toBe('/one');
    });

    it('a dialog’s own `confirm` answered after the dialog closed sends nothing', async () => {
      const { win, navigator, answer } = started();

      await navigator.visit('/edit', { layer: true });
      const layer = navigator.layers[0]!;
      const remove = layer.visit('/del', { method: 'delete', confirm: 'Sure?' });

      await layer.close();
      await drain();
      await answer(true);
      expect(await remove).toBeUndefined();
      expect(sent(win)).toEqual(['GET /edit']);
    });

    it('an own `confirm` answered after the document was left sends nothing', async () => {
      const { win, navigator, answer } = started();
      const remove = navigator.visit('/del', { method: 'delete', confirm: 'Sure?' });

      await navigator.visit('https://other.example/x');
      await answer(true);
      expect(await remove).toBeUndefined();
      expect(sent(win)).toEqual([]);
    });

    it('another site, asked from a dialog, is not loaded once a newer page closed that dialog', async () => {
      const { win, navigator, visible, answer } = started();

      await navigator.visit('/edit', { layer: true });
      const lift = navigator.use(guard).add({ message: 'old' });
      const away = navigator.layers[0]!.visit('https://other.example/x');

      await navigator.visit('/b', { ignoreGuards: true });
      lift();
      await answer(true);
      await away;
      expect(win.loads).toEqual([]);
      expect(visible().url).toBe('/b');
    });
  });
});

describe('confirm', () => {
  it('a no sends nothing — a visit, an action', async () => {
    const { win, navigator } = tab(page('/users/1'));

    win.handler = () => pageResponse(page('/users/1'));
    win.confirmAnswer = false;
    expect(await navigator.visit('/users/1/links/1', { method: 'delete', confirm: 'Remove this link?' })).toBeUndefined();
    expect(
      await withActions(navigator).action('/users/1/links/1', { method: 'delete', confirm: { message: 'Remove?' } }),
    ).toEqual({ ok: false, kind: 'cancelled' });
    expect(win.requests).toEqual([]);
    expect(win.asked).toEqual(['confirm Remove this link?', 'confirm Remove?']);
    win.confirmAnswer = true;
    await withActions(navigator).action('/users/1/links/1', { method: 'delete', confirm: 'Remove?' });
    expect(win.requests).toHaveLength(1);
  });

  it('type-to-confirm takes only the exact text — a wrong one (or a bare yes) sends nothing', async () => {
    const answers: (string | boolean)[] = ['DELET', true, 'delete', 'DELETE'];
    const { win, navigator } = tab(page('/projects/1'), undefined, { confirm: () => answers.shift()! });

    win.handler = () => pageResponse(page('/projects'));
    const remove = () =>
      withActions(navigator).action('/projects/1', {
        method: 'delete',
        confirm: { message: 'Delete the project?', prompt: 'DELETE' },
      });

    for (let attempt = 0; attempt < 3; attempt++) expect(await remove()).toEqual({ ok: false, kind: 'cancelled' });
    expect(win.requests).toEqual([]);
    await remove();
    expect(win.requests).toHaveLength(1);
  });

  it('the browser’s own dialogs by default: confirm(), and prompt() to type the text', async () => {
    const { win, navigator } = tab(page('/projects/1'));

    win.promptAnswer = 'DELETE';
    expect(await navigator.confirm({ title: 'Delete it?', message: 'This cannot be undone.', prompt: 'DELETE' })).toBe(true);
    expect(win.asked).toEqual(['prompt Delete it?\n\nThis cannot be undone.']);
  });
});
