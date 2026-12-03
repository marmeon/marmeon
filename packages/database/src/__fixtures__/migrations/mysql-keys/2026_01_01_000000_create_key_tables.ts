import { defineMigration } from '../../../index.ts';

export default defineMigration({
  up: (schema) => {
    // Text keys, with and without soft deletes: what a number is compared with.
    schema.create('tags', (table) => {
      table.string('slug').primary();
      table.string('label');
      table.timestamps();
      table.softDeletes();
    });
    schema.create('shelves', (table) => {
      table.string('slug').primary();
      table.string('label');
    });
    // An integer key, a timestamp column, a text column that takes the same string, and bytes.
    schema.create('ledger', (table) => {
      table.id();
      table.text('body');
      table.timestamp('seen_at').nullable();
      table.binary('payload').nullable();
    });
    // A primary key that is a secret column.
    schema.create('lockbox', (table) => {
      table.string('token').primary().secret();
      table.string('note');
    });
    // A text-keyed parent with related rows, for the relation writer.
    schema.create('clubs', (table) => {
      table.string('slug').primary();
      table.string('label');
    });
    schema.create('club_items', (table) => {
      table.id();
      table.string('club_slug');
      table.string('name');
    });
    schema.alter('club_items', (table) => table.foreign('club_slug').constrained('clubs', 'slug'));
  },
  down: (schema) => {
    schema.drop('club_items');
    schema.drop('clubs');
    schema.drop('lockbox');
    schema.drop('ledger');
    schema.drop('shelves');
    schema.drop('tags');
  },
});
