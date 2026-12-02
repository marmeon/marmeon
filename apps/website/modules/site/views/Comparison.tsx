import type { PageProps } from '@marmeon/http';
import { Link } from '@marmeon/react';
import { Markdown } from '../../docs/components/Markdown.tsx';
import { SiteHead } from '../components/SiteHead.tsx';
import type { ShowComparisonController } from '../controllers/ShowComparisonController.ts';
import { comparisonNodes } from '../structured-data.ts';

/** `/compare/<slug>`: a text from `content/compare/` in the docs' typography, with its as-of line and the other comparisons below. */
export default function Comparison({ title, body, description, path, asOf, others }: PageProps<ShowComparisonController>) {
  return (
    <div className="compare-page">
      <SiteHead title={title} description={description} path={path} type="article" nodes={(site) => comparisonNodes(site, { title, description, path })} />
      <article className="doc">
        <p className="compare-eyebrow">
          <Link route="site.compare">Compare</Link>
        </p>
        <h1>{title}</h1>
        <p className="compare-asof">{`As of ${asOf.month}, compared with ${asOf.version}.`}</p>
        <Markdown nodes={body} />
      </article>
      {others.length > 0 && (
        <nav aria-label="More comparisons" className="compare-more">
          <h2>More comparisons</h2>
          <ul>
            {others.map((other) => (
              <li key={other.path}>
                <Link href={other.path}>{other.name}</Link>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </div>
  );
}
