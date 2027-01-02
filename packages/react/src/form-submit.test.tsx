// @vitest-environment happy-dom
// @vitest-environment-options { "url": "https://app.test/users/1/edit" }
import { loadHistoryFallback } from '@marmeon/http/client/adapter';
import type { RouteManifest } from '@marmeon/http/page';
import { ERROR_HEADER, PAGE_HEADER, type PageObject, PROTOCOL_VERSION, VALIDATE_HEADER } from '@marmeon/http/protocol';
import { act, createElement, useLayoutEffect, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarmeonApp, usePage, useRouter } from './app.tsx';
import { ConfirmDialog } from './confirm.tsx';
import { Form } from './form.tsx';
import { Link } from './link.tsx';
import { resolveModulePages, type Layout, type LayoutProps, type PageComponent } from './pages.ts';
import { useBlocker, useGuard } from './state.ts';
import { until } from './test-helpers/settle.ts';
import { usePendingSubmissions } from './use-action.ts';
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
  // `unknown`: on `<Form>` the prop also has to take what the DOM's `onError` of a form gets.
  onError: (errors: unknown) => {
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

/** Which polled page is on screen. */
function Stamp({ stamp }: { stamp: number | undefined }) {
  return <p data-testid="stamp">{stamp}</p>;
}

/** What a poll can change of a saved form, beside what only the user or the app's own code changes; `pick` is both's. */
function Polled({ name, version, title, stamp }: { name: string; version: string; title: string; stamp?: number }) {
  const router = useRouter();
  const [pick, setPick] = useState('none');

  return (
    <Form route="profile.update" guard data-testid="form" {...callbacks}>
      {(form) => (
        <>
          <Stamp stamp={stamp} />
          <input type="hidden" name="version" value={version} data-testid="version" />
          <input name="title" value={title} readOnly data-testid="title" />
          <input name="name" defaultValue={name} data-testid="name" />
          <input type="hidden" name="pick" value={`${pick}@${version}`} />
          <button type="button" data-testid="pick" onClick={() => setPick('mine')} />
          <button type="button" data-testid="poll" onClick={() => void router.reload({ async: true })} />
          <p data-testid="dirty-fields">
            {['version', 'title', 'name', 'pick'].filter((field) => form.isDirty(field as never)).join(',')}
          </p>
          <button type="submit" data-testid="save" />
        </>
      )}
    </Form>
  );
}

/** A hidden field its own layout effect writes. */
function Echo({ text }: { text: string }) {
  const field = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    field.current!.value = text;
  }, [text]);

  return <input type="hidden" name="echo" ref={field} />;
}

/** Hidden fields a page may not move the saved start of, beside `code`, which it may. */
function Hidden({
  code = '1',
  echo = '1',
  off = '0',
  locked = false,
  added = false,
  removed = false,
  stamp,
}: {
  code?: string;
  echo?: string;
  off?: string;
  locked?: boolean;
  added?: boolean;
  removed?: boolean;
  stamp?: number;
}) {
  const router = useRouter();

  return (
    <Form route="profile.update" guard data-testid="form" {...callbacks}>
      {(form) => (
        <>
          <Stamp stamp={stamp} />
          <input type="hidden" name="anchor" data-testid="anchor" />
          <input type="hidden" name="code" value={code} />
          <Echo text={echo} />
          <input type="hidden" name="news" value={off} />
          <input type="checkbox" name="news" value="1" />
          <input type="hidden" name="token" value="0" disabled={locked} />
          {added && <input type="hidden" name="added" value="1" />}
          {!removed && <input type="hidden" name="removed" value="1" />}
          <button type="button" data-testid="poll" onClick={() => void router.reload({ async: true })} />
          <p data-testid="dirty-fields">
            {['code', 'echo', 'news', 'token', 'added', 'removed'].filter((field) => form.isDirty(field as never)).join(',')}
          </p>
          <button type="submit" data-testid="save" />
        </>
      )}
    </Form>
  );
}

/** A record under a hidden id, beside what a page can change of the rest: a box, a default, rows, list ids. */
function Records({
  id = 'a',
  approved = true,
  note = 'Ada',
  ticks = [],
  marks = [],
  links = ['a'],
  released = false,
  moved = false,
  flag = false,
  frozen = false,
  stamp,
}: {
  id?: string;
  approved?: boolean;
  note?: string;
  ticks?: string[];
  marks?: string[];
  links?: string[];
  released?: boolean;
  moved?: boolean;
  flag?: boolean;
  frozen?: boolean;
  stamp?: number;
}) {
  const router = useRouter();
  const [marked, setMarked] = useState('none');
  // What the app's own state does to a row: `b` locked or nameless until a page releases it, or whichever row is second locked.
  const [hold, setHold] = useState<'lock' | 'unname' | 'second'>();
  const holds = (kind: 'lock' | 'unname', row: string) => hold === kind && row === 'b' && !released;

  return (
    <Form route="profile.update" guard data-testid="form" {...callbacks}>
      <Stamp stamp={stamp} />
      <input type="hidden" name="anchor" data-testid="anchor" />
      <input type="hidden" name="id" value={id} />
      <input type="checkbox" name={moved ? undefined : 'pick'} data-testid="named" />
      <input type="checkbox" name={moved ? 'pick' : undefined} data-testid="nameless" />
      <input type="checkbox" name="flag" checked={flag} onChange={() => {}} />
      <input type="checkbox" name="spare" disabled={frozen} />
      <input key={String(approved)} type="checkbox" name="approved" defaultChecked={approved} data-testid="approved" />
      <input name="note" defaultValue={note} data-testid="note" />
      {ticks.map((row, index) => (
        <input
          key={row}
          type="checkbox"
          name={holds('unname', row) ? undefined : `ticks[${index}]`}
          disabled={holds('lock', row) || (hold === 'second' && index === 1)}
          data-testid={`tick-${row}`}
        />
      ))}
      {marks.map((row, index) => (
        // Keyed and named by position.
        <input key={index} type="hidden" name={['first', 'second'][index]} value={row === marked ? 'mine' : 'saved'} />
      ))}
      {links.map((link, index) => (
        <input key={link} type="hidden" name={`links[${index}][id]`} value={link} />
      ))}
      <button type="button" data-testid="mark" onClick={() => setMarked('b')} />
      <button type="button" data-testid="lock" onClick={() => setHold('lock')} />
      <button type="button" data-testid="unname" onClick={() => setHold('unname')} />
      <button type="button" data-testid="second" onClick={() => setHold('second')} />
      <button type="button" data-testid="poll" onClick={() => void router.reload({ async: true })} />
      <button type="submit" data-testid="save" />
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

const People = () => <h1 data-testid="people">People</h1>;

const pages: Record<string, PageComponent> = {
  Hook,
  Ignores,
  Tags,
  Versioned,
  Polled,
  Hidden,
  Records,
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

async function mount(initial: PageObject, layout?: Layout) {
  const Component = await resolve(initial.component);

  root = createRoot(container);
  await act(async () =>
    root.render(
      <MarmeonApp
        features={HISTORY}
        initialPage={initial}
        initialComponent={Component}
        resolve={resolve}
        routes={routes}
        confirm={ConfirmDialog}
        {...(layout ? { layout: () => layout } : {})}
      />,
    ),
  );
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
let stamps = 0;
/** A partial reload from the view's `poll` button, answered with the page `view` of `props`; returns once that page is shown. */
const poll = async (view: string, props: Record<string, unknown>) => {
  const before = server.length;
  const stamp = ++stamps;

  await click('poll');
  await until(() => expect(server).toHaveLength(before + 1));
  await act(async () => server[before]!.answer(json(page(view, { ...props, stamp }))));
  await until(() => expect($('stamp').textContent).toBe(String(stamp)));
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

describe('a page that changes a saved <Form>', () => {
  /** Opens the view and saves it, so the form has a saved start of its own. */
  const save = async (view: string, props: Record<string, unknown> = {}) => {
    await mount(page(view, props));
    await submit();
    await answer(json(page(view, props)));
    expect(dirty()).toBe(false);
  };
  /** An `input` event that changes no named value: the form measures again. */
  const measureAgain = () => act(async () => $('anchor').dispatchEvent(new Event('input', { bubbles: true })));
  const shown = { name: 'Ada', version: '1', title: 'Engineer' };

  it.each([
    ['after', 'is clean', false],
    ['before', 'still asks', true],
  ])('with text typed %s a poll raised a hidden field and then taken back, %s', async (when, _outcome, asks) => {
    await save('Polled', shown);
    if (when === 'before') await type('name', 'Mine');
    await poll('Polled', { ...shown, version: '2' });
    await type('name', 'Mine');
    expect($('dirty-fields').textContent).toBe(asks ? 'version,name,pick' : 'name');
    await type('name', 'Ada');
    expect(dirty()).toBe(asks);
    expect(unloadAsks()).toBe(asks);
  });

  it("keeps a hidden field that the app's own state changed unsaved, and follows nothing of a later poll", async () => {
    await save('Polled', shown);
    await click('pick');
    await poll('Polled', { ...shown, version: '2' });
    await type('name', 'Ada');
    expect($('dirty-fields').textContent).toBe('version,pick');
    expect(unloadAsks()).toBe(true);
  });

  it('still asks after a poll changed a visible field the page controls', async () => {
    await save('Polled', shown);
    await poll('Polled', { ...shown, title: 'Manager' });
    await type('name', 'Ada');
    expect($('dirty-fields').textContent).toBe('title');
  });

  it.each([
    ['for a field the page adds, and for the others it changed', { added: true }, 'code,added'],
    ['for a field the page removes, and for the others it changed', { removed: true }, 'code,removed'],
    ['for a field that shares its name with a checkbox, and for the others the page changed', { off: '9' }, 'code,news'],
    ['for a field its own layout effect writes, not for another the page changed', { echo: '2' }, 'echo'],
  ])('asks %s', async (_case, changed, asked) => {
    await save('Hidden');
    await poll('Hidden', { ...changed, code: '2' });
    await measureAgain();
    expect($('dirty-fields').textContent).toBe(asked);
    expect(unloadAsks()).toBe(true);
  });

  it('still asks after a poll disabled a hidden field', async () => {
    await save('Hidden');
    await poll('Hidden', { locked: true });
    await measureAgain();
    expect($('dirty-fields').textContent).toBe('token');
    expect(unloadAsks()).toBe(true);
  });

  it('follows nothing in a form that was never saved', async () => {
    await mount(page('Polled', shown));
    await poll('Polled', { ...shown, version: '2' });
    await poll('Polled', { ...shown, version: '2', title: 'Manager' });
    await type('name', 'Ada');
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  it('follows a list id that a poll changes while nothing is unsaved', async () => {
    await save('Records');
    await poll('Records', { links: ['z'] });
    await measureAgain();
    expect(dirty()).toBe(false);
    expect(unloadAsks()).toBe(false);
  });

  type Act = () => Promise<unknown>;
  const none: Act = async () => {};
  const rows = { ticks: ['a', 'b'] };
  const shifted = { id: 'b', ticks: ['b', 'c'] };
  const releases = { ...shifted, released: true };
  const held = (button: string) => async () => {
    await click('tick-b');
    await click(button);
  };

  it.each<[string, Record<string, unknown>, Act, Act, Record<string, unknown>, Act]>([
    ['shifts rows onto what the saved ones held', rows, () => click('tick-a'), () => click('tick-b'), shifted, none],
    ['takes away a row whose tick was saved', rows, () => click('tick-a'), none, shifted, none],
    [
      "moves hidden fields, one marked by the app's own state",
      { marks: ['a', 'b'] },
      none,
      () => click('mark'),
      { marks: ['b', 'c'] },
      none,
    ],
    ['shows another record, whose box is then ticked', {}, none, none, { id: 'b', approved: false }, () => click('approved')],
    // The field keeps its text; only what the markup starts it with is the other record's.
    ['changes only the default of a field', {}, () => type('note', 'Mine'), none, { id: 'b', note: 'Grace' }, none],
    ['releases the locked box of a row as it shifts', rows, () => click('tick-a'), held('lock'), releases, none],
    ['names the nameless box of a row as it shifts', rows, () => click('tick-a'), held('unname'), releases, none],
    ['shifts rows under a lock that stays with the second place', rows, () => click('tick-a'), held('second'), shifted, none],
    [
      'gives the name of a saved box to a nameless one',
      {},
      () => click('named'),
      () => click('nameless'),
      { id: 'b', moved: true },
      none,
    ],
    ['ticks a box it controls', {}, none, none, { id: 'b', flag: true }, none],
    ['disables an unticked box', {}, none, none, { id: 'b', frozen: true }, none],
  ])('follows nothing that hides an edit when a poll %s', async (_case, props, saved, edit, next, after) => {
    await mount(page('Records', props));
    await saved();
    await submit();
    await answer(json(page('Records', props)));
    await edit();
    await poll('Records', next);
    await after();
    await measureAgain();
    expect(dirty()).toBe(true);
    expect(unloadAsks()).toBe(true);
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
