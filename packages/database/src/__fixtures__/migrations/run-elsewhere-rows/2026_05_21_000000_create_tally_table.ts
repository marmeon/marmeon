import { defineMigration, sql } from '../../../index.ts';

/** On the connection `system`: creates a table and puts one row in it. */
export default defineMigration({
  connection: 'system',
  up: (schema) => {
    schema.create('tally', (table) => {
      table.id();
      table.integer('n');
    });
    schema.data(async (db) => {
      await sql`insert into tally (n) values (1)`.execute(db);
    });
  },
  down: (schema) => schema.drop('tally'),
});
