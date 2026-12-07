import { defineMigration } from '@marmeon/database';

// The passkeys of the second circle in the shape of the back-office package's stub: the credential id is found by its hash, so it needs no index and may be as long as the specification allows. It is the stub of `fixtures/back-office` without the foreign key; a test migrates the stub itself.
export default defineMigration({
  up: (schema) =>
    schema.create('office_passkeys', (table) => {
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
      table.timestamp('suspended_at').nullable();
      table.timestamps();
      table.index('user_id');
    }),
  down: (schema) => schema.drop('office_passkeys'),
});
