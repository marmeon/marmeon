import type { RouteManifest } from '@marmeon/http/page';
import {
  ACTION_HEADER,
  PARTIAL_COMPONENT_HEADER,
  PARTIAL_DATA_HEADER,
  PURPOSE_HEADER,
  REGION_HEADER,
  VALIDATE_HEADER,
} from '@marmeon/http/protocol';
import { describe, expect, it } from 'vitest';
import { testWindow } from './testing-server.ts';
import type { TestActions } from './testing.tsx';

// The window `<TestRouter>` gives the navigator, without React: every refusal says what it refused, and is stored with `fail`.
const routes: RouteManifest = {
  'links.store': { method: 'post', path: '/links' },
  toString: { method: 'post', path: '/to-string' },
};
const action = { [ACTION_HEADER]: 'true' };

function windowOf(actions: TestActions | undefined, own: RouteManifest | null = routes) {
  const failures: Error[] = [];
  const window = testWindow({
    url: '/users/1',
    routes: own ?? undefined,
    actions: () => actions,
    fail: (error) => failures.push(error),
  });
  const post = (headers: Record<string, string> = action, extra: RequestInit = {}) =>
    window.fetch('http://localhost/links', { method: 'POST', headers, body: '{}', ...extra });

  return { window, failures, post };
}

/** The refusal a request ended in: it rejected the request, and was stored once. */
async function refused(run: Promise<unknown>, failures: Error[], message: RegExp) {
  await expect(run).rejects.toThrow(message);
  expect(failures).toHaveLength(1);
  expect(failures[0]!.message).toMatch(message);
}

describe('the window of TestRouter', () => {
  it('refuses a request to another site', async () => {
    const { window, failures } = windowOf({});

    await refused(
      window.fetch('http://other.test/links', { method: 'POST', headers: action }),
      failures,
      /\[marmeon:R22\] A request to http:\/\/other\.test\/links left the app/,
    );
  });

  it.each([
    [{ [PARTIAL_DATA_HEADER]: 'links' }, 'a reload'],
    [{ [PARTIAL_COMPONENT_HEADER]: 'app/Links' }, 'a reload'],
    [{ [REGION_HEADER]: 'recent' }, 'an island'],
    [{ [VALIDATE_HEADER]: 'email' }, 'a live validation'],
    [{ [PURPOSE_HEADER]: 'prefetch' }, 'a prefetch'],
    [{}, 'a visit'],
  ])('refuses a request that is no action (%j): it says it was %s', async (headers, kind) => {
    const { post, failures } = windowOf({});

    await refused(
      post(headers),
      failures,
      new RegExp(`\\[marmeon:R22\\] The component asked for ${kind} \\(POST /links\\)\\. TestRouter answers actions only`),
    );
  });

  it('refuses a full page load, a step in the history and a live stream', async () => {
    const { window, failures } = windowOf({});

    expect(() => window.history.go?.(-1)).toThrow(/\[marmeon:R22\] The component stepped -1 entries in the history/);
    expect(() => window.location.assign('/people')).toThrow(/\[marmeon:R22\] The component loaded the whole page \/people/);
    expect(() => window.location.replace('/people')).toThrow(/\[marmeon:R22\] The component loaded the whole page \/people/);
    expect(() => window.location.reload()).toThrow(/\[marmeon:R22\] The component reloaded the whole page/);
    // The constructor of a stream does not throw: the test fails, as a component that finds no stream would.
    new window.EventSource!('/live');
    expect(failures.map((error) => error.message)).toEqual([
      expect.stringContaining('stepped -1 entries'),
      expect.stringContaining('loaded the whole page /people'),
      expect.stringContaining('loaded the whole page /people'),
      expect.stringContaining('reloaded the whole page'),
      expect.stringContaining('opened a live stream (/live)'),
    ]);
  });

  it('refuses a request no route matches, also when there are no routes at all', async () => {
    const { window, failures } = windowOf({});

    await refused(
      window.fetch('http://localhost/nowhere', { method: 'POST', headers: action }),
      failures,
      /\[marmeon:R22\] POST \/nowhere is no route of `routes`/,
    );
    const none = windowOf({}, null);

    await refused(
      none.post(),
      none.failures,
      /\[marmeon:R22\] POST \/links is no route of `routes` of this TestRouter: pass `routes`/,
    );
  });

  it('a route named like an Object.prototype member has no answer until the test gives one', async () => {
    const { window, failures } = windowOf({});

    await refused(
      window.fetch('http://localhost/to-string', { method: 'POST', headers: action }),
      failures,
      /\[marmeon:R22\] The action 'toString' \(POST \/to-string\) has no answer/,
    );
  });

  it.each([
    [null, /is no object/],
    ['data', /is no object/],
    [{ kind: 'bogus' }, /has the kind "bogus"/],
    [{ kind: 'data', data: {}, status: 302 }, /has the status 302: a data answer is 200–299/],
    [{ kind: 'data', data: {}, status: 199 }, /has the status 199/],
    [{ kind: 'data', data: {}, status: 204 }, /has the status 204/],
    [{ kind: 'data', data: {}, status: 205 }, /has the status 205/],
    [{ kind: 'data', data: {}, status: 20.5 }, /has the status 20\.5/],
    [{ kind: 'data', status: 200 }, /has a status but no data/],
    [{ kind: 'redirect' }, /has no `redirect` string/],
    [{ kind: 'invalid' }, /has no `errors` object/],
    [{ kind: 'conflict', current: {} }, /has no `message` string/],
    [{ kind: 'exception', exception: { type: 'server', status: 200 } }, /has the status 200: a server exception is 400–599/],
    [{ kind: 'exception', exception: { type: 'server', status: 600 } }, /has the status 600/],
    [
      { kind: 'exception', exception: { type: 'timeout' } },
      /has an `exception` that is neither \{ type: "server", status \} nor \{ type: "network" \}/,
    ],
    [{ kind: 'exception' }, /has an `exception` that is neither \{ type: "server", status \} nor \{ type: "network" \}/],
  ])('refuses an answer no server sends: %j', async (answer, message) => {
    const { post, failures } = windowOf({ 'links.store': answer as never });

    await refused(post(), failures, new RegExp(`\\[marmeon:R22\\] The answer for 'links\\.store' ${message.source}`));
  });

  it('an answer function that throws an offline or an abort error of its own fails the test — it is neither offline nor cancelled', async () => {
    const offline = windowOf({
      'links.store': () => {
        throw new TypeError('Failed to fetch');
      },
    });

    await refused(
      offline.post(),
      offline.failures,
      /\[marmeon:R22\] The answer function of 'links\.store' threw: Failed to fetch/,
    );
    const abort = windowOf({
      'links.store': () => {
        throw new DOMException('The operation was aborted.', 'AbortError');
      },
    });

    await refused(
      abort.post(),
      abort.failures,
      /\[marmeon:R22\] The answer function of 'links\.store' threw: The operation was aborted/,
    );
    const plain = windowOf({
      'links.store': async () => {
        throw new Error('my own bug');
      },
    });

    await refused(plain.post(), plain.failures, /\[marmeon:R22\] The answer function of 'links\.store' threw: my own bug/);
  });

  it('the offline answer rejects like a browser’s fetch and an abort ends the call — neither fails the test', async () => {
    const offline = windowOf({ 'links.store': { kind: 'exception', exception: { type: 'network' } } });

    await expect(offline.post()).rejects.toThrow(new TypeError('Failed to fetch'));
    expect(offline.failures).toEqual([]);
    const controller = new AbortController();
    const waiting = windowOf({ 'links.store': () => new Promise<never>(() => undefined) });
    const call = waiting.post(action, { signal: controller.signal });

    controller.abort();
    await expect(call).rejects.toMatchObject({ name: 'AbortError' });
    expect(waiting.failures).toEqual([]);
  });
});
