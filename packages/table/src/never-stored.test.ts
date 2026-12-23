import type { HttpContext, Next } from '@marmeon/http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ByEmailTable,
  drivers,
  endpoint,
  ExportsOnlyTable,
  NamedTable,
  tableApp,
  type TableTestApp,
} from './__fixtures__/app.ts';

// The cases on MySQL run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.

/** A global middleware that lets the CDN keep every answer of the app, whatever its `Cache-Control` says. */
class KeptAtTheCdn {
  async handle(_ctx: HttpContext, next: Next<{}>) {
    const response = await next();
    const edited = new Response(response.body, response);

    edited.headers.set('CDN-Cache-Control', 'max-age=600');
    edited.headers.set('Surrogate-Control', 'max-age=600');

    return edited;
  }
}

let open: TableTestApp | undefined;

afterEach(async () => {
  await open?.close();
  open = undefined;
});

const ADA = 1;
const EDSGER = 4; // exports, not an admin

/** What a cache reads. */
const caching = (response: Response) => ({
  control: response.headers.get('cache-control'),
  cdn: response.headers.get('cdn-cache-control'),
  surrogate: response.headers.get('surrogate-control'),
});

// No session and no cookie: the kernel's guard over personal answers does not run.
describe.each(drivers)(
  'a table answer, in an app whose middleware sets CDN-Cache-Control and Surrogate-Control (%s)',
  (driver) => {
    it('removes them from an export', async () => {
      open = await tableApp(driver, { middleware: [KeptAtTheCdn] });
      const response = await open.request(endpoint(NamedTable, 'export', 'fixed'), { user: ADA });

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');
      expect(response.headers.has('set-cookie')).toBe(false);
      expect(caching(response)).toEqual({ control: 'no-store', cdn: null, surrogate: null });
    });

    // A refusal kept by a CDN would answer the URL of another user's export.
    it.each([
      ['the 403 of an export the user may not use', 'admins', 403],
      ['the 404 of an unknown export', 'unknown', 404],
    ])('removes them from %s', async (_case, name, status) => {
      open = await tableApp(driver, { middleware: [KeptAtTheCdn] });
      const response = await open.request(endpoint(ExportsOnlyTable, 'export', name), { user: EDSGER });

      expect(response.status).toBe(status);
      expect(await response.json()).toHaveProperty('message');
      expect(response.headers.has('set-cookie')).toBe(false);
      expect(caching(response)).toEqual({ control: 'no-store', cdn: null, surrogate: null });
    });

    it('removes them from the counts an action answers an API client', async () => {
      open = await tableApp(driver, { middleware: [KeptAtTheCdn] });
      const response = await open.request(endpoint(ByEmailTable, 'action', 'deactivate'), {
        method: 'POST',
        user: ADA,
        json: { key: 'grace@example.com' },
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toHaveProperty('done', 1);
      expect(response.headers.has('set-cookie')).toBe(false);
      expect(caching(response)).toEqual({ control: 'no-store', cdn: null, surrogate: null });
    });
  },
);
