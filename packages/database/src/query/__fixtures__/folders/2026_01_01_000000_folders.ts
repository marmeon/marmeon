import { defineMigration } from '../../../index.ts';

export default defineMigration({
  up: (schema) => {
    schema.create('folders', (table) => {
      table.id();
      table.bigInteger('parent_id').nullable();
      table.softDeletes();
    });
  },
});
