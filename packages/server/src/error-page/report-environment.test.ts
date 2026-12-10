import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApplication, Redactor } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { buildReport } from './report.ts';

const withBom = (json: unknown) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(json))]);

describe('the environment of a report', () => {
  it('names the app and the packages whose package.json starts with a byte order mark', async () => {
    const root = tempDir('marmeon-report-environment-');

    mkdirSync(join(root, 'node_modules/acme-pkg'), { recursive: true });
    writeFileSync(join(root, 'package.json'), withBom({ name: 'shop' }));
    writeFileSync(join(root, 'node_modules/acme-pkg/package.json'), withBom({ name: 'acme-pkg', version: '2.3.4' }));
    const created = await createApplication({ root, discover: false, providers: [] }, { env: { NODE_ENV: 'development' } });
    const app = Object.create(created, { packages: { value: ['acme-pkg'] } }) as typeof created;
    const report = await buildReport({
      error: new Error('x'),
      status: 500,
      request: new Request('http://localhost/'),
      requestId: undefined,
      app,
      redactor: new Redactor(),
      solutions: undefined,
    });

    expect(report.environment).toMatchObject({ app: 'shop', packages: [{ name: 'acme-pkg', version: '2.3.4' }] });
  });
});
