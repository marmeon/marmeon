import { defineMigration } from '@marmeon/database';

// A table made by hand, as an app whose table has no foreign key keeps it: `user_id` has no foreign key, so a deleted user's rows stay.
export default defineMigration({
  up: (schema) =>
    schema.create('social_accounts', (table) => {
      table.id();
      table.bigInteger('user_id');
      table.string('provider', 32);
      table.string('provider_id', 255);
      table.text('email').nullable();
      table.text('nickname').nullable();
      table.text('access_token').nullable().secret();
      table.text('refresh_token').nullable().secret();
      table.timestamp('token_expires_at').nullable();
      table.text('scopes').nullable();
      table.timestamp('last_used_at').nullable();
      table.timestamps();
      table.unique(['provider', 'provider_id']);
      table.unique(['user_id', 'provider']);
    }),
  down: (schema) => schema.drop('social_accounts'),
});
