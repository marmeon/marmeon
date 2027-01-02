// @vitest-environment happy-dom
// @vitest-environment-options { "url": "https://app.test/users/1/edit" }
import { loadHistoryFallback } from '@marmeon/http/client/adapter';
import type { RouteManifest } from '@marmeon/http/page';
import {
  ACTION_REDIRECT_HEADER,
  ERROR_HEADER,
  PAGE_HEADER,
  type PageObject,
  PROTOCOL_VERSION,
  TURNED_AWAY_HEADER,
  VALIDATE_HEADER,
} from '@marmeon/http/protocol';
import { act, cloneElement, createElement, StrictMode, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarmeonApp, usePage, useRouter } from './app.tsx';
import { ConfirmDialog } from './confirm.tsx';
import { Form } from './form.tsx';
import { Link } from './link.tsx';
import { useRememberStore } from './remember.ts';
import { resolveModulePages, type Layout, type LayoutProps, type PageComponent } from './pages.ts';
import { useBlocker, useGuard } from './state.ts';
import { until } from './test-helpers/settle.ts';
import { useAction, usePendingSubmissions } from './use-action.ts';
import { useForm } from './use-form.ts';

const HISTORY = [await loadHistoryFallback()];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** What a submit does the same way for `useForm` and `<Form>`: callbacks, guards, failures, what counts as saved. */

const log: string[] = [];
/** What `onError` was given. */
const rejected: unknown[] = [];

const callbacks = {
  onSuccess: () => log.push('success'),
  onConflict: () => log.push('conflict'),
  onError: (errors: Record<string, string>) => {
    log.push('error');
    rejected.push(errors);
  },
  onFinish: () => log.push('finish'),
};

/** Beside the form: another component's guard, what is under way, and a way to leave. */
function Aside() {
  const [blocking, setBlocking] = useState(false);
  const pending = usePendingSubmissions('profile.update');

  useBlocker({ when: blocking, message: 'Other unsaved changes.' });

  return (
    <>
      <button type="button" data-testid="block" onClick={() => setBlocking(true)} />
      <p data-testid="pending">{pending.map((call) => JSON.stringify(call.input)).join(',') || 'none'}</p>
      <Link href="/people" data-testid="leave">
        People
      </Link>
    </>
  );
}

function Hook({ name }: { name: string }) {
  const form = useForm('profile.update', { name }, { guard: 'Own unsaved changes.' });

  return (
    <>
      <form
        data-testid="form"
        data-dirty={form.isDirty() || undefined}
        onSubmit={(event) => {
          event.preventDefault();
          void form.submit(callbacks);
        }}
      >
        <input data-testid="name" value={String(form.data.name)} onChange={(event) => form.set('name', event.target.value)} />
        <p data-testid="errors">{form.errors.name ?? 'none'}</p>
        <p data-testid="processing">{String(form.processing)}</p>
        <p data-testid="recent">{String(form.recentlySuccessful)}</p>
        <p data-testid="successful">{String(form.wasSuccessful)}</p>
        <button type="submit" data-testid="save" />
        <button type="button" data-testid="ask" onClick={() => void form.submit({ ...callbacks, confirm: 'Sure?' })} />
        <button type="button" data-testid="beside" onClick={() => void form.submit({ ...callbacks, async: true })} />
      </form>
      <Aside />
    </>
  );
}

/** Its submit passes another guard of the page too. */
function Ignores({ name }: { name: string }) {
  const [blocking, setBlocking] = useState(false);
  const other = useGuard(blocking, 'Other unsaved changes.');
  const form = useForm('profile.update', { name });

  return (
    <>
      <button type="button" data-testid="block" onClick={() => setBlocking(true)} />
      <button type="button" data-testid="save" onClick={() => void form.submit({ ...callbacks, ignoreGuards: [other] })} />
    </>
  );
}

function Tags({ name }: { name: string }) {
  return (
    <>
      <Form route="profile.update" guard="Own unsaved changes." data-testid="form" {...callbacks}>
        {(form) => (
          <>
            <input name="name" defaultValue={name} data-testid="name" />
            <p data-testid="errors">{form.errors.name ?? 'none'}</p>
            <p data-testid="processing">{String(form.processing)}</p>
            <p data-testid="recent">{String(form.recentlySuccessful)}</p>
            <p data-testid="successful">{String(form.wasSuccessful)}</p>
            <button type="submit" data-testid="save" />
          </>
        )}
      </Form>
      <Aside />
    </>
  );
}

/** Hidden and conditional fields the page's props decide. */
function Versioned({ name, version, note, nickname }: { name: string; version: string; note?: string; nickname?: string }) {
  return (
    <Form route="profile.update" guard data-testid="form" {...callbacks}>
      {(form) => (
        <>
          <input type="hidden" name="version" value={version} data-testid="version" />
          <input name="name" defaultValue={name} data-testid="name" />
          {note !== undefined && <input name="note" defaultValue={note} data-testid="note" />}
          {nickname !== undefined && <input name="nickname" defaultValue={nickname} data-testid="nickname" />}
          <p data-testid="successful">{String(form.wasSuccessful)}</p>
          {/* No routes are generated here, so the type knows no field name. */}
          <p data-testid="dirty-fields">{['version', 'name'].filter((field) => form.isDirty(field as never)).join(',')}</p>
          <button type="submit" data-testid="save" />
        </>
      )}
    </Form>
  );
}

function Controlled({ name }: { name: string }) {
  const [text, setText] = useState(name);

  return (
    <>
      <Form route="profile.update" guard="Own unsaved changes." data-testid="form" {...callbacks}>
        <input name="name" value={text} onChange={(event) => setText(event.target.value)} data-testid="name" />
        <button type="submit" data-testid="save" />
      </Form>
      <Aside />
    </>
  );
}

function Disabled({ name }: { name: string }) {
  return (
    <Form route="profile.update" guard data-testid="form" {...callbacks}>
      {(form) => (
        <>
          <input name="name" defaultValue={name} disabled={form.processing} data-testid="name" />
          <button type="submit" data-testid="save" />
        </>
      )}
    </Form>
  );
}

function Emptied({ name }: { name: string }) {
  const secret = useRef<HTMLInputElement>(null);

  return (
    <Form
      route="profile.update"
      guard
      data-testid="form"
      {...callbacks}
      onSuccess={() => {
        log.push('success');
        secret.current!.value = '';
      }}
    >
      <input name="name" defaultValue={name} data-testid="name" />
      <input name="secret" ref={secret} data-testid="secret" />
      <button type="submit" data-testid="save" />
    </Form>
  );
}

function Remembered({ name }: { name: string }) {
  return (
    <>
      <Form route="profile.update" remember data-testid="form" {...callbacks}>
        <input name="name" defaultValue={name} data-testid="name" />
        <button type="submit" data-testid="save" />
      </Form>
      <Aside />
    </>
  );
}

/** Sends again from `onSuccess`, with the `submit` of the render the button was pressed in. */
function Resubmits({ name, lock, live }: { name: string; lock?: boolean; live?: boolean }) {
  const again = useRef<(() => void) | undefined>(undefined);

  return (
    <Form
      route="profile.update"
      guard
      data-testid="form"
      {...callbacks}
      {...(live ? { validate: { on: 'change' as const, debounceMs: 0 } } : {})}
      onSuccess={() => {
        const run = again.current;

        again.current = undefined;
        run?.();
      }}
    >
      {(form) => (
        <>
          <input name="name" defaultValue={name} disabled={lock === true && form.processing} data-testid="name" />
          <p data-testid="processing">{String(form.processing)}</p>
          <button
            type="button"
            data-testid="save"
            onClick={() => {
              again.current = form.submit;
              form.submit();
            }}
          />
        </>
      )}
    </Form>
  );
}

function Validated({ name }: { name: string }) {
  return (
    <Form route="profile.update" validate data-testid="form" {...callbacks}>
      <input name="name" defaultValue={name} data-testid="name" />
      <button type="submit" data-testid="save" />
    </Form>
  );
}

/** `onSuccess` renders at once, before the request is over. */
function Flushes({ name }: { name: string }) {
  const [saves, setSaves] = useState(0);

  return (
    <>
      <Form route="profile.update" guard data-testid="form" {...callbacks} onSuccess={() => flushSync(() => setSaves(saves + 1))}>
        {(form) => (
          <>
            <input name="name" defaultValue={name} disabled={form.processing} data-testid="name" />
            <p data-testid="saves">{saves}</p>
            <button type="submit" data-testid="save" />
          </>
        )}
      </Form>
    </>
  );
}

function RemembersAndFlushes({ name }: { name: string }) {
  const [saves, setSaves] = useState(0);

  return (
    <>
      <Form
        route="profile.update"
        remember
        data-testid="form"
        {...callbacks}
        onSuccess={() => flushSync(() => setSaves(saves + 1))}
      >
        <input name="name" defaultValue={name} data-testid="name" />
        <button type="submit" data-testid="save" />
      </Form>
      <Aside />
    </>
  );
}

function Picks() {
  return (
    <Form route="profile.update" guard data-testid="form" {...callbacks}>
      <select name="name" defaultValue="a" data-testid="name">
        <option value="a">A</option>
        <option value="b">B</option>
        <option value="c">C</option>
      </select>
      <button type="submit" data-testid="save" />
    </Form>
  );
}

/** A key pressed after `onFinish`, before React has committed the end of the request. */
function TypedAfterFinish({ name }: { name: string }) {
  return (
    <Form
      route="profile.update"
      guard
      data-testid="form"
      {...callbacks}
      onFinish={() => {
        log.push('finish');
        queueMicrotask(() => {
          log.push($('form').hasAttribute('data-pending') ? 'typed before the commit' : 'typed after the commit');
          input('name', 'Latest');
        });
      }}
    >
      <input name="name" defaultValue={name} data-testid="name" />
      <button type="submit" data-testid="save" />
    </Form>
  );
}

/** A field whose element carries its `name` as an attribute only, as a form-associated custom element may. */
function Picker({ name }: { name: string }) {
  return (
    <Form route="profile.update" guard data-testid="form" {...callbacks}>
      <input name="name" hidden defaultValue={name} data-testid="name" />
      {createElement('x-picker', { name: 'name', 'data-testid': 'picker' })}
      <button type="submit" data-testid="save" />
    </Form>
  );
}

function FinishSets({ name }: { name: string }) {
  const secret = useRef<HTMLInputElement>(null);

  return (
    <Form
      route="profile.update"
      guard
      data-testid="form"
      {...callbacks}
      onFinish={() => {
        log.push('finish');
        secret.current!.value = '';
      }}
    >
      <input name="name" defaultValue={name} data-testid="name" />
      <input name="secret" ref={secret} data-testid="secret" />
      <button type="submit" data-testid="save" />
    </Form>
  );
}

function ValidatedEmptied({ name }: { name: string }) {
  const field = useRef<HTMLInputElement>(null);

  return (
    <Form
      route="profile.update"
      validate
      data-testid="form"
      {...callbacks}
      onSuccess={() => {
        log.push('success');
        field.current!.value = '';
      }}
    >
      <input name="name" ref={field} defaultValue={name} data-testid="name" />
      <button type="submit" data-testid="save" />
    </Form>
  );
}

function ValidatedCreate({ name }: { name: string }) {
  return (
    <Form route="profile.update" validate resetOnSuccess data-testid="form" {...callbacks}>
      <input name="name" defaultValue={name} data-testid="name" />
      <button type="submit" data-testid="save" />
    </Form>
  );
}

/** A file in the data: sent over XHR, with progress. */
function Uploads() {
  const form = useForm('profile.update', { name: 'Ada', file: new File(['x'], 'a.txt') });
  const { progress } = form;

  return (
    <>
      <p data-testid="progress">{progress ? `${progress.loaded}/${progress.total}` : 'null'}</p>
      <button type="button" data-testid="save" onClick={() => void form.submit(callbacks)} />
    </>
  );
}

const thrown = new Error('onSuccess failed');
/** What `submit()` of `Throws` ended with. */
let submitted: Promise<void> | undefined;

function Throws() {
  const form = useForm('profile.update', { name: 'Ada' });

  return (
    <>
      <p data-testid="processing">{String(form.processing)}</p>
      <button
        type="button"
        data-testid="save"
        onClick={() => {
          submitted = form.submit({
            ...callbacks,
            onSuccess: () => {
              throw thrown;
            },
          });
          submitted.catch(() => {});
        }}
      />
    </>
  );
}

function TagsThrows() {
  return (
    <Form
      route="profile.update"
      data-testid="form"
      {...callbacks}
      onSuccess={() => {
        throw thrown;
      }}
    >
      {(form) => (
        <>
          <p data-testid="processing">{String(form.processing)}</p>
          <button type="submit" data-testid="save" />
        </>
      )}
    </Form>
  );
}

function HookValidated({ name }: { name: string }) {
  const form = useForm('profile.update', { name, address: { city: '' } }, { validate: true });

  return (
    <>
      <input
        data-testid="name"
        value={String(form.data.name)}
        onChange={(event) => form.set('name', event.target.value)}
        onBlur={() => form.validate('name')}
      />
      <input
        data-testid="city"
        value={(form.data.address as { city: string }).city}
        onChange={(event) => form.set('address', { city: event.target.value })}
        onBlur={() => form.validate('address')}
      />
      <button type="button" data-testid="save" onClick={() => void form.submit(callbacks)} />
    </>
  );
}

/** `onSuccess` resets the field. */
function HookValidatedReset({ name }: { name: string }) {
  const form = useForm('profile.update', { name }, { validate: true });

  return (
    <>
      <input
        data-testid="name"
        value={String(form.data.name)}
        onChange={(event) => form.set('name', event.target.value)}
        onBlur={() => form.validate('name')}
      />
      <button
        type="button"
        data-testid="save"
        onClick={() =>
          void form.submit({
            ...callbacks,
            onSuccess: () => {
              log.push('success');
              form.reset('name');
            },
          })
        }
      />
    </>
  );
}

/** Sends again from `onSuccess`, as `Resubmits` does. */
function HookResubmitsLive({ name }: { name: string }) {
  const form = useForm('profile.update', { name }, { validate: { on: 'change', debounceMs: 0 } });
  const again = useRef<(() => void) | undefined>(undefined);
  const send = () =>
    void form.submit({
      ...callbacks,
      onSuccess: () => {
        const run = again.current;

        again.current = undefined;
        run?.();
      },
    });

  return (
    <>
      <input
        data-testid="name"
        value={String(form.data.name)}
        onChange={(event) => form.set('name', event.target.value)}
        onBlur={() => form.validate('name')}
      />
      <button
        type="button"
        data-testid="save"
        onClick={() => {
          again.current = send;
          send();
        }}
      />
    </>
  );
}

/** `<Form>` asks before each send; `submit` is the one of the first render, which sends beside a running request. */
function AsksForm() {
  const again = useRef<(() => void) | undefined>(undefined);

  return (
    <Form route="profile.update" confirm="Sure?" data-testid="form" {...callbacks}>
      {(form) => (
        <>
          <p data-testid="successful">{String(form.wasSuccessful)}</p>
          <button type="button" data-testid="save" onClick={() => (again.current ??= form.submit)()} />
        </>
      )}
    </Form>
  );
}

/** A file field, and the `submit` of the first render, which sends beside a running upload. */
function FormUploads() {
  const again = useRef<(() => void) | undefined>(undefined);

  return (
    <Form route="profile.update" data-testid="form" {...callbacks}>
      {(form) => (
        <>
          <input type="file" name="file" />
          <p data-testid="progress">{form.progress ? `${form.progress.loaded}/${form.progress.total}` : 'null'}</p>
          <button type="button" data-testid="save" onClick={() => (again.current ??= form.submit)()} />
        </>
      )}
    </Form>
  );
}

function HookChecks({ name, on }: { name: string; on?: 'change' }) {
  const form = useForm('profile.update', { name }, { validate: { on: on ?? 'blur', debounceMs: 0 } });

  return (
    <>
      <input
        data-testid="name"
        value={String(form.data.name)}
        onChange={(event) => form.set('name', event.target.value)}
        onBlur={() => form.validate('name')}
      />
      <p data-testid="errors">{form.errors.name ?? 'none'}</p>
      <button type="button" data-testid="save" onClick={() => void form.submit(callbacks)} />
    </>
  );
}

/** The record it saves to is the page's. */
function HookItem({ id, name }: { id: number; name: string }) {
  const form = useForm('item.update', { name }, { params: { id }, validate: { on: 'change', debounceMs: 0 } });

  return (
    <>
      <input data-testid="name" value={String(form.data.name)} onChange={(event) => form.set('name', event.target.value)} />
      <button type="button" data-testid="save" onClick={() => void form.submit(callbacks)} />
    </>
  );
}

/** A field the data loses. */
function HookDrops({ name }: { name: string }) {
  const form = useForm('profile.update', { name, note: 'x' }, { validate: true });

  return (
    <>
      <input data-testid="note" readOnly value={String(form.data.note ?? '')} onBlur={() => form.validate('note')} />
      <button type="button" data-testid="drop" onClick={() => form.setData({ name: form.data.name } as never)} />
      <button type="button" data-testid="save" onClick={() => void form.submit(callbacks)} />
    </>
  );
}

const ResubmitsLocked = ({ name }: { name: string }) => <Resubmits name={name} lock />;
const ResubmitsLive = ({ name }: { name: string }) => <Resubmits name={name} live />;

function Boxes() {
  return (
    <Form route="profile.update" guard data-testid="form" {...callbacks}>
      <input type="checkbox" name="news" defaultChecked data-testid="news" />
      <button type="submit" data-testid="save" />
    </Form>
  );
}

/** Rows keyed by id and named by position: a row keeps its element and gets a new name when one before it goes. */
function Rows({ links }: { links: { id: string; url: string }[] }) {
  return (
    <Form route="profile.update" guard data-testid="form" {...callbacks}>
      {links.map((link, index) => (
        <input key={link.id} name={`links[${index}][url]`} defaultValue={link.url} data-testid={`link-${link.id}`} />
      ))}
      <button type="submit" data-testid="save" />
    </Form>
  );
}

/** A controlled input the answer's page mounts anew. */
function Remounts({ revision }: { revision: number }) {
  const [text, setText] = useState('Ada');

  return (
    <Form route="profile.update" guard data-testid="form" {...callbacks}>
      <input key={revision} name="name" value={text} onChange={(event) => setText(event.target.value)} data-testid="name" />
      <button type="submit" data-testid="save" />
    </Form>
  );
}

function Freezes({ frozen }: { frozen: boolean }) {
  return (
    <Form route="profile.update" guard data-testid="form" {...callbacks}>
      <input name="note" defaultValue="Ada" disabled={frozen} data-testid="note" />
      <button type="submit" data-testid="save" />
    </Form>
  );
}

/** A radio group with an option nobody may pick; `onSuccess` sends again. */
function Plans({ plan }: { plan: string }) {
  const again = useRef<(() => void) | undefined>(undefined);

  return (
    <Form
      route="profile.update"
      guard
      data-testid="form"
      {...callbacks}
      onSuccess={() => {
        const run = again.current;

        again.current = undefined;
        run?.();
      }}
    >
      {(form) => (
        <>
          {['free', 'team', 'closed'].map((option) => (
            <input
              key={option}
              type="radio"
              name="plan"
              value={option}
              checked={option === plan}
              onChange={() => {}}
              disabled={option === 'closed'}
              data-testid={`plan-${option}`}
            />
          ))}
          <button
            type="button"
            data-testid="save"
            onClick={() => {
              again.current = form.submit;
              form.submit();
            }}
          />
        </>
      )}
    </Form>
  );
}

/** The same rows, outside the `<form>` element but of it (`form="…"`): React still hands their events to the form. */
function PortalRows({ links }: { links: { id: string; url: string }[] }) {
  const [outside, setOutside] = useState<HTMLElement | null>(null);

  return (
    <>
      <div ref={setOutside} />
      <Form route="profile.update" id="rows" guard data-testid="form" {...callbacks}>
        {outside &&
          createPortal(
            links.map((link, index) => (
              <input
                key={link.id}
                form="rows"
                name={`links[${index}][url]`}
                defaultValue={link.url}
                data-testid={`link-${link.id}`}
              />
            )),
            outside,
          )}
        <button type="submit" data-testid="save" />
      </Form>
    </>
  );
}

/** A custom element that carries its name as a property only. */
customElements.define(
  'x-named',
  class extends HTMLElement {
    name = '';
  },
);

interface PolledRow {
  readonly id: string;
  readonly on?: boolean;
  readonly text?: string;
}

/** Rows a poll changes, named by position and keyed by their id (`by="revision"`: by id and the page's `version`). */
function PolledRows({
  rows,
  kind,
  by,
  version,
  stamp,
}: {
  rows: PolledRow[];
  kind: string;
  by?: 'revision';
  version?: string;
  stamp?: number;
}) {
  const router = useRouter();
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [outside, setOutside] = useState<HTMLElement | null>(null);
  const fields = rows.map((row, index) => {
    const key = by === 'revision' ? `${row.id}-${version}` : row.id;
    const id = `row-${row.id}`;
    const text = `rows[${index}][text]`;

    if (kind === 'ids')
      return <input key={key} type="checkbox" name="ids[]" value={row.id} defaultChecked={row.on} data-testid={id} />;
    if (kind === 'tags') return <input key={key} name="tags[]" defaultValue={row.text} data-testid={id} />;
    // Boxes without a value: only their turn tells them apart.
    if (kind === 'bare') return <input key={key} type="checkbox" name="done[]" defaultChecked={row.on} data-testid={id} />;
    if (kind === 'options')
      return <input key={key} type="radio" name="choice" value={row.id} defaultChecked={row.on} data-testid={id} />;
    if (kind === 'text') return <input key={key} name={text} defaultValue={row.text} data-testid={id} />;
    if (kind === 'controlled')
      return (
        <input
          key={key}
          name={text}
          value={texts[row.id] ?? row.text}
          onChange={(event) => setTexts({ ...texts, [row.id]: event.target.value })}
          data-testid={id}
        />
      );
    if (kind === 'select')
      return (
        <select key={key} name={text} defaultValue={row.text} data-testid={id}>
          <option value="x">x</option>
          <option value="y">y</option>
        </select>
      );
    if (kind === 'controlled-select')
      return (
        <select
          key={key}
          name={text}
          value={texts[row.id] ?? row.text}
          onChange={(event) => setTexts({ ...texts, [row.id]: event.target.value })}
          data-testid={id}
        >
          <option value="x">x</option>
          <option value="y">y</option>
        </select>
      );
    if (kind === 'radio')
      return (
        <p key={key}>
          {['x', 'y'].map((option) => (
            <input
              key={option}
              type="radio"
              name={text}
              value={option}
              defaultChecked={row.text === option}
              data-testid={`${id}-${option}`}
            />
          ))}
        </p>
      );
    if (kind === 'custom')
      return (
        <p key={key}>
          <input name={text} hidden defaultValue={row.text} data-testid={id} />
          {createElement('x-named', { name: text, 'data-testid': `custom-${row.id}` })}
        </p>
      );

    return (
      <input key={key} form="polled" type="checkbox" name={`rows[${index}][done]`} defaultChecked={row.on} data-testid={id} />
    );
  });

  return (
    <>
      <div ref={setOutside} />
      <Form route="profile.update" id="polled" guard remember data-testid="form" {...callbacks}>
        {(form) => (
          <>
            <input name="note" defaultValue="n" data-testid="note" />
            {/* One select for all rows: a row is one of its options. */}
            {kind === 'multiple' ? (
              <select
                multiple
                name="picks[]"
                defaultValue={rows.filter((row) => row.on).map((row) => row.id)}
                data-testid="picks"
              >
                {rows.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.id}
                  </option>
                ))}
              </select>
            ) : kind === 'portal' ? (
              outside && createPortal(fields, outside)
            ) : (
              fields
            )}
            <p data-testid="stamp">{stamp}</p>
            {/* No routes are generated here, so the type knows no field name. */}
            <p data-testid="dirty-fields">
              {['rows[0][done]', 'rows[1][done]'].filter((field) => form.isDirty(field as never)).join(',')}
            </p>
            <button type="button" data-testid="poll" onClick={() => void router.reload({ async: true })} />
            <button type="button" data-testid="reset" onClick={() => form.reset()} />
            <button type="submit" data-testid="save" />
          </>
        )}
      </Form>
      <Aside />
    </>
  );
}

/** A password field with a toggle that shows it as text. */
function Word({ name, id }: { name: string; id: string }) {
  const [shown, setShown] = useState(false);

  return (
    <>
      <input type={shown ? 'text' : 'password'} name={name} data-testid={`word-${id}`} />
      <button type="button" data-testid={`show-${id}`} onClick={() => setShown(!shown)} />
    </>
  );
}

/** Where the entry of `KeptRows` is looked up. */
let entries: ReturnType<typeof useRememberStore>['store'];

function EntryProbe() {
  entries = useRememberStore('').store;

  return null;
}

/** Its `note` is disabled while a request runs, or by a state beside the form; `open` is not. */
function Locked({ ask }: { ask?: true }) {
  const [busy, setBusy] = useState(false);

  return (
    <>
      <button type="button" data-testid="busy" onClick={() => setBusy(!busy)} />
      <Form route="profile.update" remember {...(ask ? { confirm: 'Sure?' } : {})} data-testid="form" {...callbacks}>
        {(form) => (
          <>
            <input name="note" defaultValue="n" disabled={busy || form.processing} data-testid="note" />
            <input name="open" defaultValue="" data-testid="open" />
            <EntryProbe />
            <button type="submit" data-testid="save" />
          </>
        )}
      </Form>
      <Aside />
    </>
  );
}

/** The app disables a whole group of fields by a state beside the form; one field is always disabled. */
function Grouped({ version, stamp }: { version: string; stamp?: number }) {
  const [busy, setBusy] = useState(false);
  const router = useRouter();

  return (
    <>
      <button type="button" data-testid="busy" onClick={() => setBusy(!busy)} />
      <Form route="profile.update" remember data-testid="form" {...callbacks}>
        {(form) => (
          <>
            <fieldset disabled={busy}>
              <input name="note" defaultValue="n" data-testid="note" />
              <input type="checkbox" name="news" defaultChecked data-testid="news" />
            </fieldset>
            <input name="fixed" defaultValue="x" disabled />
            <input name="open" defaultValue="" data-testid="open" />
            <input type="hidden" name="version" value={version} />
            <EntryProbe />
            <p data-testid="stamp">{stamp}</p>
            <button type="button" data-testid="poll" onClick={() => void router.reload({ async: true })} />
            <button type="button" data-testid="clear" onClick={() => form.clearErrors()} />
          </>
        )}
      </Form>
      <Aside />
    </>
  );
}

/** A password field that takes another position by a state of its own: the form does not render with it. */
function Shifts() {
  const [position, setPosition] = useState(0);

  return (
    <>
      <input type="password" name={`rows[${position}][pin]`} data-testid="pin" />
      <button type="button" data-testid="shift" onClick={() => setPosition(1)} />
    </>
  );
}

/** Rows with a field whose name says nothing about the password it takes. */
function Pins({ rows, stamp, flat }: { rows: string[]; stamp?: number; flat?: true }) {
  const router = useRouter();

  return (
    <>
      <Form route="profile.update" remember data-testid="form" {...callbacks}>
        <input name="note" defaultValue="n" data-testid="note" />
        {rows.length === 0 && <Shifts />}
        {rows.map((id, index) => (
          <Word key={id} id={id} name={flat ? `pin_${index}` : `rows[${index}][pin]`} />
        ))}
        <EntryProbe />
        <p data-testid="stamp">{stamp}</p>
        <button type="button" data-testid="poll" onClick={() => void router.reload({ async: true })} />
      </Form>
      <Aside />
    </>
  );
}

/** Shows its children by a state of its own: the form does not render with it. */
function Later({ children }: { children: ReactNode }) {
  const [there, setThere] = useState(false);

  return (
    <>
      <button type="button" data-testid="add" onClick={() => setThere(true)} />
      {there && children}
    </>
  );
}

/** Fields that only their element tells about: a password a child opens, a card detail (`include` lets it in). */
function Opens({ card, include }: { card?: true; include?: true }) {
  return (
    <>
      <Form route="profile.update" remember={include ? { include: ['ref' as never] } : true} data-testid="form" {...callbacks}>
        <input name="note" defaultValue="n" data-testid="note" />
        <Later>{card ? <input name="ref" autoComplete="cc-number" data-testid="ref" /> : <Word id="late" name="pin" />}</Later>
        <EntryProbe />
      </Form>
      <Aside />
    </>
  );
}

/** A list whose name the rules leave out, beside one they keep. */
function Tokens() {
  return (
    <Form route="profile.update" remember data-testid="form" {...callbacks}>
      <input type="hidden" name="api_tokens[0][id]" defaultValue="17" />
      <input name="api_tokens[0][label]" defaultValue="" />
      <input type="hidden" name="rows[0][id]" defaultValue="a" />
      <input name="rows[0][name]" defaultValue="" data-testid="note" />
      <EntryProbe />
    </Form>
  );
}

/** The second step's field takes the element of the first one's password. */
function Stepped({ step, stamp }: { step: number; stamp?: number }) {
  const router = useRouter();

  return (
    <>
      <Form route="profile.update" remember data-testid="form" {...callbacks}>
        <input name="note" defaultValue="n" data-testid="note" />
        {step === 1 ? <input type="password" name="password" /> : <input name="email" data-testid="email" />}
        <EntryProbe />
        <p data-testid="stamp">{stamp}</p>
        <button type="button" data-testid="poll" onClick={() => void router.reload({ async: true })} />
      </Form>
      <Aside />
    </>
  );
}

/** A row that refers to a product, whose id a picker writes. */
function Picked() {
  return (
    <>
      <Form route="profile.update" remember data-testid="form" {...callbacks}>
        <input type="hidden" name="lines[0][product][id]" data-testid="product" />
        <input name="lines[0][product][qty]" data-testid="note" />
        <EntryProbe />
      </Form>
      <Aside />
    </>
  );
}

/**
 * Remembered rows, named by position and keyed by their id, which each sends in a hidden field (`ids`: in a visible one, in
 * none, in one outside the form element, or in one that only a saved row, with an id, has). The box of `locked` is always
 * disabled, and so is the button of whichever row is the first.
 */
function KeptRows({
  rows,
  ids = 'hidden',
  as,
  version,
  stamp,
}: {
  rows: string[];
  ids?: 'hidden' | 'visible' | 'none' | 'outside' | 'saved';
  as?: 'function';
  version?: string;
  stamp?: number;
}) {
  const router = useRouter();
  const update = useAction('item.update');
  const idField = (id: string, index: number) => (
    <input
      type={ids === 'visible' ? 'text' : 'hidden'}
      form={ids === 'outside' ? 'kept' : undefined}
      name={`rows[${index}][id]`}
      defaultValue={id}
      data-testid={`id-${id}`}
    />
  );
  const fields = (
    <>
      <input name="note" defaultValue="n" data-testid="note" />
      {version !== undefined && <input type="hidden" name="version" value={version} data-testid="version" />}
      {rows.map((id, index) => (
        <p key={id}>
          {(ids === 'hidden' || ids === 'visible' || (ids === 'saved' && id !== '')) && idField(id, index)}
          <input type="checkbox" name={`rows[${index}][done]`} disabled={id === 'locked'} data-testid={`row-${id}`} />
          <input name={`rows[${index}][links][0][url]`} defaultValue="" data-testid={`url-${id}`} />
          <Word id={id} name={`rows[${index}][word]`} />
          <button type="button" disabled={index === 0} />
        </p>
      ))}
      <EntryProbe />
      <p data-testid="stamp">{stamp}</p>
      <button type="button" data-testid="poll" onClick={() => void router.reload({ async: true })} />
      <button
        type="button"
        data-testid="act"
        onClick={() => void update.submit({ params: { id: 1 }, reload: router.reloading() } as never)}
      />
      <button type="submit" data-testid="save" />
    </>
  );

  return (
    <>
      {ids === 'outside' && rows.map((id, index) => <span key={id}>{idField(id, index)}</span>)}
      <Form route="profile.update" id="kept" remember data-testid="form" {...callbacks}>
        {as === 'function'
          ? (form) => (
              <>
                {fields}
                <p data-testid="errors">{Object.keys(form.errors).join()}</p>
              </>
            )
          : fields}
      </Form>
      <Aside />
    </>
  );
}

function Create({ name }: { name: string }) {
  return (
    <Form route="profile.update" guard resetOnSuccess data-testid="form" {...callbacks}>
      {(form) => (
        <>
          <input name="name" defaultValue={name} data-testid="name" />
          <p data-testid="successful">{String(form.wasSuccessful)}</p>
          <button type="submit" data-testid="save" />
        </>
      )}
    </Form>
  );
}

function Resettable({ name }: { name: string }) {
  return (
    <Form route="profile.update" guard data-testid="form" {...callbacks}>
      {(form) => (
        <>
          <input name="name" defaultValue={name} data-testid="name" />
          <p data-testid="successful">{String(form.wasSuccessful)}</p>
          <button type="button" data-testid="reset" onClick={() => form.reset()} />
          <button type="submit" data-testid="save" />
        </>
      )}
    </Form>
  );
}

/** Shows a prop its submit patches at once. */
function Optimist({ name }: { name: string }) {
  const router = useRouter();
  const page = usePage<{ name: string }>();
  const form = useForm('profile.update', { name });

  return (
    <>
      <p data-testid="shown">{page.props.name}</p>
      <button
        type="button"
        data-testid="save"
        onClick={() => void form.submit({ ...callbacks, optimistic: router.optimistic(() => ({ name: 'Saving…' })) })}
      />
    </>
  );
}

/** Posts to the page's own URL. */
function OwnUrl({ name }: { name: string }) {
  const form = useForm({ name }, { guard: 'Own unsaved changes.' });

  return (
    <form
      data-testid="form"
      data-dirty={form.isDirty() || undefined}
      onSubmit={(event) => {
        event.preventDefault();
        void form.post('/users/1/edit', callbacks);
      }}
    >
      <input data-testid="name" value={String(form.data.name)} onChange={(event) => form.set('name', event.target.value)} />
      <button type="submit" data-testid="save" />
    </form>
  );
}

/** A form in a layout, which stays mounted whatever page is shown inside it. */
const HookLayout = ({ children }: LayoutProps) => (
  <>
    <Hook name="Ada" />
    {children}
  </>
);
const TagsLayout = ({ children }: LayoutProps) => (
  <>
    <Tags name="Ada" />
    {children}
  </>
);

/** As a browser shows a list box without a marked option; happy-dom picks the first one. */
const showNothing = (select: HTMLSelectElement | null) => void (select && (select.selectedIndex = -1));

/** One field of a kind, controlled unless the kind says otherwise, beside an uncontrolled `note`. */
function Kinds({
  kind,
  start = 'b',
  strict,
  remember,
  resets,
  version,
}: {
  kind: string;
  start?: string;
  strict?: boolean;
  remember?: true;
  resets?: boolean;
  version?: string;
}) {
  const router = useRouter();
  const [text, setText] = useState(start);
  const [two, setTwo] = useState('y');
  const [on, setOn] = useState(start === 'on');
  const [picks, setPicks] = useState(['a', 'b']);
  const [reordered, setReordered] = useState(false);
  const [there, setThere] = useState(true);
  const [mount, setMount] = useState(0);
  const set = (event: { target: { value: string } }) => setText(event.target.value);
  const flush = (event: { target: unknown }) => flushSync(() => setText((event.target as HTMLInputElement).value));
  const options = ['a', 'b', 'c'].map((option) => (
    <option key={option} value={option}>
      {option}
    </option>
  ));
  const loading = (disabled: boolean) => (
    <select name="field" value={text} onChange={set} data-testid="field">
      {version === '2' ? (
        options
      ) : (
        <option value="" disabled={disabled}>
          Loading
        </option>
      )}
    </select>
  );
  /** `a` is replaced by `x` from version 2 on. */
  const replaced = version === '2' ? [<option key="x" value="x" />, ...options.slice(1)] : options;
  const optionsLater = (value: string[], before?: ReactNode) => (
    <select multiple name="picks[]" value={value} onChange={() => {}} data-testid="field">
      {version === '2' ? options : before}
    </select>
  );
  const fields: Record<string, ReactNode> = {
    replaced: (
      <select name="field" value={text} onChange={set} data-testid="field">
        {replaced}
      </select>
    ),
    'uncontrolled-replaced': (
      <select name="field" data-testid="field">
        {replaced}
      </select>
    ),
    'list-box': (
      <select name="field" size={4} ref={showNothing} data-testid="field">
        {options}
      </select>
    ),
    'late-multiple': optionsLater(picks),
    'loading-multiple': optionsLater(
      picks,
      <option value="" disabled>
        Loading
      </option>,
    ),
    optgroup: (
      <select name="field" value={text} onChange={set} data-testid="field">
        <optgroup label="none" disabled>
          <option value="">Choose</option>
        </optgroup>
        {options}
      </select>
    ),
    loading: loading(false),
    'disabled-loading': loading(true),
    placeholder: (
      <select name="field" value={text} onChange={set} data-testid="field">
        <option value="" disabled>
          Choose
        </option>
        {options}
      </select>
    ),
    'disabled-default': (
      <select name="field" defaultValue="" data-testid="field">
        <option value="" disabled>
          Choose
        </option>
        {options}
      </select>
    ),
    nameless: <select data-testid="field">{options}</select>,
    'controlled-multiple': (
      <select
        key={mount}
        multiple
        name="picks[]"
        value={picks}
        onChange={(event) => setPicks(Array.from(event.target.selectedOptions, (option) => option.value))}
        data-testid="field"
      >
        {reordered ? options.toReversed() : options}
      </select>
    ),
    // Its app handler renders at once, before the field's own `onChange`.
    capture: <input name="field" value={text} onChange={() => {}} data-testid="field" />,
    portal: createPortal(<input name="note" value={text} onChange={set} data-testid="field" />, document.body),
    text: <input key={mount} name="field" value={text} onChange={set} data-testid="field" />,
    'flush-input': <input name="field" value={text} onInput={flush} onChange={() => {}} data-testid="field" />,
    'flush-change': <input name="field" value={text} onChange={flush} data-testid="field" />,
    number: <input type="number" name="field" value={text} onChange={set} data-testid="field" />,
    textarea: <textarea name="field" value={text} onChange={set} data-testid="field" />,
    uncontrolled: <input name="field" defaultValue={start} data-testid="field" />,
    select: (
      <select name="field" value={text} onChange={set} data-testid="field">
        {options}
      </select>
    ),
    'uncontrolled-select': (
      <select name="field" data-testid="field">
        {options}
      </select>
    ),
    multiple: (
      <select multiple name="picks[]" data-testid="field">
        {options}
      </select>
    ),
    checkbox: <input key={mount} type="checkbox" name="field" checked={on} onChange={() => setOn(!on)} data-testid="field" />,
    radio: ['a', 'b'].map((option) => (
      <input
        key={option}
        type="radio"
        name="field"
        value={option}
        checked={text === option}
        onChange={set}
        data-testid={`field-${option}`}
      />
    )),
    tags: (
      <>
        <input name="tags[]" value={text} onChange={set} data-testid="field" />
        <input name="tags[]" value={two} onChange={(event) => setTwo(event.target.value)} data-testid="two" />
      </>
    ),
    'uncontrolled-tags': (
      <>
        <input name="tags[]" defaultValue="x" data-testid="field" />
        <input name="tags[]" defaultValue="y" data-testid="two" />
      </>
    ),
    'mixed-tags': (
      <>
        <input type="checkbox" name="tags[]" value="b1" data-testid="box" />
        <input name="tags[]" defaultValue="x" data-testid="field" />
        <input type="checkbox" name="tags[]" value="b2" defaultChecked />
        <input name="tags[]" defaultValue="y" data-testid="two" />
      </>
    ),
  };
  const form = (
    <Form
      route="profile.update"
      guard
      remember={remember}
      resetOnSuccess={resets}
      onInputCapture={(event) => {
        const field = event.target as HTMLInputElement;

        if (kind !== 'capture' || field.name !== 'field') return;
        log.push('capture');
        flushSync(() => setText(field.value));
      }}
      data-testid="form"
      {...callbacks}
    >
      {(form) => (
        <>
          <input name="note" defaultValue="n" data-testid="note" />
          {version !== undefined && <input type="hidden" name="version" value={version} data-testid="version" />}
          {/* Rendered with the form: React puts the state's value back at each of its renders. */}
          {there && (kind === 'rendered-select' ? cloneElement(fields.select as ReactElement) : fields[kind])}
          <button type="button" data-testid="toggle" onClick={() => setThere(!there)} />
          <button type="button" data-testid="remount" onClick={() => setMount(mount + 1)} />
          <button type="button" data-testid="reset" onClick={() => form.reset()} />
          {[start, 'c'].map((value, index) => (
            <button
              key={index}
              type="button"
              data-testid={index === 0 ? 'reset-to-start' : 'reset-to-other'}
              onClick={() => {
                form.reset();
                setText(value);
              }}
            />
          ))}
          <button
            type="button"
            data-testid="code"
            onClick={() => {
              setText(kind === 'radio' ? 'a' : 'c');
              setOn(true);
            }}
          />
          <button type="button" data-testid="reorder" onClick={() => setReordered(true)} />
          <button type="button" data-testid="poll" onClick={() => void router.reload({ async: true })} />
          <button type="submit" data-testid="save" />
        </>
      )}
    </Form>
  );

  return (
    <>
      {strict ? <StrictMode>{form}</StrictMode> : form}
      <Aside />
    </>
  );
}

/** A controlled select its own state shows: the form does not render with it. */
function LateSelect() {
  const [there, setThere] = useState(false);
  const [text, setText] = useState('b');

  return (
    <>
      <button type="button" data-testid="show" onClick={() => setThere(!there)} />
      <button type="button" data-testid="own" onClick={() => setText('a')} />
      {there && (
        <select name="field" value={text} onChange={(event) => setText(event.target.value)} data-testid="field">
          <option value="a">a</option>
          <option value="b">b</option>
        </select>
      )}
    </>
  );
}

function Late() {
  return (
    <Form route="profile.update" guard data-testid="form" onFocusCapture={() => log.push('focus')} {...callbacks}>
      {(form) => (
        <>
          <input name="note" defaultValue="n" data-testid="note" />
          <LateSelect />
          <button type="button" data-testid="reset" onClick={() => form.reset()} />
          <button type="submit" data-testid="save" />
        </>
      )}
    </Form>
  );
}

const People = () => <h1 data-testid="people">People</h1>;

const pages: Record<string, PageComponent> = {
  Hook,
  Ignores,
  Tags,
  Versioned,
  Create,
  Resettable,
  Controlled,
  Disabled,
  Emptied,
  Remembered,
  Resubmits,
  ResubmitsLocked,
  ResubmitsLive,
  Boxes,
  Rows,
  PortalRows,
  PolledRows,
  KeptRows,
  Grouped,
  Locked,
  Opens,
  Tokens,
  Pins,
  Picked,
  Stepped,
  Kinds,
  Late,
  Remounts,
  Freezes,
  Plans,
  Flushes,
  RemembersAndFlushes,
  Picks,
  TypedAfterFinish,
  Picker,
  FinishSets,
  ValidatedEmptied,
  ValidatedCreate,
  Validated,
  Optimist,
  OwnUrl,
  Uploads,
  Throws,
  TagsThrows,
  HookValidated,
  HookValidatedReset,
  HookResubmitsLive,
  AsksForm,
  FormUploads,
  HookChecks,
  HookItem,
  HookDrops,
  People,
};
const resolve = resolveModulePages(
  Object.fromEntries(
    Object.entries(pages).map(([name, view]) => [`/modules/app/views/${name}.tsx`, async () => ({ default: view })]),
  ),
);
const routes: RouteManifest = {
  'profile.update': { method: 'put', path: '/users/1' },
  'item.update': { method: 'put', path: '/items/:id' },
};
const page = (name: string, props: Record<string, unknown> = {}): PageObject => ({
  component: `app/${name}`,
  props,
  url: '/users/1/edit',
  version: null,
});
const json = (body: object) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', [PAGE_HEADER]: PROTOCOL_VERSION } });

/** The requests under way — the test answers each one by hand. */
const server: { body: unknown; answer: (response: Response) => void; fail: () => void }[] = [];
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  history.replaceState(null, '', '/users/1/edit');
  container = document.createElement('div');
  document.body.replaceChildren(container);
  log.length = 0;
  rejected.length = 0;
  server.length = 0;
  vi.spyOn(window, 'fetch').mockImplementation(
    (_input, init) =>
      new Promise<Response>((answer, reject) => {
        // As a browser does: a cancelled request ends.
        init?.signal?.addEventListener('abort', () => reject(new DOMException('The request was aborted.', 'AbortError')));
        server.push({
          body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
          answer,
          fail: () => reject(new TypeError('Failed to fetch')),
        });
      }),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
});

/** With `strict`, the whole app is in StrictMode: React then runs the effects of what mounts later twice too. */
async function mount(initial: PageObject, layout?: Layout, strict?: true) {
  const Component = await resolve(initial.component);

  const app = (
    <MarmeonApp
      features={HISTORY}
      initialPage={initial}
      initialComponent={Component}
      resolve={resolve}
      routes={routes}
      confirm={ConfirmDialog}
      {...(layout ? { layout: () => layout } : {})}
    />
  );

  root = createRoot(container);
  await act(async () => root.render(strict ? <StrictMode>{app}</StrictMode> : app));
}

const $ = (id: string) => container.querySelector(`[data-testid="${id}"]`)! as HTMLElement;
const value = (id: string) => ($(id) as HTMLInputElement).value;
const click = (id: string) => act(async () => $(id).click());
/** What a keystroke does: the value, then the `input` event. */
const input = (id: string, text: string) => {
  const element = $(id) as HTMLInputElement;

  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, text);
  element.dispatchEvent(new Event('input', { bubbles: true }));
};
const type = (id: string, text: string) => act(async () => input(id, text));
const dirty = () => $('form').hasAttribute('data-dirty');

/** The server's error page for a write it refused, with the header that marks it. */
const refused = (status: number) =>
  new Response(
    JSON.stringify({
      component: 'system/errors/Error',
      props: { status, title: `Refused ${status}`, message: 'Refused.', exception: null },
      url: '/users/1/edit',
      version: null,
    } satisfies PageObject),
    { status, headers: { 'content-type': 'application/json', [PAGE_HEADER]: PROTOCOL_VERSION, [ERROR_HEADER]: '1' } },
  );
const failureDialog = () => container.querySelector('dialog[data-marmeon-failure="server"]');
const closeFailure = () => act(async () => (failureDialog()!.querySelector('button[aria-label="Close"]') as HTMLElement).click());

/** Whether closing the tab would get the browser's question. */
const unloadAsks = () => {
  const unload = new Event('beforeunload', { cancelable: true });

  window.dispatchEvent(unload);

  return unload.defaultPrevented;
};

const dialog = () => document.querySelector('[data-marmeon-confirm]');
const stay = () => act(async () => (dialog()!.querySelector('button[type="button"]') as HTMLElement).click());

/** Submits and waits for the request to be on its way. */
const submit = async () => {
  const before = server.length;

  await click('save');
  await until(() => expect(server).toHaveLength(before + 1));
};
const answer = async (response: Response) => {
  await act(async () => server.at(-1)!.answer(response));
  await until(() => expect(log).toContain('finish'));
};

describe.each([
  ['useForm', 'Hook'],
  ['<Form>', 'Tags'],
])('a submit of %s', (_style, view) => {
  const saved = (name: string, props: Record<string, unknown> = {}) => json(page(view, { name, ...props }));
  const open = () => mount(page(view, { name: 'Ada' }));

  it('calls onError, then onFinish, for rejected input', async () => {
    await open();
    await type('name', 'Mine');
    await submit();
    await answer(saved('Ada', { errors: { name: ['Taken.'] } }));
    expect(log).toEqual(['error', 'finish']);
    expect(rejected).toEqual([{ name: 'Taken.' }]);
    expect($('errors').textContent).toBe('Taken.');
    expect(value('name')).toBe('Mine');
  });

  it('calls onConflict, then onFinish, for a conflict; the form stays dirty and closing the tab asks', async () => {
    await open();
    await type('name', 'Mine');
    await submit();
    await answer(saved('Ada', { _conflict: { message: 'Edited by Ada.' } }));
    expect(log).toEqual(['conflict', 'finish']);
    expect(value('name')).toBe('Mine');
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
    await click('leave');
    expect(dialog()?.textContent).toContain('Own unsaved changes.');
    await stay();
  });

  it('calls onSuccess, then onFinish, and is clean after a success', async () => {
    await open();
    await type('name', 'Mine');
    expect(dirty()).toBe(true);
    await submit();
    await answer(saved('Mine'));
    expect(log).toEqual(['success', 'finish']);
    expect(value('name')).toBe('Mine');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('is not stopped by its own guard while dirty', async () => {
    await open();
    await type('name', 'Mine');
    expect(unloadAsks()).toBe(true);
    await submit();
    expect(dialog()).toBeNull();
    expect(server[0]!.body).toEqual({ name: 'Mine' });
    await answer(saved('Mine'));
    expect(log).toEqual(['success', 'finish']);
  });

  it("asks for another component's guard; Stay sends nothing, calls only onFinish and keeps errors and input", async () => {
    await open();
    await type('name', 'Mine');
    await submit();
    await answer(saved('Ada', { errors: { name: ['Taken.'] } }));
    log.length = 0;
    await click('block');
    await click('save');
    await until(() => expect(dialog()?.textContent).toContain('Other unsaved changes.'));
    await stay();
    await until(() => expect(log).toEqual(['finish']));
    expect(server).toHaveLength(1);
    expect($('errors').textContent).toBe('Taken.');
    expect(value('name')).toBe('Mine');
    expect($('processing').textContent).toBe('false');
  });

  it('calls only onFinish for a request that fails; the form stays dirty and the guard still asks', async () => {
    await open();
    await type('name', 'Mine');
    await submit();
    expect($('processing').textContent).toBe('true');
    await act(async () => server[0]!.fail());
    await until(() => expect($('processing').textContent).toBe('false'));
    expect(log).toEqual(['finish']);
    expect(value('name')).toBe('Mine');
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
    await click('leave');
    expect(dialog()?.textContent).toContain('Own unsaved changes.');
    await stay();
  });

  it.each([403, 404, 419, 429])(
    'keeps the page and the input for a refusal with %i, shows it over the page, and saves on the next submit',
    async (status) => {
      await open();
      await type('name', 'Mine');
      await submit();
      await answer(refused(status));
      expect(log).toEqual(['finish']);
      expect(value('name')).toBe('Mine');
      expect(dirty()).toBe(true);
      expect(unloadAsks()).toBe(true);
      await until(() => expect(failureDialog()?.textContent).toContain(`Refused ${status}`));
      expect(failureDialog()!.getAttribute('aria-label')).toBe(`Error ${status}`);

      await closeFailure();
      expect(failureDialog()).toBeNull();
      log.length = 0;
      await submit();
      await answer(saved('Mine'));
      expect(log).toEqual(['success', 'finish']);
      expect(dirty()).toBe(false);
    },
  );

  it('still calls onError for a 422 page of the app that carries errors and no mark', async () => {
    await open();
    await type('name', 'Mine');
    await submit();
    const own = page(view, { name: 'Ada', errors: { name: ['Taken.'] } });

    await answer(new Response(JSON.stringify(own), { status: 422, headers: { [PAGE_HEADER]: PROTOCOL_VERSION } }));
    expect(log).toEqual(['error', 'finish']);
    expect($('errors').textContent).toBe('Taken.');
    expect(failureDialog()).toBeNull();
  });

  it('is listed by usePendingSubmissions under its route name while under way', async () => {
    await open();
    expect($('pending').textContent).toBe('none');
    await type('name', 'Mine');
    await submit();
    expect($('pending').textContent).toBe('{"name":"Mine"}');
    await answer(saved('Mine'));
    await until(() => expect($('pending').textContent).toBe('none'));
  });

  const recent = () => $('recent').textContent;
  /** Only the form's two-second timer never fires: a slow run cannot turn `recentlySuccessful` off by itself. */
  const holdRecently = () => {
    const schedule = globalThis.setTimeout;

    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void, delay?: number) =>
      delay === 2000 ? 0 : schedule(handler, delay)) as unknown as typeof setTimeout);
  };
  /** A first save, which the form then says. */
  const save = async () => {
    holdRecently();
    await open();
    await submit();
    await answer(saved('Ada'));
    expect(recent()).toBe('true');
    log.length = 0;
  };

  it.each([
    ['field errors', () => answer(saved('Ada', { errors: { name: ['Taken.'] } }))],
    ['a conflict', () => answer(saved('Ada', { _conflict: { message: 'Edited by Ada.' } }))],
    ['a refusal with 403', () => answer(refused(403))],
    [
      'a network failure',
      async () => {
        await act(async () => server.at(-1)!.fail());
        await until(() => expect(log).toContain('finish'));
      },
    ],
  ])('no longer says it was saved a moment ago after %s', async (_case, end) => {
    await save();
    await submit();
    await end();
    expect(recent()).toBe('false');
  });

  it('no longer says it was saved a moment ago after a declined question', async () => {
    await save();
    await click('block');
    await click('save');
    await until(() => expect(dialog()?.textContent).toContain('Other unsaved changes.'));
    await stay();
    await until(() => expect(log).toEqual(['finish']));
    expect(recent()).toBe('false');
  });

  it('still says so while the next submit runs', async () => {
    await save();
    await submit();
    expect(recent()).toBe('true');
    await answer(saved('Ada'));
    expect(recent()).toBe('true');
  });

  /** A middleware turns the write away to the view it came from: the form stays mounted. */
  const turnAway = async () => {
    const before = server.length;

    await act(async () =>
      server.at(-1)!.answer(
        new Response(null, {
          status: 204,
          headers: { [TURNED_AWAY_HEADER]: '1', [ACTION_REDIRECT_HEADER]: '/users/1/edit' },
        }),
      ),
    );
    await until(() => expect(server).toHaveLength(before + 1));
    await answer(saved('Ada'));
  };

  it('is not saved by a write a middleware turned away', async () => {
    await save();
    await type('name', 'Mine');
    await submit();
    await turnAway();

    expect(log).toEqual(['finish']);
    expect(value('name')).toBe('Mine');
    expect(dirty()).toBe(true);
    expect(recent()).toBe('false');
    expect($('successful').textContent).toBe('false');
    expect(unloadAsks()).toBe(true);
    await click('leave');
    expect(dialog()?.textContent).toContain('Own unsaved changes.');
    await stay();
  });

  it('is saved by the submit after a turned-away one', async () => {
    await open();
    await type('name', 'Mine');
    await submit();
    await turnAway();
    log.length = 0;
    await submit();
    await answer(saved('Mine'));

    expect(log).toEqual(['success', 'finish']);
    expect(dirty()).toBe(false);
  });
});

describe.each([
  ['useForm', HookLayout],
  ['<Form>', TagsLayout],
])('a refused submit of %s in a layout', (_style, layout) => {
  it('leaves the form, which stays mounted, dirty', async () => {
    await mount(page('People'), layout);
    await type('name', 'Mine');
    await submit();
    await answer(refused(403));
    expect(value('name')).toBe('Mine');
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
  });
});

describe('a refused submit', () => {
  it('rolls back the optimistic update passed to useForm', async () => {
    await mount(page('Optimist', { name: 'Ada' }));
    await submit();
    expect($('shown').textContent).toBe('Saving…');
    await answer(refused(403));
    expect(log).toEqual(['finish']);
    expect($('shown').textContent).toBe('Ada');
  });

  it('to the page’s own URL (a throttled login) keeps the input and changes no history entry', async () => {
    await mount(page('OwnUrl', { name: 'Ada' }));
    await type('name', 'Mine');
    await submit();
    const before = { length: history.length, state: history.state as unknown, url: location.href };
    const pushed = vi.spyOn(history, 'pushState');
    const replaced = vi.spyOn(history, 'replaceState');

    await answer(refused(429));
    await until(() => expect(failureDialog()?.textContent).toContain('Refused 429'));
    expect(log).toEqual(['finish']);
    expect(value('name')).toBe('Mine');
    expect(dirty()).toBe(true);
    expect(pushed).not.toHaveBeenCalled();
    expect(replaced).not.toHaveBeenCalled();
    expect({ length: history.length, state: history.state as unknown, url: location.href }).toEqual(before);
  });
});

describe('a submit of useForm with ignoreGuards', () => {
  it('asks none of the guards it names', async () => {
    await mount(page('Ignores', { name: 'Ada' }));
    await click('block');
    expect(unloadAsks()).toBe(true);
    await submit();
    expect(dialog()).toBeNull();
    await answer(json(page('Ignores', { name: 'Ada' })));
    expect(log).toEqual(['success', 'finish']);
    expect(server).toHaveLength(1);
  });
});

describe('<Form> while a submit is under way and after it', () => {
  it('sends nothing for a second submit while one runs', async () => {
    await mount(page('Tags', { name: 'Ada' }));
    await type('name', 'Mine');
    await submit();
    await type('name', 'Again');
    await click('save');
    expect(server).toHaveLength(1);
    expect(server[0]!.body).toEqual({ name: 'Mine' });
    await answer(json(page('Tags', { name: 'Mine' })));
    expect(log).toEqual(['success', 'finish']);
    expect(server).toHaveLength(1);
  });

  it('is clean when the page raises a hidden version, adds a field and removes one', async () => {
    await mount(page('Versioned', { name: 'Ada', version: '1', nickname: 'A' }));
    await type('name', 'Mine');
    await submit();
    expect(server[0]!.body).toEqual({ version: '1', name: 'Mine', nickname: 'A' });
    await answer(json(page('Versioned', { name: 'Mine', version: '2', note: 'New' })));
    await until(() => expect(value('version')).toBe('2'));
    expect(value('note')).toBe('New');
    expect($('nickname')).toBeNull();
    expect($('successful').textContent).toBe('true');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
    await act(async () => $('name').dispatchEvent(new Event('input', { bubbles: true })));
    expect(value('name')).toBe('Mine');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('with resetOnSuccess empties what was typed during the request, and is clean', async () => {
    await mount(page('Create', { name: '' }));
    await type('name', 'Sent');
    await submit();
    await type('name', 'Typed later');
    expect(server[0]!.body).toEqual({ name: 'Sent' });
    await answer(json(page('Create', { name: '' })));
    expect($('successful').textContent).toBe('true');
    expect(value('name')).toBe('');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('ends clean after reset() during the request', async () => {
    await mount(page('Resettable', { name: 'Ada' }));
    await type('name', 'Mine');
    await submit();
    await click('reset');
    expect(value('name')).toBe('Ada');
    await answer(json(page('Resettable', { name: 'Ada' })));
    expect(server[0]!.body).toEqual({ name: 'Mine' });
    expect($('successful').textContent).toBe('true');
    expect(value('name')).toBe('Ada');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });
});

/** Sends `Sent`, types `later` while the request is under way, then answers with the saved record. */
const saveWhileTyping = async (view: string, later: string, saved: Record<string, unknown> = { name: 'Sent' }) => {
  await mount(page(view, { name: 'Ada' }));
  await type('name', 'Sent');
  await submit();
  await type('name', later);
  await answer(json(page(view, saved)));
  expect(server[0]!.body).toEqual({ name: 'Sent' });
};

/** An XHR that answers nothing by itself: the test reports progress and ends each upload. */
class FakeXhr extends EventTarget {
  static sent: FakeXhr[] = [];
  readonly upload = new EventTarget();
  status = 0;
  statusText = '';
  responseText = '';
  responseURL = '';

  open() {}
  setRequestHeader() {}
  getAllResponseHeaders() {
    return `content-type: application/json\r\n${PAGE_HEADER}: ${PROTOCOL_VERSION}\r\n`;
  }

  abort() {}
  send() {
    FakeXhr.sent.push(this);
  }

  progress(loaded: number) {
    return act(async () => {
      this.upload.dispatchEvent(Object.assign(new Event('progress'), { lengthComputable: true, loaded, total: 100 }));
    });
  }

  answer(body: object) {
    Object.assign(this, { status: 200, responseText: JSON.stringify(body), responseURL: 'https://app.test/users/1/edit' });

    return act(async () => void this.dispatchEvent(new Event('load')));
  }
}

const finishes = () => log.filter((entry) => entry === 'finish').length;

describe('processing and progress while another submit of the form runs', () => {
  const processing = () => $('processing').textContent;
  const saved = (view: string) => json(page(view, { name: 'Ada' }));

  it('keeps processing while a second submit runs that cancelled the first', async () => {
    await mount(page('Hook', { name: 'Ada' }));
    await submit();
    await submit();
    await until(() => expect(log).toEqual(['finish']));
    expect(processing()).toBe('true');
    await act(async () => server[1]!.answer(saved('Hook')));
    await until(() => expect(finishes()).toBe(2));
    expect(processing()).toBe('false');
  });

  it('keeps processing when a second submit is declined while the first runs', async () => {
    await mount(page('Hook', { name: 'Ada' }));
    await submit();
    await click('ask');
    await until(() => expect(dialog()?.textContent).toContain('Sure?'));
    await stay();
    await until(() => expect(log).toEqual(['finish']));
    expect(processing()).toBe('true');
    await act(async () => server[0]!.answer(saved('Hook')));
    await until(() => expect(finishes()).toBe(2));
    expect(processing()).toBe('false');
  });

  it('keeps processing until both submits sent with async have ended', async () => {
    await mount(page('Hook', { name: 'Ada' }));
    await click('beside');
    await click('beside');
    await until(() => expect(server).toHaveLength(2));
    await act(async () => server[1]!.answer(saved('Hook')));
    await until(() => expect(finishes()).toBe(1));
    expect(processing()).toBe('true');
    await act(async () => server[0]!.answer(saved('Hook')));
    await until(() => expect(finishes()).toBe(2));
    expect(processing()).toBe('false');
  });

  it('keeps processing while a second submit from onSuccess runs', async () => {
    await mount(page('Resubmits', { name: 'Ada' }));
    await submit();
    await act(async () => server[0]!.answer(saved('Resubmits')));
    await until(() => expect(server).toHaveLength(2));
    await until(() => expect(finishes()).toBe(1));
    expect(processing()).toBe('true');
    await act(async () => server[1]!.answer(saved('Resubmits')));
    await until(() => expect(finishes()).toBe(2));
    expect(processing()).toBe('false');
  });

  it('keeps fields disabled by processing until a second submit from onSuccess has ended', async () => {
    await mount(page('ResubmitsLocked', { name: 'Ada' }));
    await submit();
    await act(async () => server[0]!.answer(saved('ResubmitsLocked')));
    await until(() => expect(server).toHaveLength(2));
    await until(() => expect(finishes()).toBe(1));
    expect(($('name') as HTMLInputElement).disabled).toBe(true);
    await act(async () => server[1]!.answer(saved('ResubmitsLocked')));
    await until(() => expect(finishes()).toBe(2));
    expect(($('name') as HTMLInputElement).disabled).toBe(false);
  });

  it('ends processing when onSuccess throws (useForm)', async () => {
    await mount(page('Throws'));
    await submit();
    await answer(saved('Throws'));
    await expect(submitted).rejects.toBe(thrown);
    expect(processing()).toBe('false');
  });

  it('ends processing when onSuccess throws (<Form>)', async () => {
    const reasons: unknown[] = [];
    const caught = (reason: unknown) => reasons.push(reason);

    process.once('unhandledRejection', caught);
    await mount(page('TagsThrows'));
    await submit();
    await answer(saved('TagsThrows'));
    await until(() => expect(reasons).toEqual([thrown]));
    process.off('unhandledRejection', caught);
    expect(processing()).toBe('false');
  });

  describe('an upload', () => {
    let original: typeof XMLHttpRequest;

    beforeEach(() => {
      FakeXhr.sent = [];
      original = window.XMLHttpRequest;
      window.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
    });

    afterEach(() => {
      window.XMLHttpRequest = original;
    });

    const progress = () => $('progress').textContent;
    const upload = async () => {
      const before = FakeXhr.sent.length;

      await click('save');
      await until(() => expect(FakeXhr.sent).toHaveLength(before + 1));

      return FakeXhr.sent[before]!;
    };

    it('shows the progress of the second upload after the first was cancelled', async () => {
      await mount(page('Uploads'));
      const first = await upload();

      await first.progress(40);
      const second = await upload();

      await second.progress(10);
      await act(async () => void first.dispatchEvent(new Event('abort')));
      await until(() => expect(log).toEqual(['finish']));
      expect(progress()).toBe('10/100');
      await second.answer(page('Uploads'));
      await until(() => expect(finishes()).toBe(2));
      expect(progress()).toBe('null');
    });

    it('clears the progress of an upload that ended (<Form>)', async () => {
      await mount(page('FormUploads'));
      const only = await upload();

      await only.progress(40);
      expect(progress()).toBe('40/100');
      await only.answer(page('FormUploads'));
      await until(() => expect(finishes()).toBe(1));
      expect(progress()).toBe('null');
    });

    it('shows the progress of the second upload after the first was cancelled (<Form>)', async () => {
      await mount(page('FormUploads'));
      const first = await upload();

      await first.progress(40);
      const second = await upload();

      await second.progress(10);
      await act(async () => void first.dispatchEvent(new Event('abort')));
      await until(() => expect(log).toEqual(['finish']));
      expect(progress()).toBe('10/100');
      await second.answer(page('FormUploads'));
      await until(() => expect(finishes()).toBe(2));
      expect(progress()).toBe('null');
    });

    it('clears the progress of a cancelled upload', async () => {
      await mount(page('Uploads'));
      const first = await upload();

      await first.progress(40);
      expect(progress()).toBe('40/100');
      const second = await upload();

      await act(async () => void first.dispatchEvent(new Event('abort')));
      await until(() => expect(log).toEqual(['finish']));
      expect(progress()).toBe('null');
      await second.answer(page('Uploads'));
      await until(() => expect(finishes()).toBe(2));
    });
  });
});

describe('a declined submit after one that saved while the question was open', () => {
  const accept = () => act(async () => (dialog()!.querySelector('[data-confirm]') as HTMLElement).click());

  it.each([
    ['useForm', 'Hook', 'ask'],
    ['<Form>', 'AsksForm', 'save'],
  ])('no longer says it was successful (%s)', async (_style, view, second) => {
    await mount(page(view, { name: 'Ada' }));
    await click('save');
    if (view === 'AsksForm') await accept();
    await until(() => expect(server).toHaveLength(1));
    await click(second);
    await until(() => expect(dialog()?.textContent).toContain('Sure?'));
    await act(async () => server[0]!.answer(json(page(view, { name: 'Ada' }))));
    await until(() => expect(log).toEqual(['success', 'finish']));
    expect($('successful').textContent).toBe('true');
    await stay();
    await until(() => expect(log).toEqual(['success', 'finish', 'finish']));
    expect($('successful').textContent).toBe('false');
  });
});

describe('what a successful submit of <Form> saves', () => {
  it.each([
    ['an uncontrolled', 'Tags'],
    ['a controlled', 'Controlled'],
  ])(
    'keeps an edit of %s input made during the request unsaved: the guard asks, the sent value typed back is clean',
    async (_kind, view) => {
      await saveWhileTyping(view, 'Later');
      expect(value('name')).toBe('Later');
      expect(dirty()).toBe(true);
      expect(unloadAsks()).toBe(true);
      await click('leave');
      expect(dialog()?.textContent).toContain('Own unsaved changes.');
      await stay();
      await type('name', 'Sent');
      expect(dirty()).toBe(false);
      expect(unloadAsks()).toBe(false);
    },
  );

  it('keeps an edit back to the old default unsaved', async () => {
    await saveWhileTyping('Tags', 'Ada');
    expect(value('name')).toBe('Ada');
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
  });

  it('is clean when what was typed during the request is taken back to what was sent', async () => {
    await mount(page('Tags', { name: 'Ada' }));
    await type('name', 'Sent');
    await submit();
    await type('name', 'Later');
    await type('name', 'Sent');
    await answer(json(page('Tags', { name: 'Sent' })));
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('is clean when the server normalised the text and the field keeps what was typed', async () => {
    await mount(page('Tags', { name: 'Ada' }));
    await type('name', ' B ');
    await submit();
    await answer(json(page('Tags', { name: 'B' })));
    await act(async () => $('name').dispatchEvent(new Event('input', { bubbles: true })));
    expect(value('name')).toBe(' B ');
    expect(dirty()).toBe(false);
  });

  it('marks only the edited field when the page raises a hidden version meanwhile', async () => {
    await mount(page('Versioned', { name: 'Ada', version: '1' }));
    await type('name', 'Sent');
    await submit();
    await type('name', 'Later');
    await answer(json(page('Versioned', { name: 'Sent', version: '2' })));
    await until(() => expect(value('version')).toBe('2'));
    expect($('dirty-fields').textContent).toBe('name');
    expect(dirty()).toBe(true);
  });

  it('is clean for fields disabled while processing, also after a further input event', async () => {
    await mount(page('Disabled', { name: 'Ada' }));
    await type('name', 'Sent');
    await submit();
    expect(($('name') as HTMLInputElement).disabled).toBe(true);
    await answer(json(page('Disabled', { name: 'Sent' })));
    expect(($('name') as HTMLInputElement).disabled).toBe(false);
    expect(dirty()).toBe(false);
    await act(async () => $('name').dispatchEvent(new Event('input', { bubbles: true })));
    expect(value('name')).toBe('Sent');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('is clean for a field emptied by onSuccess', async () => {
    await mount(page('Emptied', { name: 'Ada' }));
    await type('secret', 'hunter2');
    await submit();
    await answer(json(page('Emptied', { name: 'Ada' })));
    expect(log).toEqual(['success', 'finish']);
    await act(async () => $('name').dispatchEvent(new Event('input', { bubbles: true })));
    expect(value('secret')).toBe('');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('is clean for a field edited during the request that onSuccess then sets', async () => {
    await mount(page('Emptied', { name: 'Ada' }));
    await type('secret', 'hunter2');
    await submit();
    await type('secret', 'typed later');
    await answer(json(page('Emptied', { name: 'Ada' })));
    expect(value('secret')).toBe('');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('keeps a <select> that only fires change during the request unsaved: the guard asks', async () => {
    const pick = (option: string) =>
      act(async () => {
        ($('name') as HTMLSelectElement).value = option;
        $('name').dispatchEvent(new Event('change', { bubbles: true }));
      });

    await mount(page('Picks'));
    await pick('b');
    await submit();
    await pick('c');
    await answer(json(page('Picks')));
    expect(server[0]!.body).toEqual({ name: 'b' });
    expect(value('name')).toBe('c');
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
  });

  it('is clean for a field disabled while processing although onSuccess renders at once', async () => {
    await mount(page('Flushes', { name: 'Ada' }));
    await type('name', 'Sent');
    await submit();
    await answer(json(page('Flushes', { name: 'Sent' })));
    expect($('saves').textContent).toBe('1');
    expect(($('name') as HTMLInputElement).disabled).toBe(false);
    await act(async () => $('name').dispatchEvent(new Event('input', { bubbles: true })));
    expect(value('name')).toBe('Sent');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('remembers nothing of a saved form although onSuccess renders at once: Back shows the page’s values', async () => {
    await mount(page('RemembersAndFlushes', { name: 'Ada' }));
    await type('name', ' Sent ');
    await submit();
    await answer(json(page('RemembersAndFlushes', { name: 'Sent' })));
    await click('leave');
    await until(() => expect(server).toHaveLength(2));
    await act(async () => server[1]!.answer(json({ ...page('People'), url: '/people' })));
    await until(() => expect($('people')).not.toBeNull());
    await act(async () => history.back());
    await until(() => expect($('name')).not.toBeNull());
    expect(value('name')).toBe('Sent');
    expect(dirty()).toBe(false);
  });

  it('keeps a key pressed between the success and its commit unsaved: the guard asks', async () => {
    await saveWhileTyping('TypedAfterFinish', 'Later');
    expect(log).toContain('typed before the commit');
    expect(value('name')).toBe('Latest');
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
  });

  it.each(['attribute', 'property'])('counts an edit of a custom element that has its name as %s only', async (kind) => {
    await mount(page('Picker', { name: 'Ada' }));
    if (kind === 'property') {
      $('picker').removeAttribute('name');
      Object.assign($('picker'), { name: 'name' });
    }

    await submit();
    await act(async () => {
      ($('name') as HTMLInputElement).value = 'Picked';
      $('picker').dispatchEvent(new Event('input', { bubbles: true }));
    });
    await answer(json(page('Picker', { name: 'Ada' })));
    expect(value('name')).toBe('Picked');
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
  });

  it('is clean for a field edited during the request that onFinish then sets', async () => {
    await mount(page('FinishSets', { name: 'Ada' }));
    await type('secret', 'hunter2');
    await submit();
    await type('secret', 'typed later');
    await answer(json(page('FinishSets', { name: 'Ada' })));
    expect(log).toEqual(['success', 'finish']);
    expect(value('secret')).toBe('');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('forgets the edits made during the request on reset()', async () => {
    await mount(page('Resettable', { name: 'Ada' }));
    await type('name', 'Sent');
    await submit();
    await type('name', 'Later');
    await click('reset');
    await answer(json(page('Resettable', { name: 'Ada' })));
    expect($('successful').textContent).toBe('true');
    expect(value('name')).toBe('Ada');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('remembers an edit made during the request: it is there after leaving and Back', async () => {
    await saveWhileTyping('Remembered', 'Later');
    await click('leave');
    await until(() => expect(server).toHaveLength(2));
    await act(async () => server[1]!.answer(json({ ...page('People'), url: '/people' })));
    await until(() => expect($('people')).not.toBeNull());
    await act(async () => history.back());
    await until(() => expect($('name')).not.toBeNull());
    expect(value('name')).toBe('Later');
  });

  it('keeps what a second submit from onSuccess could not save unsaved', async () => {
    await mount(page('Resubmits', { name: 'Ada' }));
    await type('name', 'Sent');
    await submit();
    await type('name', 'Later');
    await act(async () => server[0]!.answer(json(page('Resubmits', { name: 'Sent' }))));
    await until(() => expect(server).toHaveLength(2));
    expect(server[1]!.body).toEqual({ name: 'Later' });
    await act(async () => server[1]!.fail());
    await until(() => expect(log.filter((entry) => entry === 'finish')).toHaveLength(2));
    expect(value('name')).toBe('Later');
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
  });

  it('is clean when the answer’s page removed a field edited during the request', async () => {
    await mount(page('Versioned', { name: 'Ada', version: '1', nickname: 'A' }));
    await submit();
    await type('nickname', 'B');
    await answer(json(page('Versioned', { name: 'Ada', version: '1' })));
    expect($('nickname')).toBeNull();
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('keeps an edit of a row the answer’s page renames unsaved: the guard asks, the sent value typed back is clean', async () => {
    const rows = [
      { id: 'a', url: '' },
      { id: 'b', url: 'b' },
    ];

    await mount(page('Rows', { links: rows }));
    await submit();
    await type('link-b', 'UNSENT');
    await answer(json(page('Rows', { links: rows.slice(1) })));
    expect($('link-b').getAttribute('name')).toBe('links[0][url]');
    expect(value('link-b')).toBe('UNSENT');
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
    await type('link-b', 'b');
    expect(dirty()).toBe(false);
  });

  it('keeps an edit of a renamed row outside the form element unsaved', async () => {
    const rows = [
      { id: 'a', url: '' },
      { id: 'b', url: 'b' },
    ];

    await mount(page('PortalRows', { links: rows }));
    expect($('form').contains($('link-b'))).toBe(false);
    await submit();
    await type('link-b', 'UNSENT');
    await answer(json(page('PortalRows', { links: rows.slice(1) })));
    expect($('link-b').getAttribute('name')).toBe('links[0][url]');
    expect(value('link-b')).toBe('UNSENT');
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
  });

  it('keeps a renamed row unsaved although the edited row that had its name is gone', async () => {
    const rows = [
      { id: 'a', url: 'x' },
      { id: 'b', url: 'y' },
    ];

    await mount(page('Rows', { links: rows }));
    await submit();
    await type('link-b', 'x');
    await type('link-a', '');
    await answer(json(page('Rows', { links: rows.slice(1) })));
    expect(value('link-b')).toBe('x');
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
  });

  it('keeps an edit of a controlled input the answer’s page mounts anew unsaved', async () => {
    await mount(page('Remounts', { revision: 1 }));
    await submit();
    await type('name', 'Later');
    const edited = $('name');

    await answer(json(page('Remounts', { revision: 2 })));
    expect($('name')).not.toBe(edited);
    expect(value('name')).toBe('Later');
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
  });

  it('is clean when the answer’s page disables a sent field for good', async () => {
    await mount(page('Freezes', { frozen: false }));
    await type('note', 'Sent');
    await submit();
    await answer(json(page('Freezes', { frozen: true })));
    expect(($('note') as HTMLInputElement).disabled).toBe(true);
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('is clean for a radio group with a disabled option that the page moved before a rejected second submit', async () => {
    await mount(page('Plans', { plan: 'free' }));
    await submit();
    await act(async () => server[0]!.answer(json(page('Plans', { plan: 'team' }))));
    await until(() => expect(server).toHaveLength(2));
    await act(async () => server[1]!.answer(json(page('Plans', { plan: 'team', errors: { plan: ['Taken.'] } }))));
    await until(() => expect(log.filter((entry) => entry === 'finish')).toHaveLength(2));
    expect(log).toContain('error');
    expect(($('plan-team') as HTMLInputElement).checked).toBe(true);
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('keeps a checkbox unchecked during the request unsaved, though it has no entry', async () => {
    await mount(page('Boxes'));
    await submit();
    await click('news');
    await answer(json(page('Boxes')));
    expect(($('news') as HTMLInputElement).checked).toBe(false);
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
  });

  /** Saves `Sent` (the page’s default stays `Ada`); `onSuccess` sends again, and that second request is rejected. */
  const resubmitRejected = async (view: string, later?: string) => {
    await mount(page(view, { name: 'Ada' }));
    await type('name', 'Sent');
    await submit();
    if (later !== undefined) await type('name', later);
    await act(async () => server[0]!.answer(json(page(view, { name: 'Ada' }))));
    await until(() => expect(server).toHaveLength(2));
    await act(async () => server[1]!.answer(json(page(view, { name: 'Ada', errors: { name: ['Taken.'] } }))));
    await until(() => expect(log.filter((entry) => entry === 'finish')).toHaveLength(2));
    expect(log).toContain('error');
  };

  it('keeps the first save as the start when a second submit from onSuccess is rejected', async () => {
    await resubmitRejected('Resubmits', 'Later');
    expect(dirty()).toBe(true);
    await type('name', 'Sent');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
    await type('name', 'Ada');
    expect(dirty()).toBe(true);
  });

  it('is clean for fields disabled while processing when a second submit from onSuccess is rejected', async () => {
    await resubmitRejected('ResubmitsLocked');
    expect(($('name') as HTMLInputElement).disabled).toBe(false);
    expect(value('name')).toBe('Sent');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
    await act(async () => $('name').dispatchEvent(new Event('input', { bubbles: true })));
    expect(dirty()).toBe(false);
  });

  it.each([
    ['errors', { errors: { name: ['Taken.'] } }],
    ['a conflict', { _conflict: { message: 'Edited by Ada.' } }],
  ])('moves no baseline for %s, also with an edit made during the request', async (_answer, props) => {
    await saveWhileTyping('Tags', 'Later', { name: 'Ada', ...props });
    expect(dirty()).toBe(true);
    await type('name', 'Ada');
    expect(dirty()).toBe(false);
  });
});

/** A browser submits each selected option that is not disabled; happy-dom's FormData gives one, disabled or not. */
const stubSelectEntries = () =>
  vi.stubGlobal(
    'FormData',
    class extends FormData {
      constructor(form?: HTMLFormElement, submitter?: HTMLElement | null) {
        super(form, submitter);
        for (const select of form?.querySelectorAll<HTMLSelectElement>('select[name]') ?? []) {
          this.delete(select.name);
          for (const option of Array.from(select.options))
            if (option.selected && !option.disabled) this.append(select.name, option.value);
        }
      }
    },
  );

/** As a browser does: a control in a disabled fieldset is disabled, and the form leaves it out. happy-dom does neither. */
const stubDisabledFieldsets = () => {
  const inDisabled = (control: Element) => control.closest('fieldset[disabled]') !== null;
  const matches = Element.prototype.matches;

  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) {
    return (selector === ':disabled' && inDisabled(this)) || matches.call(this, selector);
  });
  vi.stubGlobal(
    'FormData',
    class extends FormData {
      constructor(form?: HTMLFormElement, submitter?: HTMLElement | null) {
        super(form, submitter);
        for (const control of form?.querySelectorAll<HTMLInputElement>('[name]') ?? [])
          if (inDisabled(control)) this.delete(control.name);
      }
    },
  );
};

describe('a page that moves the rows of a saved <Form>', () => {
  const A = { id: 'a', on: true };
  const B = { id: 'b' };
  const C = { id: 'c' };
  const Z = { id: 'z' };
  const XY = [
    { id: 'a', text: 'x' },
    { id: 'b', text: 'y' },
  ];
  /** The second row moved into the first one's place, a new one into its own. */
  const MOVED = [
    { id: 'b', text: 'y' },
    { id: 'c', text: 'y' },
  ];
  /** The props of the page on screen. */
  let shown: Record<string, unknown>;
  let stamps = 0;

  const rowsPage = (rows: PolledRow[], props: Record<string, unknown> = {}) => page('PolledRows', { ...shown, rows, ...props });
  const open = async (rows: PolledRow[], kind = 'box', props: Record<string, unknown> = {}) => {
    shown = { kind, ...props };
    await mount(rowsPage(rows));
  };
  /** Answers the submit under way with this page and waits for its end. */
  const saveAs = async (response: Response) => {
    const before = finishes();

    await act(async () => server.at(-1)!.answer(response));
    await until(() => expect(finishes()).toBe(before + 1));
  };
  const save = async (rows: PolledRow[], kind?: string, props?: Record<string, unknown>) => {
    await open(rows, kind, props);
    await submit();
    await saveAs(json(rowsPage(rows)));
    expect(dirty()).toBe(false);
  };
  const poll = async (rows: PolledRow[], props: Record<string, unknown> = {}) => {
    const before = server.length;
    const stamp = String(++stamps);

    await click('poll');
    await until(() => expect(server).toHaveLength(before + 1));
    await act(async () => server[before]!.answer(json(rowsPage(rows, { ...props, stamp: Number(stamp) }))));
    await until(() => expect($('stamp').textContent).toBe(stamp));
  };
  /** An event of a field that stays as it is: the form compares again. */
  const measureAgain = () => act(async () => $('note').dispatchEvent(new Event('input', { bubbles: true })));
  const change = (id: string, next: string) =>
    act(async () => {
      ($(id) as HTMLSelectElement).value = next;
      $(id).dispatchEvent(new Event('change', { bubbles: true }));
    });
  const expectUnsaved = () => {
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
  };
  const expectClean = () => {
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  };

  it("keeps an edit unsaved when its row moves onto a saved value: another field's event does not clear it", async () => {
    await save([A, B]);
    await click('row-b');
    await poll([B, C]);
    await measureAgain();
    expectUnsaved();
    expect($('dirty-fields').textContent).toBe('rows[0][done]');
  });

  it('keeps an edit made after its row moved unsaved', async () => {
    await save([A, B]);
    await poll([B, C]);
    await click('row-b');
    expectUnsaved();
  });

  it('keeps an edit of a new row at a saved place unsaved', async () => {
    await save([A, B]);
    await poll([C, B]);
    await click('row-c');
    expectUnsaved();
    await measureAgain();
    expectUnsaved();
  });

  it.each([
    ['a controlled text input', 'controlled', () => type('row-b', 'x')],
    ['a select', 'select', () => change('row-b', 'x')],
    ['a radio group', 'radio', () => click('row-b-x')],
    ['a tags[] input', 'tags', () => type('row-b', 'x')],
    [
      'a custom element with its name as a property',
      'custom',
      async () => {
        expect($('custom-b').hasAttribute('name')).toBe(false);
        await act(async () => {
          ($('row-b') as HTMLInputElement).value = 'x';
          $('custom-b').dispatchEvent(new Event('input', { bubbles: true }));
        });
      },
    ],
  ])('keeps the edit of %s unsaved when its row moves onto a saved value', async (_control, kind, edit) => {
    await save(XY, kind);
    await edit();
    await poll(MOVED);
    await measureAgain();
    expectUnsaved();
  });

  it('keeps the edit of a row outside the form element unsaved when it moves onto a saved value', async () => {
    await save([A, B], 'portal');
    await click('row-b');
    await poll([B, C]);
    await measureAgain();
    expectUnsaved();
  });

  it("keeps a controlled new row unsaved after another field's event", async () => {
    await save([{ id: 'a', text: 'x' }], 'controlled');
    await poll([{ id: 'c', text: '' }]);
    await type('row-c', 'x');
    await measureAgain();
    expectUnsaved();
  });

  it('keeps the edit unsaved after a failed submit', async () => {
    await save([A, B]);
    await click('row-b');
    await submit();
    await act(async () => server.at(-1)!.fail());
    await until(() => expect(finishes()).toBe(2));
    await poll([B, C]);
    await measureAgain();
    expectUnsaved();
  });

  it('keeps the edit unsaved after a conflict', async () => {
    await save([A, B]);
    await click('row-b');
    await poll([B, C]);
    await submit();
    await saveAs(json(rowsPage([B, C], { _conflict: { message: 'Edited by Ada.' } })));
    expect(log).toContain('conflict');
    await measureAgain();
    expectUnsaved();
  });

  it('keeps an edit made during the request unsaved when the answer moves its row and a poll moves it again', async () => {
    await open([Z, A, B]);
    await submit();
    await click('row-b');
    await saveAs(json(rowsPage([A, B])));
    expectUnsaved();
    await poll([B, C]);
    await measureAgain();
    expectUnsaved();
  });

  it('keeps an edit of a tags[] row made during the request unsaved when the answer moves it', async () => {
    await open(XY, 'tags');
    await submit();
    await type('row-b', 'x');
    await saveAs(json(rowsPage(MOVED)));
    await measureAgain();
    expectUnsaved();
  });

  it.each([
    ['a poll moved its row', [B, C], 'row-b'],
    ['a poll brought a new row', [C, B], 'row-c'],
  ])('keeps an edit unsaved when %s during the request', async (_case, rows, edited) => {
    await open([A, B]);
    await submit();
    const sent = server.length - 1;

    await poll(rows);
    await click(edited);
    await act(async () => server[sent]!.answer(json(rowsPage(rows))));
    await until(() => expect(finishes()).toBe(1));
    await measureAgain();
    expectUnsaved();
  });

  it('remembers an edit whose row moved: it is there after leaving and Back', async () => {
    await save([A, B]);
    await click('row-b');
    await poll([B, C]);
    await measureAgain();
    const before = server.length;

    await click('leave');
    if (dialog()) await act(async () => (dialog()!.querySelector('[data-confirm]') as HTMLElement).click());
    await until(() => expect(server).toHaveLength(before + 1));
    await act(async () => server[before]!.answer(json({ ...page('People'), url: '/people' })));
    await until(() => expect($('people')).not.toBeNull());
    await act(async () => history.back());
    await until(() => expect($('row-b')).not.toBeNull());
    expect(($('row-b') as HTMLInputElement).checked).toBe(true);
    expectUnsaved();
  });

  it('keeps a box the answer brought unsaved once unchecked, beside one checked during the request', async () => {
    await open([A, B], 'ids');
    await submit();
    await click('row-b');
    await saveAs(json(rowsPage([A, B, { id: 'c', on: true }])));
    await click('row-b');
    await click('row-c');
    expectUnsaved();
  });

  it('keeps an edit of a list unsaved when the saved values stand in another order', async () => {
    await save(
      [
        { id: 'b', text: 'x' },
        { id: 'a', text: 'y' },
      ],
      'tags',
    );
    await type('row-b', 'y');
    await poll([
      { id: 'b', text: 'x' },
      { id: 'd', text: 'x' },
    ]);
    await measureAgain();
    expectUnsaved();
  });

  it('keeps an edit of a new row unsaved once the row has moved', async () => {
    await save(XY, 'tags');
    await poll([
      { id: 'a', text: 'x' },
      { id: 'c', text: 'y' },
    ]);
    await type('row-c', 'x');
    await poll([
      { id: 'c', text: 'y' },
      { id: 'd', text: 'y' },
    ]);
    await measureAgain();
    expectUnsaved();
  });

  it('keeps a new row with a controlled select unsaved: its default is unknown', async () => {
    await save([{ id: 'a', text: 'x' }], 'controlled-select');
    await poll([{ id: 'c', text: 'y' }]);
    await change('row-c', 'x');
    expectUnsaved();
  });

  it('is clean when the choice of a select in a new row is taken back to the option marked as its default', async () => {
    await save([{ id: 'a', text: 'x' }], 'select');
    await poll([{ id: 'c', text: 'x' }]);
    // The test DOM leaves out the attribute a browser shows for `defaultValue`.
    $('row-c').querySelector('option[value="x"]')!.setAttribute('selected', '');
    await change('row-c', 'y');
    expectUnsaved();
    await change('row-c', 'x');
    expectClean();
  });

  it('keeps an edit of a new row unsaved once the row has moved, also when edited again where it stands', async () => {
    await save(XY, 'tags');
    await poll([
      { id: 'a', text: 'x' },
      { id: 'c', text: 'y' },
    ]);
    await type('row-c', 'x');
    await poll([
      { id: 'c', text: 'y' },
      { id: 'd', text: 'y' },
    ]);
    await type('row-c', 'x');
    expectUnsaved();
  });

  it('keeps an edit of new rows unsaved when only their order differs from the defaults', async () => {
    await save(XY, 'tags');
    await poll([
      { id: 'c', text: 'x' },
      { id: 'd', text: 'y' },
    ]);
    await type('row-c', 'y');
    await type('row-d', 'x');
    expectUnsaved();
  });

  it('keeps an unchecked box unsaved when it moves to a name that has no entry', async () => {
    await save([A, { id: 'b', on: true }]);
    await click('row-b');
    await poll([A, { id: 'c', on: true }, { id: 'b', on: true }]);
    await measureAgain();
    expectUnsaved();
  });

  it('keeps a new row compared with its default at the first edit', async () => {
    await save([{ id: 'a', text: 'x' }], 'controlled');
    await poll([{ id: 'c', text: '' }]);
    await type('row-c', 'x');
    await act(async () => $('row-c').dispatchEvent(new Event('input', { bubbles: true })));
    await measureAgain();
    expectUnsaved();
  });

  it('keeps an edit of boxes without a value unsaved when one moves into the place of another', async () => {
    await save([A, B], 'bare');
    await click('row-a');
    await click('row-b');
    await poll([B]);
    await measureAgain();
    expectUnsaved();
  });

  it('keeps an edit unsaved although a poll brings the same text as the default', async () => {
    await open([{ id: 'a', text: 'x' }], 'text');
    await type('row-a', 'z');
    await poll([{ id: 'a', text: 'z' }]);
    await measureAgain();
    expectUnsaved();
  });

  it('is clean when a radio choice is taken back after an option came above it', async () => {
    await save([A, B], 'options');
    await click('row-b');
    await poll([Z, A, B]);
    await click('row-a');
    expectClean();
  });

  it('is clean once the row is back at its place and the edit is taken back', async () => {
    await save([A, B]);
    await click('row-b');
    await poll([B, C]);
    await measureAgain();
    await poll([A, B]);
    await measureAgain();
    expectUnsaved();
    await click('row-b');
    expectClean();
  });

  it('is clean when an edit is taken back after a poll changed only values', async () => {
    await save([A, B]);
    await click('row-b');
    await poll([A, { id: 'b', on: true }]);
    await click('row-b');
    expectClean();
  });

  it('is clean when an edit is taken back after a poll remounted the rows by their key', async () => {
    await save([{ id: 'a', text: 'x' }], 'text', { by: 'revision', version: '1' });
    await poll([{ id: 'a', text: 'x' }], { version: '2' });
    await type('row-a', 'q');
    expectUnsaved();
    await type('row-a', 'x');
    expectClean();
  });

  it('is clean when an edited ids[] box is taken back after a new one came above it', async () => {
    await save([A, B], 'ids');
    await click('row-b');
    await poll([Z, A, B]);
    await measureAgain();
    expectUnsaved();
    await click('row-b');
    expectClean();
  });

  it('is clean when an edit is taken back in a list the answer reordered', async () => {
    await open(XY, 'tags');
    await submit();
    await saveAs(json(rowsPage([XY[1]!, XY[0]!])));
    await type('row-a', 'q');
    await type('row-a', 'x');
    expectClean();
  });

  it('is clean when a box is taken back after the checked ones changed their order', async () => {
    const on = { id: 'b', on: true };

    await save([A, on, C], 'ids');
    await click('row-c');
    await poll([on, A, C]);
    await click('row-c');
    expectClean();
  });

  it('is clean when a choice of a multiple select is taken back after its options changed their order', async () => {
    stubSelectEntries();

    try {
      const on = { id: 'b', on: true };
      const pick = (selected: boolean) =>
        act(async () => {
          ($('picks') as HTMLSelectElement).options[2]!.selected = selected;
          $('picks').dispatchEvent(new Event('change', { bubbles: true }));
        });

      await save([A, on, C], 'multiple');
      await pick(true);
      expectUnsaved();
      await pick(false);
      await poll([on, A, C]);
      expect(new FormData($('form') as HTMLFormElement).getAll('picks[]')).toEqual(['b', 'a']);
      await measureAgain();
      expectClean();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('is clean when the page removes the edited row', async () => {
    await save([A, B]);
    await click('row-b');
    await poll([A]);
    await measureAgain();
    expectClean();
  });

  it('is clean after saving the moved row', async () => {
    await save([A, B]);
    await click('row-b');
    await poll([B, C]);
    await submit();
    await saveAs(json(rowsPage([{ id: 'b', on: true }, C])));
    await measureAgain();
    expectClean();
  });

  it('is clean after reset()', async () => {
    await save([A, B]);
    await click('row-b');
    await poll([B, C]);
    await measureAgain();
    await click('reset');
    await measureAgain();
    expectClean();
  });

  it('is clean when a row edited before the last save moves', async () => {
    await save([A, B]);
    await click('row-b');
    await submit();
    await saveAs(json(rowsPage([A, { id: 'b', on: true }])));
    await poll([
      { id: 'b', on: true },
      { id: 'c', on: true },
    ]);
    await measureAgain();
    expectClean();
  });

  it.each(['an attribute', 'a property'])(
    "is clean when a custom element's edit is taken back after a save (name as %s)",
    async (carried) => {
      await mount(page('Picker', { name: 'Ada' }));
      if (carried === 'a property') {
        $('picker').removeAttribute('name');
        Object.assign($('picker'), { name: 'name' });
      }

      const pick = (next: string) =>
        act(async () => {
          ($('name') as HTMLInputElement).value = next;
          $('picker').dispatchEvent(new Event('input', { bubbles: true }));
        });

      await pick('Picked');
      await submit();
      await answer(json(page('Picker', { name: 'Ada' })));
      expectClean();
      await pick('X');
      expectUnsaved();
      await pick('Picked');
      expectClean();
    },
  );
});

/** happy-dom does not reflect the `selected` attribute as `defaultSelected`, as a browser does. */
const reflectDefaultSelected = () =>
  void Object.defineProperty(HTMLOptionElement.prototype, 'defaultSelected', {
    configurable: true,
    get(this: Element) {
      return this.hasAttribute('selected');
    },
    set(this: Element, on: boolean) {
      this.toggleAttribute('selected', on);
    },
  });
const forgetDefaultSelected = () => void delete (HTMLOptionElement.prototype as { defaultSelected?: boolean }).defaultSelected;

describe('a <Form> before its first save', () => {
  const open = (kind: string, props: Record<string, unknown> = {}) => mount(page('Kinds', { kind, ...props }));
  /** An event of a field that stays as it is: the form compares again. */
  const measureAgain = () => act(async () => $('note').dispatchEvent(new Event('input', { bubbles: true })));
  /** What a user's change does: the value through the element's own setter, then `input`, or `change` for a select. */
  const edit = (id: string, next: string) =>
    act(async () => {
      const element = $(id);

      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element) as object, 'value')!.set!.call(element, next);
      element.dispatchEvent(new Event(element.matches('select') ? 'change' : 'input', { bubbles: true }));
    });
  const choose = (option: number, selected: boolean) =>
    act(async () => {
      ($('field') as HTMLSelectElement).options[option]!.selected = selected;
      $('field').dispatchEvent(new Event('change', { bubbles: true }));
    });
  const expectUnsaved = () => {
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
  };
  const expectClean = () => {
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  };
  /** Saves what the form holds; the answer brings the same page. */
  const save = async (kind: string, props: Record<string, unknown> = {}) => {
    await submit();
    await answer(json(page('Kinds', { kind, ...props })));
  };

  it.each([
    ['text input', 'text', 'b', 'a'],
    ['number input', 'number', '1', '2'],
    ['textarea', 'textarea', 'b', 'a'],
    ['input that renders at once from onInput', 'flush-input', 'b', 'a'],
    ['input that renders at once from onChange', 'flush-change', 'b', 'a'],
  ])(
    "keeps an edit of a controlled %s unsaved after another field's event; taken back it is clean",
    async (_field, kind, start, next) => {
      await open(kind, { start });
      await edit('field', next);
      expectUnsaved();
      await measureAgain();
      expectUnsaved();
      await edit('field', start);
      expectClean();
    },
  );

  it('keeps an edit of a controlled field unsaved in StrictMode', async () => {
    await open('text', { strict: true });
    await edit('field', 'a');
    await measureAgain();
    expectUnsaved();
    await edit('field', 'b');
    expectClean();
  });

  it('keeps an edit of a controlled field that appeared later unsaved', async () => {
    await open('text');
    await click('toggle');
    await click('toggle');
    await edit('field', 'a');
    await measureAgain();
    expectUnsaved();
  });

  it('is clean once two controlled fields of one name are taken back in another order', async () => {
    await open('tags');
    await edit('field', 'x2');
    await edit('two', 'y2');
    await edit('field', 'b');
    await measureAgain();
    expectUnsaved();
    await edit('two', 'y');
    expectClean();
  });

  it.each([
    ['checkbox', 'field', 'field'],
    ['radio', 'field-a', 'field-b'],
  ])('is clean when an edit of a controlled %s is taken back, and keeps it unsaved until then', async (kind, change, back) => {
    await open(kind);
    await click(change);
    await measureAgain();
    expectUnsaved();
    await click(back);
    expectClean();
  });

  it.each(['text', 'number', 'textarea', 'flush-input', 'flush-change', 'checkbox', 'radio', 'tags', 'uncontrolled'])(
    "is clean after another field's event when nothing else was edited (%s)",
    async (kind) => {
      await open(kind, kind === 'number' ? { start: '1' } : {});
      await measureAgain();
      expectClean();
    },
  );

  it('is clean when a poll raises a hidden field', async () => {
    await open('text', { version: '1' });
    await click('poll');
    await until(() => expect(server).toHaveLength(1));
    await act(async () => server[0]!.answer(json(page('Kinds', { kind: 'text', version: '2' }))));
    await until(() => expect(value('version')).toBe('2'));
    await measureAgain();
    expectClean();
  });

  it('is clean when an edit of an uncontrolled field is taken back', async () => {
    await open('uncontrolled');
    await edit('field', 'a');
    expectUnsaved();
    await edit('field', 'b');
    expectClean();
  });

  it('keeps the first option picked in a controlled select unsaved; taken back it is clean', async () => {
    await open('select');
    await edit('field', 'a');
    await measureAgain();
    expectUnsaved();
    await edit('field', 'b');
    expectClean();
  });

  it("is clean after another field's event when a controlled select starts on another option", async () => {
    await open('select');
    await measureAgain();
    expectClean();
  });

  it('is clean when the choice in a select without a default is taken back', async () => {
    await open('uncontrolled-select');
    await edit('field', 'b');
    expectUnsaved();
    await edit('field', 'a');
    expectClean();
  });

  it('keeps the first option unsaved in a select that appeared without a render of the form', async () => {
    await mount(page('Late'));
    await click('show');
    await edit('field', 'a');
    await measureAgain();
    expect(value('field')).toBe('a');
    expectUnsaved();
  });

  it("keeps an edit unsaved after reset() while the app's state still shows it", async () => {
    await open('text');
    await edit('field', 'a');
    await click('reset');
    expect(value('field')).toBe('a');
    expectUnsaved();
    await measureAgain();
    expectUnsaved();
  });

  it.each([
    ['the initial value', 'reset-to-start', 'b'],
    ['another value', 'reset-to-other', 'c'],
  ])('is clean after reset() once the app reset its state to %s; an edit after that is unsaved', async (_to, button, shown) => {
    await open('text');
    await edit('field', 'a');
    await click(button);
    expect(value('field')).toBe(shown);
    await measureAgain();
    expectClean();
    await edit('field', 'z');
    await measureAgain();
    expectUnsaved();
  });

  it('is clean after a save and a reset() that comes with another value from the app', async () => {
    await open('text');
    await edit('field', 'a');
    await save('text');
    await edit('field', 'z');
    await click('reset-to-other');
    await measureAgain();
    expectClean();
  });

  it('keeps the option from before the save unsaved after reset() while state still shows it', async () => {
    await open('rendered-select');
    await edit('field', 'c');
    await save('rendered-select');
    await edit('field', 'b');
    await click('reset');
    expect(value('field')).toBe('b');
    expectUnsaved();
  });

  it('with resetOnSuccess, is clean while state still shows what was sent, and the next edit is unsaved', async () => {
    await open('text', { resets: true });
    await edit('field', 'a');
    await save('text', { resets: true });
    expect(value('field')).toBe('a');
    expectClean();
    await measureAgain();
    expectClean();
    await edit('field', 'z');
    await measureAgain();
    expectUnsaved();
  });

  it('with resetOnSuccess, keeps what was typed during the request unsaved while state still shows it', async () => {
    await open('text', { resets: true });
    await edit('field', 'a');
    await submit();
    await edit('field', 'later');
    await answer(json(page('Kinds', { kind: 'text', resets: true })));
    expect(value('field')).toBe('later');
    await measureAgain();
    expectUnsaved();
  });

  it('keeps an edit unsaved when its controlled field is mounted anew', async () => {
    await open('text');
    await edit('field', 'a');
    await click('remount');
    await measureAgain();
    expect(value('field')).toBe('a');
    expectUnsaved();
  });

  it('keeps an edit unsaved when its controlled field is hidden and shown again', async () => {
    await open('text');
    await edit('field', 'a');
    await click('toggle');
    await measureAgain();
    await click('toggle');
    await measureAgain();
    expect(value('field')).toBe('a');
    expectUnsaved();
  });

  it('is clean after reset() once the app reset the state of a controlled select', async () => {
    await open('select');
    await edit('field', 'c');
    await click('reset-to-start');
    expect(value('field')).toBe('b');
    await measureAgain();
    expectClean();
  });

  // The DOM reset puts a select without a default on its first option; the state does not render it again.
  it('takes what a controlled select shows after reset() as its start, also without a state reset', async () => {
    await open('select');
    await edit('field', 'c');
    await click('reset');
    expect(value('field')).toBe('a');
    await measureAgain();
    expectClean();
    await edit('field', 'c');
    expectUnsaved();
    await edit('field', 'a');
    expectClean();
  });

  it.each([
    ['uncontrolled', 'uncontrolled-tags'],
    ['controlled', 'tags'],
    ['mixed with checkboxes of the same name', 'mixed-tags'],
  ])('keeps two swapped tags[] texts unsaved; swapped back they are clean (%s)', async (_fields, kind) => {
    await open(kind, { start: 'x' });
    await edit('field', 'y');
    await edit('two', 'x');
    await measureAgain();
    expectUnsaved();
    await edit('field', 'x');
    await edit('two', 'y');
    expectClean();
  });

  it('keeps swapped tags[] texts unsaved after Back restored them', async () => {
    await open('uncontrolled-tags', { remember: true });
    await edit('field', 'y');
    await edit('two', 'x');
    await leaveAndReturn();
    expect([value('field'), value('two'), dirty()]).toEqual(['y', 'x', true]);
  });

  it('is clean when a checkbox beside tags[] texts of the same name is checked and unchecked', async () => {
    await open('mixed-tags', { start: 'x' });
    await click('box');
    expectUnsaved();
    await click('box');
    expectClean();
  });

  it('is clean when a choice of a multiple select is taken back', async () => {
    stubSelectEntries();

    try {
      await open('multiple');
      await choose(1, true);
      expectUnsaved();
      await choose(1, false);
      expectClean();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  /** Leaves the page, and comes back with Back. */
  const leaveAndReturn = async () => {
    // The first write waits for the chunk with the rules for sensitive names.
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
    await click('leave');
    if (dialog()) await act(async () => (dialog()!.querySelector('[data-confirm]') as HTMLElement).click());
    await until(() => expect(server).toHaveLength(1));
    await act(async () => server[0]!.answer(json({ ...page('People'), url: '/people' })));
    await until(() => expect($('people')).not.toBeNull());
    await act(async () => history.back());
    await until(() => expect($('field')).not.toBeNull());
  };
  const poll = async (kind: string, props: Record<string, unknown>) => {
    await click('poll');
    await until(() => expect(server).toHaveLength(1));
    await act(async () => server[0]!.answer(json(page('Kinds', { kind, ...props }))));
    await until(() => expect(value('version')).toBe(props.version));
  };

  it('is clean beside a select without a name', async () => {
    await open('nameless');
    await measureAgain();
    expectClean();
  });

  it.each(['loading', 'disabled-loading'])('is clean when the options of a select arrive with a poll (%s)', async (kind) => {
    stubSelectEntries();

    try {
      await open(kind, { version: '1' });
      await poll(kind, { version: '2' });
      await measureAgain();
      expect(value('field')).toBe('b');
      expectClean();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['placeholder', 'disabled-default'])('is clean while a select shows its disabled placeholder (%s)', async (kind) => {
    stubSelectEntries();
    reflectDefaultSelected();

    try {
      await open(kind, { start: '' });
      await measureAgain();
      expectClean();
    } finally {
      vi.unstubAllGlobals();
      forgetDefaultSelected();
    }
  });

  it.each(['select', 'checkbox', 'radio', 'uncontrolled'])(
    'keeps a value that code sets unsaved at the next event (%s)',
    async (kind) => {
      await open(kind);
      if (kind === 'uncontrolled') ($('field') as HTMLInputElement).value = 'c';
      else await click('code');
      await measureAgain();
      expectUnsaved();
    },
  );

  it('keeps a select unsaved that the user edits after code changed it: its start is unknown', async () => {
    await open('select');
    await click('code');
    await measureAgain();
    await edit('field', 'b');
    await measureAgain();
    expectUnsaved();
  });

  it.each(['select', 'rendered-select'])(
    'with resetOnSuccess, is clean while a controlled %s keeps what was sent',
    async (kind) => {
      await open(kind, { resets: true });
      await edit('field', 'c');
      await save(kind, { resets: true });
      expectClean();
      await measureAgain();
      expectClean();
    },
  );

  it('keeps the option from before the save unsaved when it is picked after a reset()', async () => {
    await open('select');
    await edit('field', 'c');
    await save('select');
    await click('reset');
    await edit('field', 'b');
    await measureAgain();
    expectUnsaved();
  });

  it('keeps an unchecked box unsaved when its controlled field is mounted anew', async () => {
    await open('checkbox', { start: 'on' });
    await click('field');
    await click('remount');
    await measureAgain();
    expectUnsaved();
  });

  it('keeps a deselected option unsaved when its controlled multiple select is mounted anew', async () => {
    stubSelectEntries();

    try {
      await open('controlled-multiple');
      await choose(1, false);
      await click('remount');
      await measureAgain();
      expectUnsaved();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('is clean when an edit is taken back before its field is mounted anew', async () => {
    await open('text');
    await edit('field', 'a');
    await edit('field', 'b');
    await click('remount');
    await measureAgain();
    expectClean();
  });

  it('is clean when an edited field is removed', async () => {
    await open('text');
    await edit('field', 'a');
    await click('toggle');
    await measureAgain();
    expectClean();
  });

  it('is clean when an edited field is disabled', async () => {
    await open('uncontrolled');
    await edit('field', 'a');
    ($('field') as HTMLInputElement).disabled = true;
    await measureAgain();
    expectClean();
  });

  it('ignores an edit in a dialog portaled out of the form', async () => {
    await open('portal', { start: '' });
    const field = document.body.querySelector('[data-testid="field"]') as HTMLInputElement;

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'n');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await measureAgain();
    expectClean();
  });

  it("calls the app's onInputCapture once, which may render at once", async () => {
    await open('capture');
    await edit('field', 'a');
    expect(log).toEqual(['capture']);
    await measureAgain();
    expectUnsaved();
  });

  it('is clean when a page re-sorts the options of a multiple select', async () => {
    stubSelectEntries();

    try {
      await open('controlled-multiple');
      await click('reorder');
      await measureAgain();
      expectClean();
      await choose(0, true);
      await choose(0, false);
      expectClean();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps a choice in a select unsaved after Back restored it', async () => {
    await open('uncontrolled-select', { remember: true });
    await edit('field', 'b');
    await leaveAndReturn();
    await measureAgain();
    expect(value('field')).toBe('b');
    expectUnsaved();
  });

  // The new element shows what was saved, under an unknown start.
  it('keeps an edit unsaved in a select mounted anew after a save, also when it is back at what was saved', async () => {
    await mount(page('Late'));
    await click('show');
    await edit('field', 'a');
    await submit();
    await answer(json(page('Late')));
    await click('show');
    await click('show');
    await edit('field', 'b');
    await edit('field', 'a');
    expectUnsaved();
  });

  const focus = () => act(async () => $('field').focus());
  /** A poll after `leaveAndReturn` or on a fresh page. */
  const pollAgain = async (kind: string, version: string) => {
    const before = server.length;

    await click('poll');
    await until(() => expect(server).toHaveLength(before + 1));
    await act(async () => server[before]!.answer(json(page('Kinds', { kind, version }))));
    await until(() => expect(value('version')).toBe(version));
  };

  it('keeps a choice restored by Back unsaved once the options it started among change', async () => {
    await open('uncontrolled-replaced', { remember: true, version: '1' });
    await edit('field', 'b');
    await leaveAndReturn();
    await pollAgain('uncontrolled-replaced', '2');
    await measureAgain();
    expect(value('field')).toBe('b');
    expectUnsaved();
  });

  it('keeps a choice in a list box unsaved after Back restored it', async () => {
    await open('list-box', { remember: true });
    await edit('field', 'b');
    await leaveAndReturn();
    await measureAgain();
    expect(value('field')).toBe('b');
    expectUnsaved();
  });

  it('is clean when a choice restored by Back is taken back', async () => {
    await open('uncontrolled-select', { remember: true });
    await edit('field', 'b');
    await leaveAndReturn();
    await edit('field', 'a');
    expectClean();
  });

  it('is clean when a choice restored by Back in StrictMode is taken back', async () => {
    await mount(page('Kinds', { kind: 'uncontrolled-select', remember: true }), undefined, true);
    await edit('field', 'b');
    await leaveAndReturn();
    expect(value('field')).toBe('b');
    await edit('field', 'a');
    expectClean();
  });

  it('starts a select that Back did not change over when its options change', async () => {
    await open('uncontrolled-replaced', { remember: true, version: '1' });
    await edit('note', 'm');
    await leaveAndReturn();
    await edit('note', 'n');
    await pollAgain('uncontrolled-replaced', '2');
    await measureAgain();
    // `a` is gone, and the next option took its place.
    expect(value('field')).toBe('b');
    expectClean();
  });

  it('keeps a value code set in a select unsaved when the option it started on goes away', async () => {
    await open('replaced', { version: '1', start: 'a' });
    await click('code');
    await measureAgain();
    await pollAgain('replaced', '2');
    await measureAgain();
    expect(value('field')).toBe('c');
    expectUnsaved();
  });

  it.each(['late-multiple', 'loading-multiple'])(
    'is clean when the options of a controlled multiple select arrive later (%s)',
    async (kind) => {
      stubSelectEntries();

      try {
        await open(kind, { version: '1' });
        await measureAgain();
        expectClean();
        await pollAgain(kind, '2');
        await measureAgain();
        expectClean();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('knows the start of a late select from its focus', async () => {
    await mount(page('Late'));
    await click('show');
    await focus();
    await edit('field', 'a');
    expectUnsaved();
    await edit('field', 'b');
    expectClean();
    expect(log).toContain('focus');
  });

  it("keeps a select unsaved that a component's own state changed, once focused and edited", async () => {
    await mount(page('Late'));
    await click('show');
    await focus();
    await act(async () => ($('field') as HTMLElement).blur());
    await click('own');
    await focus();
    await edit('field', 'b');
    await measureAgain();
    expectUnsaved();
  });

  it('keeps a late select of unknown start unsaved after reset(), also when focused after the edit', async () => {
    await mount(page('Late'));
    await click('show');
    await edit('field', 'a');
    await focus();
    await click('reset');
    await measureAgain();
    expect(value('field')).toBe('a');
    expectUnsaved();
  });

  it('is clean after reset() when a select code changed shows what it started on again', async () => {
    await open('rendered-select');
    await click('code');
    await edit('field', 'b');
    expectUnsaved();
    await click('reset');
    expect(value('field')).toBe('b');
    await measureAgain();
    expectClean();
  });

  it('is clean after reset() when an unchecked box was mounted anew', async () => {
    await open('checkbox', { start: 'on' });
    await click('field');
    await click('remount');
    await click('reset');
    await measureAgain();
    expectClean();
  });

  it('keeps a deselected option unsaved after reset() when its multiple select was mounted anew', async () => {
    stubSelectEntries();

    try {
      await open('controlled-multiple');
      await choose(1, false);
      await click('remount');
      await click('reset');
      await measureAgain();
      expectUnsaved();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps an edit unsaved after reset() when its field was mounted anew and still shows it', async () => {
    await open('text');
    await edit('field', 'a');
    await click('remount');
    await click('reset');
    await measureAgain();
    expectUnsaved();
  });

  it('is clean when an edited text is removed beside another of its name', async () => {
    await open('uncontrolled-tags');
    await edit('field', 'z');
    await act(async () => $('field').remove());
    await measureAgain();
    expectClean();
  });

  it('is clean when an edited text is removed beside another that shows the same', async () => {
    await open('uncontrolled-tags');
    await edit('field', 'y');
    await act(async () => $('field').remove());
    await measureAgain();
    expectClean();
  });

  it('is clean when an unchecked box is removed beside others of its name', async () => {
    await open('mixed-tags');
    const box = container.querySelector('input[value="b2"]') as HTMLInputElement;

    await act(async () => box.click());
    await act(async () => box.remove());
    await measureAgain();
    expectClean();
  });

  it('is clean when an unchecked box is then removed', async () => {
    await open('checkbox', { start: 'on' });
    await click('field');
    await click('toggle');
    await measureAgain();
    expectClean();
  });

  it('is clean when a box is replaced by one that shows its start again', async () => {
    await open('mixed-tags', { start: 'x' });
    const box = container.querySelector('input[value="b2"]') as HTMLInputElement;

    await act(async () => box.click());
    const fresh = box.cloneNode() as HTMLInputElement;

    fresh.checked = true;
    await act(async () => box.replaceWith(fresh));
    await measureAgain();
    expectClean();
  });

  it('keeps a value that code picks in an empty multiple select unsaved', async () => {
    stubSelectEntries();

    try {
      await open('multiple');
      ($('field') as HTMLSelectElement).options[1]!.selected = true;
      await measureAgain();
      expectUnsaved();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('is clean while a select shows a placeholder in a disabled optgroup', async () => {
    // As a browser does: an option of a disabled group is not submitted.
    vi.stubGlobal(
      'FormData',
      class extends FormData {
        constructor(form?: HTMLFormElement, submitter?: HTMLElement | null) {
          super(form, submitter);
          for (const select of form?.querySelectorAll<HTMLSelectElement>('select[name]') ?? []) {
            this.delete(select.name);
            for (const option of Array.from(select.options))
              if (option.selected && !option.closest('optgroup[disabled]')) this.append(select.name, option.value);
          }
        }
      },
    );

    try {
      await open('optgroup', { start: '' });
      await measureAgain();
      expectClean();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps typed text unsaved after reset() when a poll made it the default', async () => {
    await open('uncontrolled', { version: '1' });
    await edit('field', 'a');
    await click('poll');
    await until(() => expect(server).toHaveLength(1));
    await act(async () => server[0]!.answer(json(page('Kinds', { kind: 'uncontrolled', version: '2', start: 'a' }))));
    await until(() => expect(value('version')).toBe('2'));
    await click('reset');
    await measureAgain();
    expect(value('field')).toBe('a');
    expectUnsaved();
  });

  describe('after hydration', () => {
    beforeEach(reflectDefaultSelected);
    afterEach(forgetDefaultSelected);

    /** Renders on the server, lets `before` act on the markup as a user would, then hydrates. */
    const hydrate = async (kind: string, before: () => void = () => {}) => {
      const initial = page('Kinds', { kind });
      const Component = await resolve(initial.component);
      const app = (
        <MarmeonApp
          features={HISTORY}
          initialPage={initial}
          initialComponent={Component}
          resolve={resolve}
          routes={routes}
          confirm={ConfirmDialog}
        />
      );

      container.innerHTML = renderToString(app);
      before();
      await act(async () => void (root = hydrateRoot(container, app)));
    };

    it.each(['select', 'text', 'uncontrolled-select', 'radio', 'checkbox', 'textarea'])('is clean (%s)', async (kind) => {
      await hydrate(kind);
      await measureAgain();
      expectClean();
    });

    it('keeps a choice made before hydration unsaved', async () => {
      await hydrate('uncontrolled-select', () => void (($('field') as HTMLSelectElement).value = 'b'));
      await measureAgain();
      expect(value('field')).toBe('b');
      expectUnsaved();
    });

    it('keeps the first option picked in a hydrated controlled select unsaved', async () => {
      await hydrate('select');
      await edit('field', 'a');
      await measureAgain();
      expect(value('field')).toBe('a');
      expectUnsaved();
    });
  });
});

describe('the rows of a <Form remember>', () => {
  let stamps = 0;
  const rowsPage = (rows: string[], props: Record<string, unknown> = {}) => page('KeptRows', { rows, ...props });
  const checked = (id: string) => ($(id) as HTMLInputElement).checked;
  const kept = () => entries!.has('form:profile.update');
  /** The first write waits for the chunk with the rules for sensitive names. */
  const written = () => until(() => expect(kept()).toBe(true));
  const poll = async (rows: string[], props: Record<string, unknown> = {}) => {
    const before = server.length;
    const stamp = ++stamps;

    await click('poll');
    await until(() => expect(server).toHaveLength(before + 1));
    await act(async () => server[before]!.answer(json(rowsPage(rows, { ...props, stamp }))));
    await until(() => expect($('stamp').textContent).toBe(String(stamp)));
  };
  const leave = async () => {
    const before = server.length;

    await click('leave');
    await until(() => expect(server).toHaveLength(before + 1));
    await act(async () => server[before]!.answer(json({ ...page('People'), url: '/people' })));
    await until(() => expect($('people')).not.toBeNull());
  };
  const back = async () => {
    await act(async () => history.back());
    await until(() => expect($('note')).not.toBeNull());
  };
  const leaveAndReturn = async () => {
    await leave();
    await back();
  };
  /** An action reloads the page: its reload is answered, with other rows, after the page was left. */
  const reloadWhileAway = async (rows: string[], props: Record<string, unknown> = {}) => {
    const before = server.length;

    await click('act');
    await until(() => expect(server).toHaveLength(before + 1));
    await act(async () => server[before]!.answer(new Response('{}', { headers: { 'content-type': 'application/json' } })));
    await until(() => expect(server).toHaveLength(before + 2));
    await leave();
    await act(async () => server[before + 1]!.answer(json(rowsPage(rows, props))));
    await back();
  };
  const idValues = (...rows: string[]) => rows.map((id) => value(`id-${id}`));

  it.each([
    ['as elements, after a save', undefined, true],
    ['as a render function, after a save', 'function', true],
    ['as elements, before the first save', undefined, false],
    ['as a render function, before the first save', 'function', false],
  ])('restores an edit into its own row when a poll moved it and nothing was typed after (%s)', async (_case, as, saves) => {
    await mount(rowsPage(['a', 'b'], { as }));
    if (saves) {
      await click('row-a');
      await submit();
      await answer(json(rowsPage(['a', 'b'], { as })));
    }

    await click('row-b');
    await written();
    await poll(['b', 'c'], { as });
    await leaveAndReturn();
    expect([checked('row-b'), checked('row-c')]).toEqual([true, false]);
    expect(idValues('b', 'c')).toEqual(['b', 'c']);
  });

  it('remembers nothing when a poll changed only values', async () => {
    await mount(rowsPage(['a'], { version: '1' }));
    await submit();
    await answer(json(rowsPage(['a'], { version: '1' })));
    await poll(['a'], { version: '2' });
    // Long enough for a first write.
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
    expect(kept()).toBe(false);
  });

  it('keeps the page’s newer value beside remembered input', async () => {
    await mount(rowsPage(['a'], { version: '1' }));
    await type('note', 'q');
    await written();
    await poll(['a'], { version: '2' });
    await leaveAndReturn();
    expect([value('note'), value('version')]).toEqual(['q', '2']);
  });

  it('forgets an edit whose row a poll removed', async () => {
    await mount(rowsPage(['a', 'b'], { ids: 'none' }));
    await click('row-b');
    await written();
    await poll(['a'], { ids: 'none' });
    expect(kept()).toBe(false);
    await leaveAndReturn();
    expect([checked('row-a'), dirty()]).toEqual([false, false]);
  });

  it('never remembers a password shown as text whose row moved', async () => {
    const word = ['hunter', '2'].join('');

    await mount(rowsPage(['b'], { ids: 'none' }));
    await type('word-b', word);
    await click('show-b');
    await type('note', 'q');
    await written();
    await poll(['a', 'b'], { ids: 'none' });
    await type('note', 'q2');
    await leaveAndReturn();
    expect([value('note'), value('word-a'), value('word-b')]).toEqual(['q2', '', '']);
  });

  it('restores nothing into a row with another id', async () => {
    await mount(rowsPage(['a', 'b']));
    await click('row-b');
    await type('url-b', 'https://b.test');
    await type('note', 'q');
    await written();
    await reloadWhileAway(['b', 'c']);
    expect([checked('row-b'), checked('row-c'), value('url-b'), value('url-c')]).toEqual([false, false, '', '']);
    expect(idValues('b', 'c')).toEqual(['b', 'c']);
    expect(value('note')).toBe('q');
  });

  it('neither counts input it left out as unsaved nor keeps it', async () => {
    await mount(rowsPage(['a', 'b']));
    await click('row-b');
    await written();
    await reloadWhileAway(['b', 'c']);
    expect([checked('row-c'), dirty(), kept()]).toEqual([false, false, false]);
  });

  it('restores nothing into a row whose id stands outside the form element', async () => {
    await mount(rowsPage(['a', 'b'], { ids: 'outside' }));
    await click('row-b');
    await written();
    await reloadWhileAway(['b', 'c'], { ids: 'outside' });
    expect([checked('row-b'), checked('row-c')]).toEqual([false, false]);
    expect(idValues('b', 'c')).toEqual(['b', 'c']);
  });

  it.each([
    ['an id', ['a', 'b']],
    ['an empty id, as of a new row', ['a', '']],
  ])('restores a row whose id is the same (%s)', async (_case, rows) => {
    const edited = rows[1]!;

    await mount(rowsPage(rows));
    await click(`row-${edited}`);
    await type(`url-${edited}`, 'https://b.test');
    await written();
    await reloadWhileAway(rows);
    expect([checked(`row-${edited}`), value(`url-${edited}`)]).toEqual([true, 'https://b.test']);
  });

  it.each([
    ['a saved row’s edit, a blank row stands there', ['a', 'b'], ['a', '']],
    ['a blank row’s input, a saved row stands there', ['a', ''], ['a', 'b']],
  ])('restores nothing where one of the two rows has no id field (%s)', async (_case, rows, next) => {
    await mount(rowsPage(rows, { ids: 'saved' }));
    await click(`row-${rows[1]}`);
    await type(`url-${rows[1]}`, 'https://b.test');
    await written();
    await reloadWhileAway(next, { ids: 'saved' });
    expect([checked(`row-${next[1]}`), value(`url-${next[1]}`)]).toEqual([false, '']);
  });

  it('restores a row that refers to another record by an `id` of its own', async () => {
    await mount(page('Picked'));
    ($('product') as HTMLInputElement).value = '7';
    await type('note', '3');
    await written();
    await leaveAndReturn();
    expect([value('note'), value('product')]).toEqual(['3', '7']);
  });

  /** Edits row `b`, and takes the server's errors for the fields named. */
  const refuse = async (errors: Record<string, string[]>) => {
    await mount(rowsPage(['a', 'b'], { as: 'function' }));
    await click('row-b');
    await submit();
    await answer(json(rowsPage(['a', 'b'], { as: 'function', errors })));
    await written();
    await reloadWhileAway(['b', 'c'], { as: 'function' });
  };

  it('shows no error of a row it left out', async () => {
    await refuse({ 'rows.1.done': ['Taken.'], 'rows.1': ['Taken.'], note: ['Taken.'] });
    expect($('errors').textContent).toBe('note');
  });

  it('keeps no entry for the error of a row it left out', async () => {
    await refuse({ 'rows.1.done': ['Taken.'] });
    expect([$('errors').textContent, kept()]).toEqual(['', false]);
  });

  it.each([
    ['a declined question', true],
    ['a server error', false],
  ])('keeps the input of fields disabled for a request, after %s', async (_case, ask) => {
    await mount(page('Locked', ask ? { ask } : {}));
    await type('note', 'q');
    await written();
    if (ask) {
      await click('save');
      await until(() => expect(dialog()).not.toBeNull());
      await stay();
      await until(() => expect(log).toContain('finish'));
    } else {
      await submit();
      await answer(refused(500));
      await until(() => expect(failureDialog()).not.toBeNull());
      await closeFailure();
    }

    await leaveAndReturn();
    expect(value('note')).toBe('q');
  });

  it('keeps the input of a disabled field when another one is edited and taken back during the request', async () => {
    await mount(page('Locked'));
    await type('note', 'q');
    await written();
    await submit();
    await type('open', 'x');
    await type('open', '');
    await answer(refused(500));
    await until(() => expect(failureDialog()).not.toBeNull());
    await closeFailure();
    await leaveAndReturn();
    expect(value('note')).toBe('q');
  });

  it('never remembers a password that arrived with a poll and was shown as text before its first input', async () => {
    const word = ['hunter', '2'].join('');

    await mount(page('Pins', { rows: ['a', 'b'] }));
    const stamp = ++stamps;

    await click('poll');
    await until(() => expect(server).toHaveLength(1));
    await act(async () => server[0]!.answer(json(page('Pins', { rows: ['a', 'b', 'c'], stamp }))));
    await until(() => expect($('stamp').textContent).toBe(String(stamp)));
    await click('show-c');
    await type('word-c', word);
    await type('note', 'q');
    await written();
    await leaveAndReturn();
    expect([value('note'), value('word-c')]).toEqual(['q', '']);
  });

  it('never remembers a password that took another name before a waiting write ran', async () => {
    const word = ['hunter', '2'].join('');

    await mount(page('Pins', { rows: [] }));
    await type('pin', word);
    await type('note', 'q');
    await written();
    // A document's first write waits for the chunk with the rules: hold one back as that does.
    const waiting: Parameters<NonNullable<typeof entries>['set']>[] = [];
    const held = vi.spyOn(entries!, 'set').mockImplementation((...call) => void waiting.push(call));

    await type('note', 'q2');
    await click('shift');
    held.mockRestore();
    await act(async () => entries!.set(...waiting.at(-1)!));
    const entry = JSON.stringify(entries!.get('form:profile.update'));

    expect(entry).toContain('q2');
    expect(entry).not.toContain(word);
  });

  it('remembers a field that React put into the element of a password', async () => {
    await mount(page('Stepped', { step: 1 }));
    const stamp = ++stamps;

    await click('poll');
    await until(() => expect(server).toHaveLength(1));
    await act(async () => server[0]!.answer(json(page('Stepped', { step: 2, stamp }))));
    await until(() => expect($('stamp').textContent).toBe(String(stamp)));
    await type('email', 'ada@example.test');
    await type('note', 'q');
    await written();
    await leaveAndReturn();
    expect(value('email')).toBe('ada@example.test');
  });

  /** The entry as text, `undefined` where there is none. */
  const entry = () => String(JSON.stringify(entries!.get('form:profile.update')));
  /** Holds writes back, as the chunk with the rules for sensitive names holds back a document's first one. */
  const holdWrites = () => {
    const waiting: Parameters<NonNullable<typeof entries>['set']>[] = [];
    const held = vi.spyOn(entries!, 'set').mockImplementation((...call) => void waiting.push(call));

    return (pick: 'first' | 'last') => {
      held.mockRestore();

      return act(async () => entries!.set(...waiting.at(pick === 'first' ? 0 : -1)!));
    };
  };
  const card = ['4111', '1111', '1111', '1111'].join('');

  it('keeps the input of a field the app disables for a while, without a request of the form', async () => {
    await mount(page('Locked'));
    await type('note', 'q');
    await written();
    await click('busy');
    await click('busy');
    await leaveAndReturn();
    expect(value('note')).toBe('q');
  });

  it('keeps the input of a field that is still disabled when the page is left', async () => {
    await mount(page('Locked'));
    await type('note', 'q');
    await written();
    await click('busy');
    await leaveAndReturn();
    expect(value('note')).toBe('q');
  });

  it('keeps the input of a group of fields that is still disabled when the page is left', async () => {
    stubDisabledFieldsets();

    try {
      await mount(page('Grouped', { version: '1' }));
      await type('note', 'q');
      await written();
      await click('busy');
      await leaveAndReturn();
      expect([value('note'), checked('news')]).toEqual(['q', true]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps an unchecked box of a group of fields that is still disabled when the page is left', async () => {
    stubDisabledFieldsets();

    try {
      await mount(page('Grouped', { version: '1' }));
      await click('news');
      await written();
      await click('busy');
      await leaveAndReturn();
      expect(checked('news')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('leaves a disabled field as the page shows it when another one was edited before the page is left', async () => {
    stubDisabledFieldsets();

    try {
      await mount(page('Grouped', { version: '1' }));
      await click('busy');
      await type('open', 'x');
      await written();
      await leaveAndReturn();
      expect([value('open'), checked('news')]).toEqual(['x', true]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('follows an edited row although a row that is always disabled takes its place', async () => {
    await mount(rowsPage(['b', 'locked']));
    await click('row-b');
    await written();
    await poll(['locked', 'b']);
    await leaveAndReturn();
    expect([checked('row-locked'), checked('row-b')]).toEqual([false, true]);
  });

  it('keeps the input of a disabled field when another one is edited and taken back meanwhile', async () => {
    await mount(page('Locked'));
    await type('note', 'q');
    await written();
    await click('busy');
    await type('open', 'x');
    await type('open', '');
    await click('busy');
    await leaveAndReturn();
    expect(value('note')).toBe('q');
  });

  it('writes a page’s newer value beside a field that is always disabled', async () => {
    await mount(page('Grouped', { version: '1' }));
    await type('note', 'q');
    await written();
    const stamp = ++stamps;

    await click('poll');
    await until(() => expect(server).toHaveLength(1));
    await act(async () => server[0]!.answer(json(page('Grouped', { version: '2', stamp }))));
    await until(() => expect($('stamp').textContent).toBe(String(stamp)));
    expect(entry()).toContain('["version","2"]');
  });

  it('keeps the errors as they are now while a field is disabled', async () => {
    stubDisabledFieldsets();

    try {
      await mount(page('Grouped', { version: '1', errors: { note: ['Taken.'] } }));
      await type('note', 'q');
      await written();
      await click('busy');
      await click('clear');
      expect((entries!.get('form:profile.update') as { errors: object }).errors).toEqual({});
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('writes input at the end of a request that began before its first write could run', async () => {
    await mount(page('Locked'));
    const write = holdWrites();

    await type('note', 'q');
    await submit();
    // The held write runs now, with the field disabled: it keeps nothing.
    await write('last');
    await answer(refused(500));
    await until(() => expect(failureDialog()).not.toBeNull());
    await closeFailure();
    await leaveAndReturn();
    expect(value('note')).toBe('q');
  });

  it('remembers nothing when a poll changed only values after input was saved', async () => {
    await mount(rowsPage(['a'], { version: '1' }));
    await type('note', 'q');
    await written();
    await submit();
    await answer(json(rowsPage(['a'], { version: '1' })));
    await poll(['a'], { version: '2' });
    expect(kept()).toBe(false);
  });

  it('holds the input of a disabled field while the request is open', async () => {
    await mount(page('Locked'));
    await type('note', 'q');
    await written();
    await submit();
    expect(entry()).toContain('["note","q"]');
  });

  it('never remembers a password shown as text whose row moved to another number in its name', async () => {
    const word = ['hunter', '2'].join('');

    await mount(page('Pins', { rows: ['b'], flat: true }));
    await type('word-b', word);
    await click('show-b');
    await type('note', 'q');
    await written();
    const stamp = ++stamps;

    await click('poll');
    await until(() => expect(server).toHaveLength(1));
    await act(async () => server[0]!.answer(json(page('Pins', { rows: ['a', 'b'], flat: true, stamp }))));
    await until(() => expect($('stamp').textContent).toBe(String(stamp)));
    await type('note', 'q2');
    expect(entry()).toContain('q2');
    expect(entry()).not.toContain(word);
  });

  it('never remembers a password a child opened and showed as text before its first input', async () => {
    const word = ['hunter', '2'].join('');

    await mount(page('Opens'));
    await click('add');
    await click('show-late');
    await type('word-late', word);
    await type('note', 'q');
    await written();
    expect(entry()).toContain('["note","q"]');
    expect(entry()).not.toContain(word);
  });

  it('keeps the ids only of rows it keeps a field of', async () => {
    await mount(page('Tokens'));
    await type('note', 'q');
    await written();
    expect((entries!.get('form:profile.update') as { ids: unknown }).ids).toEqual([['rows[0]', 'a']]);
  });

  it.each([
    ['leaves out', undefined, false],
    ['keeps, named by include,', true, true],
  ])('%s a card detail whose name says nothing', async (_case, include, there) => {
    await mount(page('Opens', { card: true, ...(include ? { include } : {}) }));
    await click('add');
    await type('ref', card);
    await type('note', 'q');
    await written();
    expect(entry()).toContain('["note","q"]');
    expect(entry().includes(card)).toBe(there);
  });

  it('leaves out a card detail that arrived while a write waited', async () => {
    await mount(page('Opens', { card: true }));
    await type('note', 'q');
    await written();
    const write = holdWrites();

    await type('note', 'q2');
    await click('add');
    ($('ref') as HTMLInputElement).value = card;
    await write('first');
    expect(entry()).toContain('q2');
    expect(entry()).not.toContain(card);
  });

  it('leaves out a card detail that no longer says so when the waiting write runs', async () => {
    await mount(page('Opens', { card: true }));
    await click('add');
    await type('note', 'q');
    await written();
    const write = holdWrites();

    await type('ref', card);
    $('ref').removeAttribute('autocomplete');
    await write('last');
    expect(entry()).toContain('["note","q"]');
    expect(entry()).not.toContain(card);
  });

  it.each([
    ['empty when kept, missing on return', 'hidden', 'saved'],
    ['missing when kept, empty on return', 'saved', 'hidden'],
  ])('restores a row whose id field is %s', async (_case, ids, next) => {
    await mount(rowsPage(['a', ''], { ids }));
    await click('row-');
    await written();
    await reloadWhileAway(['a', ''], { ids: next });
    expect(checked('row-')).toBe(true);
  });

  it('keeps the errors of row 10 when only row 1 has another id', async () => {
    const rows = Array.from({ length: 11 }, (_, index) => `r${index}`);
    const errors = { 'rows.1.done': ['Taken.'], 'rows.10.done': ['Taken.'] };

    await mount(rowsPage(rows, { as: 'function' }));
    await click('row-r10');
    await submit();
    await answer(json(rowsPage(rows, { as: 'function', errors })));
    await written();
    await reloadWhileAway(rows.with(1, 'x'), { as: 'function' });
    expect([$('errors').textContent, checked('row-r10')]).toEqual(['rows.10.done', true]);
  });

  it('restores a row whose visible id field was changed', async () => {
    await mount(rowsPage(['a'], { ids: 'visible' }));
    await type('id-a', 'z');
    await click('row-a');
    await written();
    await reloadWhileAway(['a'], { ids: 'visible' });
    expect([value('id-a'), checked('row-a')]).toEqual(['z', true]);
  });
});

describe('a validating form after a submit', () => {
  /** The live checks asked for so far, by the fields they name. */
  let checks: string[];
  /** Where each of them went. */
  let asks: string[];

  beforeEach(() => {
    checks = [];
    asks = [];
    const submits = vi.mocked(window.fetch).getMockImplementation()!;

    vi.mocked(window.fetch).mockImplementation((input, init) => {
      const fields = new Headers(init?.headers).get(VALIDATE_HEADER);

      if (fields === null) return submits(input, init);
      checks.push(fields);
      asks.push(new URL(String(input), location.href).pathname);

      return new Promise<Response>(() => {});
    });
  });

  const leave = (id = 'name') => act(async () => void $(id).dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
  /** Long enough for a check that was going to be asked: its code loads on the form's first use. */
  const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 50))));
  const save = async (props: Record<string, unknown>) => {
    await mount(page('Validated', { name: 'Ada' }));
    await type('name', 'Mine');
    await submit();
    await answer(json(page('Validated', props)));
  };

  it('asks nothing when a field typed into before a success is left, and checks it once typed into again', async () => {
    await save({ name: 'Mine' });
    await leave();
    await settle();
    expect(log).toEqual(['success', 'finish']);
    expect(checks).toEqual([]);
    await type('name', 'Again');
    await leave();
    await until(() => expect(checks).toEqual(['name']));
  });

  it('checks a field typed into during the request when it is left after the success', async () => {
    await mount(page('Validated', { name: 'Ada' }));
    await type('name', 'Mine');
    await submit();
    await type('name', 'Later');
    await answer(json(page('Validated', { name: 'Mine' })));
    await leave();
    await until(() => expect(checks).toEqual(['name']));
    expect(log).toEqual(['success', 'finish']);
  });

  it('checks a field typed into before a second submit from onSuccess once that one failed, never beside it', async () => {
    await mount(page('ResubmitsLive', { name: 'Ada' }));
    await submit();
    await type('name', 'Later');
    await settle();
    const asked = checks.length;

    await act(async () => server[0]!.answer(json(page('ResubmitsLive', { name: 'Ada' }))));
    await until(() => expect(server).toHaveLength(2));

    await settle();
    expect(checks).toHaveLength(asked);
    await act(async () => server[1]!.fail());
    await until(() => expect(log.filter((entry) => entry === 'finish')).toHaveLength(2));
    await leave();
    await until(() => expect(checks).toHaveLength(asked + 1));
  });

  it.each([
    ['that onSuccess then empties', 'ValidatedEmptied'],
    ['with resetOnSuccess', 'ValidatedCreate'],
  ])('asks nothing when a field typed into during the request %s is left', async (_case, view) => {
    await mount(page(view, { name: '' }));
    await type('name', 'Mine');
    await submit();
    await type('name', 'Later');
    await answer(json(page(view, { name: '' })));
    await leave();
    await settle();
    expect(log).toEqual(['success', 'finish']);
    expect(value('name')).toBe('');
    expect(checks).toEqual([]);
  });

  it('still asks when the field is left after a conflict', async () => {
    await save({ name: 'Ada', _conflict: { message: 'Edited by Ada.' } });
    await leave();
    await until(() => expect(checks).toEqual(['name']));
    expect(log).toEqual(['conflict', 'finish']);
  });

  it('still asks when the field is left after a rejected submit', async () => {
    await save({ name: 'Ada', errors: { name: ['Taken.'] } });
    await leave();
    await until(() => expect(checks).toEqual(['name']));
  });

  /** `useForm`: sends `Mine`, types into `id` while the request is under way, answers with a success. */
  const saveHookWhileTyping = async (view: string, id: string) => {
    await mount(page(view, { name: 'Ada' }));
    await type(id, 'Mine');
    await submit();
    await type(id, 'Later');
    await answer(json(page(view, { name: 'Ada' })));
    expect(log).toEqual(['success', 'finish']);
  };

  it('checks a field typed into during the request when it is left after the success (useForm)', async () => {
    await saveHookWhileTyping('HookValidated', 'name');
    await leave();
    await until(() => expect(checks).toEqual(['name']));
  });

  it('checks a nested field typed into during the request when it is left after the success (useForm)', async () => {
    await saveHookWhileTyping('HookValidated', 'city');
    await leave('city');
    await until(() => expect(checks).toEqual(['address']));
  });

  it('asks nothing when a saved field is left (useForm)', async () => {
    await mount(page('HookValidated', { name: 'Ada' }));
    await type('name', 'Mine');
    await submit();
    await answer(json(page('HookValidated', { name: 'Ada' })));
    await leave();
    await settle();
    expect(log).toEqual(['success', 'finish']);
    expect(checks).toEqual([]);
  });

  it('asks nothing when a field typed into during the request that onSuccess resets is left (useForm)', async () => {
    await saveHookWhileTyping('HookValidatedReset', 'name');
    expect(value('name')).toBe('Ada');
    await leave();
    await settle();
    expect(checks).toEqual([]);
  });

  it('never checks beside a second submit from onSuccess, and checks once that one failed (useForm)', async () => {
    await mount(page('HookResubmitsLive', { name: 'Ada' }));
    await submit();
    await type('name', 'Later');
    await settle();
    const asked = checks.length;

    await act(async () => server[0]!.answer(json(page('HookResubmitsLive', { name: 'Ada' }))));
    await until(() => expect(server).toHaveLength(2));

    await settle();
    expect(checks).toHaveLength(asked);
    await act(async () => server[1]!.fail());
    await until(() => expect(finishes()).toBe(2));
    await leave();
    await until(() => expect(checks).toHaveLength(asked + 1));
  });

  /** Types into the field while a submit is under way, and returns how many checks were asked by then. */
  const submitAndType = async () => {
    await submit();
    await type('name', 'Later');
    await settle();

    return checks.length;
  };
  /** A first submit the server rejects, so the field shows an error. */
  const rejectName = async (view: string) => {
    await mount(page(view, { name: 'Ada' }));
    await submit();
    await answer(json(page(view, { name: 'Ada', errors: { name: ['Taken.'] } })));
    expect($('errors').textContent).toBe('Taken.');
    log.length = 0;
  };
  const toPeople = async () => {
    await answer(json({ ...page('People'), url: '/people' }));
    await settle();
    expect($('name')).toBeNull();
    expect(log).toEqual(['success', 'finish']);
  };

  it('asks nothing for a form that left the page with its success (useForm, change)', async () => {
    await mount(page('HookChecks', { name: 'Ada', on: 'change' }));
    const asked = await submitAndType();

    await toPeople();
    expect(checks).toHaveLength(asked);
  });

  it('asks nothing for a form with an earlier error that left the page (useForm, blur)', async () => {
    await rejectName('HookChecks');
    const asked = await submitAndType();

    await toPeople();
    expect(checks).toHaveLength(asked);
  });

  it('checks no field against the record the form no longer saves to (useForm)', async () => {
    await mount(page('HookItem', { id: 1, name: 'Ada' }));
    const asked = await submitAndType();

    await answer(json({ ...page('HookItem', { id: 2, name: 'Ada' }), url: '/items/2/edit' }));
    await until(() => expect(asks.slice(asked)).toContain('/items/2'));
    await settle();
    expect(asks.slice(asked)).not.toContain('/items/1');
  });

  it('checks a field that showed an error before the success only once it is left (useForm)', async () => {
    await rejectName('HookChecks');
    const asked = await submitAndType();

    await answer(json(page('HookChecks', { name: 'Ada' })));
    await settle();
    expect($('errors').textContent).toBe('none');
    expect(checks).toHaveLength(asked);
    await leave();
    await until(() => expect(checks).toHaveLength(asked + 1));
  });

  it('checks a field setData dropped during the request when it is left after the success (useForm)', async () => {
    await mount(page('HookDrops', { name: 'Ada' }));
    await submit();
    await click('drop');
    await answer(json(page('HookDrops', { name: 'Ada' })));
    await leave('note');
    await until(() => expect(checks).toEqual(['note']));
  });
});
