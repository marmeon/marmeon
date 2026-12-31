import { Logger } from '@marmeon/core';
import type { JobPayload } from '@marmeon/queue';
import { serviceSchema } from './service-schema.ts';

/** A job the package brings on its provider (`static [providerJobs]`): the app lists it nowhere, and a worker still runs it. */
export class CheckStatusBoardJob {
  static readonly job = 'status-board.check';
  static readonly schema = serviceSchema;
  static readonly inject = [Logger];

  readonly #logger: Logger;

  constructor(logger: Logger) {
    this.#logger = logger;
  }

  handle(payload: JobPayload<typeof CheckStatusBoardJob>): void {
    this.#logger.info(`status board checked ${payload.service}`);
  }
}
