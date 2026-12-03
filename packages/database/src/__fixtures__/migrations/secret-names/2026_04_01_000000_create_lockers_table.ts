import { defineMigration } from '../../../index.ts';

export default defineMigration({
  up: (schema) =>
    schema.create('lockers', (table) => {
      table.id();
      table.string('pin').secret();
      table.string('key').secret();
      table.string('label');
      table.string('box');
      table.string('gr\u00f6\u00dfe');
    }),
  down: (schema) => schema.drop('lockers'),
});
