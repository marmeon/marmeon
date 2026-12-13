import type { PageProps } from '@marmeon/http';
import { Head, usePage } from '@marmeon/react';
import type { ShowFormsOnOnePageLabController } from '../controllers/FormsOnOnePageLabController.ts';

/** One plain form of the page: it names itself in `_form`, and shows the page's errors only when they were sent back to it. */
function NamedForm({ name, action, message }: { name: string; action: string; message?: boolean }) {
  const { props } = usePage();
  // The server shares a valid name or null: a form shows the errors when they came back to it, or to no named form.
  const sentBack = props._form === null || props._form === name;
  const errors = sentBack ? (props.errors ?? {}) : {};
  const error = (field: string) =>
    errors[field] && (
      <small role="alert" data-error={field}>
        {' '}
        {errors[field]}
      </small>
    );
  return (
    <form method="post" action={action} noValidate data-form={name}>
      <input type="hidden" name="_form" value={name} />
      <h2>{name}</h2>
      <p>
        <label htmlFor={`${name}-email`}>E-mail</label>
        <br />
        <input id={`${name}-email`} name="email" type="email" />
        {error('email')}
      </p>
      {message && (
        <p>
          <label htmlFor={`${name}-message`}>Message</label>
          <br />
          <input id={`${name}-message`} name="message" />
          {error('message')}
        </p>
      )}
      <button type="submit">Send</button>
    </form>
  );
}

/** Two forms with the same field: a rejected submit shows its errors only in the form it came from, with or without JavaScript. */
export default function FormsOnOnePage(_props: PageProps<ShowFormsOnOnePageLabController>) {
  return (
    <main>
      <Head title="Forms on one page" />
      <h1>Forms on one page</h1>
      <NamedForm name="contact" action="/lab/forms-on-one-page/contact" message />
      <NamedForm name="newsletter" action="/lab/forms-on-one-page/newsletter" />
    </main>
  );
}
