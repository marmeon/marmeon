import { defineMigration } from '../../../index.ts';

export default defineMigration({
  up: (schema) => {
    // A secret column named outside ASCII, next to an ASCII one.
    schema.create('notes', (table) => {
      table.id();
      table.string('label');
      table.string('\u00e9t').secret();
    });
    // A table named outside ASCII.
    schema.create('t\u00e9st', (table) => {
      table.id();
      table.string('label');
    });
  },
  down: (schema) => {
    schema.drop('t\u00e9st');
    schema.drop('notes');
  },
});
