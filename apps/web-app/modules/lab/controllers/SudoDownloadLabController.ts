import { contentDisposition } from '@marmeon/storage';
import { writeCsv } from '@marmeon/table';
import { LabController } from './ShowLabPageController.ts';

/** A small CSV behind sudo mode: the route asks for the password only of an account the policy lets through. */
export class DownloadSudoLabController extends LabController {
  handle() {
    this.enabled();
    return new Response(
      writeCsv([
        ['name', 'email'],
        ['Ada Lovelace', 'ada@example.com'],
      ]),
      {
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': contentDisposition('attachment', 'lab-sudo.csv'),
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
        },
      },
    );
  }
}
