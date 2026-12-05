import { defineMigration, sql } from '../../../index.ts';

// A data step and a raw step that write a secret column of a table their own migration creates.
export default defineMigration({
  up: (schema) => {
    schema.create('api_keys', (table) => {
      table.id();
      table.string('token_hash').secret();
    });
    schema.data(async (db) => {
      await db.insertInto('api_keys').values({ token_hash: 'data-step-marker' }).execute();
    });
    schema.raw(sql`insert into api_keys (token_hash) values (${'raw-step-marker'})`);
  },
  down: (schema) => schema.drop('api_keys'),
});
