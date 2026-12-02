import { resolve } from 'node:path';
import { Application, type Container, type ServiceProvider } from '@marmeon/core';
import { ComparePages } from './ComparePages.ts';

/** Reads the comparison pages while the app boots (a missing, unlisted or wrong file stops the start); their routes are in `routes.ts`. */
export class CompareServiceProvider implements ServiceProvider {
  register(container: Container): void {
    container.singleton(ComparePages, (c) => new ComparePages(resolve(c.make(Application).root, 'content/compare')));
  }

  boot(app: Application): void {
    app.container.make(ComparePages).load();
  }
}
