// Type guarantees of `<Link route>` where the app's routes have no entry for the name (a package's own type check) — checked by `tsc`, never run.
import type { VisitMethod } from '@marmeon/http/client';
import { Link } from './link.tsx';

declare const method: VisitMethod;

export function packageLinks() {
  return (
    <>
      <Link route="cms.entries.destroy" data={{ entry: 1 }}>
        data without a method
      </Link>
      <Link route="cms.entries.destroy" onClick={(event) => event.currentTarget.form}>
        a button's event without a method
      </Link>
      <Link route="cms.entries.destroy" disabled name="n" value="v" formNoValidate>
        button attributes without a method
      </Link>
      <Link route="cms.entries.destroy" method="post">
        a written method without data
      </Link>
      <Link route="cms.entries.destroy" method={method} data={{ entry: 1 }} disabled>
        a method known only as VisitMethod
      </Link>
      <Link
        route="cms.entries.destroy"
        method="delete"
        data={{ entry: 1 }}
        disabled
        confirm="Remove?"
        onClick={(event) => event.currentTarget.form}
      >
        a written button with its attributes and event
      </Link>
      <Link
        route="cms.entries.index"
        autoFocus
        onClick={(event) => {
          event.preventDefault();
        }}
      >
        an event handler without a method
      </Link>
      <Link route="cms.entries.index" prefetch target="_blank" rel="noopener" activeMatch="*" download>
        link props without a method
      </Link>
      <Link route="cms.entries.index" prefetch="viewport" cacheForMs={10_000} preload="hover">
        prefetch options without a method
      </Link>
      <Link route="cms.entries.index" method="get" prefetch target="_blank" params={{ entry: 1 }} query={{ page: 2 }}>
        link props with a written GET
      </Link>
    </>
  );
}

export function packageLinkErrors() {
  return (
    <>
      {/* @ts-expect-error */}
      <Link route="cms.entries.destroy" method="post" prefetch>
        a written POST is not prefetched
      </Link>
      {/* @ts-expect-error */}
      <Link route="cms.entries.destroy" method="post" preload>
        a written POST is not preloaded
      </Link>
      {/* @ts-expect-error */}
      <Link route="cms.entries.destroy" method="post" cacheForMs={1000}>
        a written POST has no cacheForMs
      </Link>
      {/* @ts-expect-error */}
      <Link route="cms.entries.destroy" method="post" target="_blank">
        a written POST has no target
      </Link>
      {/* @ts-expect-error */}
      <Link route="cms.entries.destroy" method="post" activeMatch="*">
        a written POST has no activeMatch
      </Link>
      {/* @ts-expect-error */}
      <Link route="cms.entries.destroy" method={method} prefetch>
        a method known only as VisitMethod is not prefetched
      </Link>
      {/* Type '"head"' is not assignable to type 'VisitMethod | undefined'. */}
      {/* @ts-expect-error */}
      <Link route="cms.entries.index" method="head">
        head is no method
      </Link>
      {/* @ts-expect-error */}
      <Link route="cms.entries.index" type="text/html">
        a button's type stays the link's
      </Link>
      {/* @ts-expect-error */}
      <Link route="cms.entries.destroy" formAction="https://elsewhere.example/collect">
        a button never sends its form elsewhere
      </Link>
      {/* @ts-expect-error */}
      <Link route="cms.entries.destroy" method="post" formMethod="get">
        a written POST never sends by another method
      </Link>
      {/* @ts-expect-error */}
      <Link route="cms.entries.destroy" method="delete" formTarget="_blank">
        a written button has no formTarget
      </Link>
      {/* @ts-expect-error */}
      <Link route="cms.entries.destroy" formEncType="text/plain">
        a button has no formEncType
      </Link>
      {/* @ts-expect-error */}
      <Link route="cms.entries.index" bogus>
        an unknown prop
      </Link>
    </>
  );
}
