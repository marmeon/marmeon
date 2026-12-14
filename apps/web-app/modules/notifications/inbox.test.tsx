// @vitest-environment happy-dom
import type { RouteManifest } from '@marmeon/http/page';
import { Catalog } from '@marmeon/i18n/messages';
import { usePage } from '@marmeon/react';
import { TestRouter } from '@marmeon/react/testing';
import { act, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../lang/en.ts';
import notificationsLang from './lang/en.ts';
import Index from './views/Index.tsx';

// The inbox in `<TestRouter>`: an action reloads the list and the bell, and the test answers that reload.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Item = { id: string; title: string; body: string; at: string; read: boolean };
type Props = { notifications: { data: Item[]; meta: { nextCursor: string | null } }; bell: { unread: number } };

const View = Index as unknown as ComponentType<Props>;

function InboxPage() {
  return <View {...usePage<Props>().props} />;
}

const routes: RouteManifest = {
  'notifications.index': { method: 'get', path: '/notifications' },
  'notifications.read': { method: 'post', path: '/notifications/:notification/read' },
};
const catalog = new Catalog({ fallback: 'en' }).add('en', 'app', app).add('en', 'notifications', notificationsLang);
const item = (id: string, title: string, read: boolean): Item => ({ id, title, body: '', at: '2026-01-01T10:00:00.000Z', read });
const props: Props = {
  notifications: { data: [item('n1', 'First', false), item('n2', 'Second', false)], meta: { nextCursor: null } },
  bell: { unread: 2 },
};

let root: Root;
let container: HTMLElement;

afterEach(async () => {
  await act(async () => root.unmount());
});

const titles = () => [...container.querySelectorAll('li strong')].map((title) => title.textContent);
const unread = () =>
  [...container.querySelectorAll('li:not([data-read])')].map((row) => row.querySelector('strong')!.textContent);
const flush = () => act(async () => {});
const until = (check: () => void) =>
  vi.waitFor(
    async () => {
      await flush();
      check();
    },
    { timeout: 4_000 },
  );

describe('the notification inbox', () => {
  it('marks a notification read at once, then shows what the server sends for the list and the bell', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const reloads: unknown[] = [];

    container = document.createElement('div');
    document.body.replaceChildren(container);
    root = createRoot(container);
    await act(async () =>
      root.render(
        <TestRouter
          page={{ url: '/notifications', locale: 'en', props }}
          routes={routes}
          catalog={catalog}
          actions={{ 'notifications.read': { kind: 'data', data: { read: 'n1' } } }}
          reload={async (request) => {
            reloads.push(request);
            await gate;

            // A notification came while the action ran: the reload brings it.
            return {
              notifications: {
                data: [item('n3', 'Third', false), item('n1', 'First', true), item('n2', 'Second', false)],
                meta: { nextCursor: null },
              },
              bell: { unread: 2 },
            };
          }}
        >
          <InboxPage />
        </TestRouter>,
      ),
    );
    await act(async () => container.querySelector<HTMLElement>('[data-notification="n1"] button')!.click());
    await until(() => expect(reloads).toEqual([{ only: ['notifications', 'bell'] }]));
    expect(unread()).toEqual(['Second']);
    await act(async () => release());
    await until(() => expect(titles()).toEqual(['Third', 'First', 'Second']));
    expect(unread()).toEqual(['Third', 'Second']);
  });
});
