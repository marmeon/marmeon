import type { PageProps } from '@marmeon/http';
import { Head, Link, useAbsoluteUrl, useRoute, useTranslation } from '@marmeon/react';
import type { ShowFeatureController } from '../controllers/ShowFeatureController.ts';
import { LanguageSwitch } from '../../../layouts/LanguageSwitch.tsx';

/** One feature of the public list. */
export default function Feature({ feature }: PageProps<ShowFeatureController>) {
  const t = useTranslation('about');
  const route = useRoute();
  const absolute = useAbsoluteUrl();
  const path = route('about.features.show', { feature: feature.slug });
  return (
    <main>
      <Head
        title={t(`features.${feature.slug}.title`)}
        description={t(`features.${feature.slug}.summary`)}
        openGraph={{ type: 'article', siteName: 'Marmeon', url: path, article: { modifiedTime: feature.updatedAt } }}
        twitter={{ card: 'summary' }}
        jsonLd={{
          '@context': 'https://schema.org',
          '@type': 'TechArticle',
          url: absolute(path),
          headline: t(`features.${feature.slug}.title`),
          description: t(`features.${feature.slug}.summary`),
          dateModified: feature.updatedAt,
          publisher: { '@type': 'Organization', name: 'Marmeon' },
        }}
      />
      <LanguageSwitch label={t('language')} />
      <h1>{t(`features.${feature.slug}.title`)}</h1>
      <p>{t(`features.${feature.slug}.summary`)}</p>
      <p className="muted">
        {t('updated', { date: t.format.date(feature.updatedAt, { dateStyle: 'medium', timeZone: 'UTC' }) })}
      </p>
      {/* No `timeZone`: the app's (`APP_TIMEZONE`) decides, on the server and in the browser alike. */}
      <p className="muted">{t('reviewed', { at: feature.updatedAt })}</p>
      <p>
        <Link route="about.index" preload="viewport">
          {t('back')}
        </Link>
      </p>
    </main>
  );
}
