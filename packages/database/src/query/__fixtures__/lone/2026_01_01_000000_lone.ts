import { defineMigration } from '../../../index.ts';

/** A table with one column that can be read, and a secret one. */
export default defineMigration({
  up: (schema) => {
    schema.create('lone_keys', (table) => {
      table.id();
      table.string('token').secret();
    });
  },
  down: (schema) => {
    schema.drop('lone_keys');
  },
});
