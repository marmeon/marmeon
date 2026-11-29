import { defineMigration } from '@marmeon/database';
import { queueJobsConnection } from '@marmeon/queue';

// Where a job stands among the jobs of its queue (`dispatch(…, { priority })`): a whole number from -1000 to 1000, 0 for a job
// without one, and a lower number is claimed first. Once this column is there, the database driver orders every claim by it. The first
// index serves a worker with --queue (a queue's jobs by priority, then by arrival); the second serves a worker without --queue, which
// takes the first job of each queue by priority, then by when it became due. Until this migration has run, the driver claims in the
// order of a table without priorities and refuses a priority.
// The column is added, so a `jobs` table that has a column `priority` of your own stops this migration: rename that column first.
export default defineMigration({
  // QUEUE_DATABASE_CONNECTION — only `jobs` changes, so a QUEUE_FAILED_CONNECTION of its own does not matter.
  connection: queueJobsConnection,
  up: (schema) => {
    schema.alter('jobs', (table) => {
      table.integer('priority').default(0);
      table.index(['queue', 'priority', 'id']);
      table.index(['queue', 'reserved_at', 'priority', 'available_at', 'id']);
    });
  },
  down: (schema) => {
    schema.alter('jobs', (table) => {
      table.dropIndex('jobs_queue_reserved_at_priority_available_at_id_index');
      table.dropIndex('jobs_queue_priority_id_index');
      table.dropColumn('priority');
    });
  },
});
