import type { PageProps } from '@marmeon/http';
import { Head, Link, useFlash, useTranslation } from '@marmeon/react';
import { useState } from 'react';
import type { ShowStatusController } from '../ShowStatusController.ts';
import { StatusBoard } from '../StatusBoard.tsx';

/** The area's page: the board, and a link back to the app. */
export default function Index({ services }: PageProps<ShowStatusController>) {
  const t = useTranslation('status');
  const [attention, setAttention] = useState<readonly string[]>([]);

  // The package's own flash key: typed by its `PackageFlashData`, whatever the app declares.
  useFlash('status.attention', (data) => setAttention(data.services));

  return (
    <main data-area="status">
      <Head title={t('title')} />
      <h1>{t('title')}</h1>
      <p>{t('intro')}</p>
      {attention.length > 0 && (
        <p role="status">
          {t('attention')} {attention.join(', ')}
        </p>
      )}
      <StatusBoard services={services} />
      <p>
        <Link route="dashboard.show">{t('back')}</Link>
      </p>
    </main>
  );
}
