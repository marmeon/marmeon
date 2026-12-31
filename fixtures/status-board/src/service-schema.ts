import type { StandardSchemaV1 } from '@marmeon/core';

/** The payload of the status board's job and notification: which service. */
export interface ServicePayload {
  readonly service: string;
}

/** Checks the payload by hand, so the package needs no schema library. */
export const serviceSchema: StandardSchemaV1<ServicePayload> = {
  '~standard': {
    version: 1,
    vendor: 'status-board',
    validate: (value) =>
      typeof value === 'object' && value !== null && typeof (value as { service?: unknown }).service === 'string'
        ? { value: { service: (value as { service: string }).service } }
        : { issues: [{ message: 'Expected { service: string }' }] },
  },
};
