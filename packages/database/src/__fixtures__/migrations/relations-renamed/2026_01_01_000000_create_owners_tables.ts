import { defineMigration } from '../../../index.ts';

export default defineMigration({
  // Two-word names for a plugin to rename, one column of each type a relation converts.
  up: (schema) => {
    schema.create('owners', (table) => {
      table.id();
      table.boolean('is_on');
      table.json('meta_data').nullable();
      table.decimal('unit_price', 10, 2);
      table.bigInteger('big_num').nullable();
      table.timestamp('seen_at').nullable();
      table.date('born_on').nullable();
      table.binary('raw_bytes').nullable();
      table.string('title');
    });
    schema.create('item_rows', (table) => {
      table.id();
      table.foreignId('owner_id').constrained().cascadeOnDelete();
      table.string('title');
      table.boolean('is_done');
      table.timestamp('done_at').nullable();
      table.decimal('unit_cost', 10, 2);
      table.json('tag_list').nullable();
      table.string('api_token').nullable().secret();
    });
    schema.create('item_notes', (table) => {
      table.id();
      table.foreignId('item_row_id').constrained().cascadeOnDelete();
      table.boolean('is_open');
    });
  },
  down: (schema) => {
    schema.drop('item_notes');
    schema.drop('item_rows');
    schema.drop('owners');
  },
});
