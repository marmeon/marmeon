import { defineMigration } from '../../../index.ts';

// A secret table on a connection other than `default`: the record of migrations is written on `default` after it committed.
export default defineMigration({
  connection: 'other',
  up: (schema) =>
    schema.create('api_keys', (table) => {
      table.id();
      table.string('token_hash').secret();
    }),
  down: (schema) => schema.drop('api_keys'),
});
