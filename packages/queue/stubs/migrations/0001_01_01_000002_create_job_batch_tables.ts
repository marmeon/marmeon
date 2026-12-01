import { defineMigration } from '@marmeon/database';
import { queueJobsConnection } from '@marmeon/queue';

// The tables behind job batches, flows and `static result` (written by `marmeon make:queue-table`): a row per job batch with its
// counters and options, a row per member of a job batch with its position, the name of its job, its state (`pending`, `done` or
// `failed`) and, for a failed one, the id of the failed job, and a row per stored job result with the time it expires, all times in
// epoch milliseconds.
// Nothing reads these tables until a job batch, a flow or a `static result` needs them, and a queue that uses none of them stays ready
// without them. The tables are created, so tables of your own with one of these names stop this migration: rename them first.
export default defineMigration({
  // QUEUE_DATABASE_CONNECTION — the counters are settled together with `jobs`, so a QUEUE_FAILED_CONNECTION of its own does not matter.
  connection: queueJobsConnection,
  up: (schema) => {
    schema.create('job_batches', (table) => {
      table.string('id', 36).primary();
      table.string('kind', 8);
      table.string('name').nullable();
      table.integer('total_jobs');
      table.integer('pending_jobs');
      table.integer('failed_jobs');
      table.text('options');
      table.bigInteger('created_at');
      table.bigInteger('cancelled_at').nullable();
      table.bigInteger('finished_at').nullable();
      table.index(['finished_at', 'created_at']);
    });
    schema.create('job_batch_members', (table) => {
      table.string('batch_id', 36);
      table.string('member', 36);
      table.integer('position');
      table.string('job');
      table.string('state', 8);
      table.string('failed_job_id', 36).nullable();
      // One row per member of a job batch: the unique key keeps a member to a single row.
      table.unique(['batch_id', 'member']);
      // The failed members of a job batch are found by their state, without reading the many that are done. State first: a read by
      // batch alone has the unique key.
      table.index(['state', 'batch_id']);
    });
    schema.create('job_results', (table) => {
      table.string('uuid', 64).primary();
      table.string('batch_id', 36).nullable();
      table.string('job');
      table.text('result');
      table.bigInteger('created_at');
      table.bigInteger('expires_at');
      table.index('batch_id');
      table.index('expires_at');
    });
  },
  down: (schema) => {
    schema.drop('job_results');
    schema.drop('job_batch_members');
    schema.drop('job_batches');
  },
});
