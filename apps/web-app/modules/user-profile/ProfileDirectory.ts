import { all, Database, paginate, related, sql } from '@marmeon/database/query';
import type { RouteBinder } from '@marmeon/http';

/**
 * The module's read model: people with their last sign-in and links. It opts into module boundaries
 * (`Database<'user-profile'>`): `users` belongs to auth, which exposes it for reading only;
 * `login_activity` and `profile_links` are this module's own tables. The boundary holds for the queries you build, not for a whole
 * statement in `sql`. Each read is one query — relations are eager-loaded (no N+1). Also a route binder:
 * `Route.bind('user', ProfileDirectory)`.
 */
export class ProfileDirectory implements RouteBinder<Profile> {
  readonly #db: Database<'user-profile'>;

  constructor(db: Database<'user-profile'>) {
    this.#db = db;
  }

  /** By the key the URL shows: the user's `public_id`. */
  profile(publicId: string) {
    return this.#db
      .from('users')
      .where((user) => user.public_id.eq(publicId))
      .select((user) => ({
        // The row as the migrations define it — its columns reach the view (the controller holds back the e-mail;
        // `all()` leaves out the secret password hash).
        ...all(user),
        activity: related(user, 'login_activity', (activity) => activity.select((a) => ({ last_login_at: a.last_login_at }))),
        links: related(user, 'profile_links', (links) =>
          links
            .orderBy((link) => link.featured, 'desc')
            .orderBy((link) => link.created_at)
            .orderBy((link) => link.id)
            .select((link) => ({
              id: link.id,
              user_id: link.user_id,
              label: link.label,
              url: link.url,
              featured: link.featured,
              updated_at: link.updated_at,
            })),
        ),
      }))
      .first();
  }

  /** `/users/:user` → the profile, or a 404 (a value that is no UUID is not looked up). */
  resolveRouteBinding(value: string) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
      ? this.profile(value.toLowerCase())
      : undefined;
  }

  /** A profile's links, oldest first — what the edit layer lists (and removes). */
  links(id: number) {
    return this.#db
      .from('profile_links')
      .where((link) => link.user_id.eq(id))
      .orderBy((link) => link.created_at)
      .orderBy((link) => link.id)
      .select((link) => ({ id: link.id, user_id: link.user_id, label: link.label, url: link.url }))
      .rows();
  }

  /**
   * Numbers about a profile: its links, and its place among the members (by sign-up). Counts over every user —
   * the profile page asks for them only on request (an optional prop).
   */
  async stats(id: number): Promise<{ links: number; memberNumber: number; members: number }> {
    const [links, rank] = await Promise.all([
      this.#db
        .from('profile_links')
        .where((link) => link.user_id.eq(id))
        .select((_, fn) => ({ count: fn.count() }))
        .firstOrThrow(),
      this.#db
        .from('users')
        .select((user, fn) => ({
          // Users after this one give NULL, which `count()` leaves out.
          memberNumber: fn.count(sql`case when ${user.id} <= ${id} then 1 end`),
          members: fn.count(),
        }))
        .firstOrThrow(),
    ]);
    return { links: links.count, ...rank };
  }

  /**
   * Who signed in lately — newest first, at most `limit`, since `since` (all time without). For the dashboard's
   * "Recent sign-ins" island; names and times only.
   */
  recentSignIns({ since, limit }: { since: Date | undefined; limit: number }) {
    return this.#db
      .from({ activity: 'login_activity' })
      .innerJoin({ user: 'users' }, ({ activity, user }) => user.id.eq(activity.user_id))
      .whereIf(since, ({ activity }, from) => activity.last_login_at.gte(from))
      .orderBy(({ activity }) => activity.last_login_at, 'desc')
      .orderBy(({ user }) => user.id, 'desc')
      .select(({ activity, user }) => ({
        id: user.id,
        public_id: user.public_id,
        name: user.name,
        last_login_at: activity.last_login_at,
      }))
      .limit(limit)
      .rows();
  }

  /** How many members there are, how many confirmed their address, and who joined last — the dashboard's "Members" island. */
  async memberStats(): Promise<{
    members: number;
    verified: number;
    newest: { public_id: string; name: string; created_at: string } | undefined;
  }> {
    const [counts, newest] = await Promise.all([
      this.#db
        .from('users')
        .select((user, fn) => ({ members: fn.count(), verified: fn.count(user.email_verified_at) }))
        .firstOrThrow(),
      this.#db
        .from('users')
        .orderBy((user) => user.id, 'desc')
        .select((user) => ({ public_id: user.public_id, name: user.name, created_at: user.created_at }))
        .limit(1)
        .first(),
    ]);
    return { ...counts, newest };
  }

  /**
   * The people of the list page (`/people`), as its query asks (`ListPeopleRequest`, already parsed): names containing
   * `q` (LIKE wildcards taken literally), in `sort` order — names repeat, ids break the tie — the page `page` of `per_page`
   * (with the total, for the page links). Sign-up order is the id's.
   */
  people({ q, sort, page = 1, per_page = 10 }: PeopleQuery) {
    const pattern = q ? `%${q.toLowerCase().replace(/[!%_]/g, (c) => `!${c}`)}%` : undefined;
    const direction = sort.startsWith('-') ? 'desc' : 'asc';
    const query = this.#db
      .from('users')
      .whereIf(pattern, (user, like) => sql<boolean>`lower(${user.name}) like ${like} escape '!'`)
      .select((user) => ({
        id: user.id,
        public_id: user.public_id,
        name: user.name,
        avatar_path: user.avatar_path,
        activity: related(user, 'login_activity', (activity) => activity.select((a) => ({ last_login_at: a.last_login_at }))),
      }));
    const sorted = sort.endsWith('name') ? query.orderBy((user) => user.name, direction) : query;
    return paginate(
      this.#db,
      sorted.orderBy((user) => user.id, direction),
      { page, per_page },
    );
  }
}

/** How the people list sorts: by name, or by sign-up (`joined`) — `-` for descending. */
export const PEOPLE_SORTS = ['name', '-name', 'joined', '-joined'] as const;

/** What the people list asks for — the parsed query of `/people`. */
export interface PeopleQuery {
  readonly q: string;
  readonly sort: (typeof PEOPLE_SORTS)[number];
  readonly page?: number;
  readonly per_page?: number;
}

export type Profile = NonNullable<Awaited<ReturnType<ProfileDirectory['profile']>>>;
