import { createServer, type Server } from 'node:http';
import { connect, createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from 'node:net';
import { Redactor, type Logger } from '@marmeon/core';
import { runTransaction } from '@marmeon/core/internal';
import { RedisConnections, defineRedisScript } from '@marmeon/redis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryLiveBackend, type LiveBackend, type LiveMessage } from './backend.ts';
import { LiveBroadcaster } from './broadcaster.ts';
import { LiveStreamController } from './endpoint.ts';
import { LiveHub, OpenStream, type LiveHubOptions, type LiveStreamRequest } from './hub.ts';
import { monotonicNow } from './monotonic.ts';
import { BroadcastTester } from './recorder.ts';
import { RedisLiveBackend } from './redis.ts';
import { liveKeys, LiveTokens } from './signer.ts';
import { collectRejections, sinks } from './test-helpers/log-sinks.ts';
import { LiveStreamReader } from './test-stream.ts';

const REDIS_URL = process.env.MARMEON_TEST_REDIS_URL;

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const tokens = new LiveTokens(liveKeys(new Uint8Array(32).fill(7)));
const ADA = 'scope-of-adas-session';
const GRACE = 'scope-of-graces-session';

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Every hint any stream of these tests sent: only `channel`, `only` and `seq` — never data (the schema test reads these). */
const everyHint: unknown[] = [];

function hubOf(
  backend: LiveBackend = new MemoryLiveBackend(),
  options: Partial<LiveHubOptions> = {},
  closing?: AbortSignal,
): LiveHub {
  const hub = new LiveHub(
    backend,
    { heartbeatSeconds: 20, retryMs: 3000, maxStreams: 100, ...options },
    silent,
    closing,
    new Redactor(),
  );

  cleanups.push(() => hub.close());

  return hub;
}

async function open(
  hub: LiveHub,
  channels: string[],
  {
    scope = ADA,
    connection = 'tab-a-0001',
    lastEventId,
    account,
  }: { scope?: string; connection?: string; lastEventId?: string; account?: string } = {},
) {
  const reader = new LiveStreamReader(
    await hub.open({ channels, scope, connection, lastEventId, accounts: account === undefined ? undefined : [account] }),
  );

  cleanups.push(() => reader.close());
  cleanups.push(() => void everyHint.push(...reader.hints));

  return reader;
}

function broadcasterOf(backend: LiveBackend, connection?: string, recorder?: BroadcastTester) {
  return new LiveBroadcaster({ backend: () => backend, connection, logger: silent, recorder });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('live tokens — the answer that declares a channel signs it for its session', () => {
  it('verifies a token for its channel and session only — a rewritten channel or another session is refused', () => {
    const token = tokens.sign(ADA, 'users.1');

    expect(tokens.verify(ADA, 'users.1', token)).toBe(true);
    expect(tokens.verify(ADA, 'users.2', token)).toBe(false);
    expect(tokens.verify(GRACE, 'users.1', token)).toBe(false);
    expect(tokens.verify(ADA, 'users.1', token.slice(0, -1))).toBe(false);
  });

  it('keeps accepting tokens of a previous key (APP_PREVIOUS_KEYS) and signs with the current one', () => {
    const old = new LiveTokens(liveKeys(new Uint8Array(32).fill(1)));
    const rotated = new LiveTokens(liveKeys(new Uint8Array(32).fill(2), [new Uint8Array(32).fill(1)]));

    expect(rotated.verify(ADA, 'users.1', old.sign(ADA, 'users.1'))).toBe(true);
    expect(rotated.sign(ADA, 'users.1')).not.toBe(old.sign(ADA, 'users.1'));
  });

  it('writes the tokens and account scopes it always wrote, under APP_KEY and a previous key', () => {
    const [OLD, NEW, OTHER] = [7, 9, 5].map((fill) => new Uint8Array(32).fill(fill)) as [Uint8Array, Uint8Array, Uint8Array];
    const old = new LiveTokens(liveKeys(OLD));
    const rotated = new LiveTokens(liveKeys(NEW, [OTHER, OLD]));
    const renewed = new LiveTokens(liveKeys(NEW));
    // Computed outside this code. A changed value ends what apps have signed: a new format, never an update of the literal.
    const oldToken = 'v618B2m3zB5c9l43gBaNXSf_-tpUmYejz1v2Fe_PJLo';
    const newToken = 'x-wsLrFJ9v7E3f8GTshN4MsvLYB_aiHWqNJ0La0bHBE';
    const oldScope = 'a:iayBi9vUIKIZcP-cV3sZvS6m7taqo5pdAWRAEK791h0';
    const newScope = 'a:-TecK692eb_HoL3TqvSz7UtcoshY6U2SGHnyedTbhLE';

    expect(old.sign(ADA, 'users.1')).toBe(oldToken);
    expect(rotated.sign(ADA, 'users.1'), 'rotated makes the NEW value').toBe(newToken);
    expect(rotated.verify(ADA, 'users.1', oldToken), 'rotated accepts the OLD value').toBe(true);
    expect(rotated.verify(ADA, 'users.1', newToken), 'rotated accepts the NEW value').toBe(true);
    expect(renewed.verify(ADA, 'users.1', oldToken), 'NEW alone refuses the OLD value').toBe(false);

    expect(old.accountScope('account-scope-of-ada-1')).toBe(oldScope);
    expect(rotated.accountScope('account-scope-of-ada-1'), 'rotated makes the NEW value').toBe(newScope);
    const scopes = rotated.accountScopes('account-scope-of-ada-1');

    expect(scopes).toHaveLength(3);
    expect(scopes[0]).toBe(newScope);
    expect(scopes[2], 'rotated reaches the OLD scope').toBe(oldScope);
    expect(renewed.accountScopes('account-scope-of-ada-1')).toEqual([newScope]);
  });

  it('signs nothing without a session', () => {
    expect(() => tokens.for(() => undefined).sign('users.1')).toThrow(/this request has none/);
    // A read-only request (a guest's island) cannot start a session: no token — the subscription is left out, no error.
    expect(
      tokens
        .for(
          () => undefined,
          () => true,
        )
        .sign('users.1'),
    ).toBeUndefined();
  });
});

describe('the stream endpoint — GET /_marmeon/live', () => {
  const raw = (query: string, headers: Record<string, string> = {}) =>
    ({ request: new Request(`http://app.test/_marmeon/live?${query}`, { headers }) }) as never;
  const request = (query: string, headers: Record<string, string> = {}) => raw(`v=1&${query}`, headers);
  const pair = (channel: string, scope = ADA) => `c=${encodeURIComponent(`${tokens.sign(scope, channel)}.${channel}`)}`;

  it('opens a stream for channels signed for this session — with the stream headers', async () => {
    const hub = hubOf();

    await hub.listen();
    const controller = new LiveStreamController(hub, tokens, 20, () => ADA, undefined, undefined, new Redactor());
    const response = await controller.handle(request(`connection=tab-a-0001&${pair('users.1')}&${pair('dashboard.sign-ins')}`));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(response.headers.get('cache-control')).toContain('no-transform');
    expect(response.headers.get('cache-control')).toContain('no-cache');
    expect(response.headers.get('x-accel-buffering')).toBe('no');
    expect(response.headers.get('content-encoding')).toBeNull();
    const reader = new LiveStreamReader(response);

    cleanups.push(() => reader.close());
    expect(await reader.hello()).toEqual({ seq: { 'users.1': 0, 'dashboard.sign-ins': 0 } });
    expect(reader.retryMs).toBe(3000);
    expect(hub.streams()).toEqual([{ scope: ADA, connection: 'tab-a-0001', channels: ['users.1', 'dashboard.sign-ins'] }]);
  });

  it.each([
    ['no version', ''],
    ['another version', 'v=2&'],
    ['an empty version', 'v=&'],
    ['the version twice', 'v=1&v=1&'],
    ['a version beside another', 'v=1&v=2&'],
    ['a version in other letters', 'V=1&'],
  ])(
    'ends the stream with 204 and opens none for %s — before the tokens, the session or the sign-in are looked at',
    async (_name, mark) => {
      const hub = hubOf();

      await hub.listen();
      let asked = 0;
      const scope = () => (asked++, ADA);
      let checked = 0;
      const audience = { check: async () => (checked++, { kind: 'guest' as const }) };
      const controller = new LiveStreamController(hub, tokens, 20, scope, audience, undefined, new Redactor());
      // A forged token, a missing connection and a missing session would each be refused later; the version comes first.
      const forged = `c=${encodeURIComponent(`${tokens.sign(ADA, 'users.1')}.users.2`)}`;

      for (const query of [`connection=tab-a-0001&${pair('users.1')}`, `connection=tab-a-0001&${forged}`, pair('users.1'), '']) {
        const response = await controller.handle(raw(`${mark}${query}`));

        expect(response.status).toBe(204);
        expect(response.headers.get('content-type')).not.toBe('text/event-stream; charset=utf-8');
        expect(await response.text()).toBe('');
      }

      expect(hub.size).toBe(0);
      expect(asked).toBe(0);
      expect(checked).toBe(0);
    },
  );

  it('with the version, a forged token is still a 403 and no stream', async () => {
    const hub = hubOf();

    await hub.listen();
    const controller = new LiveStreamController(hub, tokens, 20, () => ADA, undefined, undefined, new Redactor());
    const forged = `c=${encodeURIComponent(`${tokens.sign(ADA, 'users.1')}.users.2`)}`;

    expect((await controller.handle(raw(`v=1&connection=tab-a-0001&${forged}`))).status).toBe(403);
    expect((await controller.handle(raw(`connection=tab-a-0001&${forged}&v=1`))).status).toBe(403);
    expect(hub.size).toBe(0);
  });

  it('answers a HEAD with the stream headers and no body, and holds no stream in the hub', async () => {
    const hub = hubOf();

    await hub.listen();
    const controller = new LiveStreamController(hub, tokens, 20, () => ADA, undefined, undefined, new Redactor());
    const url = `http://app.test/_marmeon/live?v=1&connection=tab-a-0001&${pair('users.1')}`;
    const response = await controller.handle({ request: new Request(url, { method: 'HEAD' }) } as never);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(hub.size).toBe(0);
    expect(hub.streams()).toEqual([]);
    expect(response.body).toBeNull();
  });

  it('checks a HEAD like a GET: a forged token is a 403', async () => {
    const hub = hubOf();

    await hub.listen();
    const controller = new LiveStreamController(hub, tokens, 20, () => ADA, undefined, undefined, new Redactor());
    const forged = `c=${encodeURIComponent(`${tokens.sign(ADA, 'users.1')}.users.2`)}`;
    const url = `http://app.test/_marmeon/live?v=1&connection=tab-a-0001&${forged}`;

    expect((await controller.handle({ request: new Request(url, { method: 'HEAD' }) } as never)).status).toBe(403);
    expect(hub.size).toBe(0);
  });

  describe('a HEAD runs every check a GET runs', () => {
    const head = (query: string) =>
      ({ request: new Request(`http://app.test/_marmeon/live?v=1&${query}`, { method: 'HEAD' }) }) as never;
    const query = () => `connection=tab-a-0001&${pair('users.1')}`;
    const quiet = { error() {} } as unknown as Logger;

    it('an ended sign-in: the status of a GET, no place in the hub', async () => {
      const hub = hubOf();

      await hub.listen();
      const audience = { check: async () => ({ kind: 'ended' as const }) };
      const controller = new LiveStreamController(hub, tokens, 20, () => ADA, audience, undefined, new Redactor());
      const asGet = await controller.handle(request(query()));
      const asHead = await controller.handle(head(query()));

      expect(asHead.status).toBe(asGet.status);
      // The audience was asked: a HEAD that skipped it would carry no `end` frame.
      expect(await asHead.text()).toBe('event: end\ndata: {}\n\n');
      expect(hub.size).toBe(0);
    });

    it('an audience that cannot tell: 503 with the Retry-After of a GET', async () => {
      const hub = hubOf();

      await hub.listen();
      const audience = { check: async () => Promise.reject(new Error('down')) };
      const controller = new LiveStreamController(hub, tokens, 20, () => ADA, audience, quiet, new Redactor());
      const asGet = await controller.handle(request(query()));
      const asHead = await controller.handle(head(query()));

      expect([asHead.status, asHead.headers.get('retry-after')]).toEqual([503, asGet.headers.get('retry-after')]);
      expect(asHead.status).toBe(503);
      expect(hub.size).toBe(0);
    });

    it('an authorizer that denies every channel: 403', async () => {
      const hub = hubOf();

      await hub.listen();
      const controller = new LiveStreamController(
        hub,
        tokens,
        20,
        () => ADA,
        undefined,
        undefined,
        new Redactor(),
        () => [{ allows: () => false }],
      );

      expect((await controller.handle(head(query()))).status).toBe(403);
      expect(hub.size).toBe(0);
    });

    it('an authorizer that throws: 503', async () => {
      const hub = hubOf();

      await hub.listen();
      const controller = new LiveStreamController(
        hub,
        tokens,
        20,
        () => ADA,
        undefined,
        quiet,
        new Redactor(),
        () => [{ allows: () => Promise.reject(new Error('down')) }],
      );

      expect((await controller.handle(head(query()))).status).toBe(503);
      expect(hub.size).toBe(0);
    });

    it('a hub at its limit: 200, and the hub counts no more than before', async () => {
      const hub = hubOf(undefined, { maxStreams: 1 });

      await hub.listen();
      const controller = new LiveStreamController(hub, tokens, 20, () => ADA, undefined, undefined, new Redactor());
      const first = new LiveStreamReader(await controller.handle(request(query())));

      cleanups.push(() => first.close());
      await first.hello();
      expect(hub.size).toBe(1);
      const response = await controller.handle(head('connection=tab-b-0001&' + pair('users.1')));

      expect(response.status).toBe(200);
      expect(hub.size).toBe(1);
    });
  });

  it('takes the timeout of waitFor() as a duration', async () => {
    const hub = hubOf();

    await hub.listen();
    const controller = new LiveStreamController(hub, tokens, 20, () => ADA, undefined, undefined, new Redactor());
    const reader = new LiveStreamReader(await controller.handle(request(`connection=tab-a-0001&${pair('users.1')}`)));

    cleanups.push(() => reader.close());
    await reader.hello({ milliseconds: 500 });
    await expect(reader.waitFor(1, { timeout: { milliseconds: 50 } })).rejects.toThrow('within 50 ms');
  });

  it('refuses a token rewritten to another channel (users.1 → users.2): 403, no stream', async () => {
    const hub = hubOf();

    await hub.listen();
    const controller = new LiveStreamController(hub, tokens, 20, () => ADA, undefined, undefined, new Redactor());
    const forged = `c=${encodeURIComponent(`${tokens.sign(ADA, 'users.1')}.users.2`)}`;
    const response = await controller.handle(request(`connection=tab-a-0001&${pair('dashboard.sign-ins')}&${forged}`));

    expect(response.status).toBe(403);
    expect(hub.size).toBe(0);
  });

  it('refuses a token of another session — or of one that ended (signed out: the cookie names a new session now): 403', async () => {
    const hub = hubOf();

    await hub.listen();
    // The tab's cookie is Grace's session now (another browser's token, or Ada signed out and the id was regenerated).
    const controller = new LiveStreamController(hub, tokens, 20, () => GRACE, undefined, undefined, new Redactor());

    expect((await controller.handle(request(`connection=tab-a-0001&${pair('users.1', ADA)}`))).status).toBe(403);
    expect(hub.size).toBe(0);
  });

  it('refuses a stream without a connection, without channels, with too many — and one without a session (401)', async () => {
    const hub = hubOf();

    await hub.listen();
    const controller = new LiveStreamController(hub, tokens, 2, () => ADA, undefined, undefined, new Redactor());

    expect((await controller.handle(request(pair('users.1')))).status).toBe(400);
    expect((await controller.handle(request('connection=tab-a-0001'))).status).toBe(400);
    expect((await controller.handle(request(`connection=tab-a-0001&${pair('a')}&${pair('b')}&${pair('c')}`))).status).toBe(400);
    expect(
      (
        await new LiveStreamController(hub, tokens, 2, () => undefined, undefined, undefined, new Redactor()).handle(
          request(`connection=tab-a-0001&${pair('a')}`),
        )
      ).status,
    ).toBe(401);
  });

  it('asks the audience after the tokens: an ended sign-in gets `end` and no place in the hub; an open one a stream', async () => {
    const hub = hubOf();

    await hub.listen();
    const ended = new LiveStreamController(
      hub,
      tokens,
      20,
      () => ADA,
      { check: async () => ({ kind: 'ended' }) },
      undefined,
      new Redactor(),
    );
    const response = await ended.handle(request(`connection=tab-a-0001&${pair('users.1')}`));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('event: end\ndata: {}\n\n');
    expect(hub.size).toBe(0);
    // A forged token is refused before the audience is asked: it learns nothing of the sign-in.
    const forged = `c=${encodeURIComponent(`${tokens.sign(ADA, 'users.1')}.users.2`)}`;

    expect((await ended.handle(request(`connection=tab-a-0001&${forged}`))).status).toBe(403);

    for (const [connection, who] of [
      ['tab-b-0001', { kind: 'guest' }],
      ['tab-c-0001', { kind: 'account', scope: 'acct-1' }],
    ] as const) {
      const open = new LiveStreamController(hub, tokens, 20, () => ADA, { check: async () => who }, undefined, new Redactor());
      const stream = new LiveStreamReader(await open.handle(request(`connection=${connection}&${pair('users.1')}`)));

      cleanups.push(() => stream.close());
      await stream.hello();
    }

    expect(hub.size).toBe(2);
  });

  it('an account that ends while its sign-in is being asked about: the stream closes after `hello`, even if the wall clock runs ahead of the process clock or steps back', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'Date'] });
    try {
      const backend = new MemoryLiveBackend();
      const hub = hubOf(backend);

      await hub.listen();
      await open(hub, ['users.1'], { account: 'other' }).then((reader) => reader.hello()); // the hub listens
      const check = async () => {
        vi.advanceTimersByTime(1);
        vi.setSystemTime(Date.now() - 60_000);
        await backend.end(tokens.accountScope('acct-1'));

        return { kind: 'account', scope: 'acct-1' } as const;
      };
      const controller = new LiveStreamController(hub, tokens, 20, () => ADA, { check }, undefined, new Redactor());

      // The wall clock is an hour ahead of the monotonic one, as after a step: a `checkedAt` taken from it would postdate the end.
      vi.setSystemTime(Date.now() + 3_600_000);
      const stream = new LiveStreamReader(await controller.handle(request(`connection=tab-a-0001&${pair('users.1')}`)));

      cleanups.push(() => stream.close());
      await stream.closed;
      expect(stream.events.map((each) => each.event)).toEqual(['hello']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses with 503 when the audience cannot tell (the database is down), and opens nothing', async () => {
    const hub = hubOf();

    await hub.listen();
    const error = vi.fn();
    const logger = { error } as unknown as Logger;
    const failing = () =>
      new LiveStreamController(
        hub,
        tokens,
        20,
        () => ADA,
        { check: async () => Promise.reject(new Error('down')) },
        logger,
        new Redactor(),
      );

    // The log line is throttled per process: move the clock past any earlier test's line.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
      const response = await failing().handle(request(`connection=tab-a-0001&${pair('users.1')}`));

      expect([response.status, response.headers.get('content-type'), response.headers.get('retry-after')]).toEqual([
        503,
        'text/plain; charset=utf-8',
        '5',
      ]);
      // Another request (a new controller, as every request builds one) within the minute: refused, not logged again.
      expect((await failing().handle(request(`connection=tab-b-0001&${pair('users.1')}`))).status).toBe(503);
      expect(error).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date('2030-01-01T00:01:01Z'));
      await failing().handle(request(`connection=tab-c-0001&${pair('users.1')}`));
      expect(error).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }

    expect(hub.size).toBe(0);
  });

  it('holds at most LIVE_MAX_STREAMS streams per process — beyond, 503 with Retry-After until one closes', async () => {
    const hub = hubOf(new MemoryLiveBackend(), { maxStreams: 1 });

    await hub.listen();
    const controller = new LiveStreamController(hub, tokens, 20, () => ADA, undefined, undefined, new Redactor());
    const first = new LiveStreamReader(await controller.handle(request(`connection=tab-a-0001&${pair('users.1')}`)));
    const refused = await controller.handle(request(`connection=tab-b-0001&${pair('users.1')}`));

    expect([refused.status, refused.headers.get('retry-after')]).toEqual([503, '10']);
    await first.close();
    expect(hub.size).toBe(0);
    const next = await controller.handle(request(`connection=tab-b-0001&${pair('users.1')}`));

    expect(next.status).toBe(200);
    await next.body?.cancel();
  });

  it('holds at most LIVE_MAX_STREAMS_PER_SESSION streams of one session (16): the 17th → 429 with its own log line — other sessions still open', async () => {
    const warnings: string[] = [];
    const logger: Logger = { ...silent, warn: (message) => void warnings.push(message), child: () => logger };
    const hub = new LiveHub(
      new MemoryLiveBackend(),
      { heartbeatSeconds: 20, retryMs: 3000, maxStreams: 100 },
      logger,
      undefined,
      new Redactor(),
    );

    await hub.listen();
    cleanups.push(() => hub.close());
    const controller = new LiveStreamController(hub, tokens, 20, () => ADA, undefined, undefined, new Redactor());
    const opened: LiveStreamReader[] = [];

    for (let tab = 0; tab < 16; tab++) {
      const response = await controller.handle(request(`connection=tab-${String(tab).padStart(2, '0')}-0001&${pair('users.1')}`));

      expect(response.status).toBe(200);
      opened.push(new LiveStreamReader(response));
    }

    cleanups.push(() => Promise.all(opened.map((reader) => reader.close())).then(() => undefined));
    const refused = await controller.handle(request(`connection=tab-16-0001&${pair('users.1')}`));

    if (refused.status === 200) await refused.body?.cancel();
    expect(refused.status).toBe(429);
    expect([refused.headers.get('retry-after'), await refused.text()]).toEqual(['30', 'Too many live streams for this session.']);
    expect(warnings).toEqual([
      'A session asked for more live streams than it may hold in this process (LIVE_MAX_STREAMS_PER_SESSION); refused with 429',
    ]);
    // Another session is not counted with Ada's.
    const grace = await new LiveStreamController(hub, tokens, 20, () => GRACE, undefined, undefined, new Redactor()).handle(
      request(`connection=tab-g-0001&${pair('users.1', GRACE)}`),
    );

    expect(grace.status).toBe(200);
    await grace.body?.cancel();
    // One of Ada's tabs closes: the next one opens.
    await opened.shift()!.close();
    const next = await controller.handle(request(`connection=tab-17-0001&${pair('users.1')}`));

    expect(next.status).toBe(200);
    await next.body?.cancel();
  });

  it('counts atomically: fifty streams opening at once — never more than the limits (of the process, of a session)', async () => {
    // Fifty tabs whose requests arrive together (a synchronized start: all of them are handled before any stream got further).
    const burst = async (hub: LiveHub, scopes: (tab: number) => string) => {
      const responses = await Promise.all(
        Array.from({ length: 50 }, (_, tab) =>
          new LiveStreamController(hub, tokens, 20, () => scopes(tab), undefined, undefined, new Redactor()).handle(
            request(`connection=tab-${String(tab).padStart(2, '0')}-0001&${pair('users.1', scopes(tab))}`),
          ),
        ),
      );
      const statuses = responses.map((response) => response.status);

      await Promise.all(responses.map((response) => response.body?.cancel()));

      return {
        opened: statuses.filter((status) => status === 200).length,
        refused: statuses.filter((status) => status !== 200).length,
      };
    };
    // Fifty sessions, ten streams for the process.
    const process = hubOf(new MemoryLiveBackend(), { maxStreams: 10 });

    expect(await burst(process, (tab) => `scope-${tab}`)).toEqual({ opened: 10, refused: 40 });
    // One session, sixteen streams for it.
    const session = hubOf(new MemoryLiveBackend());

    expect(await burst(session, () => ADA)).toEqual({ opened: 16, refused: 34 });
  });
});

describe('the memory backend delivers to the listeners that stand', () => {
  it('a listener that stops a later one while a message is delivered: the later one does not get that message', async () => {
    const backend = new MemoryLiveBackend();
    let stopB!: () => Promise<void>;
    const heardB = vi.fn();

    await backend.listen(() => void stopB());
    stopB = await backend.listen(heardB);
    await backend.refresh('users.1', null, undefined);
    expect(heardB).not.toHaveBeenCalled();
  });
});

describe('the stream — hints, never data', () => {
  it('says hello with each channel’s sequence, then a hint per refresh: { channel, only, seq } — only to followers of the channel', async () => {
    const backend = new MemoryLiveBackend();
    const hub = hubOf(backend);

    await hub.listen();
    await backend.refresh('users.1', null, undefined);
    const ada = await open(hub, ['users.1', 'notifications.user.1']);
    const other = await open(hub, ['users.2'], { connection: 'tab-c-0001' });

    expect(await ada.hello()).toEqual({ seq: { 'users.1': 1, 'notifications.user.1': 0 } });
    await broadcasterOf(backend).refresh('users.1', { only: ['profile'] });
    await broadcasterOf(backend).refresh('notifications.user.1');
    await ada.waitFor(2);
    expect(ada.hints).toEqual([
      { channel: 'users.1', only: ['profile'], seq: 2 },
      { channel: 'notifications.user.1', only: null, seq: 1 },
    ]);
    // The event id carries what the stream saw — the Last-Event-ID of a reconnect.
    expect(ada.events.at(-1)?.id).toBe('users.1=2&notifications.user.1=1');
    await settle();
    expect(other.hints).toEqual([]);
  });

  it('a hint goes to the streams of its channel only (the index) — a session’s end to that session’s streams only', async () => {
    const backend = new MemoryLiveBackend();
    const hub = hubOf(backend);

    await hub.listen();
    const followers = [
      await open(hub, ['users.1'], { connection: 'tab-a-0001' }),
      await open(hub, ['users.1', 'users.2'], { scope: GRACE, connection: 'tab-b-0001' }),
    ];
    const others = await Promise.all(
      Array.from({ length: 30 }, (_, tab) =>
        open(hub, [`users.${100 + tab}`], { scope: `scope-${tab}`, connection: `tab-${String(tab).padStart(2, '0')}-0002` }),
      ),
    );

    await Promise.all([...followers, ...others].map((reader) => reader.hello()));
    const hinted = vi.spyOn(OpenStream.prototype, 'hint');
    const ended = vi.spyOn(OpenStream.prototype, 'end');

    cleanups.push(() => void (hinted.mockRestore(), ended.mockRestore()));
    await broadcasterOf(backend).refresh('users.1');
    await Promise.all(followers.map((reader) => reader.waitFor(1)));
    // Two streams follow users.1: two deliveries — not one per stream of the process (32).
    expect(hinted).toHaveBeenCalledTimes(2);
    await backend.end(GRACE);
    await followers[1]!.closed;
    expect(ended).toHaveBeenCalledTimes(1);
    expect(others.every((reader) => reader.events.length === 1)).toBe(true);
  });

  it('a refresh never carries data — whatever a caller passes besides `only` (the schema of every hint of these tests)', async () => {
    const backend = new MemoryLiveBackend();
    const hub = hubOf(backend);

    await hub.listen();
    const ada = await open(hub, ['users.1']);

    await ada.hello();
    await broadcasterOf(backend).refresh('users.1', {
      only: ['profile'],
      data: { secret: 'CANARY' },
      props: { email: 'CANARY' },
    } as never);
    await broadcasterOf(backend, 'tab-a-0001').refresh('users.1', { profile: { email: 'CANARY' } } as never);
    await broadcasterOf(backend).refresh('users.1', { only: [], payload: 'CANARY' } as never);
    await ada.waitFor(3);
    expect(JSON.stringify(ada.events)).not.toContain('CANARY');
    everyHint.push(...ada.hints);
    for (const hint of everyHint) {
      expect(Object.keys(hint as object).sort()).toEqual(['channel', 'only', 'seq']);
      const { channel, only, seq } = hint as { channel: unknown; only: unknown; seq: unknown };

      expect(typeof channel).toBe('string');
      expect(typeof seq).toBe('number');
      expect(only === null || (Array.isArray(only) && only.every((name) => typeof name === 'string'))).toBe(true);
    }

    expect(everyHint.length).toBeGreaterThan(2);
  });

  it('the tab that caused a refresh (x-marmeon-connection) gets it with nothing to reload — the others with its props', async () => {
    const backend = new MemoryLiveBackend();
    const hub = hubOf(backend);

    await hub.listen();
    const a = await open(hub, ['users.1'], { connection: 'tab-a-0001' });
    const b = await open(hub, ['users.1'], { connection: 'tab-b-0001' });

    await Promise.all([a.hello(), b.hello()]);
    await broadcasterOf(backend, 'tab-a-0001').refresh('users.1', { only: ['profile'] });
    await Promise.all([a.waitFor(1), b.waitFor(1)]);
    expect(a.hints).toEqual([{ channel: 'users.1', only: [], seq: 1 }]);
    expect(b.hints).toEqual([{ channel: 'users.1', only: ['profile'], seq: 1 }]);
  });

  it('a hint that arrives while hello is prepared goes out right after it — once, and not when hello counted it', async () => {
    const backend = new MemoryLiveBackend();
    let read!: () => void;
    let send!: () => void;
    const reading = new Promise<void>((resolve) => (read = resolve));
    const sending = new Promise<void>((resolve) => (send = resolve));
    // hello reads the sequences — then goes out a little later (a Redis round trip): hints in between must not be lost.
    const slow: LiveBackend = {
      refresh: backend.refresh.bind(backend),
      end: backend.end.bind(backend),
      listen: backend.listen.bind(backend),
      close: backend.close.bind(backend),
      seqs: async (channels) => {
        await reading;
        const seqs = await backend.seqs(channels);

        await sending;

        return seqs;
      },
    };
    const hub = hubOf(slow);

    await hub.listen();
    const opening = hub.open({ channels: ['users.1'], scope: ADA, connection: 'tab-a-0001' });

    await settle();
    await backend.refresh('users.1', null, undefined); // seq 1 — before hello reads: hello counts it
    read();
    await settle();
    await backend.refresh('users.1', null, undefined); // seq 2 — after hello read, before it went out
    send();
    const reader = new LiveStreamReader(await opening);

    cleanups.push(() => reader.close());
    await reader.waitFor(1);
    await settle();
    expect((await reader.hello()).seq).toEqual({ 'users.1': 1 });
    expect(reader.hints.map((hint) => hint.seq)).toEqual([2]);
  });

  it('reconnecting with Last-Event-ID: hello names the channels whose sequence moved meanwhile', async () => {
    const backend = new MemoryLiveBackend();
    const hub = hubOf(backend);

    await hub.listen();
    const first = await open(hub, ['users.1', 'dashboard.sign-ins']);

    await first.hello();
    await backend.refresh('users.1', null, undefined);
    await first.waitFor(1);
    const lastEventId = first.events.at(-1)!.id!;

    await first.close();
    // While it was away: one more hint on the profile, none on the island.
    await backend.refresh('users.1', ['profile'], undefined);
    const again = await open(hub, ['users.1', 'dashboard.sign-ins'], { lastEventId });

    expect(await again.hello()).toEqual({ seq: { 'users.1': 2, 'dashboard.sign-ins': 0 }, missed: ['users.1'] });
  });

  it('sends heartbeats on an idle stream (a comment line, every LIVE_HEARTBEAT_SECONDS)', async () => {
    const hub = hubOf(new MemoryLiveBackend(), { heartbeatSeconds: 0.02 });

    await hub.listen();
    const reader = await open(hub, ['users.1']);

    await reader.waitFor(() => reader.heartbeats >= 3);
    expect(reader.hints).toEqual([]);
  });

  it('a session that ended (signed out, in any process): its streams get `end` and close — no further hints; others stay', async () => {
    const backend = new MemoryLiveBackend();
    const hub = hubOf(backend);

    await hub.listen();
    const adaA = await open(hub, ['users.1'], { connection: 'tab-a-0001' });
    const adaB = await open(hub, ['users.1'], { connection: 'tab-b-0001' });
    const grace = await open(hub, ['users.1'], { scope: GRACE, connection: 'tab-g-0001' });

    await Promise.all([adaA.hello(), adaB.hello(), grace.hello()]);
    await backend.end(ADA);
    await Promise.all([adaA.closed, adaB.closed]);
    expect(adaB.events.at(-1)).toEqual({ event: 'end', id: undefined, data: {} });
    await backend.refresh('users.1', null, undefined);
    await grace.waitFor(1);
    expect(adaB.hints).toEqual([]);
    expect(hub.size).toBe(1);
  });

  it('the sign-ins of an account ended: its streams close without `end` and with a pause to reconnect after — other accounts, guests and the sessions stay', async () => {
    const backend = new MemoryLiveBackend();
    const hub = hubOf(backend);

    await hub.listen();
    const adaA = await open(hub, ['users.1'], { connection: 'tab-a-0001', scope: 'session-a1', account: 'a:ada' });
    const adaB = await open(hub, ['users.1'], { connection: 'tab-b-0001', scope: 'session-a2', account: 'a:ada' });
    const grace = await open(hub, ['users.1'], { connection: 'tab-g-0001', scope: 'session-g', account: 'a:grace' });
    const guest = await open(hub, ['users.1'], { connection: 'tab-x-0001', scope: 'session-x' });

    await Promise.all([adaA.hello(), adaB.hello(), grace.hello(), guest.hello()]);
    // The name of a session is no name of an account, and a guess is no name of either.
    await backend.end('session-g-but-not');
    await backend.end('a:ada');
    await Promise.all([adaA.closed, adaB.closed]);
    for (const reader of [adaA, adaB]) {
      expect(reader.events.map((each) => each.event)).toEqual(['hello']);
      expect(reader.retryMs).toBeGreaterThanOrEqual(1000);
      expect(reader.retryMs).toBeLessThanOrEqual(10_000);
    }

    expect(hub.size).toBe(2);
    await backend.refresh('users.1', null, undefined);
    await Promise.all([grace.waitFor(1), guest.waitFor(1)]);
  });

  it('a rollout of `APP_KEY`: an end announced under either key closes the streams of a process on the other, each once', async () => {
    const k0 = liveKeys(new Uint8Array(32).fill(1));
    const k1 = liveKeys(new Uint8Array(32).fill(2), [new Uint8Array(32).fill(1)]);

    // `from` announces the end the way the live wiring does (one message per key it knows), `to` has the streams.
    for (const [from, to] of [
      [k0, k1],
      [k1, k0],
      [k1, k1],
    ] as const) {
      const backend = new MemoryLiveBackend();
      const hub = hubOf(backend);

      await hub.listen();
      const process = new LiveTokens(to);
      const reader = new LiveStreamController(
        hub,
        process,
        20,
        () => ADA,
        { check: async () => ({ kind: 'account', scope: 'acct-1' }) },
        undefined,
        new Redactor(),
      );
      const stream = new LiveStreamReader(
        await reader.handle({
          request: new Request(
            `http://app.test/_marmeon/live?v=1&connection=tab-a-0001&c=${encodeURIComponent(`${process.sign(ADA, 'users.1')}.users.1`)}`,
          ),
        } as never),
      );

      cleanups.push(() => stream.close());
      await stream.hello();
      for (const keyed of new LiveTokens(from).accountScopes('acct-1')) await backend.end(keyed);
      await stream.closed;
      expect(stream.events.map((each) => each.event)).toEqual(['hello']);
      expect(hub.size).toBe(0);
    }
  });

  it('a stream filed under two scopes is closed once by `*` and leaves every index', async () => {
    const backend = new MemoryLiveBackend();
    const hub = hubOf(backend);

    await hub.listen();
    const reader = await open(hub, ['users.1'], { connection: 'tab-a-0001', scope: 'session-a' });
    const both = new LiveStreamReader(
      await hub.open({ channels: ['users.1'], scope: 'session-b', accounts: ['a:new', 'a:old'], connection: 'tab-b-0001' }),
    );

    cleanups.push(() => both.close());
    await Promise.all([reader.hello(), both.hello()]);
    const close = vi.spyOn(OpenStream.prototype, 'reconnect');

    try {
      await backend.end('*');
      await both.closed;
      expect(close).toHaveBeenCalledTimes(1);
      expect(hub.size).toBe(1);
      // Neither scope names the stream any more: a later end finds nothing to close.
      await backend.end('a:old');
      await backend.end('a:new');
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      close.mockRestore();
    }
  });

  it("every account ended ('*'): every account's streams close, a guest's stays", async () => {
    const backend = new MemoryLiveBackend();
    const hub = hubOf(backend);

    await hub.listen();
    const ada = await open(hub, ['users.1'], { connection: 'tab-a-0001', scope: 'session-a', account: 'a:ada' });
    const grace = await open(hub, ['users.1'], { connection: 'tab-g-0001', scope: 'session-g', account: 'a:grace' });
    const guest = await open(hub, ['users.1'], { connection: 'tab-x-0001', scope: 'session-x' });

    await Promise.all([ada.hello(), grace.hello(), guest.hello()]);
    await backend.end('*');
    await Promise.all([ada.closed, grace.closed]);
    expect(hub.size).toBe(1);
    await backend.refresh('users.1', null, undefined);
    await guest.waitFor(1);
  });

  it('a stream lives at most LIVE_MAX_STREAM_SECONDS (a quarter less at most): it closes without `end` and its browser connects again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const hub = hubOf(new MemoryLiveBackend(), { maxStreamSeconds: 100 });

      await hub.listen();
      const reader = await open(hub, ['users.1'], { account: 'a:ada' });

      await reader.hello();
      await vi.advanceTimersByTimeAsync(74_000);
      expect(hub.size).toBe(1); // never before three quarters
      await vi.advanceTimersByTimeAsync(27_000);
      await reader.closed;
      expect(reader.events.map((each) => each.event)).toEqual(['hello']);
      expect(hub.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an end of the account that arrived after its sign-in was asked about: the stream, opened on that answer, closes again at once', async () => {
    // Only `performance` and `Date` are faked, and the wall clock is moved on purpose: the order is the monotonic clock's, not the wall clock's.
    vi.useFakeTimers({ toFake: ['performance', 'Date'] });
    try {
      const backend = new MemoryLiveBackend();
      const hub = hubOf(backend);

      await hub.listen();
      await open(hub, ['users.1'], { account: 'other' }).then((reader) => reader.hello()); // the hub listens
      const checkedAt = monotonicNow();

      vi.advanceTimersByTime(1);
      vi.setSystemTime(Date.now() - 60_000); // the wall clock steps back between the check and the end
      await backend.end('a:ada');
      const stale = new LiveStreamReader(
        await hub.open({ channels: ['users.1'], scope: 'session-a', accounts: ['a:ada'], checkedAt, connection: 'tab-s-0001' }),
      );

      cleanups.push(() => stale.close());
      await stale.closed;
      expect(stale.events.map((each) => each.event)).toEqual(['hello']);
      // Asked after the end: it stands.
      vi.advanceTimersByTime(1);
      const later = new LiveStreamReader(
        await hub.open({
          channels: ['users.1'],
          scope: 'session-b',
          accounts: ['a:ada'],
          checkedAt: monotonicNow(),
          connection: 'tab-t-0001',
        }),
      );

      cleanups.push(() => later.close());
      await later.hello();
      // In the very same millisecond the end counts as later (a tie is not safe to call earlier).
      const tie = monotonicNow();

      await backend.end('a:grace');
      const same = new LiveStreamReader(
        await hub.open({
          channels: ['users.1'],
          scope: 'session-d',
          accounts: ['a:grace'],
          checkedAt: tie,
          connection: 'tab-v-0001',
        }),
      );

      cleanups.push(() => same.close());
      await same.closed;
      // `*` counts as well.
      vi.advanceTimersByTime(1);
      await backend.end('*');
      const star = new LiveStreamReader(
        await hub.open({
          channels: ['users.1'],
          scope: 'session-c',
          accounts: ['a:eve'],
          checkedAt: monotonicNow() - 5,
          connection: 'tab-u-0001',
        }),
      );

      cleanups.push(() => star.close());
      await star.closed;
    } finally {
      vi.useRealTimers();
    }
  });

  it('remembers only the ends of accounts (and `*`), forgets them after a minute, and keeps them in time order', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      const backend = new MemoryLiveBackend();
      const hub = hubOf(backend);

      await hub.listen();
      await (await open(hub, ['users.1'], { account: 'a:other' })).hello();
      for (let i = 0; i < 50; i++) await backend.end(`session-${i}`);
      expect(hub.endsRemembered).toBe(0);
      await backend.end('a:ada');
      await backend.end('a:grace');
      await backend.end('a:ada'); // again: moves to the end, still two entries
      expect(hub.endsRemembered).toBe(2);
      vi.advanceTimersByTime(90_000);
      await backend.end('a:eve');
      expect(hub.endsRemembered).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a session end forgotten before the stream opened is not ruled out: the stream asks its browser to connect again', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      const backend = new MemoryLiveBackend();
      const hub = hubOf(backend);

      await hub.listen();
      await (await open(hub, ['users.1'], { scope: 'other' })).hello();
      const checkedAt = monotonicNow();

      await backend.end('gone');
      vi.advanceTimersByTime(90_000);
      await backend.end('another'); // prunes 'gone'
      expect(hub.sessionEndsRemembered).toBe(1);
      const reconnect = vi.spyOn(OpenStream.prototype, 'reconnect');

      cleanups.push(() => reconnect.mockRestore());
      const reader = new LiveStreamReader(
        await hub.open({ channels: ['users.1'], scope: 'gone', checkedAt, connection: 'tab-w-0001' }),
      );

      cleanups.push(() => reader.close());
      await reader.hello();
      expect(reconnect).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an account end forgotten before the stream opened is not ruled out: the stream asks its browser to connect again', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      const backend = new MemoryLiveBackend();
      const hub = hubOf(backend);

      await hub.listen();
      const checkedAt = monotonicNow();

      await backend.end('a:ada');
      vi.advanceTimersByTime(90_000);
      await backend.end('a:grace'); // prunes 'a:ada'
      expect(hub.endsRemembered).toBe(1);
      const reconnect = vi.spyOn(OpenStream.prototype, 'reconnect');

      cleanups.push(() => reconnect.mockRestore());
      const reader = new LiveStreamReader(
        await hub.open({ channels: ['users.1'], scope: 'session-a', accounts: ['a:ada'], checkedAt, connection: 'tab-z-0001' }),
      );

      cleanups.push(() => reader.close());
      await reader.closed;
      expect(reconnect).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a hub that began to listen after the session was read cannot rule out an end: the first stream asks its browser to connect again', async () => {
    const hub = hubOf(); // not listening yet: the first stream subscribes
    const checkedAt = monotonicNow();
    const reconnect = vi.spyOn(OpenStream.prototype, 'reconnect');

    cleanups.push(() => reconnect.mockRestore());
    const first = new LiveStreamReader(
      await hub.open({ channels: ['users.1'], scope: 'fresh', checkedAt, connection: 'tab-x-0001' }),
    );

    cleanups.push(() => first.close());
    await first.hello();
    expect(reconnect).toHaveBeenCalledTimes(1);
    // Asked after the subscription: nothing to doubt.
    const second = new LiveStreamReader(
      await hub.open({ channels: ['users.1'], scope: 'fresh-2', checkedAt: monotonicNow(), connection: 'tab-y-0001' }),
    );

    cleanups.push(() => second.close());
    await second.hello();
    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  it('LiveTokens names the account under every key, the current one first', () => {
    const both = new LiveTokens(liveKeys(new Uint8Array(32).fill(2), [new Uint8Array(32).fill(1)]));
    const old = new LiveTokens(liveKeys(new Uint8Array(32).fill(1)));

    expect(both.accountScopes('abc')).toEqual([both.accountScope('abc'), old.accountScope('abc')]);
  });

  it('the account scope that crosses the backend is keyed: it is not the unkeyed one, and another key makes another', () => {
    const one = new LiveTokens(liveKeys(new Uint8Array(32).fill(1)));
    const two = new LiveTokens(liveKeys(new Uint8Array(32).fill(2)));

    expect(one.accountScope('abc')).not.toBe('abc');
    expect(one.accountScope('abc')).toBe(one.accountScope('abc'));
    expect(one.accountScope('abc')).not.toBe(two.accountScope('abc'));
    expect(one.accountScope('abc')).not.toBe(one.accountScope('abd'));
  });

  it('the server closing ends every stream (without `end`: the browser reconnects to the next server)', async () => {
    const closing = new AbortController();
    const hub = hubOf(new MemoryLiveBackend(), {}, closing.signal);

    await hub.listen();
    const reader = await open(hub, ['users.1']);

    await reader.hello();
    closing.abort();
    await reader.closed;
    expect(reader.events.map((each) => each.event)).toEqual(['hello']);
    expect(hub.size).toBe(0);
  });

  it('the server began closing: a stream asked for afterwards is refused (503) — none opens that would hold server.close()', async () => {
    const closing = new AbortController();
    const hub = hubOf(new MemoryLiveBackend(), {}, closing.signal);

    await hub.listen();
    closing.abort();
    const late = await hub.open({ channels: ['users.1'], scope: ADA, connection: 'tab-a-0001' });

    await late.body?.cancel();
    expect([late.status, late.headers.get('retry-after'), hub.size]).toEqual([503, '1', 0]);
    // A hub made after the server began closing knows it, too.
    const after = hubOf(new MemoryLiveBackend(), {}, closing.signal);
    const refused = await after.open({ channels: ['users.1'], scope: ADA, connection: 'tab-a-0001' });

    await refused.body?.cancel();
    expect([refused.status, after.size]).toEqual([503, 0]);
  });

  it('the server closing while a stream is being opened (hello on its way): that stream is refused and gone too', async () => {
    const closing = new AbortController();
    const backend = new MemoryLiveBackend();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow: LiveBackend = {
      refresh: backend.refresh.bind(backend),
      end: backend.end.bind(backend),
      listen: backend.listen.bind(backend),
      close: backend.close.bind(backend),
      seqs: async (channels) => (await gate, backend.seqs(channels)),
    };
    const hub = hubOf(slow, {}, closing.signal);

    await hub.listen();
    const opening = hub.open({ channels: ['users.1'], scope: ADA, connection: 'tab-a-0001' });

    await settle();
    closing.abort();
    release();
    const response = await opening;

    await response.body?.cancel();
    expect([response.status, hub.size]).toEqual([503, 0]);
  });

  it('a tab that goes away closes its stream (the hub lets go of it)', async () => {
    const hub = hubOf();

    await hub.listen();
    const reader = await open(hub, ['users.1']);

    await reader.hello();
    expect(hub.size).toBe(1);
    await reader.close();
    expect(hub.size).toBe(0);
  });
});

describe('a backend that may have missed messages', () => {
  class LosingBackend extends MemoryLiveBackend {
    lost: (() => void) | undefined;
    /** Holds `listen` back until it resolves. */
    gate: Promise<void> | undefined;
    failures = 0;
    seqsGate: Promise<void> | undefined;
    override async listen(listener: (message: LiveMessage) => void, onLost?: () => void) {
      this.lost = onLost;
      await this.gate;
      if (this.failures > 0) {
        this.failures -= 1;
        throw new Error('no start');
      }

      return super.listen(listener);
    }

    override async seqs(channels: readonly string[]) {
      await this.seqsGate;

      return super.seqs(channels);
    }
  }

  /** The hub's `retryMs` lies outside the range of a reconnect's pause, so a stream closed by `reconnect()` tells from one closed otherwise. */
  const hubFor = (backend: LiveBackend, logger: Logger = silent, closing?: AbortSignal) => {
    const hub = new LiveHub(backend, { heartbeatSeconds: 20, retryMs: 50_000, maxStreams: 100 }, logger, closing, new Redactor());

    cleanups.push(() => hub.close());

    return hub;
  };
  const reconnected = (reader: LiveStreamReader) => {
    expect(reader.retryMs).toBeGreaterThanOrEqual(1000);
    expect(reader.retryMs).toBeLessThanOrEqual(10_000);
    expect(reader.events.map((each) => each.event)).not.toContain('end');
  };
  const gateOf = () => {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));

    return { promise, open };
  };
  const readerOf = async (hub: LiveHub, request: Partial<LiveStreamRequest> = {}) => {
    const reader = new LiveStreamReader(
      await hub.open({ channels: ['users.1'], scope: 'session-a', connection: 'tab-s-0001', ...request }),
    );

    cleanups.push(() => reader.close());

    return reader;
  };

  it("every open stream connects again — a guest's and a signed-in one's — told to wait, not ended", async () => {
    const backend = new LosingBackend();
    const hub = hubFor(backend);

    await hub.listen();
    const guest = await readerOf(hub, { connection: 'tab-a-0001', scope: 'session-a' });
    const signedIn = await readerOf(hub, { connection: 'tab-b-0001', scope: 'session-b', accounts: ['a:ada'] });

    await Promise.all([guest.hello(), signedIn.hello()]);
    backend.lost!();
    await Promise.all([guest.closed, signedIn.closed]);
    for (const reader of [guest, signedIn]) {
      reconnected(reader);
      expect(reader.events.map((each) => each.event)).toEqual(['hello']);
    }

    expect(hub.size).toBe(0);
  });

  it('a stream whose sign-in was read before the loss and that opens after it is asked again', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'Date'] });
    try {
      const backend = new LosingBackend();
      const hub = hubFor(backend);

      await hub.listen();
      const checkedAt = monotonicNow();

      vi.advanceTimersByTime(1);
      backend.lost!();
      const stale = await readerOf(hub, { accounts: ['a:ada'], checkedAt });

      await stale.closed;
      expect(stale.events.map((each) => each.event)).toEqual(['hello']);
      reconnected(stale);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a stream whose sign-in was read after the loss opens and hears hints', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'Date'] });
    try {
      const backend = new LosingBackend();
      const hub = hubFor(backend);

      await hub.listen();
      backend.lost!();
      vi.advanceTimersByTime(1);
      const checkedAt = monotonicNow();
      const fresh = await readerOf(hub, { accounts: ['a:ada'], checkedAt });

      await fresh.hello();
      await backend.refresh('users.1', null, undefined);
      await fresh.waitFor(1);
      expect(fresh.hints).toHaveLength(1);
      expect(hub.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a loss while the start still waits does not pull the hub back to before it: a sign-in read after the loss and before the start is asked again', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'Date'] });
    try {
      const backend = new LosingBackend();
      const gate = gateOf();

      backend.gate = gate.promise;
      const hub = hubFor(backend);
      const starting = hub.listen();

      await settle();
      backend.lost!();
      vi.advanceTimersByTime(1);
      const checkedAt = monotonicNow();

      vi.advanceTimersByTime(1);
      gate.open();
      await starting;
      const reader = await readerOf(hub, { accounts: ['a:ada'], checkedAt });

      await reader.closed;
      expect(reader.events.map((each) => each.event)).toEqual(['hello']);
      reconnected(reader);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a stray loss after a start that failed does not count: the next start sets what the hub knows from', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'Date'] });
    try {
      const backend = new LosingBackend();

      backend.failures = 1;
      const hub = hubFor(backend);

      await expect(hub.listen()).rejects.toThrow('no start');
      const stray = backend.lost!;

      vi.advanceTimersByTime(1);
      stray();
      vi.advanceTimersByTime(1);
      const checkedAt = monotonicNow();

      vi.advanceTimersByTime(1);
      await hub.listen();
      const reader = await readerOf(hub, { accounts: ['a:ada'], checkedAt });

      await reader.closed;
      reconnected(reader);
      vi.advanceTimersByTime(1);
      const later = await readerOf(hub, { accounts: ['a:ada'], checkedAt: monotonicNow(), connection: 'tab-t-0001' });

      await later.hello();
      expect(hub.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a loss is logged once with the streams it closed — and not at all when the hub is closed', async () => {
    const warnings: { message: string; fields: unknown }[] = [];
    const logger: Logger = {
      ...silent,
      warn: (message: string, fields?: unknown) => void warnings.push({ message, fields }),
    } as Logger;
    const closing = new AbortController();
    const backend = new LosingBackend();
    const hub = hubFor(backend, logger, closing.signal);

    await hub.listen();
    const readers = [
      await readerOf(hub, { connection: 'tab-a-0001' }),
      await readerOf(hub, { connection: 'tab-b-0001', scope: 'session-b' }),
    ];

    await Promise.all(readers.map((reader) => reader.hello()));
    backend.lost!();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.fields).toEqual({ streams: 2 });
    closing.abort();
    backend.lost!();
    expect(warnings).toHaveLength(1);
  });

  it.each(sinks)(
    'a logger whose warn line $name does not keep the streams from connecting again, or reach the backend',
    async ({ warn }) => {
      const logger: Logger = { ...silent, warn } as Logger;
      const backend = new LosingBackend();
      const hub = hubFor(backend, logger);

      await hub.listen();
      const readers = [
        await readerOf(hub, { connection: 'tab-a-0001' }),
        await readerOf(hub, { connection: 'tab-b-0001', scope: 'session-b' }),
      ];

      await Promise.all(readers.map((reader) => reader.hello()));
      const rejected = await collectRejections(async () => {
        expect(() => backend.lost!()).not.toThrow();
      });

      expect(rejected).toEqual([]);
      await Promise.all(readers.map((reader) => reader.closed));
      for (const reader of readers) reconnected(reader);
      expect(hub.size).toBe(0);
    },
  );

  it('a stream that is still opening when the loss comes connects again, without ever saying hello', async () => {
    const backend = new LosingBackend();
    const gate = gateOf();

    backend.seqsGate = gate.promise;
    const hub = hubFor(backend);

    await hub.listen();
    const opening = readerOf(hub);

    await settle();
    expect(hub.size).toBe(1);
    backend.lost!();
    gate.open();
    const reader = await opening;

    await reader.closed;
    expect(reader.events).toEqual([]);
    reconnected(reader);
    expect(hub.size).toBe(0);
  });

  it('after the loss a reconnect names the channel that moved as missed', async () => {
    const backend = new LosingBackend();
    const hub = hubFor(backend);

    await hub.listen();
    const first = await readerOf(hub);

    await first.hello();
    backend.lost!();
    await first.closed;
    await backend.refresh('users.1', null, undefined);
    const again = await readerOf(hub, { lastEventId: first.events[0]!.id! });

    expect((await again.hello()).missed).toEqual(['users.1']);
  });
});

describe('a channel whose counter started again (its key expired, was evicted or flushed)', () => {
  /** A backend whose sequences can be forgotten — what Redis does after a day without hints (TTL), an eviction or a flush. */
  function forgetful() {
    const memory = new MemoryLiveBackend();
    const listeners = new Set<(message: LiveMessage) => void>();
    let seqs = new Map<string, number>();
    const backend: LiveBackend = {
      refresh: async (channel, only, except) => {
        const seq = (seqs.get(channel) ?? 0) + 1;

        seqs.set(channel, seq);
        for (const listener of listeners)
          listener({ kind: 'refresh', channel, only, seq, ...(except === undefined ? {} : { except }) });

        return seq;
      },
      end: memory.end.bind(memory),
      seqs: async (channels) => channels.map((channel) => seqs.get(channel) ?? 0),
      listen: async (listener) => (listeners.add(listener), async () => void listeners.delete(listener)),
      close: async () => listeners.clear(),
    };

    return { backend, forget: () => (seqs = new Map()) };
  }

  it('an open stream that saw 5 is told the hints of the new count (1, 2, …) — never drops them as old', async () => {
    const { backend, forget } = forgetful();
    const hub = hubOf(backend);

    await hub.listen();
    const reader = await open(hub, ['users.1']);

    await reader.hello();
    for (let n = 0; n < 5; n++) await backend.refresh('users.1', ['profile'], undefined);
    await reader.waitFor(5);
    forget();
    await backend.refresh('users.1', ['profile'], undefined);
    await backend.refresh('users.1', ['profile'], undefined);
    await reader.waitFor(7);
    expect(reader.hints.map((hint) => hint.seq)).toEqual([1, 2, 3, 4, 5, 1, 2]);
  });

  it('a reconnect with a Last-Event-ID above the new count: hello names the channel as missed — the tab reloads once', async () => {
    const { backend, forget } = forgetful();
    const hub = hubOf(backend);

    await hub.listen();
    for (let n = 0; n < 5; n++) await backend.refresh('users.1', null, undefined);
    forget();
    await backend.refresh('users.1', null, undefined);
    const reader = await open(hub, ['users.1'], { lastEventId: 'users.1=5' });

    expect(await reader.hello()).toEqual({ seq: { 'users.1': 1 }, missed: ['users.1'] });
  });
});

describe('the memory backend — bounded like Redis', () => {
  it('forgets the channel hinted longest ago beyond maxChannels, and a channel a day after its last hint', async () => {
    let now = 0;
    const backend = new MemoryLiveBackend({ maxChannels: 3, now: () => now });

    for (const channel of ['users.1', 'users.2', 'users.3']) await backend.refresh(channel, null, undefined);
    await backend.refresh('users.1', null, undefined); // hinted again: the newest now
    await backend.refresh('users.4', null, undefined); // one too many: users.2 (hinted longest ago) goes
    expect(await backend.seqs(['users.1', 'users.2', 'users.3', 'users.4'])).toEqual([2, 0, 1, 1]);
    now = 86_400_000 - 1;
    expect(await backend.seqs(['users.1'])).toEqual([2]);
    now = 86_400_000;
    expect(await backend.seqs(['users.1', 'users.3', 'users.4'])).toEqual([0, 0, 0]);
  });

  it('a forgotten channel counts on above every forgotten sequence — a stream still open takes its next hint', async () => {
    const backend = new MemoryLiveBackend({ maxChannels: 2 });
    const hub = hubOf(backend);

    await hub.listen();
    const reader = await open(hub, ['users.1']);

    for (let n = 0; n < 5; n++) await backend.refresh('users.1', null, undefined);
    await reader.waitFor(5);
    // Two other channels push users.1 out — the stream saw 5.
    await backend.refresh('users.2', null, undefined);
    await backend.refresh('users.3', null, undefined);
    expect(await backend.seqs(['users.1'])).toEqual([0]);
    expect(await backend.refresh('users.1', null, undefined)).toBe(6);
    await reader.waitFor(6);
    expect(reader.hints.at(-1)).toEqual({ channel: 'users.1', only: null, seq: 6 });
  });
});

describe('the Broadcaster — after the commit, never in a rollback', () => {
  const owner = {};

  it('inside a transaction the hint goes out once it committed — not before', async () => {
    const backend = new MemoryLiveBackend();
    const hub = hubOf(backend);

    await hub.listen();
    const reader = await open(hub, ['users.1']);

    await reader.hello();
    const recorder = new BroadcastTester();

    await runTransaction(owner, 'default', async () => {
      await broadcasterOf(backend, undefined, recorder).refresh('users.1', { only: ['profile'] });
      await settle();
      expect(reader.hints).toEqual([]);
      recorder.assertNothingRefreshed();
    });
    await reader.waitFor(1);
    recorder.assertRefreshed('users.1', { only: ['profile'], times: 1 });
  });

  it('a transaction that rolls back sends nothing', async () => {
    const backend = new MemoryLiveBackend();
    const hub = hubOf(backend);

    await hub.listen();
    const reader = await open(hub, ['users.1']);

    await reader.hello();
    const recorder = new BroadcastTester();

    await expect(
      runTransaction(owner, 'default', async () => {
        await broadcasterOf(backend, undefined, recorder).refresh('users.1');
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    await settle();
    expect(reader.hints).toEqual([]);
    expect(await backend.seqs(['users.1'])).toEqual([0]);
    recorder.assertNothingRefreshed();
    expect(() => recorder.assertRefreshed('users.1')).toThrow('Expected users.1 to be refreshed — refreshed: nothing.');
  });

  it('equal hints of one transaction go out once after its commit — the channel counts one', async () => {
    const backend = new MemoryLiveBackend();
    const recorder = new BroadcastTester();
    const broadcast = broadcasterOf(backend, undefined, recorder);

    await runTransaction(owner, 'default', async () => {
      for (let row = 0; row < 3; row++) await broadcast.refresh('users.1', { only: ['profile', 'bell'] });
      await broadcast.refresh('users.1', { only: ['bell', 'profile'] });
    });
    recorder.assertRefreshed('users.1', { times: 1 });
    expect(await backend.seqs(['users.1'])).toEqual([1]);
  });

  it('hints that differ in channel or props stay apart', async () => {
    const backend = new MemoryLiveBackend();
    const recorder = new BroadcastTester();
    const broadcast = broadcasterOf(backend, undefined, recorder);

    await runTransaction(owner, 'default', async () => {
      await broadcast.refresh('users.1', { only: ['profile'] });
      await broadcast.refresh('users.1', { only: ['bell'] });
      await broadcast.refresh('users.1');
      await broadcast.refresh('users.1');
      await broadcast.refresh('users.2');
    });
    expect(recorder.refreshed().map((refresh) => [refresh.channel, refresh.only])).toEqual([
      ['users.1', ['profile']],
      ['users.1', ['bell']],
      ['users.1', null],
      ['users.2', null],
    ]);
    expect(await backend.seqs(['users.1', 'users.2'])).toEqual([3, 1]);
  });

  it('hints that leave out different tabs stay apart; those that leave out the same tab are one', async () => {
    const backend = new MemoryLiveBackend();
    const recorder = new BroadcastTester();

    await runTransaction(owner, 'default', async () => {
      await broadcasterOf(backend, 'tab-a-0001', recorder).refresh('users.1');
      await broadcasterOf(backend, undefined, recorder).refresh('users.1');
    });
    expect(recorder.refreshed('users.1').map((refresh) => refresh.connection)).toEqual(['tab-a-0001', undefined]);
    expect(await backend.seqs(['users.1'])).toEqual([2]);

    recorder.clear();
    await runTransaction(owner, 'default', async () => {
      await broadcasterOf(backend, 'tab-a-0001', recorder).refresh('users.1');
      await broadcasterOf(backend, 'tab-a-0001', recorder).refresh('users.1');
    });
    expect(recorder.refreshed('users.1').map((refresh) => refresh.connection)).toEqual(['tab-a-0001']);
    expect(await backend.seqs(['users.1'])).toEqual([3]);
  });

  it('outside a transaction every hint goes out at once', async () => {
    const backend = new MemoryLiveBackend();
    const recorder = new BroadcastTester();
    const broadcast = broadcasterOf(backend, undefined, recorder);

    await broadcast.refresh('users.1');
    await broadcast.refresh('users.1');
    recorder.assertRefreshed('users.1', { times: 2 });
    expect(await backend.seqs(['users.1'])).toEqual([2]);
  });

  it('two transactions one after the other each send their hint', async () => {
    const recorder = new BroadcastTester();
    const broadcast = broadcasterOf(new MemoryLiveBackend(), undefined, recorder);

    await runTransaction(owner, 'default', () => broadcast.refresh('users.1'));
    await runTransaction(owner, 'default', () => broadcast.refresh('users.1'));
    recorder.assertRefreshed('users.1', { times: 2 });
  });

  it('a hint of a savepoint that rolled back does not displace the equal one outside it', async () => {
    const backend = new MemoryLiveBackend();
    const recorder = new BroadcastTester();
    const broadcast = broadcasterOf(backend, undefined, recorder);

    await runTransaction(owner, 'default', async () => {
      await expect(
        runTransaction(owner, 'default', async () => {
          await broadcast.refresh('users.1');
          throw new Error('savepoint rolled back');
        }),
      ).rejects.toThrow('savepoint rolled back');
      await broadcast.refresh('users.1');
    });
    recorder.assertRefreshed('users.1', { times: 1 });
    expect(await backend.seqs(['users.1'])).toEqual([1]);
  });

  it('equal hints of nested transactions go out once, at the outermost commit', async () => {
    const backend = new MemoryLiveBackend();
    const recorder = new BroadcastTester();
    const broadcast = broadcasterOf(backend, undefined, recorder);

    await runTransaction(owner, 'default', async () => {
      await broadcast.refresh('users.1');
      await runTransaction(owner, 'default', async () => {
        await broadcast.refresh('users.1');
        await runTransaction(owner, 'default', () => broadcast.refresh('users.1'));
      });
      await settle();
      recorder.assertNothingRefreshed();
    });
    recorder.assertRefreshed('users.1', { times: 1 });
  });

  it('a transaction that rolls back after equal hints sends none', async () => {
    const recorder = new BroadcastTester();
    const broadcast = broadcasterOf(new MemoryLiveBackend(), undefined, recorder);

    await expect(
      runTransaction(owner, 'default', async () => {
        await broadcast.refresh('users.1');
        await broadcast.refresh('users.1');
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    recorder.assertNothingRefreshed();
  });

  it('refuses a channel that is no name and an `only` that is no list', async () => {
    const broadcast = broadcasterOf(new MemoryLiveBackend());

    await expect(broadcast.refresh('users 1')).rejects.toThrow(/a live channel is a name/);
    await expect(broadcast.refresh('users.1', { only: 'profile' } as never)).rejects.toThrow(/only is a list of prop names/);
  });

  it('a backend that fails loses the hint, not the request (logged)', async () => {
    const errors: string[] = [];
    const logger: Logger = { ...silent, error: (message) => void errors.push(message), child: () => logger };
    const memory = new MemoryLiveBackend();
    const failing: LiveBackend = {
      refresh: async () => Promise.reject(new Error('down')),
      end: (scope) => memory.end(scope),
      seqs: (channels) => memory.seqs(channels),
      listen: (listener) => memory.listen(listener),
      close: () => memory.close(),
    };

    await new LiveBroadcaster({ backend: () => failing, connection: undefined, logger }).refresh('users.1');
    expect(errors).toEqual(['A live hint on "users.1" could not be sent']);
  });
});

describe('a logger that fails does not change what a stream or a hint ends in', () => {
  it.each(sinks)(
    "a logger whose warn line $name still refuses the session's extra stream with 429, and leaves no rejection",
    async ({ warn }) => {
      const logger: Logger = { ...silent, warn } as Logger;
      const hub = new LiveHub(
        new MemoryLiveBackend(),
        { heartbeatSeconds: 20, retryMs: 3000, maxStreams: 100, maxStreamsPerSession: 1 },
        logger,
        undefined,
        new Redactor(),
      );

      cleanups.push(() => hub.close());
      await hub.listen();
      const first = new LiveStreamReader(await hub.open({ channels: ['users.1'], scope: ADA, connection: 'tab-a-0001' }));

      cleanups.push(() => first.close());
      const rejected = await collectRejections(async () => {
        const refused = await hub.open({ channels: ['users.1'], scope: ADA, connection: 'tab-b-0001' });

        expect(refused.status).toBe(429);
      });

      expect(rejected).toEqual([]);
    },
  );

  it.each(sinks)(
    'a logger whose error line $name still answers 503 when the stream cannot start, and leaves no rejection',
    async ({ error }) => {
      const logger: Logger = { ...silent, error } as Logger;
      const memory = new MemoryLiveBackend();
      const failing: LiveBackend = {
        refresh: (...args) => memory.refresh(...args),
        end: (scope) => memory.end(scope),
        seqs: async () => Promise.reject(new Error('down')),
        listen: (listener) => memory.listen(listener),
        close: () => memory.close(),
      };
      const hub = new LiveHub(
        failing,
        { heartbeatSeconds: 20, retryMs: 3000, maxStreams: 100 },
        logger,
        undefined,
        new Redactor(),
      );

      cleanups.push(() => hub.close());
      const rejected = await collectRejections(async () => {
        const response = await hub.open({ channels: ['users.1'], scope: ADA, connection: 'tab-a-0001' });

        expect(response.status).toBe(503);
        expect(hub.size).toBe(0);
      });

      expect(rejected).toEqual([]);
    },
  );

  it.each(sinks)(
    'a logger whose error line $name does not fail refresh() of a hint that could not be sent, and leaves no rejection',
    async ({ error }) => {
      const logger: Logger = { ...silent, error } as Logger;
      const memory = new MemoryLiveBackend();
      const failing: LiveBackend = {
        refresh: async () => Promise.reject(new Error('down')),
        end: (scope) => memory.end(scope),
        seqs: (channels) => memory.seqs(channels),
        listen: (listener) => memory.listen(listener),
        close: () => memory.close(),
      };
      const rejected = await collectRejections(async () => {
        await expect(
          new LiveBroadcaster({ backend: () => failing, connection: undefined, logger }).refresh('users.1'),
        ).resolves.toBeUndefined();
      });

      expect(rejected).toEqual([]);
    },
  );
});

describe('an error that cannot be printed still gets its log line', () => {
  const unprintable = [
    { name: 'a value without a prototype', thrown: () => Object.create(null), text: '[object Object]' },
    {
      name: 'a revoked proxy',
      thrown: () => {
        const { proxy, revoke } = Proxy.revocable({}, {});

        revoke();

        return proxy;
      },
      text: 'a thrown value that cannot be printed',
    },
  ];

  const recording = () => {
    const logged: { message: string; context: unknown }[] = [];
    const logger: Logger = {
      ...silent,
      error: (message, context) => void logged.push({ message, context }),
      child: () => logger,
    };

    return { logged, logger };
  };

  it.each(unprintable)('a hint that could not be sent is logged with the text of $name', async ({ thrown, text }) => {
    const { logged, logger } = recording();
    const memory = new MemoryLiveBackend();
    const failing: LiveBackend = {
      refresh: async () => Promise.reject(thrown()),
      end: (scope) => memory.end(scope),
      seqs: (channels) => memory.seqs(channels),
      listen: (listener) => memory.listen(listener),
      close: () => memory.close(),
    };

    await new LiveBroadcaster({ backend: () => failing, connection: undefined, logger }).refresh('users.1');
    expect(logged).toEqual([
      {
        message: 'A live hint on "users.1" could not be sent',
        context: { liveChannel: 'users.1', exception: text },
      },
    ]);
  });

  it.each(unprintable)(
    'a stream that cannot start answers 503 and is logged with the text of $name',
    async ({ thrown, text }) => {
      const { logged, logger } = recording();
      const memory = new MemoryLiveBackend();
      const failing: LiveBackend = {
        refresh: (...args) => memory.refresh(...args),
        end: (scope) => memory.end(scope),
        seqs: async () => Promise.reject(thrown()),
        listen: (listener) => memory.listen(listener),
        close: () => memory.close(),
      };
      const hub = new LiveHub(
        failing,
        { heartbeatSeconds: 20, retryMs: 3000, maxStreams: 100 },
        logger,
        undefined,
        new Redactor(),
      );

      cleanups.push(() => hub.close());
      const response = await hub.open({ channels: ['users.1'], scope: ADA, connection: 'tab-a-0001' });

      expect(response.status).toBe(503);
      expect(logged).toEqual([
        { message: 'A live stream could not start (the live backend failed)', context: { exception: text } },
      ]);
    },
  );
});

describe('a heartbeat keeps a stream alive behind a proxy with an idle timeout', () => {
  /** A TCP proxy that cuts a connection silent for `idle` ms — as nginx, a load balancer or a NAT does. */
  async function proxy(target: number, idle: number): Promise<{ port: number; cut: () => number; close: () => Promise<void> }> {
    let cuts = 0;
    const server: TcpServer = createTcpServer((client) => {
      const upstream = connect(target, '127.0.0.1');

      for (const socket of [client, upstream]) {
        socket.setTimeout(idle, () => {
          cuts++;
          client.destroy();
          upstream.destroy();
        });
        socket.on('error', () => {
          client.destroy();
          upstream.destroy();
        });
      }

      client.pipe(upstream).pipe(client);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    return {
      port: (server.address() as AddressInfo).port,
      cut: () => cuts,
      close: () => new Promise((resolve) => server.close(() => resolve())),
    };
  }

  async function streamThroughProxy(heartbeatSeconds: number) {
    const backend = new MemoryLiveBackend();
    const hub = hubOf(backend, { heartbeatSeconds });

    await hub.listen();
    const app: Server = createServer(async (_request, response) => {
      const answer = await hub.open({ channels: ['users.1'], scope: ADA, connection: 'tab-a-0001' });

      response.writeHead(answer.status, Object.fromEntries(answer.headers));
      for await (const chunk of answer.body!) response.write(chunk);
      response.end();
    });

    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => (app.closeAllConnections(), app.close(() => resolve()))));
    // Idle timeout 400 ms, heartbeat 150 ms (2 s / 1 s scaled down five-fold): alive after 2 s?
    const through = await proxy((app.address() as AddressInfo).port, 400);

    cleanups.push(through.close);
    const reader = new LiveStreamReader(await fetch(`http://127.0.0.1:${through.port}/`));

    cleanups.push(() => reader.close());
    await reader.hello();
    await new Promise((resolve) => setTimeout(resolve, 2_000));

    return { backend, reader, through };
  }

  it('heartbeats every 150 ms keep the stream through a proxy that cuts after 400 ms of silence — a hint after 2 s arrives', async () => {
    const { backend, reader, through } = await streamThroughProxy(0.15);

    expect(reader.ended).toBe(false);
    expect(through.cut()).toBe(0);
    await backend.refresh('users.1', ['profile'], undefined);
    await reader.waitFor(1);
    expect(reader.hints).toEqual([{ channel: 'users.1', only: ['profile'], seq: 1 }]);
  }, 10_000);
});

describe.runIf(REDIS_URL)('the redis backend — every process hears every hint', () => {
  /** A process of the app: its own Redis connections (its own sockets), backend and hub. */
  function processOf(prefix: string, hubOptions: Partial<LiveHubOptions> = {}) {
    const connections = new RedisConnections({ connections: { default: { url: REDIS_URL!, prefix } }, logger: silent });
    const backend = new RedisLiveBackend({
      connection: connections.get(),
      script: defineRedisScript,
      logger: silent,
      redactor: new Redactor(),
    });
    const hub = hubOf(backend, hubOptions);
    // The copy the backend subscribes on: a test reads its client id to cut it.
    const duplicated = vi.spyOn(connections.get(), 'duplicate');

    cleanups.push(async () => {
      // What the test left in Redis goes, whatever happened (a failing assertion included).
      const keys = await connections.get().command<string[]>(['KEYS', `${prefix}*`]);

      if (keys.length > 0) await connections.get().command(['DEL', ...keys]);
      await connections.close();
      // `restoreMocks` is not configured.
      duplicated.mockRestore();
    });

    return { backend, hub, connections, duplicated };
  }

  it('a refresh in one process reaches a stream in the other — with the shared sequence', async () => {
    const prefix = `marmeon-test-${crypto.randomUUID().slice(0, 8)}:`;
    const one = processOf(prefix);
    const two = processOf(prefix);
    const reader = await open(two.hub, ['users.1']);

    expect(await reader.hello()).toEqual({ seq: { 'users.1': 0 } });
    await broadcasterOf(one.backend, 'tab-x-0001').refresh('users.1', { only: ['profile'] });
    await broadcasterOf(one.backend).refresh('users.1');
    await reader.waitFor(2);
    expect(reader.hints).toEqual([
      { channel: 'users.1', only: ['profile'], seq: 1 },
      { channel: 'users.1', only: null, seq: 2 },
    ]);
    expect(await one.backend.seqs(['users.1', 'users.2'])).toEqual([2, 0]);
    const keys = await one.connections.get().command<string[]>(['KEYS', `${prefix}*`]);

    expect(keys).toEqual([`${prefix}live:seq:users.1`]);
    expect(Number(await one.connections.get().command(['TTL', keys[0]!]))).toBeGreaterThan(80_000);
  });

  it('equal hints of one transaction are one message in every process, and the sequence goes up once', async () => {
    const prefix = `marmeon-test-${crypto.randomUUID().slice(0, 8)}:`;
    const one = processOf(prefix);
    const two = processOf(prefix);
    const reader = await open(two.hub, ['users.1']);

    await reader.hello();
    await runTransaction({}, 'default', async () => {
      for (let row = 0; row < 3; row++) await broadcasterOf(one.backend).refresh('users.1', { only: ['profile'] });
    });
    await reader.waitFor(1);
    await settle();
    expect(reader.hints).toEqual([{ channel: 'users.1', only: ['profile'], seq: 1 }]);
    expect(await one.backend.seqs(['users.1'])).toEqual([1]);
  });

  it('the sequence key expired (a day without hints) or was deleted: the open stream still hears the hints that count from 1 again', async () => {
    const prefix = `marmeon-test-${crypto.randomUUID().slice(0, 8)}:`;
    const { backend, hub, connections } = processOf(prefix);
    const reader = await open(hub, ['users.1']);

    await reader.hello();
    for (let n = 0; n < 3; n++) await backend.refresh('users.1', null, undefined);
    await reader.waitFor(3);
    await connections.get().command(['DEL', connections.get().key('live:seq:users.1')]);
    expect(await backend.refresh('users.1', null, undefined)).toBe(1);
    await reader.waitFor(4);
    expect(reader.hints.map((hint) => hint.seq)).toEqual([1, 2, 3, 1]);
  });

  /**
   * The hub's `retryMs` (50 s) lies outside the pause of a reconnect (1 to 10 s), so a stream that `reconnect()` closed tells from one closed otherwise.
   * Two streams on different channels: every stream of the process must close. The subscriber is a RESP3 connection (the client's default), which
   * runs commands while it is subscribed, so its id can be read after the streams opened. Only this process's own subscriber is cut: other test files run against the same Redis.
   */
  async function cutSubscription() {
    const prefix = `marmeon-test-${crypto.randomUUID().slice(0, 8)}:`;
    const one = processOf(prefix);
    const two = processOf(prefix, { retryMs: 50_000 });
    const users = await open(two.hub, ['users.1']);
    const orders = await open(two.hub, ['orders.1'], { connection: 'tab-b-0001' });

    await Promise.all([users.hello(), orders.hello()]);
    const id = await two.duplicated.mock.results[0]!.value.command(['CLIENT', 'ID']);

    expect(await one.connections.get().command(['CLIENT', 'KILL', 'ID', id])).toBe(1);
    const closed = async (reader: LiveStreamReader) => {
      await reader.waitFor(() => reader.ended, { timeout: { seconds: 3 }, what: 'the stream to close' });
      // It reconnects (a pause of 1 to 10 s, `retry:`), it does not end.
      expect(reader.events.map((each) => each.event)).not.toContain('end');
      expect(reader.retryMs).toBeGreaterThanOrEqual(1000);
      expect(reader.retryMs).toBeLessThanOrEqual(10_000);
    };

    return { one, two, users, orders, closed };
  }

  it('a subscription that was cut and came back makes every stream of the process connect again, and the hint sent meanwhile shows as missed', async () => {
    const { one, two, users, orders, closed } = await cutSubscription();

    // Lost in the gap, or published after the return: the stream is closed by then either way (the backend tells the hub
    // before it delivers the first message after the gap), and the sequence in Redis counts the hint.
    await one.backend.refresh('users.1', null, undefined);
    await Promise.all([closed(users), closed(orders)]);
    const again = await open(two.hub, ['users.1'], { lastEventId: users.events[0]!.id! });

    expect(await again.hello()).toEqual({ seq: { 'users.1': 1 }, missed: ['users.1'] });
  });

  it('a subscription that was cut and came back closes every stream of the process even when no hint came', async () => {
    const { users, orders, closed } = await cutSubscription();

    await Promise.all([closed(users), closed(orders)]);
  });

  it('a session that ended in one process closes its streams in the other', async () => {
    const prefix = `marmeon-test-${crypto.randomUUID().slice(0, 8)}:`;
    const one = processOf(prefix);
    const two = processOf(prefix);
    const reader = await open(two.hub, ['users.1']);

    await reader.hello();
    await one.backend.end(ADA);
    await reader.closed;
    expect(reader.events.at(-1)?.event).toBe('end');
  });

  it("an account that ended in one process closes its streams in the other — and `*` every account's, not a guest's", async () => {
    const prefix = `marmeon-test-${crypto.randomUUID().slice(0, 8)}:`;
    const one = processOf(prefix);
    const two = processOf(prefix);
    const ada = await open(two.hub, ['users.1'], { connection: 'tab-a-0001', scope: 'session-a', account: 'a:ada' });
    const grace = await open(two.hub, ['users.1'], { connection: 'tab-g-0001', scope: 'session-g', account: 'a:grace' });
    const guest = await open(two.hub, ['users.1'], { connection: 'tab-x-0001', scope: 'session-x' });

    await Promise.all([ada.hello(), grace.hello(), guest.hello()]);
    await one.backend.end('a:ada');
    await ada.closed;
    expect(ada.events.map((each) => each.event)).toEqual(['hello']);
    await one.backend.end('*');
    await grace.closed;
    expect(two.hub.size).toBe(1);
    await one.backend.refresh('users.1', null, undefined);
    await guest.waitFor(1);
  });
});
