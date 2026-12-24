import { defineMigration } from '../../../index.ts';

export default defineMigration({
  up: (schema) => {
    schema.create('twin_users', (table) => {
      table.id();
      table.string('name');
      table.string('email').nullable();
      table.integer('age').nullable();
      table.boolean('active').nullable();
      table.decimal('price', 10, 2).nullable();
      table.decimal('wide', 20, 4).nullable();
      table.decimal('whole', 20, 0).nullable();
      table.bigInteger('big').nullable();
      table.float('ratio').nullable();
      table.timestamp('seen_at').nullable();
      table.date('born_on').nullable();
      table.uuid('ref').nullable();
      table.binary('raw').nullable();
      table.json('data').nullable();
      table.string('token').nullable().secret();
      table.softDeletes();
    });
    schema.create('twin_posts', (table) => {
      table.id();
      table.integer('user_id').nullable();
      table.string('title');
      table.integer('views');
    });
  },
  down: (schema) => {
    schema.drop('twin_posts');
    schema.drop('twin_users');
  },
});
