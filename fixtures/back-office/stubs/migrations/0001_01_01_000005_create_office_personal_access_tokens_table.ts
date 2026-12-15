import { defineMigration } from '@marmeon/database';

// The API tokens of an editor, in the shape of the app's `personal_access_tokens`, named by the guard's prefix. The secret is kept as a SHA-256 hash under the
// guard's own domain, so a token of the app opens nothing here and the other way round; the abilities are JSON. Deleting an editor deletes the tokens.
export default defineMigration({
  up: (schema) =>
    schema.create('office_personal_access_tokens', (table) => {
      table.id();
      table.foreignId('user_id').constrained('office_users').cascadeOnDelete();
      table.string('name');
      table.string('token_hash', 64).secret().unique();
      table.json('abilities');
      table.timestamp('last_used_at').nullable();
      table.timestamp('expires_at').nullable();
      table.timestamps();
    }),
  down: (schema) => schema.drop('office_personal_access_tokens'),
});
