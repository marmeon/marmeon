import { defineMigration } from '@marmeon/database';

// The passkeys of the second circle in the old shape: the credential id itself is unique. The hash shape is in `office-passkeys-hash`.
export default defineMigration({
  up: (schema) =>
    schema.create('office_passkeys', (table) => {
      table.id();
      table.bigInteger('user_id');
      table.string('user_handle', 64);
      table.string('credential_id', 768).unique(); // MySQL indexes at most 3072 bytes: 768 characters of four bytes. The kit's older passkeys migration (1400 characters, unique) is refused there; the hash shape is in `office-passkeys-hash`.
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
