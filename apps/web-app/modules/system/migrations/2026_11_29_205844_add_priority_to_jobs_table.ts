import { defineMigration } from '@marmeon/database';
import { queueJobsConnection } from '@marmeon/queue';

// Where a job stands among the jobs of its queue (`dispatch(…, { priority })`): a whole number from -1000 to 1000, 0 for a job
// without one, and a lower number is claimed first. Once this column is there, the database driver orders every claim by it, within a
// queue by priority, then by when the job became due. The index serves every claim: a queue's priorities, and under each the jobs by
// due time, so a claim looks up the first due job of the lowest priority that has one and never reads the jobs that are not due.
// Whether a queue has a due job at all, the index of the migration that creates `jobs` answers.
// Until this migration has run, the driver claims in the order of a table without priorities and refuses a priority.
// The column is added, so a `jobs` table that has a column `priority` of your own stops this migration: rename that column first.
export default defineMigration({
  // QUEUE_DATABASE_CONNECTION — only `jobs` changes, so a QUEUE_FAILED_CONNECTION of its own does not matter.
  connection: queueJobsConnection,
  up: (schema) => {
    schema.alter('jobs', (table) => {
      table.integer('priority').default(0);
      table.index(['queue', 'reserved_at', 'priority', 'available_at', 'id']);
    });
  },
  down: (schema) => {
    schema.alter('jobs', (table) => {
      table.dropIndex('jobs_queue_reserved_at_priority_available_at_id_index');
      table.dropColumn('priority');
    });
  },
});
