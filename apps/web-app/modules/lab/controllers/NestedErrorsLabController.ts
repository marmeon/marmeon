import { defineRequest, type ContextOf } from '@marmeon/http';
import { rules as r } from '@marmeon/validation';
import { LabGate } from './ValidationLabController.ts';
import { LabController } from './ShowLabPageController.ts';

export const NestedErrorsLabRequest = defineRequest({
  // A list of objects: its errors come back at paths (`items.0.name`), which `useAction()` reads and clears by key.
  schema: r.object({ items: r.array(r.object({ name: r.string().trim().required().max(60) })).required() }),
  authorize: (_ctx, resolve) => resolve(LabGate).open(),
});

/** Takes a list of named rows — valid means nothing more here, nothing is saved. */
export class StoreNestedErrorsLabController extends LabController {
  static request = NestedErrorsLabRequest;

  handle(ctx: ContextOf<typeof NestedErrorsLabRequest>) {
    this.enabled();
    return this.json({ count: ctx.body.items.length });
  }
}
