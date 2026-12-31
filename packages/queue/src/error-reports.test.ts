import { inspect } from 'node:util';
import {
  Clock,
  createApplication,
  ErrorReports,
  EventDispatcher,
  listen,
  Logger,
  type Application,
  type ErrorReport,
  type ErrorReporter,
  type StandardSchemaV1,
} from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import { QueueFake } from './fake.ts';
import { JobPayloadError, TARGET_UNKNOWN } from './runner.ts';
import { Queue, QueueServiceProvider, type JobContext, type JobPayload } from './index.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';
const SECRET = 'payload-secret-77';

const reports: ErrorReport[] = [];
/** Every line the app logs, with its fields. */
const logged: string[] = [];
const capture: Logger = {
  debug() {},
  info() {},
  warn: (message, context) => void logged.push(`${message} ${JSON.stringify(context ?? {})}`),
  error: (message, context) => void logged.push(`${message} ${JSON.stringify(context ?? {})}`),
  child: () => capture,
};
/** Set: every report queues an alert job, as a reporter that pages someone through the queue would. */
let alerting = false;

/** Fails on every attempt; its payload carries a value that must never reach a reporter. */
class BrokenJob {
  static readonly job = 'test.broken';
  static readonly schema = v.object({ secret: v.string() });
  static readonly tries = 2;
  static readonly backoff = [0];
  handle(): never {
    throw new Error('the mail server said no');
  }
}

class GivesUpJob {
  static readonly job = 'test.gives-up';
  static readonly schema = v.object({});
  static readonly tries = 3;
  handle(_payload: JobPayload<typeof GivesUpJob>, job: JobContext): void {
    job.fail('the account is gone');
  }
}

/** Set: the alert queues a second job that fails, as an alert that queues a follow-up would. */
let followUp = false;

/** The alert: fails, so a loop would show. */
class AlertJob {
  static readonly job = 'test.alert';
  static readonly schema = v.object({ about: v.string() });
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(): Promise<never> {
    if (followUp) await this.#queue.dispatch(FollowUpJob, {});
    throw new Error('the pager is down');
  }
}

class PrefsJob {
  static readonly job = 'test.prefs';
  static readonly schema = v.object({
    prefs: v.lazy(() => (schemaMode === 'dispatch' ? v.record(v.string(), v.string()) : v.record(v.string(), v.number()))),
  });

  handle(): void {}
}

class FollowUpJob {
  static readonly job = 'test.follow-up';
  static readonly schema = v.object({});
  handle(): never {
    throw new Error('the follow-up failed');
  }
}

/** An encrypted job whose schema changes between dispatch and run: its secret field then has the wrong type, and the schema's message quotes it. */
let schemaMode: 'dispatch' | 'run' = 'dispatch';

class SecretJob {
  static readonly job = 'test.secret';
  static readonly schema = v.object({ token: v.lazy(() => (schemaMode === 'dispatch' ? v.string() : v.number())) });
  static readonly encrypted = true;
  handle(): void {}
}

/** An encrypted job that finds its payload wrong while it runs and says so with the schema's own issues. */
class MismatchJob {
  static readonly job = 'test.mismatch';
  static readonly schema = v.object({ token: v.string() });
  static readonly encrypted = true;
  async handle(payload: unknown, job: JobContext): Promise<void> {
    const result = await v.object({ token: v.number() })['~standard'].validate(payload);

    if (result.issues) return job.fail(new JobPayloadError('The payload does not match.', result.issues));
  }
}

let encryptedMode = true;

/** A job whose class loses `static encrypted` (a release drops it) while encrypted records of it wait. */
class DroppedJob {
  static readonly job = 'test.dropped';
  static readonly schema = v.object({ token: v.lazy(() => (schemaMode === 'dispatch' ? v.string() : v.number())) });
  static get encrypted(): boolean {
    return encryptedMode;
  }

  handle(): void {}
}

/** A schema that passes the value through at dispatch and calls `JSON.parse` on it at run: the parse error quotes the value. */
const throwingSchema = () =>
  v.pipe(
    v.string(),
    v.transform((text): unknown => (schemaMode === 'dispatch' ? text : JSON.parse(text))),
  );

class ThrowsJob {
  static readonly job = 'test.throws';
  static readonly schema = throwingSchema();
  static readonly encrypted = true;
  handle(): void {}
}

class DroppedThrowsJob {
  static readonly job = 'test.dropped-throws';
  static readonly schema = throwingSchema();
  static get encrypted(): boolean {
    return encryptedMode;
  }

  handle(): void {}
}

class PlainThrowsJob {
  static readonly job = 'test.plain-throws';
  static readonly schema = throwingSchema();
  handle(): void {}
}

/** The schema throws an error of the queue's own class at run, with the value as its text. */
class OwnClassThrowsJob {
  static readonly job = 'test.own-class-throws';
  static readonly schema = v.pipe(
    v.string(),
    v.transform((text) => {
      if (schemaMode === 'run') throw new JobPayloadError(text);

      return text;
    }),
  );

  static readonly encrypted = true;
  handle(): void {}
}

/** Its schema throws at dispatch with the value in an own property of the error. */
class UrlJob {
  static readonly job = 'test.url';
  static readonly schema = v.pipe(
    v.string(),
    v.transform((href) => new URL(href)),
  );

  static readonly encrypted = true;
  handle(): void {}
}

class OuterJob {
  static readonly job = 'test.outer';
  static readonly schema = v.object({});
  static readonly tries = 1;
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(): Promise<void> {
    await this.#queue.dispatch(UrlJob, SECRET);
  }
}

/** A framework hook (`TARGET_UNKNOWN`) that throws an error of the queue's own class with the value as its text. */
const throwingHook = (): never => {
  throw new JobPayloadError(SECRET);
};

class HookJob {
  static readonly job = 'test.hook';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  static readonly [TARGET_UNKNOWN] = throwingHook;
  handle(): void {}
}

class PlainHookJob {
  static readonly job = 'test.plain-hook';
  static readonly schema = v.object({});
  static readonly [TARGET_UNKNOWN] = throwingHook;
  handle(): void {}
}

/** Set: what the schema below answers with instead of the value. */
let answer: (() => unknown) | undefined;

const answering = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value: unknown) => (answer ? answer() : { value }),
  },
} as never as StandardSchemaV1<string>;

const quoting = (): never => {
  throw new Error(SECRET);
};

/** Answers whose text shows only when they are read. */
const unreadable = [
  {
    what: 'a getter on issues that throws',
    answer: () => ({
      get issues(): never {
        return quoting();
      },
    }),
  },
  {
    what: 'a getter on the path of an issue that throws',
    answer: () => ({
      issues: [
        {
          message: 'x',
          get path(): never {
            return quoting();
          },
        },
      ],
    }),
  },
  {
    what: 'a path key whose toString() throws',
    answer: () => ({ issues: [{ message: 'x', path: [{ key: { toString: quoting } }] }] }),
  },
  // What an async transform in a pipe that is not async gives.
  { what: 'a value that is a promise that rejects', answer: () => ({ value: Promise.reject(new Error(SECRET)) }) },
  {
    what: 'a value with a then getter that throws',
    answer: () => ({
      value: {
        // oxlint-disable-next-line unicorn/no-thenable -- the throwing `then` getter is what the test is about
        get then(): never {
          return quoting();
        },
      },
    }),
  },
];

class AnswerJob {
  static readonly job = 'test.answer';
  static readonly schema = answering;
  static readonly encrypted = true;
  handle(): void {}
}

class AnswerResultJob {
  static readonly job = 'test.answer-result';
  static readonly schema = v.object({});
  static readonly result = answering;
  static readonly encrypted = true;
  static readonly tries = 1;
  handle(): string {
    return 'x';
  }
}

class Answered {
  static readonly event = 'test.answered';
  static readonly schema = answering as never as StandardSchemaV1<object>;
  readonly #event = true;
}

class NoteAnswered {
  static readonly listener = 'test.note-answered';
  static readonly queue = {};
  handle(): void {}
}

class Collecting implements ErrorReporter {
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async report(report: ErrorReport): Promise<void> {
    reports.push(report);
    if (alerting) await this.#queue.dispatch(AlertJob, { about: report.error.message });
  }
}
class ReportingProvider {
  static errorReporters = [Collecting];
}

async function boot(env: Record<string, string> = {}): Promise<Application & { clock: TestClock }> {
  const clock = new TestClock();
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-error-reports-'),
      discover: false,
      providers: [DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider, ReportingProvider],
      modules: [
        {
          name: 'test',
          jobs: [
            BrokenJob,
            GivesUpJob,
            AlertJob,
            FollowUpJob,
            SecretJob,
            MismatchJob,
            DroppedJob,
            PrefsJob,
            ThrowsJob,
            DroppedThrowsJob,
            PlainThrowsJob,
            OwnClassThrowsJob,
            UrlJob,
            OuterJob,
            HookJob,
            PlainHookJob,
            AnswerJob,
            AnswerResultJob,
          ],
          listeners: [listen(Answered, NoteAnswered)],
        },
      ],
    },
    {
      env: {
        DB_MANAGED: 'false',
        DB_DRIVER: 'sqlite',
        DB_DATABASE: ':memory:',
        APP_KEY: KEY,
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        ...env,
      },
      override: (container) => void (container.instance(Clock, clock), container.instance(Logger, capture)),
    },
  );

  await migrate(application.container.make(Connections));

  return Object.assign(application, { clock });
}

async function work(application: Application): Promise<void> {
  const connections = application.container.make(QueueConnections);

  // The backoff is 0: the second attempt is due at once, so one run takes both. maxJobs ends a run that would never run dry.
  await connections.worker('database', 10).run({ queues: ['default'], stopWhenEmpty: true, maxJobs: 4 });
  await application.container.make(ErrorReports).flush();
}

afterEach(() => {
  reports.length = 0;
  logged.length = 0;
  alerting = false;
  followUp = false;
  schemaMode = 'dispatch';
  encryptedMode = true;
  answer = undefined;
});

describe('failed jobs and the error reporters', () => {
  it('reports a job once, after its last attempt, without its payload', async () => {
    await using application = await boot();
    const id = await application.container.make(Queue).dispatch(BrokenJob, { secret: SECRET });

    await work(application);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      source: 'job',
      error: { message: 'the mail server said no' },
      context: { job: 'test.broken', jobId: id, queue: 'default', connection: 'database', attempt: '2' },
    });
    expect(JSON.stringify(reports[0])).not.toContain(SECRET);
  });

  it('reports a job that fails itself at once', async () => {
    await using application = await boot();
    await application.container.make(Queue).dispatch(GivesUpJob, {});
    await work(application);
    expect(reports).toMatchObject([
      { source: 'job', error: { message: 'the account is gone' }, context: { job: 'test.gives-up', attempt: '1' } },
    ]);
  });

  it('reports a failure of the QueueFake worker too', async () => {
    await using application = await boot();
    const fake = new QueueFake(application.container);

    await fake.dispatch(BrokenJob, { secret: SECRET });
    await fake.work();
    await application.container.make(ErrorReports).flush();
    expect(reports).toMatchObject([{ source: 'job', context: { job: 'test.broken' } }]);
  });

  it('leaves the failure of a sync job to whoever dispatched it', async () => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });
    await expect(application.container.make(Queue).dispatch(BrokenJob, { secret: SECRET })).rejects.toThrow(
      'the mail server said no',
    );
    await application.container.make(ErrorReports).flush();
    expect(reports).toEqual([]);
  });

  it('does not loop when a reporter queues a job that fails: the alert is logged, not reported', async () => {
    alerting = true;
    await using application = await boot();
    await application.container.make(Queue).dispatch(GivesUpJob, {});
    for (let round = 0; round < 5; round++) await work(application);
    // The job that failed is reported; the alert it started fails and is not.
    expect(reports.map((report) => report.context.job)).toEqual(['test.gives-up']);
    const failed = await application.container.make(QueueConnections).failed().all();

    expect(failed.map((job) => job.job).sort()).toEqual(['test.alert', 'test.gives-up']);
  });

  it('marks the record a reporter queued, so a worker of any process knows it', async () => {
    alerting = true;
    await using application = await boot();
    await application.container.make(Queue).dispatch(GivesUpJob, {});
    // The reporter's dispatch is not awaited by the run: work() flushes it at its end, and the second run works the alert.
    for (let round = 0; round < 2; round++) await work(application);
    const failed = await application.container.make(QueueConnections).failed().all();

    expect(failed.map((job) => [job.job, JSON.parse(job.payload).fromReporter])).toEqual(
      expect.arrayContaining([
        ['test.alert', true],
        ['test.gives-up', undefined],
      ]),
    );
  });

  it('keeps a record key of a payload out of the field names: the key is data', async () => {
    await using application = await boot();
    await application.container.make(Queue).dispatch(PrefsJob, { prefs: { 'ada@example.com': 'on' } });
    schemaMode = 'run';
    await work(application);
    application.clock.travel({ hours: 7 });
    await work(application);
    expect(reports).toMatchObject([
      { error: { message: 'The data of test.prefs does not match its schema (fields: prefs.*).' } },
    ]);
    expect(JSON.stringify(reports)).not.toContain('ada@example.com');
  });

  it('marks the job an alert queues too, so a follow-up that fails is not reported either', async () => {
    alerting = true;
    followUp = true;
    await using application = await boot();
    await application.container.make(Queue).dispatch(GivesUpJob, {});
    for (let round = 0; round < 3; round++) await work(application);
    expect(reports.map((report) => report.context.job)).toEqual(['test.gives-up']);
    const failed = await application.container.make(QueueConnections).failed().all();

    expect(failed.map((job) => [job.job, JSON.parse(job.payload).fromReporter])).toEqual(
      expect.arrayContaining([['test.follow-up', true]]),
    );
  });

  it('reports a payload that no longer matches its schema by field names, not the values the schema quotes', async () => {
    await using application = await boot();
    await application.container.make(Queue).dispatch(SecretJob, { token: SECRET });
    schemaMode = 'run';
    await work(application);
    // Held for a worker that may accept it: nothing is reported yet.
    expect(reports).toEqual([]);
    application.clock.travel({ hours: 7 });
    await work(application);
    expect(reports).toMatchObject([
      {
        source: 'job',
        error: { message: 'The data of test.secret does not match its schema (fields: token).' },
        context: { job: 'test.secret' },
      },
    ]);
    expect(JSON.stringify(reports)).not.toContain(SECRET);
    // The failed job names the fields, not the values the schema's text quotes — nor does any line logged while it was held.
    const [failed] = await application.container.make(QueueConnections).failed().all();

    expect(failed!.exception).toContain('fields: token');
    expect(failed!.exception).not.toContain(SECRET);
    expect(failed!.exception).not.toContain('received');
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it('names fields only for a stored encrypted record whose class no longer says encrypted', async () => {
    await using application = await boot();
    await application.container.make(Queue).dispatch(DroppedJob, { token: SECRET });
    encryptedMode = false;
    schemaMode = 'run';
    await work(application);
    application.clock.travel({ hours: 7 });
    await work(application);
    const [failed] = await application.container.make(QueueConnections).failed().all();

    expect(failed!.exception).toContain('fields: token');
    expect(failed!.exception).not.toContain(SECRET);
    expect(JSON.stringify(reports)).not.toContain(SECRET);
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it('names fields only when an encrypted payload is refused at dispatch — the error reaches retries and failed jobs of the dispatching job', async () => {
    await using application = await boot();
    schemaMode = 'run';
    const error = await application.container
      .make(Queue)
      .dispatch(SecretJob, { token: SECRET } as never)
      .catch((thrown: Error) => thrown);

    expect(error).toBeInstanceOf(JobPayloadError);
    expect((error as Error).message).toContain('fields: token');
    expect((error as Error).message).not.toContain(SECRET);
  });

  it('keeps the schema issues, which carry the value, out of the failed job of an encrypted payload', async () => {
    await using application = await boot();
    await application.container.make(Queue).dispatch(SecretJob, { token: SECRET });
    schemaMode = 'run';
    await application.container.make(Queue).dispatch(MismatchJob, { token: SECRET });
    await work(application);
    const failed = await application.container.make(QueueConnections).failed().all();

    expect(failed.map((entry) => entry.job)).toContain('test.mismatch');
    for (const entry of failed) expect(entry.exception).not.toContain(SECRET);
    expect(JSON.stringify(reports)).not.toContain(SECRET);
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it.each([
    { name: 'an encrypted class', job: ThrowsJob, dropped: false },
    { name: 'a stored encrypted record whose class no longer says encrypted', job: DroppedThrowsJob, dropped: true },
  ])('names the class only of a schema that throws on the payload, while it is held and when it fails: $name', async (one) => {
    expect(() => JSON.parse(SECRET)).toThrow(SECRET);
    await using application = await boot();
    await application.container.make(Queue).dispatch(one.job, SECRET);
    if (one.dropped) encryptedMode = false;
    schemaMode = 'run';
    await work(application);
    const message = `The static schema of ${one.job.job} threw (SyntaxError). The error's text is left out: it can quote encrypted data.`;

    expect(logged.join('\n')).toContain(`Holding ${one.job.job}: ${message}`);
    application.clock.travel({ hours: 7 });
    await work(application);
    const [failed] = await application.container.make(QueueConnections).failed().all();

    expect(failed!.exception).toContain(`${message} No worker could run it within 6 hours.`);
    expect(reports[0]!.error.message).toContain(message);
    expect(failed!.exception).not.toContain(SECRET);
    expect(logged.join('\n')).not.toContain(SECRET);
    expect(reports[0]!.error.message).not.toContain(SECRET);
  });

  it("keeps an error's own properties out of the failed job of a job that dispatches an encrypted one", async () => {
    let raw: unknown;

    try {
      new URL(SECRET);
    } catch (error) {
      raw = error;
    }

    expect(raw).toMatchObject({ input: SECRET });
    await using application = await boot();
    await application.container.make(Queue).dispatch(OuterJob, {});
    await work(application);
    const [failed] = await application.container.make(QueueConnections).failed().all();

    expect(failed!.exception).toContain('The static schema of test.url threw (TypeError).');
    expect(failed!.exception).not.toContain('"input"');
    expect(failed!.exception).not.toContain(SECRET);
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it('does not trust a JobPayloadError that the schema itself throws', async () => {
    await using application = await boot();
    await application.container.make(Queue).dispatch(OwnClassThrowsJob, SECRET);
    schemaMode = 'run';
    await work(application);
    application.clock.travel({ hours: 7 });
    await work(application);
    const [failed] = await application.container.make(QueueConnections).failed().all();

    expect(failed!.exception).toContain('The static schema of test.own-class-throws threw (JobPayloadError).');
    expect(logged.join('\n')).toContain('threw (JobPayloadError)');
    expect(failed!.exception).not.toContain(SECRET);
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it.each([
    { name: 'an encrypted job', job: HookJob, encrypted: true },
    { name: 'a plain job', job: PlainHookJob, encrypted: false },
  ])("shows the text of a hook's error only for a plain job: $name", async (one) => {
    await using application = await boot();
    await application.container.make(Queue).dispatch(one.job, {});
    await work(application);
    const lines = logged.join('\n');

    if (one.encrypted) {
      expect(lines).toContain('The check whether this worker can run test.hook threw (JobPayloadError).');
      expect(lines).not.toContain(SECRET);
    } else {
      expect(lines).toContain(`Holding test.plain-hook: ${SECRET}`);
    }
  });

  it('keeps the text for a job that is not encrypted', async () => {
    await using application = await boot();
    await application.container.make(Queue).dispatch(PlainThrowsJob, SECRET);
    schemaMode = 'run';
    await work(application);
    expect(logged.join('\n')).toContain(SECRET);
    application.clock.travel({ hours: 7 });
    await work(application);
    const [failed] = await application.container.make(QueueConnections).failed().all();

    expect(failed!.exception).toContain('is not valid JSON');
    expect(failed!.exception).toContain(SECRET);
  });
});

describe.each(unreadable)('a schema answer on encrypted data with $what', (one) => {
  const threw = 'threw (Error).';

  async function failedText(application: Application): Promise<string> {
    const [failed] = await application.container.make(QueueConnections).failed().all();

    return failed!.exception;
  }

  it('holds the payload and fails it without the text', async () => {
    await using application = await boot();
    await application.container.make(Queue).dispatch(AnswerJob, SECRET);
    answer = one.answer;
    await work(application);
    expect(logged.join('\n')).toContain(`The static schema of test.answer ${threw}`);
    application.clock.travel({ hours: 7 });
    await work(application);

    expect(await failedText(application)).toContain(`The static schema of test.answer ${threw}`);
    expect(await failedText(application)).not.toContain(SECRET);
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it('refuses an event and holds a queued one without the text', async () => {
    await using application = await boot();
    const dispatch = () => application.container.createScope().make(EventDispatcher).dispatch(new Answered());
    const message = `The static schema of the event test.answered (test.note-answered) ${threw}`;

    answer = () => ({ value: SECRET });
    await dispatch();
    answer = one.answer;
    const error = await dispatch().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(JobPayloadError);
    expect((error as Error).message).toContain(message);
    expect(inspect(error, { showHidden: true })).not.toContain(SECRET);
    await work(application);
    expect(logged.join('\n')).toContain(`Holding marmeon.listener: ${message}`);
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it('fails a result without the text', async () => {
    await using application = await boot();
    await application.container.make(Queue).dispatch(AnswerResultJob, {});
    answer = one.answer;
    await work(application);

    expect(await failedText(application)).toContain(`The static result of test.answer-result ${threw}`);
    expect(await failedText(application)).not.toContain(SECRET);
    expect(logged.join('\n')).not.toContain(SECRET);
  });
});
