import type { PageProps } from '@marmeon/http';
import { Link } from '@marmeon/react';
import { SiteHead } from '../components/SiteHead.tsx';
import type { ShowComparisonsController } from '../controllers/ShowComparisonsController.ts';
import { STATUSES, type FeatureKey, type FeatureStatus } from '../comparisons.ts';
import { comparisonsNodes } from '../structured-data.ts';

/** `/compare`: the status matrix with its legend, then the comparison pages as cards, grouped. */
export default function Comparisons({
  description,
  path,
  features,
  marmeon,
  rows,
  groups,
}: PageProps<ShowComparisonsController>) {
  const cell = (status: FeatureStatus, key: FeatureKey) => (
    <td key={key}>
      <span className={`compare-dot compare-dot-${status}`}>
        <span className="visually-hidden">{STATUSES[status].label}</span>
      </span>
    </td>
  );
  return (
    <div className="compare-page">
      <SiteHead
        title="Marmeon compared"
        description={description}
        path={path}
        nodes={(site) => comparisonsNodes(site, description)}
      />
      <article className="compare-article">
        <header className="compare-head">
          <p className="compare-eyebrow">Compare</p>
          <h1>Marmeon compared</h1>
          <p className="compare-lead">
            These pages set Marmeon next to tools you may know. Each one says what both are, where they differ, when Marmeon is
            the better choice and when the other tool is, and what to know when you move over. The matrix shows at a glance what
            each brings; the facts about the other tool come from its official documentation and carry the month they were
            checked.
          </p>
        </header>
        {rows.length > 0 && (
          <section className="compare-section">
            <h2 id="compare-matrix-title">What each brings</h2>
            <div className="compare-matrix" role="region" aria-labelledby="compare-matrix-title" tabIndex={0}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">Tool</th>
                    {features.map((feature) => (
                      <th key={feature.key} scope="col">
                        {feature.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  <tr className="compare-matrix-marmeon">
                    <th scope="row">Marmeon</th>
                    {marmeon.map((status, index) => cell(status, features[index]!.key))}
                  </tr>
                  {rows.map((row) => (
                    <tr key={row.path}>
                      <th scope="row">
                        <Link href={row.path}>{row.label}</Link>
                      </th>
                      {row.statuses.map((status, index) => cell(status, features[index]!.key))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <dl className="compare-legend">
              {(Object.keys(STATUSES) as FeatureStatus[]).map((status) => (
                <div key={status}>
                  <dt>
                    <span className={`compare-dot compare-dot-${status}`} aria-hidden="true" />
                    {` ${STATUSES[status].label}`}
                  </dt>
                  <dd>{STATUSES[status].meaning}</dd>
                </div>
              ))}
            </dl>
          </section>
        )}
        {groups.map((group) => (
          <section key={group.title} className="compare-section">
            <h2>{group.title}</h2>
            <ul className="compare-list">
              {group.comparisons.map((comparison) => (
                <li key={comparison.path} className="compare-card">
                  <span className="compare-kind">{comparison.kind}</span>
                  <Link href={comparison.path} className="compare-card-link">{`Marmeon vs ${comparison.name}`}</Link>
                  <p>{comparison.summary}</p>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </article>
    </div>
  );
}
