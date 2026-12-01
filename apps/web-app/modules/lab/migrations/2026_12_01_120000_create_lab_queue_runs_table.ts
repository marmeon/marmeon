import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) =>
    schema.create('lab_queue_runs', (table) => {
      // The id of a run is the one in the page's address; the queue's own id stays in the table, next to the user who started it.
      table.uuidId();
      table.foreignId('user_id').constrained('users').cascadeOnDelete();
      // `batch` or `flow`.
      table.string('kind', 10);
      // Set once the queue has answered; a row without it is a start that failed.
      table.string('batch_id', 36).nullable().unique();
      // The ids of the jobs whose results the page shows; their type is declared in `database.ts`.
      table.json('job_ids').nullable();
      table.timestamp('notified_at').nullable();
      table.timestamps();
      table.index('user_id');
    }),
  down: (schema) => schema.drop('lab_queue_runs'),
});
