import { describe, expect, expectTypeOf, it } from 'vitest';
import * as adapter from './client/adapter.ts';
import * as page from './page.ts';
import * as protocol from './protocol.ts';
import { flashBodyOf } from './protocol.ts';
import type { PageObject, RegionObject } from './protocol.ts';

describe('@marmeon/http/protocol', () => {
  it('carries the headers and the checks that read them', () => {
    expect(protocol.PAGE_HEADER).toBe('x-marmeon');
    expect(protocol.UPLOAD_HEADER).toBe('x-marmeon-upload');
    expect(protocol.PAGE_SCRIPT_ID).toBe('marmeon-page');
    expect(
      protocol.regionOf(
        new Request('http://localhost/', {
          headers: { [protocol.PAGE_HEADER]: protocol.PROTOCOL_VERSION, [protocol.REGION_HEADER]: 'island' },
        }),
      ),
    ).toBe('island');
    expect(protocol.isPrefetch(new Request('http://localhost/', { headers: { [protocol.PURPOSE_HEADER]: 'prefetch' } }))).toBe(
      true,
    );
    expect(protocol.isPageObject({ component: 'a/B', props: {}, url: '/' })).toBe(true);
  });

  it('asks every protocol question through one helper', () => {
    const visit = { [protocol.PAGE_HEADER]: protocol.PROTOCOL_VERSION };

    expect(protocol.protocolHeaders()).toEqual(visit);
    expect(protocol.speaksProtocol(new Headers(visit))).toBe(true);
  });

  it('does not take a merged or foreign version for the protocol', () => {
    expect(protocol.speaksProtocol(new Headers({ [protocol.PAGE_HEADER]: 'true, true' }))).toBe(false);
    expect(protocol.speaksProtocol(new Headers({ [protocol.PAGE_HEADER]: '2' }))).toBe(false);
    expect(protocol.speaksProtocol(new Headers())).toBe(false);
  });

  it('@marmeon/http/page has no protocol names — it holds the app side', () => {
    const exported = Object.keys(page);

    expect(exported.filter((name) => name.endsWith('_HEADER'))).toEqual([]);
    expect(exported).not.toContain('PAGE_SCRIPT_ID');
    expect(exported).not.toContain('isPageObject');
  });

  it('types the wire objects the page side builds on', () => {
    expectTypeOf(adapter.pageInfo).parameter(0).toEqualTypeOf<PageObject>();
    expectTypeOf<RegionObject>().toEqualTypeOf<
      Omit<
        PageObject,
        'locale' | 'fallbackLocale' | 'timeZone' | 'urlLocales' | 'alternates' | 'streamedProps' | 'layer' | 'layers' | 'flash'
      >
    >();
  });

  it('reads an envelope of flash messages only when it is one: flashBodyOf fails closed', () => {
    const flash = [{ id: 'a', key: 'k', data: 1 }];

    expect(flashBodyOf({ status: 200, data: { a: 1 }, flash })).toEqual({ status: 200, data: { a: 1 }, flash });
    expect(flashBodyOf({ status: 204, flash })).toEqual({ status: 204, flash });
    for (const bad of [
      null,
      undefined,
      'x',
      7,
      { flash },
      { status: 99, flash },
      { status: 600, flash },
      { status: 200.5, flash },
      { status: '200', flash },
      { status: 200, flash: 'x' },
      { status: 200 },
      { status: 204, data: 1, flash },
      { status: 205, data: 1, flash },
      { status: 304, data: 1, flash },
    ])
      expect(flashBodyOf(bad), JSON.stringify(bad)).toBeUndefined();
  });
});
