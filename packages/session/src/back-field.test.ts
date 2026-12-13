import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, defineRequest, HttpServiceProvider, view, type ContextOf, type PageObject } from '@marmeon/http';
import { PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { createHttpKernel } from '@marmeon/server';
import { describe, expect, it } from 'vitest';
import { SessionServiceProvider } from './provider.ts';
import { Session } from './session.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

/** A schema that wants a title: a hand-written Standard Schema, so the test needs no validation library. */
const TitleRequest = defineRequest({
  schema: {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value: unknown) => {
        const title = (value as { title?: unknown }).title;

        return typeof title === 'string' && title !== ''
          ? { value: { title } }
          : { issues: [{ message: 'Required.', path: ['title'] }] };
      },
    },
  },
});

class SaveController extends Controller {
  static request = TitleRequest;
  handle(ctx: ContextOf<typeof TitleRequest>) {
    return { saved: (ctx.body as { title: string }).title };
  }
}

class FormController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle() {
    return view('notes/New', { old: this.#session.old() });
  }
}

const routes = openRoutes((Route) => {
  Route.post('/notes', SaveController);
  // A route outside CSRF protection (`csrfExcept`): a form on another site can post to it.
  Route.post('/hooks/notes', SaveController);
  Route.get('/notes/new', FormController);
});

async function boot() {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider],
      modules: [defineModule({ name: 'notes', routes, csrfExcept: ['/hooks/*'] })],
    },
    { env: { APP_KEY: generateKey(), SESSION_DRIVER: 'memory', LOG_LEVEL: 'silent' } },
  );
  const kernel = createHttpKernel(application);
  const jar = new Map<string, string>();

  return async (path: string, init: { method?: string; headers?: Record<string, string>; body?: RequestInit['body'] } = {}) => {
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await kernel.request(path, { ...init, headers: { cookie, ...init.headers } });

    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(';');
      const [name, value] = pair!.split('=') as [string, string];

      jar.set(name, value);
    }

    return response;
  };
}

const NO_SCRIPT = { accept: 'text/html', 'sec-fetch-site': 'same-origin' };
const CLIENT = { [PAGE_HEADER]: PROTOCOL_VERSION, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
const props = async (response: Response) => ((await response.json()) as PageObject).props as Record<string, unknown>;

describe('a refused form with a _back field and no Referer', () => {
  it('goes back to the page the field names; the errors and the old input arrive there, the old input without _back', async () => {
    const send = await boot();
    const response = await send('/notes', {
      method: 'POST',
      headers: NO_SCRIPT,
      body: new URLSearchParams({ title: '', note: 'kept', _back: '/notes/new' }),
    });

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/notes/new');
    const next = await props(await send('/notes/new', { headers: { [PAGE_HEADER]: PROTOCOL_VERSION } }));

    expect(next.errors).toMatchObject({ title: ['Required.'] });
    expect(next.old).toEqual({ title: '', note: 'kept' });
  });

  it('does the same for the client-side submit with a JSON body', async () => {
    const send = await boot();
    const response = await send('/notes', {
      method: 'POST',
      headers: CLIENT,
      body: JSON.stringify({ title: '', _back: '/notes/new?step=2' }),
    });

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/notes/new?step=2');
    const next = await props(await send('/notes/new', { headers: { [PAGE_HEADER]: PROTOCOL_VERSION } }));

    expect(next.old).toEqual({ title: '' });
  });

  it('goes to / for another host and for a path that starts with two slashes', async () => {
    const send = await boot();

    for (const _back of ['//evil.example', 'https://evil.example/notes/new']) {
      const response = await send('/notes', {
        method: 'POST',
        headers: NO_SCRIPT,
        body: new URLSearchParams({ title: '', _back }),
      });

      expect(response.status, _back).toBe(303);
      expect(response.headers.get('location'), _back).toBe('/');
    }
  });

  it('lets a valid submit through with the field present', async () => {
    const send = await boot();
    const response = await send('/notes', {
      method: 'POST',
      headers: { ...CLIENT, accept: 'application/json' },
      body: JSON.stringify({ title: 'Hi', _back: '/notes/new' }),
    });

    expect(await response.json()).toEqual({ saved: 'Hi' });
  });

  it('prefers a good _back to the Referer of this host, and falls back to that Referer for a bad one', async () => {
    const send = await boot();
    const post = (_back: string) =>
      send('/notes', {
        method: 'POST',
        headers: { ...NO_SCRIPT, referer: 'http://localhost/notes/form' },
        body: new URLSearchParams({ title: '', _back }),
      });

    expect((await post('/notes/new')).headers.get('location')).toBe('/notes/new');
    expect((await post('//evil.example')).headers.get('location')).toBe('/notes/form');
  });

  it('ignores _back from another site on a route without CSRF protection: the Location is the fallback', async () => {
    const send = await boot();
    const crossSite = { accept: 'text/html', 'sec-fetch-site': 'cross-site' };
    const response = await send('/hooks/notes', {
      method: 'POST',
      headers: crossSite,
      body: new URLSearchParams({ title: '', note: 'typed', _back: '/settings/email' }),
    });

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
    const same = await send('/hooks/notes', {
      method: 'POST',
      headers: { ...crossSite, 'sec-fetch-site': 'same-site' },
      body: new URLSearchParams({ title: '', _back: '/settings/email' }),
    });

    expect(same.headers.get('location'), 'same-site is not this site').toBe('/');
  });

  it('honours _back without Fetch Metadata when the Origin is this one, and ignores Origin: null', async () => {
    const send = await boot();
    const post = (origin: string) =>
      send('/hooks/notes', {
        method: 'POST',
        headers: { accept: 'text/html', origin },
        body: new URLSearchParams({ title: '', _back: '/notes/new' }),
      });

    expect((await post('http://localhost')).headers.get('location')).toBe('/notes/new');
    expect((await post('null')).headers.get('location')).toBe('/');
  });
});
