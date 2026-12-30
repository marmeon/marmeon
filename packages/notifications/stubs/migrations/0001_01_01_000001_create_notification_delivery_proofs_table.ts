import { defineMigration } from '@marmeon/database';
import { notificationsTableConnection } from '@marmeon/notifications';

// The proofs of delivery of the `database` notification channel: a row says that the notification with this id was
// delivered, and stays when its inbox row is deleted. It names no recipient and holds no content — a random id and a
// time. `notifications:prune` cleans it.
export default defineMigration({
  // NOTIFICATIONS_CONNECTION: a proof commits or rolls back with the inbox row.
  connection: notificationsTableConnection,
  up: (schema) => {
    schema.create('notification_delivery_proofs', (table) => {
      table.uuid('id').primary();
      table.timestamp('delivered_at');
      // For the prune.
      table.index('delivered_at');
    });
  },
  down: (schema) => {
    schema.drop('notification_delivery_proofs');
  },
});
