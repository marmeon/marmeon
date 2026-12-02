import type { PageProps } from '@marmeon/http';
import { Link } from '@marmeon/react';
import { Markdown } from '../../docs/components/Markdown.tsx';
import { SiteHead } from '../components/SiteHead.tsx';
import type { ShowComparisonController } from '../controllers/ShowComparisonController.ts';
import { sectionTitles } from '../compare-sections.ts';
import { comparisonNodes } from '../structured-data.ts';

/**
 * `/compare/<slug>`: a product comparison from `content/compare/` — the heading and lead, two cards for what each is, the table at the
 * page's full width, one card per topic, two columns for the other tool's strengths and the way over, and the other comparisons.
 * Each H2 and each topic keeps the `id` of its Markdown heading, so the links to its anchors hold.
 */
export default function Comparison({
  title,
  name,
  label,
  plural,
  lead,
  whatEachIs,
  atAGlance,
  differences,
  betterChoice,
  movingFrom,
  description,
  path,
  asOf,
  others,
}: PageProps<ShowComparisonController>) {
  const titles = sectionTitles(name, plural);
  return (
    <div className="compare-page">
      <SiteHead title={title} description={description} path={path} type="article" nodes={(site) => comparisonNodes(site, { title, description, path })} />
      <article className="compare-article">
        <header className="compare-head">
          <p className="compare-eyebrow">
            <Link route="site.compare">Compare</Link>
          </p>
          <h1>{title}</h1>
          <div className="compare-lead doc">
            <Markdown nodes={lead} />
          </div>
          <p className="compare-asof">{`As of ${asOf.month}, compared with ${asOf.version}.`}</p>
        </header>
        <section className="compare-section">
          <h2 id={whatEachIs.id}>{titles.whatEachIs}</h2>
          <div className="compare-cards compare-cards-pair">
            <div className="compare-card compare-card-marmeon">
              <h3>Marmeon</h3>
              <div className="doc">
                <Markdown nodes={whatEachIs.marmeon} />
              </div>
            </div>
            <div className="compare-card">
              <h3>{label}</h3>
              <div className="doc">
                <Markdown nodes={whatEachIs.other} />
              </div>
            </div>
          </div>
        </section>
        <section className="compare-section">
          <h2 id={atAGlance.id}>{titles.atAGlance}</h2>
          <div className="compare-table doc">
            <Markdown nodes={atAGlance.nodes} />
          </div>
        </section>
        <section className="compare-section">
          <h2 id={differences.id}>{titles.differences}</h2>
          <div className="compare-cards compare-cards-topics">
            {differences.topics.map((topic) => (
              <div key={topic.id} className="compare-card">
                <h3 id={topic.id}>
                  <Markdown nodes={topic.title} />
                </h3>
                <div className="doc">
                  <Markdown nodes={topic.body} />
                </div>
              </div>
            ))}
          </div>
        </section>
        <div className="compare-columns">
          <section className="compare-section">
            <h2 id={betterChoice.id}>{titles.betterChoice}</h2>
            <div className="doc">
              <Markdown nodes={betterChoice.nodes} />
            </div>
          </section>
          <section className="compare-section">
            <h2 id={movingFrom.id}>{titles.movingFrom}</h2>
            <div className="doc">
              <Markdown nodes={movingFrom.nodes} />
            </div>
          </section>
        </div>
      </article>
      {others.length > 0 && (
        <nav aria-label="More comparisons" className="compare-more">
          <h2>More comparisons</h2>
          <ul className="compare-more-list">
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
