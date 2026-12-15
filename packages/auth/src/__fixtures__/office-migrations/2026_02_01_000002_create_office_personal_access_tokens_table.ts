import { defineMigration } from '@marmeon/database';

// The personal access tokens of the second circle: the app's shape under the circle's prefix.
export default defineMigration({
  up: (schema) =>
    schema.create('office_personal_access_tokens', (table) => {
      table.id();
      table.bigInteger('user_id');
      table.string('name');
      table.string('token_hash', 64).secret().unique();
      table.json('abilities');
      table.timestamp('last_used_at').nullable();
      table.timestamp('expires_at').nullable();
      table.timestamps();
    }),
  down: (schema) => schema.drop('office_personal_access_tokens'),
});
