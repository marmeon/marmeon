import { defineMigration } from '../../../index.ts';

export default defineMigration({
  up: (schema) => {
    schema.create('kin_groups', (table) => {
      table.id();
      table.string('name');
      table.foreignId('lead_id').constrained('twin_users').inverse('led').nullable();
    });
    // Groups and users belong to many of each other, through a pivot whose rows can be soft-deleted.
    schema.create('kin_members', (table) => {
      table.foreignId('group_id').constrained('kin_groups');
      table.foreignId('user_id').constrained('twin_users');
      table.unique(['group_id', 'user_id']);
      table.softDeletes();
    });
    schema.create('kin_notes', (table) => {
      table.id();
      table.foreignId('group_id').constrained('kin_groups').inverse('notes');
      table.foreignId('user_id').constrained('twin_users').inverse('notes').nullable();
      table.foreignId('parent_id').constrained('kin_notes').inverse('replies').nullable();
      table.string('body').nullable();
      table.integer('rank').nullable();
      table.boolean('done');
    });
    schema.create('kin_badges', (table) => {
      table.foreignId('user_id').primary().constrained('twin_users').inverse('badge');
      table.string('label');
    });
    // The key itself is secret, as the hash of a session's token is.
    schema.create('kin_keys', (table) => {
      table.string('token').primary().secret();
      table.foreignId('user_id').constrained('twin_users').inverse('keys');
      table.string('name');
    });
    schema.create('kin_docs', (table) => {
      table.uuid('id').primary();
      table.string('title');
    });
    schema.create('kin_pages', (table) => {
      table.id();
      table.foreignUuid('doc_id').constrained('kin_docs').inverse('pages');
      table.integer('number');
    });
  },
  down: (schema) => {
    for (const table of ['kin_pages', 'kin_docs', 'kin_keys', 'kin_badges', 'kin_notes', 'kin_members', 'kin_groups'])
      schema.drop(table);
  },
});
