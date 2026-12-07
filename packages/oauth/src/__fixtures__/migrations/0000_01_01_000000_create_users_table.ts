import { defineMigration } from '@marmeon/database';

// A `users` table with the `id` that the foreign key of `social_accounts` needs, and the flag a test reads when the address lives in the database.
export default defineMigration({
  up: (schema) =>
    schema.create('users', (table) => {
      table.id();
      table.boolean('email_verified').default(true);
    }),
  down: (schema) => schema.drop('users'),
});
