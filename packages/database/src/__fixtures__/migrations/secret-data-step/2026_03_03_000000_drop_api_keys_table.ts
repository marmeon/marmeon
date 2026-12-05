import { defineMigration } from '../../../index.ts';

// Its way back creates the secret table again and writes it in a data step.
export default defineMigration({
  up: (schema) => schema.drop('api_keys'),
  down: (schema) => {
    schema.create('api_keys', (table) => {
      table.id();
      table.string('token_hash').secret();
    });
    schema.data(async (db) => {
      await db.insertInto('api_keys').values({ token_hash: 'down-step-marker' }).execute();
    });
  },
});
