import type { PageProps } from '@marmeon/http';
import { Link } from '@marmeon/react';
import { Markdown } from '../../docs/components/Markdown.tsx';
import { SiteHead } from '../components/SiteHead.tsx';
import type { ShowComparisonController } from '../controllers/ShowComparisonController.ts';
import { STATUSES } from '../comparisons.ts';
import { sectionTitles } from '../compare-sections.ts';
import { comparisonNodes } from '../structured-data.ts';

/**
 * `/compare/<slug>`: a product comparison from `content/compare/` — the heading and lead, two cards for what each is, the status checklist and the table at the
 * page's full width, one card per topic, two columns for when each is the better choice, the optional way to use them together, the way over, and the other comparisons.
 * Each H2 and each topic keeps the `id` of its Markdown heading, so the links to its anchors hold.
 */
export default function Comparison({
  title,
  name,
  label,
  plural,
  features,
  lead,
  whatEachIs,
  atAGlance,
  differences,
  marmeonBetter,
  betterChoice,
  usingWith,
  movingFrom,
  description,
  path,
  asOf,
  others,
}: PageProps<ShowComparisonController>) {
  const titles = sectionTitles(name, plural);
  return (
    <div className="compare-page">
      <SiteHead
        title={title}
        description={description}
        path={path}
        type="article"
        nodes={(site) => comparisonNodes(site, { title, description, path })}
      />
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
          <div className="compare-status-box">
            <table className="compare-status">
              <caption className="visually-hidden">{`What Marmeon and ${label} bring`}</caption>
              <thead>
                <tr>
                  <th scope="col">Feature</th>
                  <th scope="col">Marmeon</th>
                  <th scope="col">{label}</th>
                </tr>
              </thead>
              <tbody>
                {features.map((feature) => (
                  <tr key={feature.key}>
                    <th scope="row">{feature.label}</th>
                    <td>
                      <Link href={feature.marmeon.docs} className={`compare-badge compare-badge-${feature.marmeon.status}`}>
                        {STATUSES[feature.marmeon.status].label}
                        <span className="visually-hidden">{`: ${feature.label} in the docs`}</span>
                      </Link>
                    </td>
                    <td>
                      <span className={`compare-badge compare-badge-${feature.other.status}`}>
                        {STATUSES[feature.other.status].label}
                      </span>
                      {feature.other.note !== undefined && <span className="compare-status-note">{feature.other.note}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <dl className="compare-legend">
            {Object.values(STATUSES).map((status) => (
              <div key={status.label}>
                <dt>{status.label}</dt>
                <dd>{status.meaning}</dd>
              </div>
            ))}
          </dl>
          <h3 className="compare-detail-title">In detail</h3>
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
          <section className="compare-section compare-card compare-card-marmeon">
            <h2 id={marmeonBetter.id}>{titles.marmeonBetter}</h2>
            <div className="doc">
              <Markdown nodes={marmeonBetter.nodes} />
            </div>
          </section>
          <section className="compare-section compare-card">
            <h2 id={betterChoice.id}>{titles.betterChoice}</h2>
            <div className="doc">
              <Markdown nodes={betterChoice.nodes} />
            </div>
          </section>
        </div>
        {usingWith.nodes.length > 0 && (
          <section className="compare-section compare-using">
            <h2 id={usingWith.id}>{titles.usingWith}</h2>
            <div className="doc">
              <Markdown nodes={usingWith.nodes} />
            </div>
          </section>
        )}
        <section className="compare-section compare-moving">
          <h2 id={movingFrom.id}>{titles.movingFrom}</h2>
          <div className="doc">
            <Markdown nodes={movingFrom.nodes} />
          </div>
        </section>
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
