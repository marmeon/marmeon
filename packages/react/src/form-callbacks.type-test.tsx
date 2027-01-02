// Type guarantees of the callbacks of `<Form>` — checked by `tsc`, never run.
import type { SyntheticEvent } from 'react';
import { Form } from './form.tsx';

export function onError() {
  return (
    <>
      <Form route="cms.entries.destroy" onError={(errors: Record<string, string>) => void errors}>
        {() => null}
      </Form>
      <Form
        route="cms.entries.destroy"
        onError={(errors) => {
          const text: string | undefined = errors['title'];

          void text;
        }}
      >
        {() => null}
      </Form>
      <Form route="cms.entries.destroy" onError={() => {}}>
        {() => null}
      </Form>
      <Form route="cms.entries.destroy" onError={(errors: unknown) => void errors}>
        {() => null}
      </Form>
      {/* @ts-expect-error — it is given the field errors, not an event of the DOM */}
      <Form route="cms.entries.destroy" onError={(event: SyntheticEvent<HTMLFormElement>) => void event}>
        {() => null}
      </Form>
      {/* The other events of a DOM form stay. */}
      <Form route="cms.entries.destroy" onReset={(event: SyntheticEvent<HTMLFormElement>) => void event}>
        {() => null}
      </Form>
    </>
  );
}
