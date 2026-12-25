import { defineMigration } from '../../../index.ts';

export default defineMigration({
  up: (schema) => {
    schema.create('crews', (table) => {
      table.id();
      table.string('name');
      table.softDeletes();
    });
    // Columns: integer, text, boolean, decimal, binary, secret and timestamp; soft deletes.
    schema.create('sailors', (table) => {
      table.id();
      table.foreignId('crew_id').constrained('crews');
      table.string('name').unique();
      table.boolean('aboard').default(false);
      table.decimal('share', 8, 2).nullable();
      table.binary('badge').nullable();
      table.string('pin').secret();
      table.softDeletes();
    });
    // Other keys: a UUID, a decimal (with soft deletes too), a secret column.
    schema.create('ports', (table) => {
      table.uuidId();
      table.string('name');
    });
    schema.create('tariffs', (table) => {
      table.decimal('code', 8, 2).primary();
      table.string('label');
    });
    schema.create('berths', (table) => {
      table.decimal('code', 8, 2).primary();
      table.softDeletes();
    });
    schema.create('lockers', (table) => {
      table.string('token').primary().secret();
      table.string('note');
    });
  },
  down: (schema) => {
    schema.drop('lockers');
    schema.drop('berths');
    schema.drop('tariffs');
    schema.drop('ports');
    schema.drop('sailors');
    schema.drop('crews');
  },
});
