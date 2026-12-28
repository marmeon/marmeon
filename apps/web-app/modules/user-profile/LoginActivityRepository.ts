import { Repository } from '@marmeon/database/query';

/** When each user last signed in — this module's own table. */
export class LoginActivityRepository extends Repository<'login_activity'> {
  static table = 'login_activity' as const;

  async record(userId: number, at: Date): Promise<void> {
    await this.db
      .insertInto('login_activity')
      .values({ user_id: userId, last_login_at: at })
      .onConflict((activity) => activity.user_id)
      .doUpdate(() => ({ last_login_at: at }))
      .run();
  }
}
