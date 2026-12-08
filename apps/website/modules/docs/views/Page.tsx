import type { PageProps } from '@marmeon/http';
import type { ShowDocController } from '../controllers/ShowDocController.ts';
import { DocArticle } from '../components/DocArticle.tsx';
import { docsNodes } from '../../site/structured-data.ts';
import { SiteHead } from '../../site/components/SiteHead.tsx';

/** `/docs/:page`: a page of the docs. */
export default function Page({
  slug,
  title,
  section,
  sectionNumber,
  packages,
  body,
  toc,
  description,
  path,
  markdown,
  previous,
  next,
}: PageProps<ShowDocController>) {
  return (
    <>
      <SiteHead
        title={title}
        description={description}
        path={path}
        type="article"
        nodes={(site) => docsNodes(site, { title, description, path, version: site.version })}
      >
        <link rel="alternate" type="text/markdown" href={markdown} />
      </SiteHead>
      <DocArticle
        slug={slug}
        title={title}
        section={section}
        sectionNumber={sectionNumber}
        packages={packages}
        body={body}
        toc={toc}
        markdown={markdown}
        previous={previous}
        next={next}
      />
    </>
  );
}
