import { defineMigration } from '../../../index.ts';

// Its own migration: only `foreign()` references a decimal key, and SQLite cannot add a foreign key to a column that is there.
export default defineMigration({
  up: (schema) => {
    schema.create('tolls', (table) => {
      table.id();
      table.decimal('tariff_id', 8, 2);
      table.string('label');
    });
    schema.alter('tolls', (table) => table.foreign('tariff_id').constrained('tariffs', 'code'));
  },
  down: (schema) => schema.drop('tolls'),
});
