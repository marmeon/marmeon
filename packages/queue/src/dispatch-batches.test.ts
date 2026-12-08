import { createApplication, Logger, type Application } from '@marmeon/core';
import { channels, type QueueDispatchMessage } from '@marmeon/core/diagnostics';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { migrate, silent } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import { QueueFake } from './fake.ts';
import { Queue, QueueServiceProvider } from './index.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';
const SECRET = 'hunter2-the-secret-value';

class StatsJob {
  static readonly job = 'test.stats';
  static readonly schema = v.object({ userId: v.number() });
  handle() {}
}

class SecretJob {
  static readonly job = 'test.secret';
  static readonly schema = v.object({ secret: v.string() });
  static readonly encrypted = true;
  handle() {}
}

class MailJob {
  static readonly job = 'test.mail';
  static readonly schema = v.object({});
  static readonly queue = 'mail';
  handle() {}
}

async function boot(): Promise<Application> {
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-dispatch-batches-'),
      discover: false,
      providers: [DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider],
      modules: [{ name: 'test', jobs: [StatsJob, SecretJob, MailJob] }],
    },
    {
      env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', APP_KEY: KEY, NODE_ENV: 'test' },
      override: (container) => container.instance(Logger, silent),
    },
  );

  await migrate(application.container.make(Connections));

  return application;
}

/** The queue.dispatch messages `run` makes, as they are when each operation has ended. */
async function heard(application: Application, run: () => Promise<unknown>): Promise<QueueDispatchMessage[]> {
  const messages: QueueDispatchMessage[] = [];
  const off = channels.subscribe(application, 'queue.dispatch', { end: (message) => void messages.push(message) });

  try {
    await run();
  } finally {
    off();
  }

  return messages;
}

/** Both the real queue and the fake report the same. */
const queues: readonly [string, (application: Application) => Queue][] = [
  ['the queue', (application) => application.container.make(Queue)],
  ['the fake', (application) => new QueueFake(application.container)],
];

describe.each(queues)('%s on the queue.dispatch channel', (_name, makeQueue) => {
  it('reports a batch: its members, then its then, catch and finally, with the batch id and the ids of the members', async () => {
    await using application = await boot();
    const queue = makeQueue(application);
    const sent: { id: string; jobIds: readonly string[] }[] = [];
    const [message, ...others] = await heard(application, async () => {
      sent.push(
        await queue.batch(
          [
            [StatsJob, { userId: 1 }],
            [StatsJob, { userId: 2 }],
          ],
          // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded, as in the batch options
          { then: [MailJob, {}], finally: [StatsJob, { userId: 3 }], catch: [MailJob, {}], delay: 5 },
        ),
      );
    });

    expect(others).toEqual([]);
    expect(message).toMatchObject({
      kind: 'batch',
      jobs: ['test.stats', 'test.stats', 'test.mail', 'test.mail', 'test.stats'],
      payloads: [{ userId: 1 }, { userId: 2 }, {}, {}, { userId: 3 }],
      encrypted: [false, false, false, false, false],
      delaySeconds: 5,
      queue: 'default',
    });
    expect(message!.batchId).toBe(sent[0]!.id);
    expect(message!.jobIds).toEqual(sent[0]!.jobIds);
    expect(message!.jobIds).toHaveLength(2);
  });

  it('reports a flow: its children, the nested flows, then its parent', async () => {
    await using application = await boot();
    const queue = makeQueue(application);
    const sent: Awaited<ReturnType<Queue['flow']>>[] = [];
    const [message, ...others] = await heard(application, async () => {
      sent.push(
        await queue.flow(MailJob, {}, [[StatsJob, { userId: 1 }]], {
          flows: [queue.flowNode(StatsJob, { userId: 9 }, [[StatsJob, { userId: 2 }]])],
        }),
      );
    });

    expect(others).toEqual([]);
    expect(message).toMatchObject({
      kind: 'flow',
      jobs: ['test.stats', 'test.stats', 'test.stats', 'test.mail'],
      payloads: [{ userId: 1 }, { userId: 2 }, { userId: 9 }, {}],
      queue: 'default',
    });
    expect(message!.batchId).toBe(sent[0]!.id);
    expect(message!.jobIds).toEqual([...sent[0]!.childIds, sent[0]!.flows[0]!.childIds[0]]);
  });

  it('names no batch id on a refused batch, and still ends the message with the error', async () => {
    await using application = await boot();
    const queue = makeQueue(application);
    const refused = await heard(application, () => queue.batch([[StatsJob, { userId: 'x' as never }]]).catch(() => undefined));

    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ kind: 'batch', jobIds: [] });
    expect(refused[0]!.batchId).toBeUndefined();
    expect(refused[0]!.error).toBeDefined();
  });

  it('flags an encrypted member and an encrypted continuation — the sinks mask them by that flag', async () => {
    await using application = await boot();
    const queue = makeQueue(application);
    const [message] = await heard(application, () =>
      queue.batch(
        [
          [SecretJob, { secret: SECRET }],
          [StatsJob, { userId: 1 }],
        ],
        { finally: [SecretJob, { secret: SECRET }] },
      ),
    );

    expect(message).toMatchObject({
      kind: 'batch',
      jobs: ['test.secret', 'test.stats', 'test.secret'],
      encrypted: [true, false, true],
    });
    expect(message!.jobIds).toHaveLength(2);
  });

  it('flags an encrypted child and an encrypted parent of a flow', async () => {
    await using application = await boot();
    const queue = makeQueue(application);
    const [message] = await heard(application, () =>
      queue.flow(SecretJob, { secret: SECRET }, [
        [SecretJob, { secret: SECRET }],
        [StatsJob, { userId: 1 }],
      ]),
    );

    expect(message).toMatchObject({
      kind: 'flow',
      jobs: ['test.secret', 'test.stats', 'test.secret'],
      encrypted: [true, false, true],
    });
  });

  it("reports the queue of the jobs a flow queues at once, never its parent's", async () => {
    await using application = await boot();
    const queue = makeQueue(application);
    const queueOf = async (run: () => Promise<unknown>) => (await heard(application, run))[0]!.queue;

    expect(await queueOf(() => queue.flow(StatsJob, { userId: 1 }, [[MailJob, {}]]))).toBe('mail');
    expect(
      await queueOf(() =>
        queue.flow(StatsJob, { userId: 1 }, [
          [MailJob, {}],
          [StatsJob, { userId: 2 }],
        ]),
      ),
    ).toBe('');
    expect(await queueOf(() => queue.flow(MailJob, {}, [[StatsJob, { userId: 1 }]]))).toBe('default');
    expect(
      await queueOf(() =>
        queue.flow(
          MailJob,
          {},
          [
            [MailJob, {}],
            [StatsJob, { userId: 2 }],
          ],
          { queue: 'x' },
        ),
      ),
    ).toBe('x');
    // A nested child counts, as it is queued at once.
    expect(
      await queueOf(() =>
        queue.flow(StatsJob, { userId: 1 }, [[StatsJob, { userId: 2 }]], {
          flows: [queue.flowNode(StatsJob, { userId: 3 }, [[MailJob, {}]])],
        }),
      ),
    ).toBe('');
  });

  it('reports the queue of the members of a batch, never that of a continuation', async () => {
    await using application = await boot();
    const queue = makeQueue(application);
    const queueOf = async (run: () => Promise<unknown>) => (await heard(application, run))[0]!.queue;

    // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded, as in the batch options
    expect(await queueOf(() => queue.batch([[StatsJob, { userId: 1 }]], { queue: 'x', then: [MailJob, {}] }))).toBe('x');
    // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
    expect(await queueOf(() => queue.batch([[StatsJob, { userId: 1 }]], { then: [MailJob, {}] }))).toBe('default');
    expect(await queueOf(() => queue.batch([[MailJob, {}]], { finally: [StatsJob, { userId: 1 }] }))).toBe('mail');
    expect(
      await queueOf(() =>
        queue.batch([
          [MailJob, {}],
          [StatsJob, { userId: 1 }],
        ]),
      ),
    ).toBe('');
    // The option wins over a member's own queue.
    expect(
      await queueOf(() =>
        queue.batch(
          [
            [MailJob, {}],
            [StatsJob, { userId: 1 }],
          ],
          { queue: 'x' },
        ),
      ),
    ).toBe('x');
  });

  it('lines the ids up with the jobs index by index in a flow two levels deep', async () => {
    await using application = await boot();
    const queue = makeQueue(application);
    const sent: Awaited<ReturnType<Queue['flow']>>[] = [];
    const [message] = await heard(application, async () => {
      sent.push(
        await queue.flow(StatsJob, { userId: 100 }, [[StatsJob, { userId: 1 }]], {
          flows: [
            queue.flowNode(StatsJob, { userId: 101 }, [[StatsJob, { userId: 2 }]], {
              flows: [
                queue.flowNode(StatsJob, { userId: 102 }, [
                  [StatsJob, { userId: 3 }],
                  [StatsJob, { userId: 4 }],
                ]),
              ],
            }),
          ],
        }),
      );
    });
    const flow = sent[0]!;

    expect(message!.payloads).toEqual([
      { userId: 1 },
      { userId: 2 },
      { userId: 3 },
      { userId: 4 },
      { userId: 102 },
      { userId: 101 },
      { userId: 100 },
    ]);
    expect(message!.jobs).toHaveLength(7);
    expect(message!.jobIds).toEqual([...flow.childIds, ...flow.flows[0]!.childIds, ...flow.flows[0]!.flows[0]!.childIds]);
    expect(message!.jobIds).toHaveLength(4);
  });

  it('sends nothing without a subscriber and resolves as before', async () => {
    await using application = await boot();
    const queue = makeQueue(application);

    expect((await queue.batch([[StatsJob, { userId: 1 }]])).jobIds).toHaveLength(1);
    expect((await queue.flow(MailJob, {}, [[StatsJob, { userId: 1 }]])).childIds).toHaveLength(1);
    expect(channels.built(application)).toBe(0);
  });
});

const TRACEPARENT = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;

/** Gives every dispatch the context of a tracer and collects the `queue.job` messages of what runs afterwards. */
async function traceparentsAfter(
  application: Application,
  dispatch: () => Promise<unknown>,
  work: () => Promise<unknown>,
): Promise<(string | undefined)[]> {
  const attempts: (string | undefined)[] = [];
  const offs = [
    channels.subscribe(application, 'queue.dispatch', { start: (message) => void (message.traceparent = TRACEPARENT) }),
    channels.subscribe(application, 'queue.job', { end: (message) => void attempts.push(message.traceparent) }),
  ];

  try {
    await dispatch();
    await work();
  } finally {
    for (const off of offs) off();
  }

  return attempts;
}

describe('the trace context of a tracer', () => {
  it('reaches every job of a batch, its then and finally included, and of a flow with a nested node, parents included', async () => {
    await using application = await boot();
    const queue = application.container.make(Queue);
    const work = () =>
      application.container
        .make(QueueConnections)
        .worker('database', 10)
        .run({ queues: ['default'], stopWhenEmpty: true });
    const batch = await traceparentsAfter(
      application,
      () =>
        queue.batch(
          [
            [StatsJob, { userId: 1 }],
            [StatsJob, { userId: 2 }],
          ],
          // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded, as in the batch options
          { then: [StatsJob, { userId: 3 }], finally: [StatsJob, { userId: 4 }] },
        ),
      work,
    );

    expect(batch).toEqual(Array.from({ length: 4 }, () => TRACEPARENT));
    const flow = await traceparentsAfter(
      application,
      () =>
        queue.flow(StatsJob, { userId: 1 }, [[StatsJob, { userId: 2 }]], {
          flows: [queue.flowNode(StatsJob, { userId: 3 }, [[StatsJob, { userId: 4 }]])],
        }),
      work,
    );

    expect(flow).toEqual(Array.from({ length: 4 }, () => TRACEPARENT));
  });

  it('reaches them on the sync connection, which runs them inside the dispatch', async () => {
    await using application = await boot();
    const queue = application.container.make(Queue);
    const idle = async () => {};
    const batch = await traceparentsAfter(
      application,
      () =>
        queue.batch(
          [
            [StatsJob, { userId: 1 }],
            [StatsJob, { userId: 2 }],
          ],
          // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded, as in the batch options
          { connection: 'sync', then: [StatsJob, { userId: 3 }], finally: [StatsJob, { userId: 4 }] },
        ),
      idle,
    );

    expect(batch).toEqual(Array.from({ length: 4 }, () => TRACEPARENT));
    const flow = await traceparentsAfter(
      application,
      () =>
        queue.flow(StatsJob, { userId: 1 }, [[StatsJob, { userId: 2 }]], {
          connection: 'sync',
          flows: [queue.flowNode(StatsJob, { userId: 3 }, [[StatsJob, { userId: 4 }]])],
        }),
      idle,
    );

    expect(flow).toEqual(Array.from({ length: 4 }, () => TRACEPARENT));
  });

  it('reaches them in the fake too, once work() runs them', async () => {
    await using application = await boot();
    const fake = new QueueFake(application.container);
    const batch = await traceparentsAfter(
      application,
      () =>
        fake.batch(
          [
            [StatsJob, { userId: 1 }],
            [StatsJob, { userId: 2 }],
          ],
          // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded, as in the batch options
          { then: [StatsJob, { userId: 3 }], finally: [StatsJob, { userId: 4 }] },
        ),
      () => fake.work(),
    );

    expect(batch).toEqual(Array.from({ length: 4 }, () => TRACEPARENT));
    const flow = await traceparentsAfter(
      application,
      () =>
        fake.flow(StatsJob, { userId: 1 }, [[StatsJob, { userId: 2 }]], {
          flows: [fake.flowNode(StatsJob, { userId: 3 }, [[StatsJob, { userId: 4 }]])],
        }),
      () => fake.work(),
    );

    expect(flow).toEqual(Array.from({ length: 4 }, () => TRACEPARENT));
  });
});
