import { defineMigration } from '../../../index.ts';

export default defineMigration({
  up: (schema) => {
    schema.create('widened', (table) => {
      table.id();
      table.integer('tenant_id');
      table.string('name');
      table.softDeletes();
    });
  },
  down: (schema) => {
    schema.drop('widened');
  },
});
