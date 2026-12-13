// Type guarantees of `<Form formName>` — checked by `tsc`, never run.
import { Form } from './form.tsx';

export function names() {
  return (
    <>
      <Form route="cms.entries.destroy" formName="newsletter">
        {() => null}
      </Form>
      <Form route="cms.entries.destroy">{() => null}</Form>
      {/* @ts-expect-error — a name is text */}
      <Form route="cms.entries.destroy" formName={42}>
        {() => null}
      </Form>
    </>
  );
}
