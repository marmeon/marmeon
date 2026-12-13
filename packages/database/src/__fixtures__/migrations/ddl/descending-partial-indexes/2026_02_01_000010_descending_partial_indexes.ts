import { defineMigration } from '../../../../index.ts';

export default defineMigration({
  up: (schema) =>
    schema.create('ddl_drafts', (table) => {
      table.id();
      table.integer('form_id');
      table.string('stage');
      table.integer('rank');
      table.unique(['form_id', 'rank'], { name: 'ddl_drafts_live_rank', where: { stage: 'live' }, descending: ['rank'] });
    }),
  down: (schema) => schema.drop('ddl_drafts'),
});
