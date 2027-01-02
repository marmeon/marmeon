import { cookieNames, twoFactorCode } from '@marmeon/auth/testing';
import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, defineRoutes, everyone, HttpError, HttpServiceProvider } from '@marmeon/http';
import type { RouteManifest } from '@marmeon/http/page';
import { PAGE_HEADER, PAGE_SCRIPT_ID, PROTOCOL_VERSION, type PageObject } from '@marmeon/http/protocol';
import { createMarmeonApp, Form, resolveModulePages, useForm, type PageComponent } from '@marmeon/react';
import { createHttpKernel } from '@marmeon/server';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { act, type ComponentType } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '../auth/index.ts';
import { warmUpDatabase, WARM_UP_TIMEOUT } from '../auth/warm-up.ts';

// What a React form does with a submit the real kernel refuses: the server's answers, the client that reads them.
// The test runs as server code (the app and its kernel boot here) and sets the DOM up itself, before React loads: a
// `happy-dom` environment would build this file as browser code. The web's own request classes stay Node's — a DOM's
// drop the `Cookie` header the test client signs in with.
await vi.hoisted(async () => {
  const { builtinEnvironments } = await import('vitest/runtime');
  const { fetch, Request, Response, Headers, URL, URLSearchParams, AbortController, AbortSignal } = globalThis;

  await builtinEnvironments['happy-dom'].setup(globalThis, { happyDOM: { url: 'http://localhost/start' } });
  Object.assign(globalThis, { fetch, Request, Response, Headers, URL, URLSearchParams, AbortController, AbortSignal });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

/** What answers the browser's requests: the web app through its test client, or a small app's kernel. */
type Server = (method: string, path: string, init: { headers: Record<string, string>; body?: string }) => Promise<Answer>;
type Answer = { status: number; headers: Iterable<[string, string]>; body: string };

const webApp =
  (app: TestApp): Server =>
  (method, path, init) =>
    Promise.resolve(app.request(method, path, init));

/** The browser's `fetch`: the server's answer, a redirect followed with a `GET` as a browser does. */
function connect(server: Server) {
  vi.spyOn(window, 'fetch').mockImplementation(async (input, init = {}) => {
    let url = new URL(String(input), 'http://localhost');
    let method = (init.method ?? 'GET').toUpperCase();
    let body = init.body as string | undefined;
    const headers = { ...(init.headers as Record<string, string>) };

    for (let hop = 0; hop < 5; hop++) {
      const answer = await server(method, url.pathname + url.search, { headers, ...(body !== undefined ? { body } : {}) });
      const sent = new Headers([...answer.headers]);
      const location = sent.get('location');

      if (answer.status >= 300 && answer.status < 400 && location) {
        url = new URL(location, url);
        method = 'GET';
        body = undefined;
        delete headers['content-type'];
        continue;
      }

      return new Response(answer.status === 204 ? null : answer.body, { status: answer.status, headers: sent });
    }

    throw new Error('too many redirects');
  });
}

const calls: string[] = [];
const callbacks = {
  onSuccess: () => calls.push('success'),
  onError: () => calls.push('error'),
  onFinish: () => calls.push('finish'),
};
/** The route the form on screen sends to. */
const routes: Record<string, RouteManifest[string]> = {};
// No generated route is named `send`: the manifest above is the test's own.
const AnyForm = Form as unknown as ComponentType<Record<string, unknown>>;

function HookForm() {
  const form = useForm('send' as never, { title: '' } as never) as unknown as {
    data: { title: string };
    set(name: 'title', value: string): void;
    submit(options: object): Promise<void>;
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void form.submit(callbacks);
      }}
    >
      <input name="title" value={form.data.title} onChange={(event) => form.set('title', event.target.value)} />
      <button type="submit" />
    </form>
  );
}

const ElementForm = () => (
  <AnyForm route="send" {...callbacks}>
    <input name="title" defaultValue="" />
    <button type="submit" />
  </AnyForm>
);

const ErrorView = ({ status }: Record<string, unknown>) => <p data-error-status={String(status)} />;
const view = (component: PageComponent) => async () => ({ default: component });
const resolve = resolveModulePages({
  '/modules/app/views/HookForm.tsx': view(HookForm),
  '/modules/app/views/ElementForm.tsx': view(ElementForm),
  '/modules/app/views/Own.tsx': view(() => <p data-own="" />),
  '/modules/system/views/errors/Error.tsx': view(ErrorView),
  '/modules/auth/views/Login.tsx': view(() => <p data-view="login" />),
  '/modules/auth/views/VerifyEmail.tsx': view(() => <p data-view="verify-email" />),
  '/modules/auth/views/ConfirmPassword.tsx': view(() => <p data-view="confirm-password" />),
  '/modules/auth/views/TwoFactorVerify.tsx': view(() => <p data-view="two-factor-verify" />),
});

const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const until = (check: () => void) =>
  vi.waitFor(
    async () => {
      await act(async () => {});
      check();
    },
    { timeout: 10_000 },
  );

/** The app on a page with the form, `typed` in its field and sent. */
async function submit(form: 'HookForm' | 'ElementForm', target: string, version: PageObject['version']) {
  const page: PageObject = { component: `app/${form}`, props: {}, url: '/start', version };
  const script = document.createElement('script');
  const root = document.createElement('div');

  calls.length = 0;
  routes.send = { method: 'post', path: target };
  history.replaceState(null, '', '/start');
  script.type = 'application/json';
  script.id = PAGE_SCRIPT_ID;
  script.textContent = JSON.stringify(page);
  root.id = 'app';
  document.body.replaceChildren(root, script);
  await act(async () => createMarmeonApp({ resolve, routes, tabSync: false }));
  await until(() => expect($('input')).not.toBeNull());
  await act(async () => {
    const input = $<HTMLInputElement>('input')!;

    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'typed');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => $('button')!.click());
  await until(() => expect(calls).toContain('finish'));
}

/** The version the app's pages name — the client's requests name it too. */
async function versionOf(server: Server): Promise<PageObject['version']> {
  const answer = await server('GET', '/login', { headers: { [PAGE_HEADER]: PROTOCOL_VERSION } });

  return (JSON.parse(answer.body) as PageObject).version;
}

let app: TestApp | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
});

// Booting the web app and hashing a password take longer than a test's default time on a loaded machine.
describe.each(['HookForm', 'ElementForm'] as const)('a submit of %s the web app refuses', { timeout: 30_000 }, (form) => {
  const refused = async (status: number) => {
    expect(calls).toEqual(['finish']);
    await until(() => expect($(`dialog[data-marmeon-failure][open] [data-error-status="${status}"]`)).not.toBeNull());
    expect($<HTMLInputElement>('input')!.value).toBe('typed');
  };

  it('keeps the input for a policy’s 403', async () => {
    app = await createTestApp(application, { database: 'refresh' });
    const server = webApp(app.actingAs(await app.factory(UserFactory).create({ email: 'bob@example.com' })));
    const version = await versionOf(webApp(app));

    connect(server);
    await submit(form, '/members/import', version);
    await refused(403);
  });

  it('keeps the input for a throttle’s 429', async () => {
    app = await createTestApp(application, { database: 'refresh' });
    const server = webApp(app);
    const version = await versionOf(server);
    let status = 0;

    for (let attempt = 0; attempt < 40 && status !== 429; attempt++)
      status = (
        await server('POST', '/login', {
          headers: { 'content-type': 'application/json', [PAGE_HEADER]: PROTOCOL_VERSION },
          body: JSON.stringify({ title: 'typed' }),
        })
      ).status;
    expect(status).toBe(429);
    connect(server);
    await submit(form, '/login', version);
    await refused(429);
  });
});

describe.each(['HookForm', 'ElementForm'] as const)('a submit of %s a middleware turns away', { timeout: 30_000 }, (form) => {
  /** The form's write, sent by whoever `server` is: no success, and the view the middleware sends them to. */
  const turnedAway = async (server: Server, target: string, shown: string) => {
    const version = await versionOf(webApp(app!));

    connect(server);
    await submit(form, target, version);
    await until(() => expect($(`[data-view="${shown}"]`)).not.toBeNull());
    expect(calls).toEqual(['finish']);
    expect($('dialog')).toBeNull();
  };

  beforeEach(async () => void (app = await createTestApp(application, { database: 'refresh' })));

  it('by authenticate(), for a signed-out visitor', async () => {
    await turnedAway(webApp(app!), '/members/import', 'login');
  });

  it('by verified(), for an unconfirmed address', async () => {
    const user = await app!.factory(UserFactory).state('unverified').create();

    await turnedAway(webApp(app!.actingAs(user)), '/members/import', 'verify-email');
  });

  it('by confirmedPassword(), without a recently confirmed password', async () => {
    const user = await app!.factory(UserFactory).create();

    await turnedAway(webApp(app!.actingAs(user)), '/users/me/export', 'confirm-password');
  });

  it('by confirmedSecondFactor(), without a recently proven factor', async () => {
    const { session: name } = cookieNames(app!);
    const user = await app!.factory(UserFactory).create();
    const login = await app!.post('/login', { form: { email: user.email, password: 'password' } }).assertStatus(303);
    let cookie = login.cookie(name)!;
    const session = () => app!.withCookie(name, cookie);

    await session().post('/settings/two-factor/setup');
    const setup = await session().navigating().get('/settings/two-factor').assertPage('auth/TwoFactor');
    const { secret } = setup.page()!.props.setup as { secret: string };
    const confirmed = await session()
      .layering()
      .post('/settings/two-factor/confirm', { form: { code: twoFactorCode(secret), password: 'password' } })
      .assertLayer('auth/RecoveryCodes');

    cookie = confirmed.cookie(name) ?? cookie;
    // The proof of the factor and of the password run out; the password alone is confirmed again.
    app!.travel({ minutes: 20 });
    const again = await session().post('/confirm-password', { form: { password: 'password' } });

    cookie = again.cookie(name) ?? cookie;
    await turnedAway(webApp(session()), '/settings/two-factor/recovery-codes', 'two-factor-verify');
  });
});

class ToForbidden extends Controller {
  handle() {
    return this.redirect('/forbidden');
  }
}
class Forbidden extends Controller {
  handle(): never {
    throw new HttpError(403, 'No.');
  }
}
class Taken extends Controller {
  handle() {
    return this.view('app/Own' as never, { errors: { title: ['Taken.'] } } as never, { status: 409 });
  }
}

async function smallApp(): Promise<Server> {
  const routes = defineRoutes((Root) => {
    const Route = Root.authorize(everyone);

    Route.post('/to-forbidden', ToForbidden);
    Route.get('/forbidden', Forbidden);
    Route.post('/taken', Taken);
  });
  const kernel = createHttpKernel(
    await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [EncryptionServiceProvider, HttpServiceProvider],
        modules: [defineModule({ name: 'answers', routes })],
      },
      { env: { APP_KEY: generateKey(), LOG_LEVEL: 'silent' } },
    ),
  );

  return async (method, path, init) => {
    const response = await kernel.request(path, { method, ...init });

    return { status: response.status, headers: response.headers, body: await response.text() };
  };
}

describe('a submit the server answers with a page that is no refusal', () => {
  it('succeeds when the write redirected to a forbidden page, which is shown', async () => {
    connect(await smallApp());
    await submit('HookForm', '/to-forbidden', null);
    await until(() => expect($('[data-error-status="403"]')).not.toBeNull());
    expect(calls).toEqual(['success', 'finish']);
    expect($('dialog')).toBeNull();
  });

  it('is rejected input for the app’s own page with a 409 and errors', async () => {
    connect(await smallApp());
    await submit('HookForm', '/taken', null);
    await until(() => expect($('[data-own]')).not.toBeNull());
    expect(calls).toEqual(['error', 'finish']);
    expect($('dialog')).toBeNull();
  });
});
