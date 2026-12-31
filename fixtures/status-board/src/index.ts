export { CheckStatusBoardJob } from './CheckStatusBoardJob.ts';
export { ServiceAttentionMail } from './ServiceAttentionMail.ts';
export { ServiceAttentionNotification, type StatusRecipient } from './ServiceAttentionNotification.ts';
export { ShowStatusController } from './ShowStatusController.ts';
export { StatusAccess } from './StatusAccess.ts';
export { StatusBoardConfig } from './StatusBoardConfig.ts';
export { StatusBoardServiceProvider } from './StatusBoardServiceProvider.ts';

declare module '@marmeon/http/page' {
  interface PackageFlashData {
    /** The services that are not up, flashed with the board: typed for the app too, and the app's own `FlashData` stays as it declares it. */
    'status.attention': { services: readonly string[] };
  }
}
