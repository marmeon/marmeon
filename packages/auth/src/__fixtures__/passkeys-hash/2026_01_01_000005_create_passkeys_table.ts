import { defineMigration } from '@marmeon/database';

// The passkeys table in the shape of the kit's `create_passkeys_with_id_hash_table` migration: the credential id is found by its hash, so it needs no index and may be as long as the specification allows.
export default defineMigration({
  up: (schema) =>
    schema.create('passkeys', (table) => {
      table.id();
      table.bigInteger('user_id');
      table.string('user_handle', 64);
      table.string('credential_id', 1400);
      table.string('credential_id_hash', 64).unique();
      table.text('public_key');
      table.integer('algorithm');
      table.bigInteger('sign_count');
      table.json('transports');
      table.string('aaguid', 36);
      table.boolean('backup_eligible');
      table.boolean('backed_up');
      table.string('name', 100);
      table.timestamp('last_used_at').nullable();
      table.timestamp('suspended_at').nullable(); // a sign count went backwards: no sign-in until the owner releases it
      table.timestamps();
      table.index('user_id');
    }),
  down: (schema) => schema.drop('passkeys'),
});
