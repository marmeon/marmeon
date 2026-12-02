import type { PageProps } from '@marmeon/http';
import { Link } from '@marmeon/react';
import { SiteHead } from '../components/SiteHead.tsx';
import type { ShowComparisonsController } from '../controllers/ShowComparisonsController.ts';
import { comparisonsNodes } from '../structured-data.ts';

/** `/compare`: the comparison pages, one card each. */
export default function Comparisons({ description, path, comparisons }: PageProps<ShowComparisonsController>) {
  return (
    <div className="compare-page">
      <SiteHead title="Marmeon compared" description={description} path={path} nodes={(site) => comparisonsNodes(site, description)} />
      <article className="compare-article">
        <header className="compare-head">
          <p className="compare-eyebrow">Compare</p>
          <h1>Marmeon compared</h1>
          <p className="compare-lead">
            These pages set Marmeon next to tools you may know. Each one says what both are, where they differ, when the other tool is the better choice, and what to know when you
            move over. The facts about the other tool come from its official documentation and carry the month they were checked.
          </p>
        </header>
        {comparisons.length > 0 && (
          <ul className="compare-list">
            {comparisons.map((comparison) => (
              <li key={comparison.path} className="compare-card">
                <span className="compare-kind">{comparison.kind}</span>
                <Link href={comparison.path} className="compare-card-link">{`Marmeon vs ${comparison.name}`}</Link>
                <p>{comparison.summary}</p>
              </li>
            ))}
          </ul>
        )}
      </article>
    </div>
  );
}
