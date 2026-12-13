import { defineMigration } from '../../../../index.ts';

export default defineMigration({
  up: (schema) => {
    schema.create('ddl_entries', (table) => {
      table.id();
      table.integer('form_id');
      table.string('title');
      table.timestamp('created_at');
      table.index(['form_id', 'created_at', 'id'], { descending: ['id', 'created_at'] });
      table.unique(['form_id', 'title'], { name: 'ddl_entries_title_desc', descending: ['title'] });
    });
    schema.alter('ddl_entries', (table) => {
      table.renameColumn('title', 'heading');
      table.index(['form_id', 'heading'], { name: 'ddl_entries_mixed', descending: ['form_id'] });
    });
    // Names a parser of `column desc` would misread: a dot is no table here, and `rank asc` is no column `rank`.
    schema.create('ddl_odd_names', (table) => {
      table.id();
      table.integer('meta.rank');
      table.integer('rank');
      table.integer('rank asc');
      table.index(['meta.rank', 'rank asc'], { name: 'ddl_odd_names_listing', descending: ['meta.rank', 'rank asc'] });
    });
  },
  down: (schema) => {
    schema.drop('ddl_odd_names');
    schema.drop('ddl_entries');
  },
});
