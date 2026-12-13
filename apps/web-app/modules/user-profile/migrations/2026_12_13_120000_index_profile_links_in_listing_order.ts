import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) =>
    schema.alter('profile_links', (table) => {
      // A profile lists its links featured first, then oldest first (`ProfileDirectory.profile()`). The directions are mixed, so an
      // ascending index read backwards would not give that order.
      table.index(['user_id', 'featured', 'created_at', 'id'], {
        name: 'profile_links_listing_order',
        descending: ['featured'],
      });
    }),
  down: (schema) =>
    schema.alter('profile_links', (table) => {
      table.dropIndex('profile_links_listing_order');
    }),
});
