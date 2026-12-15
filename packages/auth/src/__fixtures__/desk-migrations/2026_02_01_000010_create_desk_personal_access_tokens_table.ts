import { defineMigration } from '@marmeon/database';

// The personal access tokens of a third circle, `desk_`: the shape of the office table, for a test of tokens across guards.
export default defineMigration({
  up: (schema) =>
    schema.create('desk_personal_access_tokens', (table) => {
      table.id();
      table.bigInteger('user_id');
      table.string('name');
      table.string('token_hash', 64).secret().unique();
      table.json('abilities');
      table.timestamp('last_used_at').nullable();
      table.timestamp('expires_at').nullable();
      table.timestamps();
    }),
  down: (schema) => schema.drop('desk_personal_access_tokens'),
});
