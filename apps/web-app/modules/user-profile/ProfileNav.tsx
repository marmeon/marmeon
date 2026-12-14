import { Link, useTranslation } from '@marmeon/react';

/** The two pages of one profile: its page and its link search. `user` is the profile's `public_id`. */
export function ProfileNav({ user }: { user: string }) {
  const t = useTranslation('user-profile');

  return (
    <nav aria-label={t('nav.label')}>
      <Link route="user-profile.show" params={{ user }}>
        {t('nav.profile')}
      </Link>{' '}
      {/* Current on this profile's link search whatever it is searched for: the exact URL check misses `?q=…`, the route and its `user` do not. */}
      <Link
        route="user-profile.links.index"
        params={{ user }}
        activeMatch={{ name: 'user-profile.links.index', params: { user } }}
      >
        {t('nav.links')}
      </Link>
    </nav>
  );
}
