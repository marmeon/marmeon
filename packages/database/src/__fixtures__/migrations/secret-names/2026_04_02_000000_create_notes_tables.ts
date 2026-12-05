import { defineMigration } from '../../../index.ts';

export default defineMigration({
  up: (schema) => {
    // A secret column named outside ASCII, next to an ASCII one.
    schema.create('notes', (table) => {
      table.id();
      table.string('label');
      table.string('\u212aey').secret();
      // A column named outside ASCII that is no secret one: `ix` is this column to MySQL.
      table.string('\u0130x').nullable();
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
