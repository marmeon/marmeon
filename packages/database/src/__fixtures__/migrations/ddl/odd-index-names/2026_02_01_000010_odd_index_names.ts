import { defineMigration } from '../../../../index.ts';

export default defineMigration({
  up: (schema) => {
    // Names a parser of `column asc` would misread: `rank asc` is no column `rank`, and a dot is no table.
    schema.create('ddl_odd_index_names', (table) => {
      table.id();
      table.integer('meta.rank');
      table.integer('rank');
      table.integer('rank asc');
      table.index(['rank', 'rank asc'], 'ddl_odd_index_names_plain');
      table.unique(['rank asc', 'meta.rank'], 'ddl_odd_index_names_unique');
    });
  },
  down: (schema) => {
    schema.drop('ddl_odd_index_names');
  },
});
