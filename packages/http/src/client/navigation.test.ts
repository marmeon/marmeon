import {
  ACTION_REDIRECT_HEADER,
  CONFLICT_HEADER,
  ERROR_HEADER,
  LOCATION_HEADER,
  PAGE_HEADER,
  PARTIAL_COMPONENT_HEADER,
  PARTIAL_DATA_HEADER,
  PARTIAL_EXCEPT_HEADER,
  RELOAD_HEADER,
  SUBMIT_HEADER,
  TURNED_AWAY_HEADER,
  type PageObject,
  PROTOCOL_VERSION,
} from '../protocol.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isHistoryState, mergePage, Navigator, type VisitError } from './navigation.ts';
import type { PatchTarget } from './optimistic.ts';
import { boot, FakeEntry, FakeWindow, historyFeatures, ORIGIN, page, pageResponse, PATHS, settle } from './test-window.ts';
import type { RegionOwner } from './owner.ts';
import { pageInfo } from '../page-support.ts';
import { prefetch } from './features/prefetch.ts';
import { prefetchWith } from './lazy.ts';
import { defineFeature } from './feature.ts';
import { instant } from './features/instant.ts';
import { revalidate } from './revalidate.ts';
import { actionHost } from './action-host.ts';
import { layers } from './features/layers.ts';

describe.each(PATHS)('the navigator on the %s path', (path) => {
  beforeEach(() => void (FakeWindow.path = path));
  afterEach(() => void (FakeWindow.path = 'navigation'));

  describe('Navigator — the history without props', () => {
    it('keeps only { component, url, scroll, key } in the entry’s state (+ its `index` in the History fallback) — never the props', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);

      win.handler = () =>
        pageResponse(
          page('/settings/tokens', { plainText: 'marmeon_1|secret-token', email: 'ada@example.com' }, 'auth/AccessTokens'),
        );
      const { navigator } = boot(win, page('/users/1', { email: 'ada@example.com' }));

      await navigator.visit('/settings/tokens');

      expect(win.entries.map((entry) => entry.url)).toEqual([`${ORIGIN}/users/1`, `${ORIGIN}/settings/tokens`]);
      for (const { state, disk } of win.entries) {
        expect(disk, 'props in a history entry').not.toContain('secret-token');
        expect(disk, 'props in a history entry').not.toContain('ada@example.com');
        // `index`: the entry's position the History fallback counts (for the navigation guard) — a number, like the scroll.
        expect(Object.keys(JSON.parse(state)).sort()).toEqual(
          path === 'history' ? ['component', 'index', 'key', 'scroll', 'url'] : ['component', 'key', 'scroll', 'url'],
        );
        expect(isHistoryState(JSON.parse(state))).toBe(true);
      }

      // With the Navigation API, `history.state` stays null: the entry's state is the Navigation API's.
      if (path !== 'history') for (const entry of win.entries) expect(entry.history).toBe('null');
      expect(JSON.parse(win.current.state)).toMatchObject({
        component: 'auth/AccessTokens',
        url: '/settings/tokens',
        scroll: { x: 0, y: 0 },
      });
    });

    it('goes back from memory, without a request', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () => pageResponse(page('/b', { name: 'b' }));
      const { navigator, visible } = boot(win, page('/a', { name: 'a' }));

      await navigator.visit('/b');
      const before = win.requests.length;

      win.back();
      await settle();
      expect(visible().props).toEqual({ name: 'a' });
      expect(win.requests.length).toBe(before);
    });

    it('remembers where the page being left was scrolled to', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () => pageResponse(page('/b'));
      const { navigator } = boot(win, page('/a'));

      win.scrollTo(0, 640);
      await navigator.visit('/b');
      expect(JSON.parse(win.entries[0]!.state).scroll).toEqual({ x: 0, y: 640 });
      expect(win.scrollY).toBe(0);
    });

    it('after a reload or a session restore, Back asks the server — and shows what it answers now', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);

      win.handler = () => pageResponse(page('/settings/tokens', { plainText: 'marmeon_1|secret-token' }));
      const first = boot(win, page('/users/1', { email: 'ada@example.com' }));

      await first.navigator.visit('/settings/tokens');
      first.stop();

      // The tab is restored (or reloaded) on /settings/tokens: a new document, the history entries survive — the memory does not.
      win.handler = (url) => {
        // Signed out meanwhile: the server sends the login page for /users/1.
        expect(url).toBe(`${ORIGIN}/users/1`);

        return pageResponse(page('/login', { status: null }, 'auth/Login'));
      };

      const restored = boot(win, page('/settings/tokens', { plainText: null }));
      const requests = win.requests.length;

      win.back();
      await settle();

      expect(win.requests.slice(requests)).toEqual([
        expect.objectContaining({
          url: `${ORIGIN}/users/1`,
          method: 'GET',
          headers: expect.objectContaining({ [PAGE_HEADER]: PROTOCOL_VERSION }),
        }),
      ]);
      expect(restored.visible()).toMatchObject({ component: 'auth/Login', url: '/login' });
      expect(win.current.url).toBe(`${ORIGIN}/login`); // the entry is the login page now
      expect(JSON.parse(win.current.state).key).toBe(JSON.parse(win.entries[0]!.state).key);
    });

    it('never shows the props a script left in history.state', async () => {
      const win = new FakeWindow(`${ORIGIN}/settings/tokens`);

      // Written by a script: the whole page, plain-text token included.
      win.history.pushState(page('/settings/tokens', { plainText: 'marmeon_1|secret-token' }), '', '/settings/tokens');
      win.history.pushState(null, '', '/login');
      win.handler = () => pageResponse(page('/login', {}, 'auth/Login'));
      const { visible, shown } = boot(win, page('/login', {}, 'auth/Login'));

      win.back();
      await settle();
      // An entry without the navigator's state is the browser's (or another script's): the navigator leaves it alone.
      expect(win.requests).toEqual([]);
      expect(shown.map((p) => p.props)).not.toContainEqual({ plainText: 'marmeon_1|secret-token' });
      expect(visible().component).toBe('auth/Login');
    });

    it('keeps a bounded number of pages: the least recently shown is fetched again', async () => {
      const win = new FakeWindow(`${ORIGIN}/0`);

      win.handler = (url) => pageResponse(page(new URL(url).pathname));
      const { navigator, visible } = boot(win, page('/0'), { cacheSize: 2 });

      await navigator.visit('/1');
      await navigator.visit('/2');
      expect(navigator.cachedPages).toBe(2);

      const requests = win.requests.length;

      win.back(); // /1 — still in memory
      await settle();
      expect(win.requests.length).toBe(requests);
      win.back(); // /0 — evicted
      await settle();
      expect(win.requests.slice(requests).map((request) => request.url)).toEqual([`${ORIGIN}/0`]);
      expect(visible().url).toBe('/0');
    });

    it('loads fully on 409 + x-marmeon-location and forgets every page kept in memory', async () => {
      const win = new FakeWindow(`${ORIGIN}/settings/tokens`);
      const { navigator } = boot(win, page('/settings/tokens', { plainText: 'marmeon_1|secret-token' }));

      win.handler = () => new Response(null, { status: 409, headers: { [LOCATION_HEADER]: '/login' } });
      expect(await navigator.visit('/logout', { method: 'post' })).toBeUndefined();
      expect(win.loads).toEqual(['assign https://app.test/login']);
      expect(navigator.cachedPages).toBe(0);

      // The browser brings this document back from the back/forward cache: it reloads instead of showing it.
      win.dispatch('pageshow', { persisted: true });
      expect(win.loads).toEqual(['assign https://app.test/login', 'reload']);
    });

    it('a 409 for another version of the protocol loads fully exactly once — whatever the page still sends afterwards (no reload loop)', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);
      const { navigator } = boot(win, page('/a'));

      win.handler = () =>
        new Response(null, { status: 409, headers: { [LOCATION_HEADER]: `${ORIGIN}/b`, [RELOAD_HEADER]: 'version' } });
      expect(await navigator.visit('/b')).toBeUndefined();
      expect(await navigator.visit('/c')).toBeUndefined();
      await navigator.reload();
      expect(win.loads).toEqual(['assign https://app.test/b']);
    });

    it("follows the path of a new build's 409 onto its own origin", async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);
      const { navigator } = boot(win, page('/a'));

      win.handler = () =>
        new Response(null, { status: 409, headers: { [LOCATION_HEADER]: '/b?x=1', [RELOAD_HEADER]: 'version' } });
      expect(await navigator.visit('/b?x=1')).toBeUndefined();
      expect(win.loads).toEqual(['assign https://app.test/b?x=1']);
    });

    it('does not reload a document restored from the back/forward cache that was not left for a full load', () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      boot(win, page('/a'));
      win.dispatch('pageshow', { persisted: true });
      expect(win.loads).toEqual([]);
    });

    it('hands visits to other sites to the browser — their answers are never read', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);
      const { navigator } = boot(win, page('/a'));

      expect(await navigator.visit('https://evil.test/x')).toBeUndefined();
      expect(win.requests).toEqual([]);
      expect(win.loads).toEqual(['assign https://evil.test/x']);
    });

    it('ignores Back/Forward to a fragment’s entry (#section) on the same page', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);
      const { shown } = boot(win, page('/a'));

      win.entries.push(new FakeEntry(`${ORIGIN}/a#links`));
      win.forward();
      await settle();
      win.back();
      await settle();
      expect(shown).toEqual([]);
      expect(win.requests).toEqual([]);
    });
  });

  /** The server failure of an exception, for asserting on its `page`. */
  function failure(exception: VisitError | undefined) {
    return exception?.type === 'server' ? exception : undefined;
  }

  /** Records a navigator's events, in order. */
  function record(navigator: Navigator) {
    const events: string[] = [];
    const errors: VisitError[] = [];

    navigator.on('start', (visit) => events.push(`start ${visit.method} ${visit.url}`));
    navigator.on('progress', (progress) => events.push(`progress ${progress.percentage}`));
    navigator.on('success', (_page, visit) => events.push(`success ${visit.url}`));
    navigator.on('error', (invalid) => events.push(`error ${Object.keys(invalid).join(',')}`));
    navigator.on('cancel', (visit) => events.push(`cancel ${visit.url}`));
    navigator.on('exception', (exception) => (events.push(`exception ${exception.type}`), errors.push(exception)));
    navigator.on('finish', (visit) => events.push(`finish ${visit.url}`));

    return { events, errors };
  }

  describe('Navigator — visit events and failures', () => {
    /**
     * A navigator whose render of a page waits for its own `release()` — the page's view code still loading: the pages under
     * `/slow`, and those added to `hold`.
     */
    function slowBoot(
      win: FakeWindow,
      initial: PageObject,
      options: Pick<ConstructorParameters<typeof Navigator>[0], 'loadLayers' | 'cacheSize'> = {},
    ) {
      const held = new Map<string, () => void>();
      const hold = new Set<string>();
      /** Pages whose render fails — their view's code is gone. */
      const broken = new Set<string>();
      const shown: string[] = [];
      const owners = new Map<string, RegionOwner>();
      const navigator = new Navigator({
        initialPage: initial,
        window: win,
        features: historyFeatures(win),
        ...options,
        render: async (next, { signal, owner }) => {
          if (next.url.startsWith('/slow') || hold.has(next.url)) {
            owners.set(next.url, owner);
            await new Promise<void>((release) => held.set(next.url, release));
          }

          if (broken.has(next.url)) throw new Error('view code gone');
          if (signal?.aborted) return;
          shown.push(next.url);
        },
      });

      navigator.start();

      return { navigator, held, hold, broken, shown, owners };
    }

    it('lets a newer visit win when an older one’s view is still loading', async () => {
      const win = new FakeWindow(`${ORIGIN}/start`);

      win.handler = (url) => pageResponse(page(new URL(url).pathname));
      const { navigator, held, shown, owners } = slowBoot(win, page('/start'));
      const { events } = record(navigator);
      const length = win.entries.length;

      const older = navigator.visit('/slow-a');

      await settle();
      expect(held.has('/slow-a')).toBe(true);
      await navigator.visit('/b');
      expect(shown.at(-1)).toBe('/b');

      held.get('/slow-a')!();
      expect(await older).toBeUndefined();
      await settle();

      expect(shown).toEqual(['/b']);
      expect(win.current.url).toBe(`${ORIGIN}/b`);
      expect(win.entries.length).toBe(length + 1);
      expect(win.entries.map((entry) => entry.url)).not.toContain(`${ORIGIN}/slow-a`);
      expect(events).not.toContain('success /slow-a');
      expect(events).toContain('cancel /slow-a');
      expect(events).toContain('finish /slow-a');
      expect(events).toContain('success /b');
      expect(owners.get('/slow-a')!.closed).toBe(true);
    });

    it('lets Back win when the view of a visit is still loading', async () => {
      const win = new FakeWindow(`${ORIGIN}/start`);

      win.handler = (url) => pageResponse(page(new URL(url).pathname));
      const { navigator, held, shown } = slowBoot(win, page('/start'));

      await navigator.visit('/b');
      const length = win.entries.length;

      const older = navigator.visit('/slow-a');

      await settle();
      expect(held.has('/slow-a')).toBe(true);
      win.back();
      await settle();
      held.get('/slow-a')!();
      expect(await older).toBeUndefined();
      await settle();

      expect(shown.at(-1)).toBe('/start');
      expect(win.current.url).toBe(`${ORIGIN}/start`);
      expect(win.entries.length).toBe(length);
      expect(win.entries.map((entry) => entry.url)).not.toContain(`${ORIGIN}/slow-a`);
    });

    it('lets the later Back/Forward win when an earlier one’s view is still loading — and scrolls only for the later', async () => {
      const win = new FakeWindow(`${ORIGIN}/start`);

      win.handler = (url) => pageResponse(page(new URL(url).pathname));
      const { navigator, held, hold, shown } = slowBoot(win, page('/start'));

      await navigator.visit('/b');
      win.scroll(300);
      await navigator.visit('/c');
      hold.add('/b');

      win.back(); // /b — its view is held
      await settle();
      expect(held.has('/b')).toBe(true);
      win.back(); // /start
      await settle();
      expect(shown.at(-1)).toBe('/start');
      expect(win.scrollY).toBe(0);

      held.get('/b')!();
      await settle();
      expect(shown.at(-1)).toBe('/start');
      expect(win.scrollY).toBe(0); // the position of /b is not applied to /start
      expect(win.current.url).toBe(`${ORIGIN}/start`);
    });

    it('lets a visit in the background lose to a foreground visit that landed while its view loaded', async () => {
      const win = new FakeWindow(`${ORIGIN}/start`);

      win.handler = (url) => pageResponse(page(new URL(url).pathname));
      const { navigator, held, shown } = slowBoot(win, page('/start'));
      const length = win.entries.length;

      const background = navigator.visit('/slow-a', { async: true });

      await settle();
      expect(held.has('/slow-a')).toBe(true);
      await navigator.visit('/b');

      held.get('/slow-a')!();
      expect(await background).toBeUndefined();
      await settle();
      expect(shown).toEqual(['/b']);
      expect(win.current.url).toBe(`${ORIGIN}/b`);
      expect(win.entries.length).toBe(length + 1);
    });

    it('keeps the messages of a page still loading until that page is on screen — a dropped render fires none', async () => {
      const win = new FakeWindow(`${ORIGIN}/start`);
      const message = { id: 'm1', key: 'toast', data: { message: 'Saved.' } };

      win.handler = (url) => {
        const path = new URL(url).pathname;

        return pageResponse(path === '/slow-c' ? { ...page(path), flash: [message] as never } : page(path));
      };

      const { navigator, held } = slowBoot(win, page('/start'));
      const fired: string[] = [];

      navigator.on('flash', (flash) => fired.push(flash.id));

      const older = navigator.visit('/slow-a');

      await settle();
      const newer = navigator.visit('/slow-c');

      await settle();
      held.get('/slow-a')!();
      expect(await older).toBeUndefined();
      await settle();
      expect(fired).toEqual([]);

      held.get('/slow-c')!();
      await newer;
      expect(fired).toEqual(['m1']);
    });

    it('keeps the messages of a page still loading when a request in the background ends meanwhile', async () => {
      const win = new FakeWindow(`${ORIGIN}/start`);
      const message = { id: 'm1', key: 'toast', data: { message: 'Saved.' } };

      win.handler = (url) => {
        const path = new URL(url).pathname;

        return pageResponse(path === '/slow-c' ? { ...page(path), flash: [message] as never } : page(path));
      };

      const { navigator, held } = slowBoot(win, page('/start'));
      const fired: string[] = [];

      navigator.on('flash', (flash) => fired.push(flash.id));

      const newer = navigator.visit('/slow-c');

      await settle();
      expect(held.has('/slow-c')).toBe(true);
      await navigator.visit('/d', { async: true });
      expect(fired).toEqual([]);

      held.get('/slow-c')!();
      await newer;
      expect(fired).toEqual(['m1']);
    });

    describe('what waits in the inbox fires with the page of the visit under way', () => {
      const message = (id: string) => ({ id, key: 'toast', data: { message: 'Saved.' } });
      const gate = () => {
        let open!: (response: Response) => void;
        let reject!: (cause: unknown) => void;
        const promise = new Promise<Response>((resolve, fail) => ((open = resolve), (reject = fail)));

        return { promise, open, reject };
      };
      /** Records each message with the page last shown. */

      function watch(navigator: Navigator, shown: string[]) {
        const fired: string[] = [];

        navigator.on('flash', (flash) => fired.push(`${flash.id} on ${shown.at(-1) ?? '/start'}`));

        return fired;
      }

      const reloadOf = (navigator: Navigator) => {
        const core = navigator.use(defineFeature('test-core', (host) => host));

        return () => revalidate(core, core.key!, {}, new AbortController().signal);
      };

      /** `/slow-a` brings `m1` and finishes after `/c` (gated) took over: `m1` waits in the inbox for the visit to `/c`. */
      async function stale({ visitFirst }: { visitFirst?: string } = {}) {
        const win = new FakeWindow(`${ORIGIN}/start`);
        const answers = new Map<string, ReturnType<typeof gate>>();
        const answer = (path: string) => (answers.has(path) ? answers.get(path)! : answers.set(path, gate()).get(path)!);

        win.handler = (url) => {
          const path = new URL(url).pathname;

          if (path === '/c') return answer('/c').promise;

          return pageResponse(path === '/slow-a' ? { ...page(path), flash: [message('m1')] as never } : page(path));
        };

        const booted = slowBoot(win, page('/start'));
        const fired = watch(booted.navigator, booted.shown);

        booted.navigator.use(instant);
        if (visitFirst) await booted.navigator.visit(visitFirst);
        const older = booted.navigator.visit('/slow-a');

        await settle();
        const newer = booted.navigator.visit('/c');

        await settle();
        booted.held.get('/slow-a')!();
        await older;
        await settle();
        expect(fired).toEqual([]);

        return { ...booted, win, fired, newer, answer };
      }

      it('while a visit’s page is still being drawn, a revalidation ending meanwhile does not fire what waits for it', async () => {
        const win = new FakeWindow(`${ORIGIN}/start`);

        win.handler = (url) => {
          const path = new URL(url).pathname;

          return pageResponse(path === '/slow-c' ? { ...page(path), flash: [message('m1')] as never } : page(path));
        };

        const { navigator, held, shown } = slowBoot(win, page('/start'));
        const fired = watch(navigator, shown);
        const reload = reloadOf(navigator);
        const visit = navigator.visit('/slow-c');

        await settle();
        expect(held.has('/slow-c')).toBe(true);
        await reload();
        expect(fired).toEqual([]);
        held.get('/slow-c')!();
        await visit;
        expect(fired).toEqual(['m1 on /slow-c']);
      });

      it('a revalidation that lands on screen while a newer visit is under way does not fire what waits for that visit', async () => {
        const { navigator, newer, answer, fired } = await stale();

        await reloadOf(navigator)();
        expect(fired).toEqual([]);
        answer('/c').open(pageResponse(page('/c')));
        await newer;
        expect(fired).toEqual(['m1 on /c']);
      });

      it('an overtaken instant visit taking its placeholder down does not fire what waits for the newer visit', async () => {
        const win = new FakeWindow(`${ORIGIN}/start`);
        const open = new Map<string, ReturnType<typeof gate>>();
        const answer = (path: string) => open.get(path) ?? open.set(path, gate()).get(path)!;

        win.handler = (url) => {
          const path = new URL(url).pathname;

          if (path === '/b' || path === '/c') return answer(path).promise;

          return pageResponse(path === '/slow-a' ? { ...page(path), flash: [message('m1')] as never } : page(path));
        };

        const { navigator, held, shown } = slowBoot(win, page('/start'));
        const fired = watch(navigator, shown);

        navigator.use(instant);
        const first = navigator.visit('/slow-a');

        await settle();
        const overtaken = navigator.visit('/b', { instant: { component: 'B' } });

        await settle();
        held.get('/slow-a')!();
        await first;
        await settle();
        const newer = navigator.visit('/c');

        await settle();
        answer('/b').open(pageResponse(page('/b')));
        await overtaken;
        await settle();
        expect(fired).toEqual([]);
        answer('/c').open(pageResponse(page('/c')));
        await newer;
        expect(fired).toEqual(['m1 on /c']);
      });

      it('a background reload that lands while a visit is under way does not fire what waits for that visit', async () => {
        const { navigator, newer, answer, fired } = await stale();

        await navigator.reload({ async: true, only: ['x'] });
        expect(fired).toEqual([]);
        answer('/c').open(pageResponse(page('/c')));
        await newer;
        expect(fired).toEqual(['m1 on /c']);
      });

      it('what waits for a visit that then fails fires once on the page that stays — not before, not twice', async () => {
        const { navigator, newer, answer, fired } = await stale();

        await reloadOf(navigator)();
        expect(fired).toEqual([]);
        answer('/c').reject(new TypeError('offline'));
        await newer;
        await settle();
        expect(fired).toEqual(['m1 on /start']);
      });

      it('a layer still rendering holds its messages back — an action ending meanwhile does not fire them', async () => {
        const win = new FakeWindow(`${ORIGIN}/slow-p`);
        const toast = (id: string) => ({ id, key: 'toast', data: { message: 'Saved.' } }) as never;

        win.handler = () =>
          pageResponse({ ...page('/slow-p/edit'), layer: { key: 'users/Edit', base: '/slow-p' }, flash: [toast('m')] });
        const { navigator, held, shown } = slowBoot(win, page('/slow-p'), { loadLayers: async () => layers });
        const fired = watch(navigator, shown);
        const opening = navigator.visit('/slow-p/edit', { layer: true });

        await settle();
        expect(held.has('/slow-p')).toBe(true);
        actionHost(navigator.use(defineFeature('test-core', (host) => host))).flash([toast('a')]);
        expect(fired).toEqual([]);
        held.get('/slow-p')!();
        await opening;
        expect(fired.map((entry) => entry.split(' ')[0])).toEqual(['m', 'a']);
      });

      it('Back from memory while a visit waits for its answer and is not cancelled does not fire what waits for it', async () => {
        const { navigator, newer, answer, fired, win } = await stale({ visitFirst: '/p' });
        let own = false;

        navigator.use(
          defineFeature('test-own', (host) => {
            host.on('own', () => own || undefined);

            return host;
          }),
        );
        own = true;
        win.back();
        await settle();
        expect(fired).toEqual([]);
        answer('/c').open(pageResponse(page('/c')));
        await newer;
        expect(fired).toEqual(['m1 on /c']);
      });

      it('Back to an entry no longer in memory fires the messages of the server’s answer right after its render — before the scroll is restored', async () => {
        const win = new FakeWindow(`${ORIGIN}/a`);
        let requests = 0;

        win.handler = (url) => {
          const path = new URL(url).pathname;

          requests += 1;

          return pageResponse(path === '/a' ? { ...page(path), flash: [message('r')] as never } : page(path));
        };

        const { navigator } = boot(win, page('/a'), { cacheSize: 1 });

        navigator.on('flash', (flash) => win.log.push(`flash ${flash.id}`));
        await navigator.visit('/b');
        await navigator.visit('/c');
        const before = requests;

        win.back();
        await settle();
        win.back();
        await settle();
        expect(requests).toBeGreaterThan(before);
        const log = win.log.slice(win.log.lastIndexOf('render /a'));

        expect(log.indexOf('render /a')).toBe(0);
        expect(log.indexOf('flash r')).toBeGreaterThan(0);
        expect(log.findIndex((entry) => entry.startsWith('scroll '))).toBeGreaterThan(log.indexOf('flash r'));
        expect(log.filter((entry) => entry === 'flash r')).toHaveLength(1);
      });

      it('a visit fires its messages right after its page is drawn — before onSuccess, before the location is written', async () => {
        const win = new FakeWindow(`${ORIGIN}/start`);

        win.handler = (url) => pageResponse({ ...page(new URL(url).pathname), flash: [message('m1')] as never });
        const { navigator } = boot(win, page('/start'));
        const order: string[] = [];

        navigator.on('flash', (flash) => order.push(`${flash.id} at ${new URL(win.current.url).pathname}`));
        await navigator.visit('/p', { onSuccess: () => order.push('success') });
        expect(order).toEqual(['m1 at /start', 'success']);
      });

      /** A revalidation (no render of its own: the page is drawing) brings `m1` while Back draws the page from memory. */
      async function backDrawing() {
        const win = new FakeWindow(`${ORIGIN}/start`);

        win.handler = (url) => {
          const path = new URL(url).pathname;

          return pageResponse(path === '/start' ? { ...page(path), flash: [message('m1')] as never } : page(path));
        };

        const booted = slowBoot(win, page('/start'));
        const fired = watch(booted.navigator, booted.shown);

        booted.navigator.on('flash', (flash) => win.log.push(`flash ${flash.id}`));
        await booted.navigator.visit('/p');
        booted.hold.add('/start');
        win.back();
        await settle();
        expect(booted.held.has('/start')).toBe(true);
        const release = booted.held.get('/start')!;

        await reloadOf(booted.navigator)();
        expect(fired).toEqual([]);

        return { ...booted, win, fired, release };
      }

      it('Back from memory fires what waited while it drew right after its render — before the scroll is restored', async () => {
        const { release, win, fired } = await backDrawing();
        const before = win.log.length;

        release();
        await settle();
        expect(fired).toEqual(['m1 on /start']);
        const log = win.log.slice(before);

        expect(log.indexOf('flash m1')).toBeGreaterThanOrEqual(0);
        expect(log.findIndex((entry) => entry.startsWith('scroll '))).toBeGreaterThan(log.indexOf('flash m1'));
      });

      it('Back from memory landing while a newer visit waits for its answer does not fire what waits — the visit’s page does', async () => {
        const { release, navigator, win, fired } = await backDrawing();

        const open = gate();

        win.handler = (url) => (new URL(url).pathname === '/c' ? open.promise : pageResponse(page('/x')));
        const newer = navigator.visit('/c');

        await settle();
        release();
        await settle();
        expect(fired).toEqual([]);
        open.open(pageResponse(page('/c')));
        await newer;
        expect(fired).toEqual(['m1 on /c']);
      });

      it('a foreground visit cancelled by Back whose request has not ended yet does not hold the messages back', async () => {
        const { navigator, newer, answer, fired, win } = await stale({ visitFirst: '/p' });

        win.back();
        await settle();
        expect(fired).toEqual(['m1 on /start']);
        answer('/c').open(pageResponse(page('/c')));
        await newer;
        expect(fired).toEqual(['m1 on /start']);
        expect(navigator.page.url).toBe('/start');
      });

      it('a feature’s render dropped as stale fires nothing — the messages stay for the page that lands', async () => {
        const win = new FakeWindow(`${ORIGIN}/start`);
        const { navigator, shown } = slowBoot(win, page('/start'));
        const fired = watch(navigator, shown);
        const core = navigator.use(defineFeature('test-core', (host) => host));
        const stale = new AbortController();

        core.inbox.push(message('m1') as never);
        stale.abort();
        await core.draw(core.page, { preserveState: false, signal: stale.signal });
        expect(fired).toEqual([]);
        core.flushFlashWhenIdle();
        expect(fired).toEqual(['m1 on /start']);
      });

      it('a revalidation that lands another page or is cancelled does not fire what waits for a visit under way', async () => {
        const { navigator, newer, answer, fired, win } = await stale();
        const core = navigator.use(defineFeature('test-core', (host) => host));
        const cancelled = new AbortController();

        cancelled.abort();
        expect(await revalidate(core, core.key!, {}, cancelled.signal)).toBe(false);
        expect(fired).toEqual([]);
        win.handler = (url) =>
          new URL(url).pathname === '/c' ? answer('/c').promise : pageResponse(page('/start', {}, 'other/Page'));
        expect(await revalidate(core, core.key!, {}, new AbortController().signal)).toBe(false);
        expect(fired).toEqual([]);
        answer('/c').open(pageResponse(page('/c')));
        await newer;
        expect(fired).toEqual(['m1 on /c']);
      });

      it('a revalidation of an entry that is not on screen does not fire what waits for a visit under way', async () => {
        const { navigator, newer, answer, fired, win } = await stale({ visitFirst: '/p' });
        const core = navigator.use(defineFeature('test-core', (host) => host));
        const startKey = (JSON.parse(win.entries[0]!.state) as { key: string }).key;

        expect(await revalidate(core, startKey, {}, new AbortController().signal)).toBe(true);
        expect(fired).toEqual([]);
        answer('/c').open(pageResponse(page('/c')));
        await newer;
        expect(fired).toEqual(['m1 on /c']);
      });

      it('a revalidation with no visit under way fires the messages of its answer at once', async () => {
        const win = new FakeWindow(`${ORIGIN}/start`);

        win.handler = (url) => pageResponse({ ...page(new URL(url).pathname), flash: [message('r')] as never });
        const { navigator, shown } = slowBoot(win, page('/start'));
        const fired = watch(navigator, shown);

        await reloadOf(navigator)();
        expect(fired).toEqual(['r on /start']);
      });

      it('a revalidation that fails or is cancelled with no visit under way fires what waits in the inbox — once, on the page that stays', async () => {
        const win = new FakeWindow(`${ORIGIN}/start`);
        const { navigator, shown } = slowBoot(win, page('/start'));
        const fired = watch(navigator, shown);
        const core = navigator.use(defineFeature('test-core', (host) => host));
        const cancelled = new AbortController();

        cancelled.abort();
        core.inbox.push(message('m1') as never);
        expect(await revalidate(core, core.key!, {}, cancelled.signal)).toBe(false);
        expect(fired).toEqual(['m1 on /start']);
        // The server cannot be reached: nothing loaded.
        win.handler = () => Promise.reject(new TypeError('offline'));
        core.inbox.push(message('m2') as never);
        expect(await revalidate(core, core.key!, {}, new AbortController().signal)).toBe(false);
        expect(fired).toEqual(['m1 on /start', 'm2 on /start']);
      });

      it('a layer render still under way when Back cancels its visit fires nothing for it — the messages fire once, with the page Back shows', async () => {
        const win = new FakeWindow(`${ORIGIN}/a`);

        win.handler = (url) => {
          const path = new URL(url).pathname;

          if (path === '/b/edit')
            return pageResponse({ ...page(path), layer: { key: 'users/Edit', base: '/b' }, flash: [message('m')] as never });

          return pageResponse(page(path));
        };

        const { navigator, held, hold, shown } = slowBoot(win, page('/a'), { loadLayers: async () => layers });
        const fired = watch(navigator, shown);

        await navigator.visit('/b');
        hold.add('/b');
        const opening = navigator.visit('/b/edit', { layer: true });

        await settle();
        const release = held.get('/b')!;

        hold.delete('/b');
        hold.add('/a');
        win.goTo(win.index - 2);
        await settle();
        expect(held.has('/a')).toBe(true);
        release();
        await opening;
        await settle();
        expect(fired).toEqual([]);
        held.get('/a')!();
        await settle();
        expect(fired).toEqual(['m on /a']);
      });

      it('a revalidation of an entry that is not on screen, with no visit under way, fires what its answer brought — once', async () => {
        const win = new FakeWindow(`${ORIGIN}/start`);

        win.handler = (url) =>
          pageResponse(new URL(url).pathname === '/start' ? { ...page('/start'), flash: [message('r')] as never } : page('/p'));
        const { navigator, shown } = slowBoot(win, page('/start'));
        const fired = watch(navigator, shown);
        const core = navigator.use(defineFeature('test-core', (host) => host));

        await navigator.visit('/p');
        const startKey = (JSON.parse(win.entries[0]!.state) as { key: string }).key;

        expect(await revalidate(core, startKey, {}, new AbortController().signal)).toBe(true);
        expect(fired).toEqual(['r on /p']);
      });

      it('a layer whose render was taken over by a newer visit fires nothing for it — the messages wait for the newer visit’s page, once', async () => {
        const win = new FakeWindow(`${ORIGIN}/slow-p`);
        const open = gate();

        win.handler = (url) => {
          const path = new URL(url).pathname;

          if (path === '/c') return open.promise;

          return pageResponse({
            ...page('/slow-p/edit'),
            layer: { key: 'users/Edit', base: '/slow-p' },
            flash: [message('m')] as never,
          });
        };

        const { navigator, held, shown } = slowBoot(win, page('/slow-p'), { loadLayers: async () => layers });
        const fired = watch(navigator, shown);
        const older = navigator.visit('/slow-p/edit', { layer: true });

        await settle();
        expect(held.has('/slow-p')).toBe(true);
        const newer = navigator.visit('/c');

        await settle();
        held.get('/slow-p')!();
        await older;
        await settle();
        expect(fired).toEqual([]);
        open.open(pageResponse(page('/c')));
        await newer;
        expect(fired).toEqual(['m on /c']);
      });

      it('Back that cuts a page draw short and shows only layers fires what waited while it drew — when the draw ends', async () => {
        const win = new FakeWindow(`${ORIGIN}/start`);

        win.handler = (url) => {
          const path = new URL(url).pathname;

          if (path === '/start/edit') return pageResponse({ ...page(path), layer: { key: 'users/Edit', base: '/start' } });

          return pageResponse(path === '/start' ? { ...page(path), flash: [message('m1')] as never } : page(path));
        };

        const { navigator, held, hold, shown } = slowBoot(win, page('/start'), { loadLayers: async () => layers });
        const fired = watch(navigator, shown);

        await navigator.visit('/start/edit', { layer: true });
        await navigator.visit('/p');
        hold.add('/start');
        // Back to the layer's entry: its page comes from memory — the draw is held.
        win.back();
        await settle();
        expect(held.has('/start')).toBe(true);
        const release = held.get('/start')!;

        await reloadOf(navigator)();
        expect(fired).toEqual([]);
        hold.delete('/start');
        // Back to the page's own entry: only the layers change, no draw by the navigator — the one held is aborted.
        win.back();
        await settle();
        expect(fired).toEqual([]);
        release();
        await settle();
        expect(fired).toEqual(['m1 on /start']);
      });

      /** An instant visit to `/c` (gated) from `/start`: its placeholder is what was rendered last. */
      async function placeholderUp({ fragment = false } = {}) {
        const win = new FakeWindow(`${ORIGIN}/start`);
        const answers = new Map<string, ReturnType<typeof gate>>();
        const answer = (path: string) => answers.get(path) ?? answers.set(path, gate()).get(path)!;

        win.handler = (url) => answer(new URL(url).pathname).promise;

        const booted = slowBoot(win, page('/start'));
        const fired = watch(booted.navigator, booted.shown);
        const core = booted.navigator.use(defineFeature('test-core', (host) => host));

        booted.navigator.use(instant);
        if (fragment) {
          // A fragment link's entry (`null` state) after the page's own, and on it.
          win.entries.push(new FakeEntry(`${ORIGIN}/start#links`));
          win.forward();
          await settle();
        }

        const visit = booted.navigator.visit('/c', { instant: { component: 'C' } });

        await settle();
        expect(booted.shown).toEqual(['/c']);

        return { ...booted, win, core, fired, visit, answer };
      }

      it('a message waiting when an instant visit fails fires once on the page that stays — not on the placeholder', async () => {
        const { core, visit, answer, fired } = await placeholderUp();

        core.inbox.push(message('m1') as never);
        answer('/c').reject(new TypeError('offline'));
        await visit;
        await settle();
        expect(fired).toEqual(['m1 on /start']);
      });

      it('a message an action held during an instant visit that fails fires once on the page that stays', async () => {
        const { core, visit, answer, fired } = await placeholderUp();

        actionHost(core).flash([message('a') as never]);
        expect(fired).toEqual([]);
        answer('/c').reject(new TypeError('offline'));
        await visit;
        await settle();
        expect(fired).toEqual(['a on /start']);
      });

      it('the messages of an instant visit’s failure page fire on the page that stays — not on the placeholder', async () => {
        const { visit, answer, fired } = await placeholderUp();
        const failure = { ...page('/c'), flash: [message('m1')] as never };

        answer('/c').open(new Response(JSON.stringify(failure), { status: 500, headers: { [PAGE_HEADER]: PROTOCOL_VERSION } }));
        await visit;
        await settle();
        expect(fired).toEqual(['m1 on /start']);
      });

      it('while the page under a failed instant visit is still being redrawn, an action ending meanwhile does not fire', async () => {
        const { core, hold, held, visit, answer, fired } = await placeholderUp();

        core.inbox.push(message('m1') as never);
        hold.add('/start');
        answer('/c').reject(new TypeError('offline'));
        await visit;
        await settle();
        expect(held.has('/start')).toBe(true);
        actionHost(core).flash([message('a') as never]);
        expect(fired).toEqual([]);
        held.get('/start')!();
        await settle();
        expect(fired).toEqual(['m1 on /start', 'a on /start']);
      });

      it('a redraw that rejects after a failed instant visit does not hold the message back — it fires once', async () => {
        const { core, broken, visit, answer, fired } = await placeholderUp();
        // The redraw's rejection is meant to stay unhandled: it reaches the app's error reporting. This one is taken here,
        // every other one still reaches the runner.
        const others = process.listeners('unhandledRejection');
        const rejected: unknown[] = [];

        process.removeAllListeners('unhandledRejection');
        process.on('unhandledRejection', (reason, promise) => {
          if (reason instanceof Error && reason.message === 'view code gone') rejected.push(reason);
          else for (const other of others) other(reason, promise);
        });
        try {
          core.inbox.push(message('m1') as never);
          broken.add('/start');
          answer('/c').reject(new TypeError('offline'));
          await visit;
          await settle();
          await settle();
          expect(rejected).toHaveLength(1);
          expect(fired).toEqual(['m1 on /c']);
        } finally {
          process.removeAllListeners('unhandledRejection');
          for (const other of others) process.on('unhandledRejection', other);
        }
      });

      it('an instant visit that lands fires its messages with its page', async () => {
        const { visit, answer, fired } = await placeholderUp();

        answer('/c').open(pageResponse({ ...page('/d'), flash: [message('m1')] as never }));
        await visit;
        expect(fired).toEqual(['m1 on /d']);
      });

      it('after an instant visit landed, a later message fires — the placeholder holds nothing any more', async () => {
        const { core, visit, answer, fired } = await placeholderUp();

        answer('/c').open(pageResponse(page('/d')));
        await visit;
        await settle();
        actionHost(core).flash([message('a') as never]);
        expect(fired).toEqual(['a on /d']);
      });

      it('Back from memory during an instant visit fires what waits on that page — and a later message too', async () => {
        const win = new FakeWindow(`${ORIGIN}/start`);
        const open = gate();

        win.handler = (url) => {
          const path = new URL(url).pathname;

          return path === '/c' ? open.promise : pageResponse(page(path));
        };

        const { navigator, shown } = slowBoot(win, page('/start'));
        const fired = watch(navigator, shown);
        const core = navigator.use(defineFeature('test-core', (host) => host));

        navigator.use(instant);
        await navigator.visit('/b');
        const visit = navigator.visit('/c', { instant: { component: 'C' } });

        await settle();
        core.inbox.push(message('m1') as never);
        win.back();
        await settle();
        open.open(pageResponse(page('/c')));
        await visit;
        await settle();
        expect(fired).toEqual(['m1 on /start']);
        actionHost(core).flash([message('a') as never]);
        expect(fired).toEqual(['m1 on /start', 'a on /start']);
      });

      it('Back to an evicted entry during an instant visit, overtaken by a visit that fails, does not hold messages for good', async () => {
        const win = new FakeWindow(`${ORIGIN}/a`);
        const gates = new Map<string, ReturnType<typeof gate>>();
        const gated = new Set<string>();

        win.handler = (url) => {
          const path = new URL(url).pathname;

          if (!gated.has(path)) return pageResponse(page(path));
          const held = gate();

          gates.set(path, held);

          return held.promise;
        };

        const { navigator, shown } = slowBoot(win, page('/a'), { cacheSize: 1 });
        const fired = watch(navigator, shown);
        const core = navigator.use(defineFeature('test-core', (host) => host));

        navigator.use(instant);
        await navigator.visit('/b');
        await navigator.visit('/c');
        gated.add('/b').add('/d').add('/e');
        void navigator.visit('/d', { instant: { component: 'D' } });
        await settle();
        core.inbox.push(message('m1') as never);
        win.back();
        await settle();
        // The entry's page is asked for again.
        expect(gates.has('/b')).toBe(true);
        gates.get('/d')!.reject(new DOMException('aborted', 'AbortError'));
        await settle();
        expect(fired).toEqual([]);
        const failing = navigator.visit('/e');

        await settle();
        expect(fired).toEqual([]);
        gates.get('/e')!.reject(new TypeError('offline'));
        await failing;
        await settle();
        // The placeholder stays on screen because nothing draws after it — the point here is that the message is not withheld.
        expect(fired).toEqual(['m1 on /d']);
        actionHost(core).flash([message('a') as never]);
        expect(fired).toEqual(['m1 on /d', 'a on /d']);
      });

      it('Forward to a layer no longer in memory during an instant visit, its request failing, does not hold messages for good', async () => {
        const win = new FakeWindow(`${ORIGIN}/a`);
        const gates = new Map<string, ReturnType<typeof gate>>();
        const gated = new Set<string>();

        win.handler = (url) => {
          const path = new URL(url).pathname;

          if (gated.has(path)) {
            const held = gate();

            gates.set(path, held);

            return held.promise;
          }

          return pageResponse(path === '/a/edit' ? { ...page(path), layer: { key: 'users/Edit', base: '/a' } } : page(path));
        };

        const { navigator, shown } = slowBoot(win, page('/a'), { loadLayers: async () => layers });
        const fired = watch(navigator, shown);
        const core = navigator.use(defineFeature('test-core', (host) => host));

        navigator.use(instant);
        await navigator.visit('/a/edit', { layer: true });
        // Closed, it is forgotten: Forward asks the server again.
        await navigator.layers[0]!.close();
        await settle();
        gated.add('/a/edit').add('/d');
        void navigator.visit('/d', { instant: { component: 'D' } });
        await settle();
        core.inbox.push(message('m1') as never);
        win.forward();
        await settle();
        expect(gates.has('/a/edit')).toBe(true);
        gates.get('/d')!.reject(new DOMException('aborted', 'AbortError'));
        await settle();
        expect(fired).toEqual([]);
        gates.get('/a/edit')!.reject(new TypeError('offline'));
        await settle();
        // The placeholder stays on screen because nothing draws after it — the point here is that the message is not withheld.
        expect(fired).toEqual(['m1 on /d']);
        actionHost(core).flash([message('a') as never]);
        expect(fired).toEqual(['m1 on /d', 'a on /d']);
      });

      it.runIf(path === 'history')(
        'Back from a fragment’s entry during an instant visit, without layers, does not hold messages for good',
        async () => {
          const { win, core, visit, answer, fired } = await placeholderUp({ fragment: true });

          core.inbox.push(message('m1') as never);
          win.back();
          await settle();
          expect(fired).toEqual([]);
          answer('/c').reject(new DOMException('aborted', 'AbortError'));
          await visit;
          await settle();
          // The placeholder stays on screen because nothing draws after it — the point here is that the message is not withheld.
          expect(fired).toEqual(['m1 on /c']);
          actionHost(core).flash([message('a') as never]);
          expect(fired).toEqual(['m1 on /c', 'a on /c']);
        },
      );

      it('a redraw ending after a newer instant visit showed its placeholder does not let messages fire over it', async () => {
        const { navigator, core, hold, held, visit, answer, fired } = await placeholderUp();

        hold.add('/start');
        answer('/c').reject(new TypeError('offline'));
        await visit;
        await settle();
        const older = held.get('/start')!;
        const newer = navigator.visit('/e', { instant: { component: 'E' } });

        await settle();
        older();
        await settle();
        core.inbox.push(message('m1') as never);
        answer('/e').reject(new TypeError('offline'));
        await newer;
        await settle();
        expect(fired).toEqual([]);
        held.get('/start')!();
        await settle();
        expect(fired).toEqual(['m1 on /start']);
      });
    });

    it('keeps a background visit from landing while the newest draw is still held — a stale draw ending does not end it', async () => {
      const win = new FakeWindow(`${ORIGIN}/start`);

      win.handler = (url) => pageResponse(page(new URL(url).pathname));
      const { navigator, held, shown } = slowBoot(win, page('/start'));

      const stale = navigator.visit('/slow-a');

      await settle();
      const newest = navigator.visit('/slow-b');

      await settle();
      held.get('/slow-a')!();
      expect(await stale).toBeUndefined();

      expect(await navigator.visit('/start', { async: true })).toBeUndefined();
      expect(shown).toEqual([]);

      held.get('/slow-b')!();
      expect((await newest)?.url).toBe('/slow-b');
    });

    it('does not cancel a visit when a layer closes (Escape) while its view is loading — the page lands', async () => {
      const win = new FakeWindow(`${ORIGIN}/start`);

      win.handler = (url) => {
        const path = new URL(url).pathname;

        return pageResponse(path === '/edit' ? { ...page(path), layer: { key: path, base: '/start' } } : page(path));
      };

      const { navigator, held, shown } = slowBoot(win, page('/start'));
      const { events } = record(navigator);

      await navigator.visit('/edit', { layer: true });
      expect(navigator.layers).toHaveLength(1);

      const visit = navigator.visit('/slow-a');

      await settle();
      expect(held.has('/slow-a')).toBe(true);
      await navigator.layers[0]!.close();
      await settle();

      held.get('/slow-a')!();
      const landed = await visit;

      await settle();
      expect(landed?.url).toBe('/slow-a');
      expect(shown.at(-1)).toBe('/slow-a');
      expect(win.current.url).toBe(`${ORIGIN}/slow-a`);
      expect(events).toContain('success /slow-a');
    });

    it('reports start and finish of a visit — per visit too', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () => pageResponse(page('/b'));
      const { navigator } = boot(win, page('/a'));
      const { events } = record(navigator);
      const own: string[] = [];

      await navigator.visit('/b', {
        onStart: () => own.push('start'),
        onSuccess: () => own.push('success'),
        onError: () => own.push('error'),
        onException: () => own.push('exception'),
        onFinish: () => own.push('finish'),
      });
      expect(events).toEqual(['start get /b', 'success /b', 'finish /b']);
      expect(own).toEqual(['start', 'success', 'finish']);
    });

    it('reports validation errors as `error` — the page with them is shown', async () => {
      const win = new FakeWindow(`${ORIGIN}/edit`);

      // A failed form: the server redirects back, the page carries the errors.
      win.handler = () => pageResponse(page('/edit', { errors: { name: ['The name is required.'] } }));
      const { navigator, visible } = boot(win, page('/edit', { errors: {} }));
      const { events } = record(navigator);
      const own: unknown[] = [];
      const shown = await navigator.visit('/edit', {
        method: 'put',
        data: { name: '' },
        onError: (errors) => void own.push(errors),
        onSuccess: () => void own.push('success'),
      });

      expect(events).toEqual(['start put /edit', 'error name', 'finish /edit']);
      expect(own).toEqual([{ name: ['The name is required.'] }]);
      expect(shown).toBe(visible());
    });

    it('turns a network failure into an exception event — not a rejection — and leaves page and history as they are', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () => {
        throw new TypeError('Failed to fetch');
      };

      const { navigator, shown } = boot(win, page('/a'));
      const { events, errors } = record(navigator);
      const own: VisitError[] = [];
      const invalid: unknown[] = [];

      await expect(
        navigator.visit('/b', {
          onException: (exception) => void own.push(exception),
          onError: (errors) => void invalid.push(errors),
        }),
      ).resolves.toBeUndefined();
      expect(invalid).toEqual([]);
      expect(events).toEqual(['start get /b', 'exception network', 'finish /b']);
      expect(errors[0]).toMatchObject({ type: 'network', visit: { url: '/b', method: 'get' }, cause: expect.any(TypeError) });
      expect(own).toEqual(errors);
      expect(shown).toEqual([]);
      expect(win.entries.map((entry) => entry.url)).toEqual([`${ORIGIN}/a`]);
      expect(win.loads).toEqual([]);
    });

    it('reports a 5xx with the server’s error page — the page on screen stays, no history entry', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);
      const errorPage = page(
        '/b',
        { status: 500, title: 'Server Error', message: 'boom', exception: { name: 'Error', message: 'boom', stack: '…' } },
        'system/errors/Error',
      );

      win.handler = () => new Response(JSON.stringify(errorPage), { status: 500, headers: { [PAGE_HEADER]: PROTOCOL_VERSION } });
      const { navigator, shown } = boot(win, page('/a'));
      const { events, errors } = record(navigator);

      expect(await navigator.visit('/b', { method: 'post', data: { name: 'Ada' } })).toBeUndefined();
      expect(events).toEqual(['start post /b', 'exception server', 'finish /b']);
      expect(errors[0]).toMatchObject({ type: 'server', status: 500, page: pageInfo(errorPage), html: undefined });
      // @ts-expect-error `version` is a wire field: apps use `useNewVersion()` / `on('version')`
      void failure(errors[0])!.page!.version;
      expect(Object.keys(failure(errors[0])!.page!).sort()).toEqual(['component', 'props', 'url']);
      expect(shown).toEqual([]);
      expect(win.entries).toHaveLength(1);
    });

    it('gives callbacks and listeners the page as PageInfo — no wire fields', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () => pageResponse(page('/b'));
      const { navigator } = boot(win, page('/a'));
      const seen: object[] = [];

      navigator.on('success', (next) => {
        // @ts-expect-error `version` is a wire field: apps use `useNewVersion()` / `on('version')`
        void next.version;
        // @ts-expect-error `deferredProps` is a wire field: apps use `<Deferred>` / `<WhenVisible>`
        void next.deferredProps;
        seen.push(next);
      });
      await navigator.visit('/b', {
        onSuccess: (next) => {
          // @ts-expect-error `layers` is a wire field: apps use `useLayer()`
          void next.layers;
          seen.push(next);
        },
      });
      expect(seen).toHaveLength(2);
      for (const next of seen) expect(Object.keys(next)).not.toContain('version');
      expect(seen[0]).toEqual(pageInfo(page('/b')));
    });

    /** A page answered with `status`; `marked` as the server marks its exception handler's page on the answer to a write. */
    const answered = (next: PageObject, status: number, marked = true) =>
      new Response(JSON.stringify(next), {
        status,
        headers: { [PAGE_HEADER]: PROTOCOL_VERSION, ...(marked ? { [ERROR_HEADER]: '1' } : {}) },
      });
    const errorPage = (status: number) => page('/b', { status, title: 'Refused' }, 'system/errors/Error');

    it.each([403, 404, 413, 419, 429])(
      'reports a write the server refused with its error page (%i) as an exception — nothing of it is placed',
      async (status) => {
        const win = new FakeWindow(`${ORIGIN}/a`);

        win.handler = () => answered(errorPage(status), status);
        const { navigator, shown } = boot(win, page('/a'));
        const { events, errors } = record(navigator);

        await expect(navigator.visit('/b', { method: 'post', data: { name: 'Ada' } })).resolves.toBeUndefined();
        expect(events).toEqual(['start post /b', 'exception server', 'finish /b']);
        expect(errors[0]).toMatchObject({ type: 'server', status, page: pageInfo(errorPage(status)), html: undefined });
        expect(shown).toEqual([]);
        expect(win.entries.map((entry) => entry.url)).toEqual([`${ORIGIN}/a`]);
        expect(win.loads).toEqual([]);
      },
    );

    it('fires the flash message of a refused write once', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);
      const toast = { id: 'm', key: 'toast', data: { message: 'No.' } };

      win.handler = () => answered({ ...errorPage(403), flash: [toast] as never }, 403);
      const { navigator } = boot(win, page('/a'));
      const fired: string[] = [];
      const { events } = record(navigator);

      navigator.on('flash', (flash) => fired.push(flash.id));
      await navigator.visit('/b', { method: 'post' });
      await settle();
      expect(events).toEqual(['start post /b', 'exception server', 'finish /b']);
      expect(fired).toEqual(['m']);
    });

    it('a 403 error page to a POST without the mark (older server) lands as a page with success, as today', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () => answered(errorPage(403), 403, false);
      const { navigator, visible } = boot(win, page('/a'));
      const { events } = record(navigator);

      await navigator.visit('/b', { method: 'post' });
      expect(events).toEqual(['start post /b', 'success /b', 'finish /b']);
      expect(visible().component).toBe('system/errors/Error');
    });

    it.each([
      ['an unmarked 402 page', 'post', 402, {}, false, 'success /b'],
      ['an unmarked 409 page', 'post', 409, {}, false, 'success /b'],
      ['a marked page with errors', 'post', 422, { errors: { name: ['Taken.'] } }, true, 'error name'],
      ['a marked page with a conflict', 'post', 409, { _conflict: { message: 'Stale.' } }, true, 'success /b'],
      ['a marked 404 answering a GET', 'get', 404, {}, true, 'success /b'],
    ] as const)('shows %s as a page that landed', async (_case, method, status, props, marked, outcome) => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () => {
        const response = answered(page('/b', props), status, marked);

        // A conflict's answer is marked by its own header as well; the client reads the prop.
        if ('_conflict' in props) response.headers.set(CONFLICT_HEADER, '1');

        return response;
      };

      const { navigator, visible } = boot(win, page('/a'));
      const { events } = record(navigator);

      await navigator.visit('/b', { method });
      expect(events).toEqual([`start ${method} /b`, outcome, 'finish /b']);
      expect(visible().url).toBe('/b');
    });

    it('shows the unmarked error page a redirect after a write led to, with success', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () => {
        const response = answered(page('/forbidden', {}, 'system/errors/Error'), 403, false);

        Object.defineProperty(response, 'redirected', { value: true });
        Object.defineProperty(response, 'url', { value: `${ORIGIN}/forbidden` });

        return response;
      };

      const { navigator, visible } = boot(win, page('/a'));
      const { events } = record(navigator);

      await navigator.visit('/b', { method: 'post' });
      expect(events).toEqual(['start post /b', 'success /b', 'finish /b']);
      expect(visible().url).toBe('/forbidden');
    });

    it('hands plain HTML of a 5xx (a proxy, say) to the exception event instead of loading it', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () => new Response('<h1>502 Bad Gateway</h1>', { status: 502, headers: { 'content-type': 'text/html' } });
      const { navigator } = boot(win, page('/a'));
      const { errors } = record(navigator);

      await navigator.visit('/b');
      expect(errors[0]).toMatchObject({ type: 'server', status: 502, page: undefined, html: '<h1>502 Bad Gateway</h1>' });
      expect(win.loads).toEqual([]);
    });

    it('keeps the page when the answer to a form is no page — a proxy’s 413 as HTML, a 429 as JSON — and loads nothing', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () =>
        new Response('<h1>413 Payload Too Large</h1>', { status: 413, headers: { 'content-type': 'text/html' } });
      const { navigator, shown } = boot(win, page('/a'));
      const { events, errors } = record(navigator);

      expect(await navigator.visit('/b', { method: 'post', data: { name: 'Ada' } })).toBeUndefined();
      expect(events).toEqual(['start post /b', 'exception server', 'finish /b']);
      expect(errors[0]).toMatchObject({ type: 'server', status: 413, page: undefined, html: '<h1>413 Payload Too Large</h1>' });

      win.handler = () => new Response('{"error":"slow down"}', { status: 429, headers: { 'content-type': 'application/json' } });
      await navigator.visit('/b', { method: 'post', data: { name: 'Ada' } });
      expect(errors[1]).toMatchObject({ type: 'server', status: 429, page: undefined, html: undefined });

      // A 2xx that is no page (an API route) is no page to show either.
      win.handler = () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
      await navigator.visit('/b', { method: 'post' });
      expect(errors[2]).toMatchObject({ type: 'server', status: 200, page: undefined, html: undefined });

      expect(win.loads).toEqual([]);
      expect(shown).toEqual([]);
      expect(win.entries).toHaveLength(1);
    });

    it('loads a download a write redirected to — fetch path and upload path — instead of reporting an exception', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () => {
        const response = new Response('%PDF-1.7', {
          status: 200,
          headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment' },
        });

        Object.defineProperty(response, 'redirected', { value: true });
        Object.defineProperty(response, 'url', { value: `${ORIGIN}/files/notes.pdf` });

        return response;
      };

      const { navigator } = boot(win, page('/a'));
      const { errors } = record(navigator);

      await navigator.visit('/export', { method: 'post' });
      expect(errors).toEqual([]);
      expect(win.loads).toEqual([`assign ${ORIGIN}/files/notes.pdf`]);

      // Over XHR (an upload) the response is rebuilt: `redirected` is false, only its URL differs from the write's.
      const upload = new FakeWindow(`${ORIGIN}/a`);

      upload.XMLHttpRequest = class FakeXhr extends EventTarget {
        readonly upload = new EventTarget();
        status = 0;
        statusText = '';
        responseText = '';
        responseURL = '';
        open() {}
        setRequestHeader() {}
        getAllResponseHeaders() {
          return 'content-type: application/pdf\r\n';
        }

        abort() {}
        send() {
          Object.assign(this, { status: 200, responseText: '%PDF-1.7', responseURL: `${ORIGIN}/files/notes.pdf` });
          this.dispatchEvent(new Event('load'));
        }
      } as never;
      const second = boot(upload, page('/a'));
      const seen = record(second.navigator);
      const data = new FormData();

      data.append('file', new Blob(['…']), 'f.txt');
      await second.navigator.visit('/export', { method: 'post', data, onProgress: () => {} });
      expect(seen.errors).toEqual([]);
      expect(upload.loads).toEqual([`assign ${ORIGIN}/files/notes.pdf`]);
    });

    it('still loads a read’s answer that is no page (a download) fully', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () => new Response('%PDF-1.7', { headers: { 'content-type': 'application/pdf' } });
      const { navigator } = boot(win, page('/a'));
      const { errors } = record(navigator);

      await navigator.visit('/report.pdf');
      expect(errors).toEqual([]);
      expect(win.loads).toEqual([`assign ${ORIGIN}/report.pdf`]);
    });

    it('shows 4xx pages as pages (404, 403) — they are answers, not failures', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () =>
        new Response(JSON.stringify(page('/missing', { status: 404 }, 'system/errors/Error')), {
          status: 404,
          headers: { [PAGE_HEADER]: PROTOCOL_VERSION },
        });
      const { navigator, visible } = boot(win, page('/a'));
      const { errors } = record(navigator);

      await navigator.visit('/missing');
      expect(errors).toEqual([]);
      expect(visible().component).toBe('system/errors/Error');
    });

    it('cancels the older of two visits — the newer one wins', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = (url, init) =>
        url.endsWith('/slow')
          ? new Promise((_resolve, reject) =>
              init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
            )
          : pageResponse(page('/fast'));
      const { navigator, visible } = boot(win, page('/a'));
      const { events } = record(navigator);
      const own: string[] = [];
      const slow = navigator.visit('/slow', { onCancel: () => own.push('cancelled') });

      await navigator.visit('/fast');
      expect(await slow).toBeUndefined();
      expect(events).toEqual([
        'start get /slow',
        'start get /fast',
        'cancel /slow',
        'finish /slow',
        'success /fast',
        'finish /fast',
      ]);
      expect(own).toEqual(['cancelled']);
      expect(visible().url).toBe('/fast');
    });

    it('reports the upload progress of FormData — over XHR, the page headers included', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);
      const sent: { method: string; url: string; headers: Record<string, string>; body: unknown }[] = [];

      win.XMLHttpRequest = class FakeXhr extends EventTarget {
        readonly upload = new EventTarget();
        status = 0;
        statusText = '';
        responseText = '';
        responseURL = '';
        #request = { method: '', url: '', headers: {} as Record<string, string> };
        open(method: string, url: string) {
          this.#request = { method, url, headers: {} };
        }

        setRequestHeader(name: string, value: string) {
          this.#request.headers[name] = value;
        }

        getAllResponseHeaders() {
          return `content-type: application/json\r\n${PAGE_HEADER}: ${PROTOCOL_VERSION}\r\n`;
        }

        abort() {}
        send(body: unknown) {
          sent.push({ ...this.#request, body });
          for (const loaded of [250, 1000])
            this.upload.dispatchEvent(Object.assign(new Event('progress'), { loaded, total: 1000, lengthComputable: true }));
          Object.assign(this, {
            status: 200,
            responseText: JSON.stringify(page('/a', { uploaded: true })),
            responseURL: `${ORIGIN}/a`,
          });
          this.dispatchEvent(new Event('load'));
        }
      } as never;
      const { navigator, visible } = boot(win, page('/a'));
      const { events } = record(navigator);
      const own: number[] = [];
      const data = new FormData();

      data.append('avatar', new Blob(['…'], { type: 'image/png' }), 'avatar.png');

      await navigator.visit('/a', { method: 'post', data, onProgress: (progress) => void own.push(progress.percentage!) });
      expect(events).toEqual(['start post /a', 'progress 25', 'progress 100', 'success /a', 'finish /a']);
      expect(own).toEqual([25, 100]);
      expect(sent[0]).toMatchObject({
        method: 'POST',
        url: `${ORIGIN}/a`,
        headers: { [PAGE_HEADER]: PROTOCOL_VERSION },
        body: data,
      });
      expect(visible().props).toEqual({ uploaded: true });
    });

    it('sends data with a file in it as multipart, nested keys in brackets', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);
      let body: unknown;

      win.handler = (_url, init) => ((body = init.body), pageResponse(page('/a')));
      const { navigator } = boot(win, page('/a'));
      const avatar = new File(['…'], 'avatar.png', { type: 'image/png' });

      await navigator.visit('/a', {
        method: 'post',
        data: { name: 'Ada', public: true, avatar, links: [{ url: 'https://ada.dev' }], note: null },
      });
      expect(body).toBeInstanceOf(FormData);
      const form = body as FormData;

      expect([...form.keys()]).toEqual(['name', 'public', 'avatar', 'links[0][url]', 'note']);
      expect(form.get('public')).toBe('1');
      expect(form.get('avatar')).toBeInstanceOf(File);
      expect(form.get('note')).toBe('');
    });

    it('reload() fetches the current page again in place, keeping the scroll position', async () => {
      const win = new FakeWindow(`${ORIGIN}/a?tab=links`);

      win.handler = () => pageResponse(page('/a?tab=links', { fresh: true }));
      const { navigator, visible } = boot(win, page('/a?tab=links', { fresh: false }));

      win.scroll(400);
      await navigator.reload();
      expect(win.requests.at(-1)).toMatchObject({ url: `${ORIGIN}/a?tab=links`, method: 'GET' });
      expect(visible().props).toEqual({ fresh: true });
      expect(win.entries).toHaveLength(1);
      expect(win.scrollY).toBe(400);
    });
  });

  describe('Navigator — scroll restoration', () => {
    /** Lets the debounced write of the scroll position into the history entry happen. */
    const debounce = () => new Promise((resolve) => setTimeout(resolve, 150));

    it('takes over scroll restoration from the browser', () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      boot(win, page('/a'));
      expect(win.scrollRestoration).toBe('manual');
    });

    it('restores the window and every scroll-region on Back and Forward — new pages start at the top', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.regions = [
        { scrollLeft: 0, scrollTop: 0 },
        { scrollLeft: 0, scrollTop: 0 },
      ];
      win.handler = (url) => pageResponse(page(new URL(url).pathname));
      const { navigator } = boot(win, page('/a'));

      win.scroll(500, 120, 30);
      await navigator.visit('/b');
      expect([win.scrollY, ...win.regions.map((region) => region.scrollTop)]).toEqual([0, 0, 0]);
      win.scroll(300, 40, 0);

      win.back();
      await settle();
      expect([win.scrollY, ...win.regions.map((region) => region.scrollTop)]).toEqual([500, 120, 30]);
      win.forward();
      await settle();
      expect([win.scrollY, ...win.regions.map((region) => region.scrollTop)]).toEqual([300, 40, 0]);
    });

    it('a position still waiting to be saved never lands in the entry Back went to', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () => pageResponse(page('/b'));
      const { navigator } = boot(win, page('/a'));

      win.scroll(500);
      await navigator.visit('/b');
      win.scroll(300); // and Back right away, before the debounced save
      win.back();
      await settle();
      await debounce();
      expect(JSON.parse(win.entries[0]!.state).scroll).toEqual({ x: 0, y: 500 });
      expect(win.scrollY).toBe(500);
    });

    it('writes the position into the entry, so a reload or a session restore comes back to it', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.regions = [{ scrollLeft: 0, scrollTop: 0 }];
      const first = boot(win, page('/a'));

      win.scroll(700, 90);
      await debounce();
      // `scrollRegions` — not `regions`, the name islands' regions (which never go into the entry) would collide with.
      expect(JSON.parse(win.current.state)).toMatchObject({ scroll: { x: 0, y: 700 }, scrollRegions: [{ x: 0, y: 90 }] });
      expect(JSON.parse(win.current.state)).not.toHaveProperty('regions');
      first.stop();

      // Reload: a new document in the same entry, scrolled to the top by the browser (restoration is manual).
      win.scrollTo(0, 0);
      win.regions[0]!.scrollTop = 0;
      boot(win, page('/a'));
      expect(win.scrollY).toBe(700);
      expect(win.regions[0]!.scrollTop).toBe(90);
    });

    it('keeps the position with preserveScroll', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () => pageResponse(page('/a', { saved: true }));
      const { navigator } = boot(win, page('/a'));

      win.scroll(250);
      await navigator.visit('/a', { method: 'put', data: {}, preserveScroll: true });
      expect(win.scrollY).toBe(250);
    });

    it('scrolls only after the page is on screen — render resolves first', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () => pageResponse(page('/b'));
      const order: string[] = [];
      const navigator = new Navigator({
        features: historyFeatures(win),
        initialPage: page('/a'),
        window: Object.assign(win, {
          scrollTo: (x: number, y: number) => (order.push(`scroll ${y}`), FakeWindow.prototype.scrollTo.call(win, x, y)),
        }),
        render: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          order.push('rendered');
        },
      });

      navigator.start();
      win.scroll(500);
      await navigator.visit('/b');
      win.back();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(order).toEqual(['rendered', 'scroll 0', 'rendered', 'scroll 500']);
    });
  });

  describe('Navigator — deferred groups streamed with the document', () => {
    const streamed = (): PageObject => ({
      ...page('/users/1', { name: 'Ada' }),
      deferredProps: { default: ['activity'], slow: ['audit'] },
      streamedProps: ['default'],
    });

    it('does not ask for a group the server streams — it lands what the adapter hands over, once the document has arrived', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);

      win.readyState = 'loading';
      win.handler = () => pageResponse(page('/users/1', { audit: ['log'] }));
      const { navigator, visible } = boot(win, streamed());

      await settle(); // the loading code is a chunk of its own
      // Only the group that is not streamed is asked for.
      expect(win.requests.map((request) => request.headers['x-marmeon-partial-data'])).toEqual(['audit']);
      const landing = navigator.receiveStreamed('default', { props: { activity: ['signed in'] } });

      await settle();
      // Still streaming: an update now would make the adapter render a part that is still on its way in the browser.
      expect(visible().props).not.toHaveProperty('activity');
      win.finishLoading();
      await landing;
      expect(visible().props).toMatchObject({ name: 'Ada', activity: ['signed in'], audit: ['log'] });
      expect(visible().deferredProps).toBeUndefined();
      expect(win.requests).toHaveLength(1);
    });

    it('takes only the props of the group from a streamed block — never its component, URL or other props', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);

      win.handler = () => pageResponse(page('/users/1', { audit: ['log'] }));
      const { navigator, visible } = boot(win, streamed());

      await navigator.receiveStreamed('default', {
        component: 'Admin',
        url: '/admin',
        props: { activity: ['signed in'], name: 'Mallory', audit: ['forged'] },
      } as never);
      await settle();
      expect(visible().component).toBe(page('/users/1', {}).component);
      expect(visible().url).toBe('/users/1');
      expect(visible().props).toMatchObject({ name: 'Ada', activity: ['signed in'], audit: ['log'] });
    });

    it('without streamedProps every group is asked for', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);

      win.handler = () => pageResponse(page('/users/1', {}));
      const { streamedProps: _streamed, ...withoutStreaming } = streamed();

      boot(win, withoutStreaming);
      await settle();
      expect(win.requests.map((request) => request.headers['x-marmeon-partial-data']).sort()).toEqual(['activity', 'audit']);
    });

    it('asks for a streamed group that did not come (null) — and takes nothing for a group it never waited for', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);

      win.handler = () => pageResponse(page('/users/1', { activity: ['fetched'], audit: ['log'] }));
      const { navigator, visible } = boot(win, streamed());

      await navigator.receiveStreamed('default', null);
      await settle();
      expect(win.requests.map((request) => request.headers['x-marmeon-partial-data']).sort()).toEqual(['activity', 'audit']);
      expect(visible().props).toMatchObject({ activity: ['fetched'] });
      await navigator.receiveStreamed('slow', { props: { audit: ['forged'] } });
      expect(visible().props).toMatchObject({ audit: ['log'] });
    });
  });

  describe('Navigator — partial reloads and deferred props', () => {
    /** A response the test lets through when it wants to — a slow server. */
    function gate() {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));

      return { open, opened };
    }

    it('reload({ only }) asks for some props of the page on screen and merges them into it — in memory too, never in the history', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);

      win.handler = () => pageResponse(page('/users/1', { stats: { links: 3 } }));
      const { navigator, visible } = boot(win, page('/users/1', { name: 'Ada', errors: {} }));

      await navigator.reload({ only: ['stats'] });

      expect(win.requests.at(-1)!.headers).toMatchObject({
        [PAGE_HEADER]: PROTOCOL_VERSION,
        'x-marmeon-partial-component': 'pages/Show',
        'x-marmeon-partial-data': 'stats',
      });
      expect(visible().props).toEqual({ name: 'Ada', errors: {}, stats: { links: 3 } });
      expect(win.entries).toHaveLength(1); // a reload replaces
      expect(win.current.state).not.toContain('links');

      // The merged page is the entry's page in memory: away and Back shows it without a request.
      win.handler = () => pageResponse(page('/other'));
      await navigator.visit('/other');
      const requests = win.requests.length;

      win.back();
      await settle();
      expect(visible().props).toEqual({ name: 'Ada', errors: {}, stats: { links: 3 } });
      expect(win.requests.length).toBe(requests);
    });

    it('sends except, and merges nothing when another page comes back (a redirect to the login)', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);

      win.handler = () => pageResponse(page('/login', { status: null }, 'auth/Login'));
      const { navigator, visible } = boot(win, page('/users/1', { name: 'Ada' }));

      await navigator.reload({ except: ['others'] });
      expect(win.requests.at(-1)!.headers).toMatchObject({
        'x-marmeon-partial-component': 'pages/Show',
        'x-marmeon-partial-except': 'others',
      });
      expect(win.requests.at(-1)!.headers).not.toHaveProperty('x-marmeon-partial-data');
      expect(visible()).toMatchObject({ component: 'auth/Login', props: { status: null } });
    });

    it('appends merge props, merges deepMerge props all the way down — unless reset', async () => {
      const win = new FakeWindow(`${ORIGIN}/people`);
      const initial = {
        ...page('/people', { links: [1, 2], feed: { data: [1], meta: { page: 1 } }, total: 4 }),
        mergeProps: ['links'],
        deepMergeProps: ['feed'],
      };

      win.handler = () =>
        pageResponse({
          ...page('/people?page=2', { links: [3, 4], feed: { data: [2], meta: { page: 2 } } }),
          mergeProps: ['links'],
          deepMergeProps: ['feed'],
        });
      const { navigator, visible } = boot(win, initial);

      await navigator.visit('/people?page=2', {
        only: ['links', 'feed'],
        preserveState: true,
        preserveScroll: true,
        replace: true,
      });
      expect(visible().props).toEqual({ links: [1, 2, 3, 4], feed: { data: [1, 2], meta: { page: 2 } }, total: 4 });
      expect(visible().url).toBe('/people?page=2');

      await navigator.visit('/people?page=2', { only: ['links'], reset: ['links'], replace: true });
      expect(visible().props.links).toEqual([3, 4]);
    });

    it('a deferred prop does not hold up the first render: the page is shown without it, the group is loaded after', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);
      const slow = gate();

      win.handler = async () => {
        await slow.opened; // the server takes its time

        return pageResponse(page('/users/1', { activity: ['signed in'], errors: { stale: ['from the request before'] } }));
      };

      const events: string[] = [];
      const shown: PageObject[] = [];
      const navigator = new Navigator({
        features: historyFeatures(win),
        initialPage: { ...page('/users/1', { name: 'Ada', errors: {} }), deferredProps: { default: ['activity'] } },
        window: win,
        render: async (next) => void shown.push(next),
      });

      navigator.on('start', (visit) => events.push(`start${visit.async ? ' async' : ''}`));
      navigator.on('success', () => events.push('success'));
      navigator.on('finish', (visit) => events.push(`finish${visit.async ? ' async' : ''}`));
      navigator.start();
      await settle(); // the loading code is a chunk of its own

      // The server-rendered page is on screen, without `activity`; the request for it is out.
      expect(shown).toEqual([]);
      expect(navigator.page.props).not.toHaveProperty('activity');
      expect(win.requests).toHaveLength(1);
      expect(win.requests[0]!.headers).toMatchObject({
        'x-marmeon-partial-component': 'pages/Show',
        'x-marmeon-partial-data': 'activity',
      });

      slow.open();
      await settle();
      // Only the group's props landed — the `always` errors of that request did not overwrite the page's.
      expect(shown.at(-1)!.props).toEqual({ name: 'Ada', errors: {}, activity: ['signed in'] });
      expect(shown.at(-1)!.deferredProps).toBeUndefined();
      expect(events).toEqual(['start async', 'finish async']); // a background request: no success of a visit
    });

    it('loads groups in parallel, and lands a group in the page it was for — also after leaving it', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);
      const slow = gate();

      win.handler = async (url, init) => {
        const asked = (init.headers as Record<string, string>)['x-marmeon-partial-data'];

        if (asked === 'audit') await slow.opened;
        if (asked === undefined) return pageResponse(page('/other', { other: true }, 'pages/Other'));

        return pageResponse(page('/users/1', asked === 'audit' ? { audit: ['log'] } : { activity: ['a'], teams: ['t'] }));
      };

      const { navigator, visible } = boot(win, {
        ...page('/users/1', { name: 'Ada' }),
        deferredProps: { default: ['activity', 'teams'], slow: ['audit'] },
      });

      await settle();
      expect(win.requests.map((request) => request.headers['x-marmeon-partial-data'])).toEqual(['activity,teams', 'audit']);
      await settle();
      expect(visible().props).toEqual({ name: 'Ada', activity: ['a'], teams: ['t'] });
      expect(visible().deferredProps).toEqual({ slow: ['audit'] });

      // Away before the slow group is there: the visit is not held up, and the group lands in the page left.
      await navigator.visit('/other');
      expect(visible().props).toEqual({ other: true });
      slow.open();
      await settle();
      expect(visible().props).toEqual({ other: true });
      const requests = win.requests.length;

      win.back();
      await settle();
      expect(visible().props).toEqual({ name: 'Ada', activity: ['a'], teams: ['t'], audit: ['log'] });
      expect(win.requests.length).toBe(requests); // complete in memory — nothing to load again
    });

    it('drops deferred props for a URL the entry no longer shows (a replacing visit to another user)', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);
      const slow = gate();

      win.handler = async (url, init) => {
        if ((init.headers as Record<string, string>)['x-marmeon-partial-data'] === 'activity') {
          await slow.opened;

          return pageResponse(page('/users/1', { activity: ['of user 1'] }));
        }

        return pageResponse(page('/users/2', { name: 'Grace' }));
      };

      const { navigator, visible } = boot(win, {
        ...page('/users/1', { name: 'Ada' }),
        deferredProps: { default: ['activity'] },
      });

      await navigator.visit('/users/2', { replace: true });
      slow.open();
      await settle();
      expect(visible().props).toEqual({ name: 'Grace' });
    });

    it('lands nothing in a document left for a full page load (signed out while a group was loading) — and aborts it', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);
      const slow = gate();
      let signal: AbortSignal | undefined;

      win.handler = async (url, init) => {
        if ((init.headers as Record<string, string>)['x-marmeon-partial-data'] === 'activity') {
          signal = init.signal ?? undefined;
          await slow.opened;

          return pageResponse(page('/users/1', { activity: ['of ada'] }));
        }

        return new Response(null, { status: 409, headers: { [LOCATION_HEADER]: `${ORIGIN}/login` } });
      };

      const { navigator, shown } = boot(win, { ...page('/users/1', { name: 'Ada' }), deferredProps: { default: ['activity'] } });

      await settle(); // the loading code is a chunk of its own: the group's request is out
      await navigator.visit('/logout', { method: 'post' });
      expect(win.loads).toEqual([`assign ${ORIGIN}/login`]);
      expect(signal?.aborted).toBe(true);
      slow.open();
      await settle();
      expect(shown).toEqual([]);
    });

    it('loads the deferred props of a page a visit arrives at — and of one Back brings from the server', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = (url, init) =>
        (init.headers as Record<string, string>)['x-marmeon-partial-data'] === 'activity'
          ? pageResponse(page('/users/1', { activity: ['x'] }))
          : pageResponse({ ...page('/users/1', { name: 'Ada' }), deferredProps: { default: ['activity'] } });
      const { navigator, visible } = boot(win, page('/a'));

      await navigator.visit('/users/1');
      await settle();
      expect(visible().props).toEqual({ name: 'Ada', activity: ['x'] });
      expect(win.requests.map((request) => request.headers['x-marmeon-partial-data'])).toEqual([undefined, 'activity']);
    });
  });

  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));

    return { open, opened };
  }

  const purpose = (request: { headers: Record<string, string> }) => request.headers.purpose;

  describe('Navigator — a visit’s optimistic patches', () => {
    /** A target that keeps its own patches (a layer, an island) — recording what the core does with them. */
    function target() {
      const calls: string[] = [];
      let next = 0;
      const patchTarget: PatchTarget = {
        add: () => (calls.push('add'), ++next),
        settle: (ids, commit, options) =>
          void calls.push(`settle ${ids.join(',')} ${commit ? 'commit' : 'drop'}${options?.quiet ? ' quiet' : ''}`),
        revalidate: async () => undefined,
      };

      return { calls, patchTarget };
    }

    it('the core shows them while the visit is under way, and takes them out with its answer — no feature attached', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);
      const slow = gate();

      win.handler = async () => (await slow.opened, pageResponse(page('/users/1', { name: 'Grace' })));
      const { navigator } = boot(win, page('/users/1'), { features: [] });
      const { calls, patchTarget } = target();
      const visiting = navigator.visit('/users/1', {
        method: 'put',
        data: {},
        optimistic: { target: patchTarget, patch: () => ({ name: 'Saving…' }) },
      });

      await settle();
      expect(calls).toEqual(['add']);
      slow.open();
      await visiting;
      // Taken out in the render of the answer (quiet), then nothing left to roll back.
      expect(calls).toEqual(['add', 'settle 1 drop quiet', 'settle 1 drop']);
    });

    it('a write the server refused rolls its patches back', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);

      win.handler = () =>
        new Response(JSON.stringify(page('/users/1', {}, 'system/errors/Error')), {
          status: 403,
          headers: { [PAGE_HEADER]: PROTOCOL_VERSION, [ERROR_HEADER]: '1' },
        });
      const { navigator } = boot(win, page('/users/1'), { features: [] });
      const { calls, patchTarget } = target();

      await navigator.visit('/users/1', {
        method: 'put',
        data: {},
        optimistic: { target: patchTarget, patch: () => ({ name: 'Saving…' }) },
      });
      expect(calls).toEqual(['add', 'settle 1 drop']);
    });

    it('a visit that fails rolls its patches back', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);

      win.handler = () => Promise.reject(new TypeError('offline'));
      const { navigator } = boot(win, page('/users/1'), { features: [] });
      const { calls, patchTarget } = target();

      await navigator.visit('/users/1', {
        method: 'put',
        data: {},
        optimistic: [
          { target: patchTarget, patch: () => ({}) },
          { target: patchTarget, patch: () => ({}) },
        ],
      });
      expect(calls).toEqual(['add', 'add', 'settle 1,2 drop']);
    });
  });

  describe('Navigator — prefetching', () => {
    it('fetches a page ahead (GET, Purpose: prefetch) — the visit shows it without asking again', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);

      win.handler = (url) => pageResponse(page(new URL(url).pathname, { name: 'Grace' }));
      const { navigator, visible } = boot(win, page('/users/1', { name: 'Ada' }));

      await navigator.use(prefetch).prefetch('/users/2');
      expect(win.requests).toEqual([
        {
          url: `${ORIGIN}/users/2`,
          method: 'GET',
          headers: expect.objectContaining({ [PAGE_HEADER]: PROTOCOL_VERSION, purpose: 'prefetch' }),
        },
      ]);
      expect(visible().props).toEqual({ name: 'Ada' }); // fetched, not shown

      const events: string[] = [];

      await navigator.visit('/users/2', { onSuccess: () => events.push('success'), onFinish: () => events.push('finish') });
      expect(visible().props).toEqual({ name: 'Grace' });
      expect(win.requests).toHaveLength(1);
      expect(events).toEqual(['success', 'finish']);
      // History as for any visit: an entry, no props in it.
      expect(win.entries.map((entry) => entry.url)).toEqual([`${ORIGIN}/users/1`, `${ORIGIN}/users/2`]);
      expect(win.current.state).not.toContain('Grace');
    });

    it('a visit while the prefetch is still under way waits for it — one request, not two', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);
      const slow = gate();

      win.handler = async () => {
        await slow.opened;

        return pageResponse(page('/users/2', { name: 'Grace' }));
      };

      const { navigator, visible } = boot(win, page('/users/1'));

      void navigator.use(prefetch).prefetch('/users/2');
      void navigator.use(prefetch).prefetch('/users/2'); // hovered again: still the one request
      const visiting = navigator.visit('/users/2');

      slow.open();
      await visiting;
      expect(visible().props).toEqual({ name: 'Grace' });
      expect(win.requests).toHaveLength(1);
    });

    it('a press on a link fetched ahead asks nothing again — once loaded, the prefetch code prefetches at once', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);

      win.handler = (url) => pageResponse(page(new URL(url).pathname, { name: 'Grace' }));
      // The page takes a moment to render (React commits later): the visit is under way a while after it took the page.
      const rendered = gate();
      const navigator = new Navigator({
        initialPage: page('/users/1'),
        window: win,
        render: () => rendered.opened,
        features: historyFeatures(win),
      });

      navigator.start();
      await prefetchWith(navigator, '/users/2'); // hovered: the code loads, the page comes
      // Pressed (the link prefetches on mousedown, for touch screens), then clicked: the press must find the page fetched ahead
      // before the click's visit takes it — else it fetches it once more, for nobody.
      const pressed = prefetchWith(navigator, '/users/2');
      const visiting = navigator.visit('/users/2');

      await pressed;
      rendered.open();
      await visiting;
      expect(navigator.page.url).toBe('/users/2');
      expect(win.requests.map(purpose)).toEqual(['prefetch']);
      expect(navigator.use(prefetch).size).toBe(0);
    });

    it('the very first press (no hover before, the prefetch code not here yet) asks once — the click’s visit, not a prefetch for nobody', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);
      const slow = gate();

      win.handler = async (url) => {
        await slow.opened;

        return pageResponse(page(new URL(url).pathname, { name: 'Grace' }));
      };

      const navigator = new Navigator({
        initialPage: page('/users/1'),
        window: win,
        render: async () => undefined,
        features: historyFeatures(win),
      });

      navigator.start();
      // Pressed (a touch screen, or a click without a hover first): the prefetch code starts loading — then the click's visit goes.
      const pressed = prefetchWith(navigator, '/users/2');
      const visiting = navigator.visit('/users/2');

      await settle();
      slow.open();
      await Promise.all([pressed, visiting]);
      expect(navigator.page.url).toBe('/users/2');
      expect(win.requests.map(purpose)).toEqual([undefined]);
      expect(navigator.use(prefetch).size).toBe(0);
    });

    it('never prefetches anything but a GET — nor another site', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);

      win.handler = () => pageResponse(page('/x'));
      const { navigator } = boot(win, page('/users/1'));

      for (const method of ['post', 'put', 'patch', 'delete', 'POST'])
        await navigator.use(prefetch).prefetch('/logout', { method } as never);
      await navigator.use(prefetch).prefetch('https://elsewhere.test/page');
      await navigator.use(prefetch).prefetch('/users/1'); // the page on screen
      expect(win.requests).toEqual([]);
    });

    it('uses a prefetched page once, within cacheForMs — then the server is asked again', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);
      let n = 0;

      win.handler = (url) => pageResponse(page(new URL(url).pathname, { n: ++n }));
      const { navigator, visible } = boot(win, page('/a'));

      await navigator.use(prefetch).prefetch('/b');
      await navigator.visit('/b');
      await navigator.visit('/a');
      await navigator.visit('/b');
      expect(visible().props).toEqual({ n: 3 }); // not the prefetched n: 1 again

      await navigator.use(prefetch).prefetch('/c', { cacheForMs: 0 }); // stale as soon as it arrives
      await navigator.visit('/c');
      expect(visible().props).toEqual({ n: 5 });
      expect(win.requests.map(purpose)).toEqual(['prefetch', undefined, undefined, 'prefetch', undefined]);
    });

    it.each([
      ['signing out (POST → 409)', 'post'],
      ['a GET visit answered with 409 (a new build — or the session ended in another tab, the next visit hits the login)', 'get'],
    ] as const)('after a hard page change — %s — a prefetched protected page is never shown', async (_, method) => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);
      let signedIn = true;

      win.handler = (url) => {
        if (url.endsWith('/logout')) {
          signedIn = false;

          return new Response(null, { status: 409, headers: { [LOCATION_HEADER]: '/login' } });
        }

        return signedIn
          ? pageResponse(page('/settings/security', { email: 'ada@example.com' }, 'auth/Security'))
          : pageResponse(page('/login', {}, 'auth/Login'));
      };

      const { navigator, visible } = boot(win, page('/users/1', { name: 'Ada' }));

      await navigator.use(prefetch).prefetch('/settings/security');
      expect(navigator.use(prefetch).size).toBe(1);
      await navigator.visit('/logout', { method });
      expect(win.loads).toEqual(['assign https://app.test/login']);
      expect(navigator.use(prefetch).size).toBe(0);

      // Should this document live on (the browser brings it back, a click before it unloads): the server is asked.
      await navigator.visit('/settings/security');
      expect(JSON.stringify(visible())).not.toContain('ada@example.com');
      expect(visible().component).toBe('auth/Login');
      expect(win.requests.at(-1)).toMatchObject({ url: `${ORIGIN}/settings/security`, method: 'GET' });
      expect(purpose(win.requests.at(-1)!)).toBeUndefined();
    });

    it('a prefetch still under way when the document is left lands nowhere — and is aborted', async () => {
      const win = new FakeWindow(`${ORIGIN}/users/1`);
      const slow = gate();
      let signal: AbortSignal | undefined;

      win.handler = async (url, init) => {
        if (init.method === 'POST') return new Response(null, { status: 409, headers: { [LOCATION_HEADER]: '/login' } });
        signal = init.signal ?? undefined;
        await slow.opened;

        return pageResponse(page('/settings/security', { email: 'ada@example.com' }));
      };

      const { navigator } = boot(win, page('/users/1'));
      const prefetching = navigator.use(prefetch).prefetch('/settings/security');

      await navigator.visit('/logout', { method: 'post' });
      expect(signal?.aborted).toBe(true);
      slow.open();
      await prefetching;
      expect(navigator.use(prefetch).size).toBe(0);
    });

    it('forgets what is no page to show as it is — 409 after a deployment, a download, offline, 5xx — without navigating or events', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);
      const answers: (() => Response)[] = [
        () => new Response(null, { status: 409, headers: { [LOCATION_HEADER]: '/b' } }),
        () => new Response('%PDF-1.7', { headers: { 'content-type': 'application/pdf' } }), // not a page: a download
        () => {
          throw new TypeError('Failed to fetch');
        },
      ];

      for (const answer of answers) {
        win.handler = answer;
        const { navigator, stop } = boot(win, page('/a'));
        const exceptions: unknown[] = [];

        navigator.on('exception', (exception) => exceptions.push(exception));
        navigator.on('start', (visit) => exceptions.push(visit));
        await navigator.use(prefetch).prefetch('/b');
        expect(win.loads).toEqual([]);
        expect(exceptions).toEqual([]); // no events, no fallback for a prefetch
        expect(navigator.use(prefetch).size).toBe(0);
        stop();
      }

      // A 5xx error page with the page header is not kept either.
      win.handler = () =>
        new Response(JSON.stringify(page('/b', {}, 'system/errors/Error')), {
          status: 500,
          headers: { [PAGE_HEADER]: PROTOCOL_VERSION },
        });
      const { navigator } = boot(win, page('/a'));

      await navigator.use(prefetch).prefetch('/b');
      expect(navigator.use(prefetch).size).toBe(0);
    });

    it('a form (non-GET visit) drops every prefetched page — what they show may have changed', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = (url, init) => pageResponse(page(init.method === 'POST' ? '/a' : new URL(url).pathname));
      const { navigator } = boot(win, page('/a'));

      await navigator.use(prefetch).prefetch('/b');
      await navigator.use(prefetch).prefetch('/c');
      expect(navigator.use(prefetch).size).toBe(2);
      await navigator.visit('/a', { method: 'post', data: { name: 'x' } });
      expect(navigator.use(prefetch).size).toBe(0);
    });

    it('takes data into the query string — and never a prefetch for a partial reload or a visit with its own headers', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = (url) => pageResponse(page(new URL(url).pathname + new URL(url).search));
      const { navigator } = boot(win, page('/a'));

      await navigator.use(prefetch).prefetch('/b', { data: { tab: 'links' } });
      expect(win.requests[0]!.url).toBe(`${ORIGIN}/b?tab=links`);
      await navigator.visit('/b?tab=links', { headers: { 'x-custom': '1' } });
      expect(win.requests).toHaveLength(2);
    });
  });

  describe('Navigator — background visits, "load more", merging without duplicates', () => {
    it('an async visit neither cancels the visit under way nor is cancelled by it — and lands only on the page it started from', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);
      const slow = gate();
      const cancelled: string[] = [];

      win.handler = async (url, init) => {
        if ((init.headers as Record<string, string>)['x-marmeon-partial-data'] === 'count') {
          await slow.opened;

          return pageResponse(page('/a', { count: 2 }));
        }

        return pageResponse(page('/b', { name: 'b' }));
      };

      const { navigator, visible } = boot(win, page('/a', { count: 1 }));

      navigator.on('cancel', (visit) => cancelled.push(visit.url));
      const poll = navigator.reload({ only: ['count'], async: true });

      await navigator.visit('/b'); // the user moves on meanwhile
      slow.open();
      expect(await poll).toBeUndefined();
      expect(visible().props).toEqual({ name: 'b' }); // not yanked back to /a
      expect(cancelled).toEqual([]);
    });

    it('an async reload of the page on screen merges in place, without a progress-bar visit', async () => {
      const win = new FakeWindow(`${ORIGIN}/a`);

      win.handler = () => pageResponse(page('/a', { count: 2 }));
      const { navigator, visible } = boot(win, page('/a', { count: 1, name: 'a' }));
      const visits: unknown[] = [];

      navigator.on('start', (visit) => visits.push(visit));
      await navigator.reload({ only: ['count'], async: true });
      expect(visible().props).toEqual({ count: 2, name: 'a' });
      expect(visits).toEqual([{ url: '/a', method: 'get', async: true }]);
    });

    it('"load more": reload({ data, only, preserveUrl }) appends the next page — the URL stays, Back/Forward keep what was loaded, a reload starts over', async () => {
      const win = new FakeWindow(`${ORIGIN}/people`);
      const people = (cursor: string | null) =>
        cursor === null ? [{ id: 1 }, { id: 2 }] : cursor === 'c2' ? [{ id: 3 }, { id: 4 }] : [{ id: 5 }];
      const next = (cursor: string | null) => (cursor === null ? 'c2' : cursor === 'c2' ? 'c3' : null);

      win.handler = (url) => {
        const { pathname, search, searchParams } = new URL(url);

        if (pathname === '/other') return pageResponse(page('/other', {}, 'pages/Other'));
        const cursor = searchParams.get('cursor');

        return pageResponse({
          ...page(pathname + search, { list: { data: people(cursor), meta: { nextCursor: next(cursor) } } }),
          deepMergeProps: ['list'],
          matchPropsOn: ['list.data.id'],
        });
      };

      const first = (cursor: string | null) => ({
        ...page('/people', { list: { data: people(cursor), meta: { nextCursor: next(cursor) } } }),
      });
      const { navigator, visible, stop } = boot(win, first(null));

      await navigator.reload({ data: { cursor: 'c2' }, only: ['list'], preserveUrl: true });
      expect(win.requests[0]!.url).toBe(`${ORIGIN}/people?cursor=c2`);
      expect(visible().props).toEqual({
        list: { data: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }], meta: { nextCursor: 'c3' } },
      });
      expect(visible().url).toBe('/people');
      expect(win.entries.map((entry) => entry.url)).toEqual([`${ORIGIN}/people`]);
      // As a link (`<Link href="?cursor=c3" only preserveUrl>`): a visit, not a reload — still no new entry.
      await navigator.visit('/people?cursor=c3', { only: ['list'], preserveUrl: true, preserveScroll: true });
      expect((visible().props.list as { data: unknown[] }).data).toHaveLength(5);
      expect(win.entries.map((entry) => entry.url)).toEqual([`${ORIGIN}/people`]);

      await navigator.visit('/other');
      const requests = win.requests.length;

      win.back();
      await settle();
      expect((visible().props.list as { data: unknown[] }).data).toHaveLength(5); // from memory, as it was left
      expect(win.requests.length).toBe(requests);

      // A reload of the tab: a new document on /people — the server sends the first page, nothing appended.
      stop();
      const reloaded = boot(win, first(null));

      expect((reloaded.visible().props.list as { data: unknown[] }).data).toEqual([{ id: 1 }, { id: 2 }]);
    });

    it('the same page fetched twice is merged without duplicates (matchPropsOn) — items with a known key take the old one’s place', () => {
      const current = page('/people', {
        list: {
          data: [
            { id: 1, name: 'a' },
            { id: 2, name: 'b' },
          ],
          meta: { next: 'c2' },
        },
        flat: [{ id: 1 }],
      });
      const again: PageObject = {
        ...page('/people', {
          list: {
            data: [
              { id: 2, name: 'b2' },
              { id: 3, name: 'c' },
            ],
            meta: { next: 'c3' },
          },
          flat: [{ id: 1 }, { id: 9 }],
        }),
        deepMergeProps: ['list'],
        mergeProps: ['flat'],
        matchPropsOn: ['list.data.id', 'flat.id'],
      };
      const once = mergePage(current, again);
      const twice = mergePage(once, again);

      for (const merged of [once, twice]) {
        expect(merged.props.list).toEqual({
          data: [
            { id: 1, name: 'a' },
            { id: 2, name: 'b2' },
            { id: 3, name: 'c' },
          ],
          meta: { next: 'c3' },
        });
        expect(merged.props.flat).toEqual([{ id: 1 }, { id: 9 }]);
      }

      expect(twice.matchPropsOn).toEqual(['list.data.id', 'flat.id']);
      // Without a key to match on, the same page twice is appended twice (what matchOn is for).
      const { matchPropsOn: _, ...unmatched } = again;

      expect((mergePage(mergePage(current, unmatched), unmatched).props.list as { data: unknown[] }).data).toHaveLength(6);
    });
  });
});

describe('Navigator — a write a middleware turned away', () => {
  afterEach(() => void vi.unstubAllGlobals());

  const turnedAway = (to: string) =>
    new Response(null, { status: 204, headers: { [TURNED_AWAY_HEADER]: '1', [ACTION_REDIRECT_HEADER]: to } });
  const login = () => pageResponse(page('/login', {}, 'auth/Login'));
  /** Answers every write with the mark, every GET with the login page. */
  const signedOut = (win: FakeWindow) =>
    void (win.handler = (_url, init) => (init.method === 'GET' ? login() : turnedAway('/login')));

  function setup(url = '/users/1') {
    const win = new FakeWindow(`${ORIGIN}${url}`);
    const app = boot(win, page(url));
    const log: string[] = [];

    for (const event of ['start', 'success', 'error', 'exception', 'cancel', 'finish'] as const)
      app.navigator.on(event, () => void log.push(event));

    return { win, log, ...app };
  }

  it.each(['post', 'put', 'patch', 'delete'] as const)(
    'shows the page a turned-away %s was sent to and fires only start and finish',
    async (method) => {
      const { win, log, navigator, visible } = setup();
      const calls: string[] = [];

      signedOut(win);
      const shown = await navigator.visit('/users/1', {
        method,
        data: { name: 'Ada' },
        onSuccess: () => calls.push('success'),
        onError: () => calls.push('error'),
      });

      expect(shown?.component).toBe('auth/Login');
      expect(visible().component).toBe('auth/Login');
      expect(win.current.url).toBe(`${ORIGIN}/login`);
      expect(win.entries.map((entry) => entry.url)).toEqual([`${ORIGIN}/users/1`, `${ORIGIN}/login`]);
      expect(win.requests.map((request) => [request.method, request.url])).toEqual([
        [method.toUpperCase(), `${ORIGIN}/users/1`],
        ['GET', `${ORIGIN}/login`],
      ]);
      expect(calls).toEqual([]);
      expect(log).toEqual(['start', 'finish']);
    },
  );

  it('asks for that page without the body, the content type and the CSRF token, and with the caller’s headers', async () => {
    vi.stubGlobal('document', { cookie: 'XSRF-TOKEN=from-the-cookie' });
    const { win, navigator } = setup();
    const bodies: unknown[] = [];

    win.handler = (_url, init) => {
      bodies.push(init.body);

      return init.method === 'GET' ? login() : turnedAway('/login');
    };

    await navigator.visit('/users/1', { method: 'put', data: { name: 'Ada' }, headers: { [SUBMIT_HEADER]: 'id-1' } });
    const [write, read] = win.requests;

    expect(write!.headers).toMatchObject({
      'x-xsrf-token': 'from-the-cookie',
      'content-type': 'application/json',
      [TURNED_AWAY_HEADER]: '1',
      [SUBMIT_HEADER]: 'id-1',
    });
    expect(read!.headers).toMatchObject({ [SUBMIT_HEADER]: 'id-1', [PAGE_HEADER]: PROTOCOL_VERSION });
    for (const name of ['x-xsrf-token', 'content-type', TURNED_AWAY_HEADER]) expect(read!.headers).not.toHaveProperty(name);
    expect(bodies).toEqual([JSON.stringify({ name: 'Ada' }), undefined]);
  });

  it.each(['//evil.example/login', '/\\evil.example/login'])('asks this site for the address %s', async (address) => {
    const { win, navigator } = setup();

    win.handler = (_url, init) => (init.method === 'GET' ? login() : turnedAway(address));
    await navigator.visit('/users/1', { method: 'post' });

    expect(win.requests).toHaveLength(2);
    expect(new URL(win.requests[1]!.url).origin).toBe(ORIGIN);
  });

  it.each([
    [{ only: ['name'] }, PARTIAL_DATA_HEADER],
    [{ except: ['name'] }, PARTIAL_EXCEPT_HEADER],
  ])('keeps the partial reload of a turned-away write (%o) on the request for the page', async (partial, header) => {
    const { win, navigator } = setup();

    signedOut(win);
    await navigator.visit('/users/1', { method: 'put', ...partial });
    const [, read] = win.requests;

    expect(read!.method).toBe('GET');
    expect(read!.headers).toMatchObject({ [PARTIAL_COMPONENT_HEADER]: 'pages/Show', [header]: 'name' });
  });

  it('follows a second redirect of the landing page, and still reports no success', async () => {
    const { win, log, navigator, visible } = setup();

    win.handler = (_url, init) => {
      if (init.method !== 'GET') return turnedAway('/login');
      const response = pageResponse(page('/home', {}, 'Home'));

      Object.defineProperty(response, 'redirected', { value: true });
      Object.defineProperty(response, 'url', { value: `${ORIGIN}/home` });

      return response;
    };

    await navigator.visit('/users/1', { method: 'post' });

    expect(visible().component).toBe('Home');
    expect(log).toEqual(['start', 'finish']);
  });

  it('a write that succeeds right after a turned-away one fires success', async () => {
    const { win, log, navigator } = setup();

    signedOut(win);
    await navigator.visit('/users/1', { method: 'put' });
    expect(log).toEqual(['start', 'finish']);
    win.handler = () => pageResponse(page('/users/1'));
    log.length = 0;
    await navigator.visit('/users/1', { method: 'put' });

    expect(log).toEqual(['start', 'success', 'finish']);
  });

  it('two writes sent with async: only the turned-away one is silent', async () => {
    const { win, navigator } = setup();
    const answers: ((response: Response) => void)[] = [];

    win.handler = (_url, init) => {
      if (init.method === 'GET') return pageResponse(page('/users/1', { told: 'sign in' }));

      return new Promise<Response>((resolve) => answers.push(resolve));
    };

    const calls: string[] = [];
    const write = (name: string) =>
      navigator.visit('/users/1', { method: 'put', async: true, onSuccess: () => calls.push(name) });
    const first = write('first');
    const second = write('second');

    await settle();
    answers[1]!(pageResponse(page('/users/1')));
    await second;
    answers[0]!(turnedAway('/users/1'));
    await first;

    expect(calls).toEqual(['second']);
    expect(win.requests.map((request) => request.method)).toEqual(['PUT', 'PUT', 'GET']);
  });

  it('a visit aborted between the 204 and the page is cancelled and lands nothing', async () => {
    const { win, log, navigator, shown } = setup();
    let open!: (response: Response) => void;

    win.handler = (url, init) => {
      if (url.endsWith('/other')) return pageResponse(page('/other'));
      if (init.method !== 'GET') return turnedAway('/login');

      return new Promise<Response>((resolve) => (open = resolve));
    };

    const first = navigator.visit('/users/1', { method: 'post' });

    await settle();
    await navigator.visit('/other');
    open(login());

    expect(await first).toBeUndefined();
    expect(shown.map((next) => next.url)).toEqual(['/other']);
    // The second visit's success alone; the first is cancelled.
    expect(log.filter((event) => event !== 'start' && event !== 'finish')).toEqual(['success', 'cancel']);
  });

  it('a visit aborted before it read the 204 asks for no page', async () => {
    const { win, navigator, shown } = setup();
    let other: Promise<unknown> | undefined;

    win.handler = (url, init) => {
      if (url.endsWith('/other')) return pageResponse(page('/other'));
      if (init.method === 'GET') return login();
      other = navigator.visit('/other');

      return turnedAway('/login');
    };

    expect(await navigator.visit('/users/1', { method: 'post' })).toBeUndefined();
    await other;

    expect(win.requests.map((request) => request.url)).toEqual([`${ORIGIN}/users/1`, `${ORIGIN}/other`]);
    expect(shown.map((next) => next.url)).toEqual(['/other']);
  });

  it.each([
    ['a network error', () => Promise.reject(new TypeError('offline'))],
    ['a 5xx', () => new Response('<h1>down</h1>', { status: 503, headers: { 'content-type': 'text/html' } })],
  ])('a landing page that fails with %s is an exception', async (_name, answer) => {
    const { win, log, navigator, shown } = setup();

    win.handler = (_url, init) => (init.method === 'GET' ? answer() : turnedAway('/login'));

    expect(await navigator.visit('/users/1', { method: 'post' })).toBeUndefined();
    expect(shown).toEqual([]);
    expect(log).toEqual(['start', 'exception', 'finish']);
  });

  it.each(['/login', '/users/1'])('loads %s fully when it is no page, also at the write’s own URL', async (to) => {
    const { win, log, navigator } = setup();

    win.handler = (_url, init) => {
      if (init.method !== 'GET') return turnedAway(to);
      const response = new Response('<h1>file</h1>', { headers: { 'content-type': 'text/html' } });

      Object.defineProperty(response, 'url', { value: `${ORIGIN}${to}` });

      return response;
    };

    await navigator.visit('/users/1', { method: 'put' });

    expect(win.loads).toEqual([`assign ${ORIGIN}${to}`]);
    // The browser takes over: the visit ends as one that is cancelled.
    expect(log).toEqual(['start', 'cancel', 'finish']);
  });

  it.each([undefined, 'https://evil.example/login', 'javascript:alert(1)'])(
    'never follows a mark without a path of this site (%s)',
    async (address) => {
      const { win, log, navigator, shown } = setup();

      win.handler = () =>
        new Response(null, {
          status: 204,
          headers: { [TURNED_AWAY_HEADER]: '1', ...(address ? { [ACTION_REDIRECT_HEADER]: address } : {}) },
        });

      expect(await navigator.visit('/users/1', { method: 'post' })).toBeUndefined();
      expect(win.requests).toHaveLength(1);
      expect(win.loads).toEqual([]);
      expect(shown).toEqual([]);
      expect(log).toEqual(['start', 'exception', 'finish']);
    },
  );

  it('loads fully, without asking for the address, a marked answer from another origin', async () => {
    const { win, log, navigator } = setup();

    win.handler = () => {
      const response = turnedAway('/login');

      Object.defineProperty(response, 'url', { value: 'https://elsewhere.test/users/1' });

      return response;
    };

    await navigator.visit('/users/1', { method: 'post' });

    expect(win.requests).toHaveLength(1);
    expect(win.loads).toEqual(['assign https://elsewhere.test/users/1']);
    expect(log).toEqual(['start', 'cancel', 'finish']);
  });

  it('a plain redirect to the login page (older server) is a success as before', async () => {
    const { win, log, navigator } = setup();

    win.handler = () => {
      const response = login();

      Object.defineProperty(response, 'redirected', { value: true });

      return response;
    };

    await navigator.visit('/users/1', { method: 'post' });

    expect(log).toEqual(['start', 'success', 'finish']);
  });

  it('sends the header with writes only', async () => {
    const { win, navigator } = setup();

    win.handler = () => pageResponse(page('/users/1'));
    await navigator.visit('/users/2');
    await navigator.reload();
    await navigator.use(prefetch).prefetch('/users/3');
    await navigator.visit('/users/1', { method: 'post' });

    expect(win.requests.map((request) => [request.method, request.headers[TURNED_AWAY_HEADER]])).toEqual([
      ['GET', undefined],
      ['GET', undefined],
      ['GET', undefined],
      ['POST', '1'],
    ]);
  });

  it('drops its optimistic patches when the page lands', async () => {
    const { win, navigator } = setup();
    const calls: string[] = [];
    const target: PatchTarget = {
      add: () => (calls.push('add'), 1),
      settle: (_ids, commit, options) => void calls.push(`${commit ? 'commit' : 'drop'}${options?.quiet ? ' quiet' : ''}`),
      revalidate: async () => undefined,
    };

    signedOut(win);
    await navigator.visit('/users/1', { method: 'put', optimistic: { target, patch: () => ({}) } });

    expect(calls).toEqual(['add', 'drop quiet', 'drop']);
  });

  it('an errors prop without a message on the page it lands on fires no outcome', async () => {
    const { win, log, navigator } = setup();

    win.handler = (_url, init) =>
      init.method === 'GET' ? pageResponse(page('/login', { errors: [{ id: 1 }] })) : turnedAway('/login');
    await navigator.visit('/users/1', { method: 'post' });

    expect(log).toEqual(['start', 'finish']);
  });

  it('errors on the page it lands on still fire error', async () => {
    const { win, log, navigator } = setup();

    win.handler = (_url, init) =>
      init.method === 'GET' ? pageResponse(page('/login', { errors: { email: ['Required.'] } })) : turnedAway('/login');
    await navigator.visit('/users/1', { method: 'post' });

    expect(log).toEqual(['start', 'error', 'finish']);
  });
});
