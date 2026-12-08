import type { Authenticated } from '@marmeon/auth';
import { Connections } from '@marmeon/database';
import { abort, defineRequest, ValidationError, type ContextOf } from '@marmeon/http';
import { Queue } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';
import { LabConfig } from '../config.ts';
import { CountWordsJob } from '../jobs/CountWordsJob.ts';
import { NotifyBatchDoneJob } from '../jobs/NotifyBatchDoneJob.ts';
import { SummarizeJob } from '../jobs/SummarizeJob.ts';
import { QueueRunRepository } from '../QueueRunRepository.ts';
import { LabGate } from './ValidationLabController.ts';
import { LabController } from './ShowLabPageController.ts';

const MAX_LINES = 10;

/** One text; each of its lines is a job of the batch (or a child of the flow). */
export const StartQueueRunRequest = defineRequest({
  schema: r.object({ text: r.string().trim().required().max(2000) }),
  authorize: (_ctx, resolve) => resolve(LabGate).open(),
});

/** The start page: the form, and the signed-in user's own latest runs. */
export class ShowQueueRunsLabController extends LabController {
  readonly #runs: QueueRunRepository;

  constructor(config: LabConfig, runs: QueueRunRepository) {
    super(config);
    this.#runs = runs;
  }

  async handle(ctx: Authenticated) {
    this.enabled();
    const runs = await this.#runs.recent(ctx.user.id);
    return this.view('lab/QueueRuns', { runs: runs.map((run) => ({ id: run.id, kind: run.kind })) });
  }
}

abstract class StartQueueRunLabController extends LabController {
  static request = StartQueueRunRequest;
  protected readonly queue: Queue;
  protected readonly runs: QueueRunRepository;
  protected readonly connections: Connections;

  constructor(config: LabConfig, queue: Queue, runs: QueueRunRepository, connections: Connections) {
    super(config);
    this.queue = queue;
    this.runs = runs;
    this.connections = connections;
  }

  /** The lines of the text, at most `MAX_LINES`: a longer text is refused with an error on the `text` field. */
  protected lines(ctx: ContextOf<typeof StartQueueRunRequest>): string[] {
    const lines = ctx.body.text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '');
    if (lines.length > MAX_LINES)
      throw new ValidationError({ text: [`The text has ${lines.length} lines; the most is ${MAX_LINES}.`] }, ctx.body);
    // A line is cut to what `CountWordsJob` takes (500), so a long one is counted and not refused by the job's schema.
    return lines.map((line) => line.slice(0, 500));
  }
}

/** A batch of `CountWordsJob`s, one for each line; `NotifyBatchDoneJob` is queued once every job has ended without a failure. */
export class StartBatchLabController extends StartQueueRunLabController {
  async handle(ctx: ContextOf<typeof StartQueueRunRequest> & Authenticated) {
    this.enabled();
    const lines = this.lines(ctx);
    // One transaction: where the queue joins it (database on the same connection), the row and the batch commit together. A driver that
    // cannot join (redis) creates the batch after the commit; if that fails, the row points at no batch and its page is a 404.
    // The row comes first, so the `then` job can name it; the batch id is stored with the user once the queue has answered.
    const id = await this.connections.transaction(async () => {
      const run = await this.runs.start(ctx.user.id, 'batch');
      const batch = await this.queue.batch(
        lines.map((text) => [CountWordsJob, { text }] as const),
        // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
        { name: 'word counts', then: [NotifyBatchDoneJob, { run: run.id }] },
      );
      await this.runs.attach(run.id, batch.id, batch.jobIds);
      return run.id;
    });
    return this.redirect(`/lab/queue/${id}`);
  }
}

/** A flow: the same `CountWordsJob`s are the children, and `SummarizeJob` is the parent that reads their results. */
export class StartFlowLabController extends StartQueueRunLabController {
  async handle(ctx: ContextOf<typeof StartQueueRunRequest> & Authenticated) {
    this.enabled();
    const lines = this.lines(ctx);
    const id = await this.connections.transaction(async () => {
      const run = await this.runs.start(ctx.user.id, 'flow');
      const flow = await this.queue.flow(
        SummarizeJob,
        {},
        lines.map((text) => [CountWordsJob, { text }] as const),
        { name: 'summary' },
      );
      await this.runs.attach(run.id, flow.id, [flow.jobId]);
      return run.id;
    });
    return this.redirect(`/lab/queue/${id}`);
  }
}

/**
 * The progress of a run. The address holds the run's own id, never the queue's, and the run is read for the signed-in user only:
 * another user's run is a 404, and so are the results, which are read with the ids stored for the owner.
 */
export class ShowQueueRunLabController extends LabController {
  readonly #queue: Queue;
  readonly #runs: QueueRunRepository;

  constructor(config: LabConfig, queue: Queue, runs: QueueRunRepository) {
    super(config);
    this.#queue = queue;
    this.#runs = runs;
  }

  async handle(ctx: Authenticated & { params: { run: string } }) {
    this.enabled();
    const run = await this.#runs.findOwned(ctx.user.id, ctx.params.run);
    if (!run) abort(404);
    const batch = await this.#queue.findBatch(run.batch_id);
    // Nothing to show, and nothing to guess: the batch was pruned, or the connection keeps no batches (`sync`). Fail closed with a 404.
    if (!batch) abort(404);
    const jobIds = run.job_ids ?? [];
    const counts =
      run.kind === 'batch'
        ? (await Promise.all(jobIds.map((id) => this.#queue.result(CountWordsJob, id)))).flatMap((count) =>
            count ? [count.words] : [],
          )
        : [];
    const summary =
      run.kind === 'flow' && jobIds[0] !== undefined ? ((await this.#queue.result(SummarizeJob, jobIds[0])) ?? null) : null;
    return this.view('lab/QueueRun', {
      kind: run.kind,
      progress: {
        name: batch.name ?? null,
        progress: batch.progress,
        totalJobs: batch.totalJobs,
        processedJobs: batch.processedJobs,
        failedJobs: batch.failedJobs,
        finished: batch.finished,
        cancelled: batch.cancelled,
      },
      notified: run.notified_at !== null,
      counts,
      summary,
    });
  }
}
