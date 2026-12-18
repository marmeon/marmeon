import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import type { StoreNestedErrorsLabController } from './controllers/NestedErrorsLabController.ts';

/** `lab.nested-errors`: an action whose body is a list of objects, so its 422 keys the errors by path. */

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp(application, { env: { LAB_PAGES: 'true' } });
});
afterEach(async () => {
  await app.close();
});

const json = { accept: 'application/json' };

describe('the nested-errors action', () => {
  it('answers a 422 with the message at the path of the row that is wrong', async () => {
    const response = await app
      .post('/lab/nested-errors', { json: { items: [{ name: 'a' }, { name: '' }] }, headers: json })
      .assertUnprocessable();

    response.assertInvalid<StoreNestedErrorsLabController>({ 'items.1.name': 'The items.1.name field is required.' });
  });

  it('counts the rows of a valid list', async () => {
    const response = await app.post('/lab/nested-errors', { json: { items: [{ name: 'a' }, { name: 'b' }] }, headers: json });

    expect(await response.json()).toEqual({ count: 2 });
  });

  it('off (production): a 404 before the schema runs — no errors in the answer', async () => {
    await app.close();
    const off = await createTestApp(application, { env: { LAB_PAGES: 'false' } });
    try {
      const response = await off.post('/lab/nested-errors', { json: { items: [{ name: '' }] }, headers: json }).assertNotFound();

      expect(JSON.stringify(response.body)).not.toContain('errors');
    } finally {
      await off.close();
      app = await createTestApp(application, { env: { LAB_PAGES: 'true' } }); // for afterEach
    }
  });
});
