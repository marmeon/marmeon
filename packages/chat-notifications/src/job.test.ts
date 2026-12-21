import { Clock, createApplication, type Application, type Logger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import { FetchServiceProvider, HttpClient } from '@marmeon/fetch';
import { HttpClientFake } from '@marmeon/fetch/testing';
import { Queue, QueueError, QueueServiceProvider, type JobContext } from '@marmeon/queue';
import { QueueFake } from '@marmeon/queue/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import type { ChatDriverFactory } from './driver.ts';
import { SendQueuedChatMessage, queuedChatSchema, type QueuedChatPayload } from './job.ts';
import { ChatDeliveryError, ChatDriverError, ChatError } from './errors.ts';
import { normalizeMessage } from './message.ts';
import { ChatNotifier } from './notifier.ts';
import { ChatPoster } from './poster.ts';
import { ChatServiceProvider } from './provider.ts';
import { ChatTargets } from './targets.ts';

const slackSecret = ['T0', 'B0', 'x'.repeat(24)].join('/');
const slackUrl = ['https://hooks.slack.com/services', slackSecret].join('/');
const discordUrl = ['https://discord.com/api/webhooks', '1234567890', 'd'.repeat(40)].join('/');

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

function setup(
  driver = 'slack',
  webhooks: Record<string, string> = { ops: slackUrl },
  custom: Record<string, ChatDriverFactory> = {},
) {
  const http = new HttpClientFake();
  const targets = new ChatTargets({
    driver,
    webhooks: new Map(Object.entries(webhooks)),
    custom: () => new Map(Object.entries(custom)),
    context: (name) => ({ name, container: undefined as never, logger: silent }),
  });
  const poster = new ChatPoster({ targets, http: () => http, logger: silent, clock: { now: () => 0 }, protected: false });

  return { http, job: new SendQueuedChatMessage(poster, targets) };
}

interface Calls {
  released: unknown[];
  failed: unknown[];
  signals: AbortSignal[];
}

function context(attempt = 1): JobContext & { calls: Calls } {
  const calls: Calls = { released: [], failed: [], signals: [] };
  const controller = new AbortController();

  return {
    calls,
    id: 'job-1',
    name: 'marmeon.chat',
    attempt,
    tries: 5,
    queue: 'default',
    connection: 'sync',
    signal: controller.signal,
    batch: undefined,
    children: async () => [],
    childResults: async () => [],
    discard: () => undefined,
    release: (delay) => void calls.released.push(delay),
    fail: (reason) => void calls.failed.push(reason),
    once: async () => true,
  };
}

const content = (text = 'Deploy done'): QueuedChatPayload['content'] => ({ text, fields: [], links: [] });
const reply = (status: number, body = '', headers: Record<string, string> = {}) =>
  new Response(body === '' ? null : body, { status, headers });

describe('SendQueuedChatMessage', () => {
  it('is the encrypted framework job marmeon.chat with its own retries', () => {
    const { job, encrypted, tries, backoff, timeout } = SendQueuedChatMessage;

    expect({ job, encrypted, tries, backoff, timeout }).toEqual({
      job: 'marmeon.chat',
      encrypted: true,
      tries: 5,
      backoff: [10, 60, 300],
      timeout: 30,
    });
  });

  it('posts a named destination and finishes', async () => {
    const { http, job } = setup();

    http.respond(/./, reply(200, 'ok'));
    const run = context();

    await job.handle({ to: { name: 'ops' }, content: content() }, run);
    http.assertSentCount(1);
    expect(run.calls).toMatchObject({ released: [], failed: [] });
  });

  it('ignores the json and rendered keys of a payload', async () => {
    const plain = setup();

    plain.http.respond(/./, reply(200, 'ok'));
    await plain.job.handle({ to: { name: 'ops' }, content: content() }, context());
    const { http, job } = setup();

    http.respond(/./, reply(200, 'ok'));
    await job.handle(
      { to: { name: 'ops' }, content: { ...content(), json: { evil: true }, rendered: { json: { evil: true } } } as never },
      context(),
    );
    http.assertSentCount(1);
    expect(await http.requests[0]!.clone().json()).toEqual(await plain.http.requests[0]!.clone().json());
    expect(await http.requests[0]!.clone().text()).toContain('Deploy done');
  });

  it('renders once per attempt and posts what that attempt rendered', async () => {
    let count = 0;
    const counting: ChatDriverFactory = () => ({
      hosts: ['chat.example.com'],
      paths: ['/hooks/'],
      render: () => ({ json: { render: ++count } }),
    });
    const { http, job } = setup('counting', { ops: 'https://chat.example.com/hooks/abc123' }, { counting });
    let answers = 0;

    http.respond(/./, () => (++answers === 1 ? reply(429, 'rate_limited', { 'retry-after': '7' }) : reply(200, 'ok')));
    const run = context();

    await job.handle({ to: { name: 'ops' }, content: content() }, run);
    expect(count).toBe(1);
    expect(run.calls.released).toEqual([10]);
    await job.handle({ to: { name: 'ops' }, content: content() }, run);
    expect(count).toBe(2);
    expect(await Promise.all(http.requests.map((request) => request.clone().json()))).toEqual([{ render: 1 }, { render: 2 }]);
  });

  it('posts a recipient address with the driver that formats for it', async () => {
    const { http, job } = setup('slack', {});

    http.respond(/./, reply(204));
    await job.handle({ to: { url: discordUrl, driver: 'discord' }, content: content() }, context());
    expect(await http.requests[0]?.clone().json()).toMatchObject({ embeds: expect.any(Array) });
  });

  it('releases the job for the seconds the webhook asks for, or its backoff when that is longer, for a throttle and for a 503 that names them', async () => {
    const { http, job } = setup();

    http.respond(/./, reply(429, 'rate_limited', { 'retry-after': '7' }));
    const run = context();

    await job.handle({ to: { name: 'ops' }, content: content() }, run);
    expect(run.calls).toEqual({ released: [10], failed: [], signals: [] });
    http.respond(/./, reply(503, '', { 'retry-after': '12' }));
    await job.handle({ to: { name: 'ops' }, content: content() }, run);
    expect(run.calls.released).toEqual([10, 12]);
  });

  it('never waits less than its own backoff for the attempt: a burst of 429 with Retry-After 1 waits 10, 60, 300, 300 and fails on the last try', async () => {
    const { http, job } = setup();
    const released: unknown[] = [];
    let failedWith: unknown;

    http.respond(/./, () => reply(429, 'rate_limited', { 'retry-after': '1' }));
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const run = context(attempt);

      failedWith = await job.handle({ to: { name: 'ops' }, content: content() }, run).catch((caught: unknown) => caught);
      released.push(...run.calls.released);
    }

    expect(released).toEqual([10, 60, 300, 300]);
    expect(released.reduce<number>((sum, delay) => sum + (delay as number), 0)).toBeGreaterThanOrEqual(670);
    expect(failedWith).toBeInstanceOf(ChatDeliveryError);
    http.assertSentCount(5);
  });

  it('waits a Retry-After longer than its backoff, and never more than an hour', async () => {
    for (const [header, attempt, expected] of [
      ['900', 1, 900],
      ['900', 4, 900],
      ['301', 4, 301],
      ['7200', 2, 3600],
    ] as const) {
      const { http, job } = setup();
      const run = context(attempt);

      http.respond(/./, reply(429, 'rate_limited', { 'retry-after': header }));
      await job.handle({ to: { name: 'ops' }, content: content() }, run);
      expect(run.calls.released, `${header} on attempt ${attempt}`).toEqual([expected]);
    }
  });

  it('rethrows what a retry may fix, so the backoff applies: a throttle without seconds, a 5xx, a network failure', async () => {
    for (const respond of [
      (http: HttpClientFake) => http.respond(/./, reply(429)),
      (http: HttpClientFake) => http.respond(/./, reply(502)),
      (http: HttpClientFake) => http.respond(/./, reply(200)).failNext('network'),
    ]) {
      const { http, job } = setup();

      respond(http);
      const run = context();
      const error = await job.handle({ to: { name: 'ops' }, content: content() }, run).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ChatDeliveryError);
      expect(run.calls).toMatchObject({ released: [], failed: [] });
    }
  });

  it('fails the job at once when the webhook is gone, rejects the message, or refuses the request', async () => {
    for (const [respond, reason] of [
      [(http: HttpClientFake) => http.respond(/./, reply(404, 'no_service')), 'gone'],
      [(http: HttpClientFake) => http.respond(/./, reply(410)), 'gone'],
      [(http: HttpClientFake) => http.respond(/./, reply(400, 'invalid_payload')), 'rejected'],
      [(http: HttpClientFake) => http.respond(/./, reply(200)).failNext('refused'), 'refused'],
    ] as const) {
      const { http, job } = setup();

      respond(http);
      const run = context();

      await job.handle({ to: { name: 'ops' }, content: content() }, run);
      expect(run.calls.failed, reason).toHaveLength(1);
      expect(run.calls.failed[0], reason).toMatchObject({ reason });
      expect(run.calls.released).toEqual([]);
    }
  });

  it("rethrows a driver that threw, so the job's tries apply: a factory that throws once is not a failed job, and the retry posts", async () => {
    let calls = 0;
    const mm: ChatDriverFactory = () => {
      calls += 1;
      if (calls === 1) throw new Error('not yet');

      return { hosts: ['chat.example.com'], paths: ['/hooks/'], render: (message) => ({ json: { text: message.text } }) };
    };
    const { http, job } = setup('slack', {}, { mm });

    http.respond(/./, reply(200));
    const payload = { to: { url: 'https://chat.example.com/hooks/abc', driver: 'mm' }, content: content() };
    const run = context();

    await expect(job.handle(payload, run)).rejects.toBeInstanceOf(ChatDriverError);
    expect(run.calls).toMatchObject({ released: [], failed: [] });
    http.assertNothingSent();
    await job.handle(payload, run);
    http.assertSentCount(1);
    expect(run.calls).toMatchObject({ released: [], failed: [] });
  });

  it('checks the address again at the accepting side: a crafted payload for another host is failed as refused, and no request is sent', async () => {
    const { http, job } = setup();

    http.respond(/./, reply(200));
    for (const to of [
      { url: `https://chat.example.com/services/${slackSecret}` },
      { url: `https://hooks.slack.com.evil.example/services/${slackSecret}`, driver: 'slack' },
      { url: `http://hooks.slack.com/services/${slackSecret}` },
      { url: `https://169.254.169.254/services/${slackSecret}` },
      { url: `https://hooks.slack.com/services/${slackSecret}`, driver: 'discord' },
    ]) {
      const run = context();

      await job.handle({ to, content: content() }, run);
      expect(run.calls.failed, JSON.stringify(to)).toHaveLength(1);
      expect(run.calls.failed[0], JSON.stringify(to)).toMatchObject({ reason: 'refused' });
    }

    http.assertNothingSent();
  });

  it('checks the address of a custom driver in the worker: a host it does not list is a permanent failure and no request is sent', async () => {
    const mattermost: ChatDriverFactory = () => ({
      hosts: ['chat.example.com'],
      paths: ['/hooks/'],
      render: (content) => ({ json: { text: content.text } }),
    });
    const { http, job } = setup('slack', { ops: slackUrl }, { mattermost });

    http.respond(/./, reply(200));
    const run = context();

    await job.handle({ to: { url: 'https://evil.example/hooks/abc', driver: 'mattermost' }, content: content() }, run);
    await job.handle({ to: { url: 'https://chat.example.com/other/abc', driver: 'mattermost' }, content: content() }, run);
    expect(run.calls.failed).toHaveLength(2);
    for (const failed of run.calls.failed) expect(failed).toMatchObject({ reason: 'refused', permanent: true });
    http.assertNothingSent();
    await job.handle({ to: { url: 'https://chat.example.com/hooks/abc', driver: 'mattermost' }, content: content() }, run);
    http.assertSentCount(1);
  });

  it('fails permanently, with no request, for a driver whose lists or request cannot be read', async () => {
    const broken: ChatDriverFactory = () => ({
      get hosts(): string[] {
        throw new Error('boom');
      },
      paths: ['/hooks/'],
      render: () => ({ json: {} }),
    });
    const throwingJson: ChatDriverFactory = () => ({
      hosts: ['chat.example.com'],
      paths: ['/hooks/'],
      render: () => ({
        get json(): never {
          throw new Error(`boom ${slackUrl}`);
        },
      }),
    });
    const { http, job } = setup('slack', { ops: slackUrl }, { broken, throwingjson: throwingJson });

    http.respond(/./, reply(200));
    const run = context();

    await job.handle({ to: { url: 'https://chat.example.com/hooks/abc', driver: 'broken' }, content: content() }, run);
    await job.handle({ to: { url: 'https://chat.example.com/hooks/abc', driver: 'throwingjson' }, content: content() }, run);
    expect(run.calls.failed.map((failed) => (failed as Error).message)).toEqual([
      'The chat driver "broken" must return a ChatDriver: reading it failed.',
      'The chat driver "throwingjson" returned a request that could not be read.',
    ]);
    for (const failed of run.calls.failed) expect(failed).toBeInstanceOf(ChatError);
    expect(run.calls.released).toEqual([]);
    http.assertNothingSent();
  });

  it('fails a payload whose named destination this worker lacks, and one whose driver it lacks', async () => {
    const { http, job } = setup();

    http.respond(/./, reply(200));
    const run = context();

    await job.handle({ to: { name: 'alerts' }, content: content() }, run);
    await job.handle({ to: { url: slackUrl, driver: 'mattermost' }, content: content() }, run);
    expect(run.calls.failed).toHaveLength(2);
    for (const failed of run.calls.failed) expect(failed).toBeInstanceOf(ChatError);
    expect(run.calls.failed.map((failed) => (failed as Error).message)).toEqual([
      'No destination "alerts" — CHAT_WEBHOOKS names ops.',
      'The chat driver "mattermost" is not known. Known: slack, discord, teams.',
    ]);
    http.assertNothingSent();
  });

  it('normalizes the content again: a crafted payload with an empty text, a bad raw format or a name that is not a name is failed, and nothing is sent', async () => {
    const { http, job } = setup();

    http.respond(/./, reply(200));
    const payloads = [
      { to: { name: 'ops' }, content: content('   ') },
      { to: { name: 'ops' }, content: { ...content(), raw: { slack: { blocks: 'x' } } } },
      { to: { name: 'OPS' }, content: content() },
      { to: { name: 'ops' }, content: { ...content(), raw: { slack: { n: Number.NaN } } } },
      { to: { url: 'not an address' }, content: content() },
    ] as unknown as QueuedChatPayload[];

    for (const payload of payloads) {
      const run = context();

      await job.handle(payload, run);
      expect(run.calls.failed, JSON.stringify(payload)).toHaveLength(1);
    }

    http.assertNothingSent();
  });

  it('checks the raw keys again in the worker: a key that names no driver of this worker is failed and nothing is sent', async () => {
    const { http, job } = setup();

    http.respond(/./, reply(200));
    const run = context();

    await job.handle({ to: { name: 'ops' }, content: { ...content(), raw: { teems: {} } } }, run);
    expect(run.calls.failed).toHaveLength(1);
    expect(run.calls.failed[0]).toBeInstanceOf(ChatError);
    expect((run.calls.failed[0] as Error).message).toBe(
      'Chat message: "raw.teems" names no chat driver. Known: slack, discord, teams.',
    );
    http.assertNothingSent();
  });

  it('passes the signal of the job to the request', async () => {
    const { http, job } = setup();

    http.respond(/./, reply(200));
    const run = context();
    const controller = new AbortController();

    controller.abort();
    const aborted: JobContext = { ...run, signal: controller.signal };
    const error = await job.handle({ to: { name: 'ops' }, content: content() }, aborted).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ reason: 'unavailable' });
  });
});

describe('queuedChatSchema', () => {
  const validate = async (value: unknown) => queuedChatSchema['~standard'].validate(value);

  it('accepts what the notifier queues, JSON in raw included', async () => {
    const { content: normalized } = normalizeMessage({
      to: { url: slackUrl, driver: 'slack' },
      text: 'x',
      raw: { slack: { blocks: [{ type: 'divider', n: [1, null, true, 'a', { b: 2 }] }] } },
    });
    const payload = { to: { url: slackUrl, driver: 'slack' }, content: JSON.parse(JSON.stringify(normalized)) as unknown };
    const result = await validate(payload);

    if (result.issues) throw new Error('expected the payload to be valid');
    expect(result.value).toEqual(payload);
  });

  it('refuses a destination with both a name and an address, an unknown key in it, and a payload without content', async () => {
    for (const payload of [
      { to: { name: 'ops', url: slackUrl }, content: content() },
      { to: { name: 'ops', driver: 'slack' }, content: content() },
      { to: { url: slackUrl, extra: 1 }, content: content() },
      { to: 'ops', content: content() },
      { to: { name: 'ops' } },
      { to: { name: 'ops' }, content: { ...content(), fields: 'x' } },
    ]) {
      expect((await validate(payload)).issues, JSON.stringify(payload)).toBeDefined();
    }
  });
});

const KEY = `base64:${Buffer.alloc(32, 7).toString('base64')}`;
const open: Application[] = [];

afterEach(async () => {
  for (const app of open.splice(0)) await app.shutdown();
});

async function boot(driver: 'sync' | 'memory') {
  const http = new HttpClientFake();
  const clock = new TestClock();

  clock.freeze();
  const fake: { queue?: QueueFake } = {};
  const app = await createApplication(
    {
      root: workspaceTempDir('marmeon-chat-job-'),
      discover: false,
      providers: [FetchServiceProvider, EncryptionServiceProvider, QueueServiceProvider, ChatServiceProvider],
    },
    {
      env: {
        LOG_LEVEL: 'silent',
        NODE_ENV: 'test',
        APP_KEY: KEY,
        QUEUE_DRIVER: 'sync',
        QUEUE_FAILED_DRIVER: 'null',
        CHAT_DRIVER: 'slack',
        CHAT_WEBHOOKS: `ops=${slackUrl}`,
      },
      override: (container) => {
        container.instance(HttpClient, http);
        container.instance(Clock, clock);
        if (driver === 'memory') {
          fake.queue = new QueueFake(container);
          container.instance(Queue, fake.queue);
        }
      },
    },
  );

  open.push(app);

  return { app, http, clock, queue: fake.queue! };
}

describe('SendQueuedChatMessage waiting for a Retry-After', () => {
  it.each([
    [429, 'rate_limited'],
    [503, 'service_unavailable'],
  ] as const)(
    'waits with the first four tries and fails the last one with the delivery error, not with a release (%i)',
    async (status, code) => {
      const { app, http, clock, queue } = await boot('memory');

      http.respond(/./, () => reply(status, code, { 'retry-after': '7' }));
      await app.container.make(ChatNotifier).queue({ to: 'ops', text: 'Deploy done' });
      for (let round = 1; round <= 4; round++) {
        expect(await queue.work(), `round ${round}`).toMatchObject({ released: 1, failed: 0 });
        // the job's own backoff for the try is longer than the 7 seconds the webhook asked for: one second short of it, nothing is claimable
        const need = [10, 60, 300, 300][round - 1]!;

        clock.travel({ seconds: need - 1 });
        expect(await queue.work(), `round ${round} before its backoff`).toMatchObject({ released: 0, failed: 0 });
        clock.travel({ seconds: 1 });
      }

      expect(await queue.work()).toMatchObject({ released: 0, failed: 1 });
      http.assertSentCount(5);
      const [failed] = await queue.failed();

      expect(failed?.exception).toContain(`answered ${status} (${code})`);
    },
  );

  it('reaches the caller of the sync connection as a QueueError: the job asked to wait and sync runs it once', async () => {
    const { app, http } = await boot('sync');

    http.respond(/./, () => reply(429, 'rate_limited', { 'retry-after': '7' }));
    const error = await app.container
      .make(ChatNotifier)
      .queue({ to: 'ops', text: 'Deploy done' })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );

    expect(error).toBeInstanceOf(QueueError);
    expect((error as Error).message).toContain('sync connection runs a job only once');
  });
});
