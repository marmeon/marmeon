import { Controller } from '@marmeon/http';
import type { Service } from './StatusBoard.tsx';

/** The area's first page: the services and their state. */
export class ShowStatusController extends Controller {
  handle() {
    const services: readonly Service[] = [
      { name: 'Web', state: 'up' },
      { name: 'Mail', state: 'degraded' },
    ];

    const attention = services.filter((service) => service.state !== 'up').map((service) => service.name);
    const page = this.view('status::Index', { services });

    return attention.length > 0 ? page.flash('status.attention', { services: attention }) : page;
  }
}
