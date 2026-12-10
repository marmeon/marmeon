import { Redactor, type Logger } from '@marmeon/core';
import type { LiveAudience, LiveAuthorizer } from '@marmeon/http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryLiveBackend } from './backend.ts';
import { LiveStreamController } from './endpoint.ts';
import { LiveHub } from './hub.ts';
import { liveKeys, LiveTokens } from './signer.ts';
import { collectRejections, sinks } from './test-helpers/log-sinks.ts';
import { LiveStreamReader } from './test-stream.ts';

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const tokens = new LiveTokens(liveKeys(new Uint8Array(32).fill(7)));
const ADA = 'scope-of-adas-session';

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function hubOf(backend = new MemoryLiveBackend()): LiveHub {
  const hub = new LiveHub(backend, { heartbeatSeconds: 20, retryMs: 3000, maxStreams: 100 }, silent, undefined, new Redactor());

  cleanups.push(() => hub.close());

  return hub;
}

const pair = (channel: string, scope = ADA) => `c=${encodeURIComponent(`${tokens.sign(scope, channel)}.${channel}`)}`;
const request = (query: string) => ({ request: new Request(`http://app.test/_marmeon/live?v=1&${query}`) }) as never;

function controllerOf(
  hub: LiveHub,
  authorizer?: LiveAuthorizer | readonly LiveAuthorizer[],
  audience?: LiveAudience,
  logger?: Logger,
) {
  return new LiveStreamController(
    hub,
    tokens,
    20,
    () => ADA,
    audience,
    logger,
    new Redactor(),
    () => (authorizer === undefined ? [] : [authorizer].flat()),
  );
}

describe('LiveAuthorizer — asked at every connection of a stream', () => {
  it('without one bound, every signed channel is followed', async () => {
    const hub = hubOf();

    await hub.listen();
    const stream = new LiveStreamReader(await controllerOf(hub).handle(request(`connection=tab-a-0001&${pair('team.1')}`)));

    cleanups.push(() => stream.close());
    expect(await stream.hello()).toEqual({ seq: { 'team.1': 0 } });
  });

  it('a right that is gone stops the hints at the next connection', async () => {
    const hub = hubOf();

    await hub.listen();
    let member = true;
    const authorizer = { allows: (channel: string) => channel === 'team.1' && member };
    const first = new LiveStreamReader(
      await controllerOf(hub, authorizer).handle(request(`connection=tab-a-0001&${pair('team.1')}`)),
    );

    cleanups.push(() => first.close());
    expect(await first.hello()).toEqual({ seq: { 'team.1': 0 } });
    member = false;
    // The same signed channel, the same session: the token alone no longer opens a stream.
    const second = await controllerOf(hub, authorizer).handle(request(`connection=tab-a-0002&${pair('team.1')}`));

    expect(second.status).toBe(403);
    expect(hub.size).toBe(1);
  });

  it('a stranger with a valid token but no right is refused', async () => {
    const hub = hubOf();

    await hub.listen();
    const response = await controllerOf(hub, { allows: () => false }).handle(request(`connection=tab-a-0001&${pair('team.9')}`));

    expect([response.status, await response.text()]).toEqual([403, 'Not allowed to follow these channels.']);
    expect(hub.size).toBe(0);
  });

  it('leaves out the channel that is denied and follows the other', async () => {
    const hub = hubOf();

    await hub.listen();
    const asked: string[] = [];
    const authorizer = { allows: async (channel: string) => (asked.push(channel), channel !== 'team.1') };
    const stream = new LiveStreamReader(
      await controllerOf(hub, authorizer).handle(
        request(`connection=tab-a-0001&${pair('team.1')}&${pair('notifications.user.1')}`),
      ),
    );

    cleanups.push(() => stream.close());
    expect(await stream.hello()).toEqual({ seq: { 'notifications.user.1': 0 } });
    expect(asked).toEqual(['team.1', 'notifications.user.1']);
    expect(hub.streams()).toEqual([{ scope: ADA, connection: 'tab-a-0001', channels: ['notifications.user.1'] }]);
  });

  it('keeps a channel only for exactly true', async () => {
    const hub = hubOf();

    await hub.listen();
    const truthy = { allows: () => 'yes' as never };

    expect((await controllerOf(hub, truthy).handle(request(`connection=tab-a-0001&${pair('team.1')}`))).status).toBe(403);
    expect(hub.size).toBe(0);
  });

  it('a throw is a 503 with Retry-After and no stream, logged once a minute', async () => {
    const hub = hubOf();

    await hub.listen();
    const error = vi.fn();
    const logger = { error } as unknown as Logger;
    const failing = () => controllerOf(hub, { allows: () => Promise.reject(new Error('down')) }, undefined, logger);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2031-01-01T00:00:00Z'));
      const response = await failing().handle(request(`connection=tab-a-0001&${pair('team.1')}`));

      expect([response.status, response.headers.get('retry-after')]).toEqual([503, '5']);
      expect((await failing().handle(request(`connection=tab-b-0001&${pair('team.1')}`))).status).toBe(503);
      expect(error).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date('2031-01-01T00:01:01Z'));
      await failing().handle(request(`connection=tab-c-0001&${pair('team.1')}`));
      expect(error).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }

    expect(hub.size).toBe(0);
  });

  it('is not asked for a forged token or an ended sign-in', async () => {
    const hub = hubOf();

    await hub.listen();
    const allows = vi.fn(() => true);
    const forged = `c=${encodeURIComponent(`${tokens.sign(ADA, 'team.1')}.team.2`)}`;

    expect((await controllerOf(hub, { allows }).handle(request(`connection=tab-a-0001&${forged}`))).status).toBe(403);
    const ended = await controllerOf(hub, { allows }, { check: async () => ({ kind: 'ended' }) }).handle(
      request(`connection=tab-a-0001&${pair('team.1')}`),
    );

    expect(await ended.text()).toBe('event: end\ndata: {}\n\n');
    expect(allows).not.toHaveBeenCalled();
    expect(hub.size).toBe(0);
  });

  it('a session that ended while a stream waited for its authorizer: the stream ends once it opens', async () => {
    const backend = new MemoryLiveBackend();
    const hub = hubOf(backend);

    await hub.listen();
    const other = new LiveStreamReader(
      await hub.open({ channels: ['team.1'], scope: 'another-session', connection: 'tab-b-0001' }),
    );

    cleanups.push(() => other.close());
    await other.hello(); // the hub listens
    let release!: () => void;
    const hang = new Promise<boolean>((resolve) => (release = () => resolve(true)));
    const opening = controllerOf(hub, { allows: () => hang }).handle(request(`connection=tab-a-0001&${pair('team.1')}`));

    await new Promise((resolve) => setTimeout(resolve, 10));
    // The session was read already; its end finds no stream to close.
    await backend.end(ADA);
    release();
    const reader = new LiveStreamReader(await opening);

    cleanups.push(() => reader.close());
    const outcome = await Promise.race([
      reader.closed.then(() => 'ended'),
      new Promise((resolve) => setTimeout(resolve, 500, 'still open')),
    ]);

    expect(outcome).toBe('ended');
    expect(reader.events.map((each) => each.event)).toEqual(['hello', 'end']);
    expect(hub.size).toBe(1); // only the other session's stream is left
  });
});

describe('a logger that fails does not change the 503 of a stream that cannot start', () => {
  const refused = async (controller: LiveStreamController) => {
    const response = await controller.handle(request(`connection=tab-a-0001&${pair('team.1')}`));

    expect([response.status, response.headers.get('retry-after')]).toEqual([503, '5']);
  };

  // The log line is throttled per process: each case moves the clock past every earlier line. The years only rise in file order
  // (after the 2031 test above), so these cases stay after it and the file runs unshuffled.
  it.each(sinks.map((sink, index) => ({ ...sink, year: 2040 + index })))(
    'a logger whose error line $name still answers 503 with Retry-After when the sign-in cannot be checked, and leaves no rejection',
    async ({ error, year }) => {
      const hub = hubOf();

      await hub.listen();
      const logger = { error } as unknown as Logger;

      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date(`${year}-01-01T00:00:00Z`));
        const rejected = await collectRejections(() =>
          refused(controllerOf(hub, undefined, { check: async () => Promise.reject(new Error('down')) }, logger)),
        );

        expect(rejected).toEqual([]);
      } finally {
        vi.useRealTimers();
      }

      expect(hub.size).toBe(0);
    },
  );

  it.each(sinks.map((sink, index) => ({ ...sink, year: 2050 + index })))(
    'a logger whose error line $name still answers 503 with Retry-After when the authorizer throws, and leaves no rejection',
    async ({ error, year }) => {
      const hub = hubOf();

      await hub.listen();
      const logger = { error } as unknown as Logger;

      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date(`${year}-01-01T00:00:00Z`));
        const rejected = await collectRejections(() =>
          refused(controllerOf(hub, { allows: () => Promise.reject(new Error('down')) }, undefined, logger)),
        );

        expect(rejected).toEqual([]);
      } finally {
        vi.useRealTimers();
      }

      expect(hub.size).toBe(0);
    },
  );
});

describe('an error that cannot be printed still gets its log line', () => {
  // The throttle is per process: these years come after every earlier case, so the file runs unshuffled.
  it.each([
    {
      name: 'a sign-in check',
      year: 2060,
      message: 'A live stream could not check its sign-in; refused with 503',
      audience: { check: async () => Promise.reject(Object.create(null)) } as LiveAudience,
      authorizer: undefined,
    },
    {
      name: 'an authorizer',
      year: 2061,
      message: 'A live stream could not authorize its channels; refused with 503',
      audience: undefined,
      authorizer: { allows: () => Promise.reject(Object.create(null)) } as LiveAuthorizer,
    },
  ])(
    '$name that fails with a value without a text answers 503 and is logged once a minute',
    async ({ year, message, audience, authorizer }) => {
      const hub = hubOf();
      const logged: { message: string; context: unknown }[] = [];
      const logger: Logger = { ...silent, error: (text, context) => void logged.push({ message: text, context }) };

      await hub.listen();
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date(`${year}-01-01T00:00:00Z`));
        const controller = controllerOf(hub, authorizer, audience, logger);

        for (const connection of ['tab-a-0001', 'tab-b-0001']) {
          const response = await controller.handle(request(`connection=${connection}&${pair('team.1')}`));

          expect([response.status, response.headers.get('retry-after')]).toEqual([503, '5']);
        }
      } finally {
        vi.useRealTimers();
      }

      expect(logged).toEqual([{ message, context: { exception: '[object Object]' } }]);
    },
  );
});
