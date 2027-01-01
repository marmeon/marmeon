import { describe, expect, it } from 'vitest';
import { collectRouteReferences } from './route-references.ts';

const NAMES = [
  'auth.login',
  'auth.logout',
  'user-profile.edit',
  'user-profile.links.destroy',
  'user-profile.me',
  'user-profile.show',
  'user-profile.update',
];

function collect(code: string, filename = 'modules/demo/views/Page.tsx') {
  const { references, problems } = collectRouteReferences(code, filename, { names: NAMES });

  return {
    names: [...new Set(references.map((reference) => reference.name))].sort(),
    problems: problems.map((problem) => problem.message),
  };
}

describe('collectRouteReferences', () => {
  it('collects the names written out at the sinks: <Link route>, route() of useRoute(), useForm(name, …)', () => {
    const { names, problems } = collect(`
      import { Link, useForm, useRoute } from '@marmeon/react';
      export default function Page({ profile, isOwn }: Props) {
        const route = useRoute();
        const form = useForm('user-profile.update', { name: '' }, { params: { user: profile.id } });
        return (
          <form action={route('auth.login')}>
            <Link route="user-profile.show" params={{ user: profile.id }}>{profile.name}</Link>
            <Link route={isOwn ? 'user-profile.edit' : \`user-profile.me\`}>me</Link>
            <Link href="/elsewhere">no route</Link>
          </form>
        );
      }
    `);

    expect(problems).toEqual([]);
    expect(names).toEqual(['auth.login', 'user-profile.edit', 'user-profile.me', 'user-profile.show', 'user-profile.update']);
  });

  it('collects the route of useQueryState(name, …) — its page needs its pattern', () => {
    const { names, problems } = collect(`
      import { useQueryState } from '@marmeon/react';
      export default function People() {
        const [query, setQuery] = useQueryState('user-profile.show', { only: ['people'], debounceMs: 300 });
        return null;
      }
    `);

    expect(problems).toEqual([]);
    expect(names).toEqual(['user-profile.show']);
    expect(
      collect(`import { useQueryState } from '@marmeon/react'; export const X = ({ name }) => useQueryState(name);`).problems[0],
    ).toContain('useQueryState()');
  });

  it('collects a layer link’s route — `layer` is a flag, never a name', () => {
    const { names, problems } = collect(`
      import { Link } from '@marmeon/react';
      export default function Page({ profile, asLayer }: Props) {
        return (
          <>
            <Link route="user-profile.edit" params={{ user: profile.id }} layer>Edit</Link>
            <Link route="user-profile.show" params={{ user: profile.id }} layer={asLayer}>Show</Link>
          </>
        );
      }
    `);

    expect(problems).toEqual([]);
    expect(names).toEqual(['user-profile.edit', 'user-profile.show']);
  });

  it('follows import aliases, namespace imports, as const and const bindings in the module', () => {
    const { names, problems } = collect(`
      import { Link as L, useRoute as useUrl } from '@marmeon/react';
      import * as B from '@marmeon/react';
      const LOGOUT = 'auth.logout' as const;
      const TABS = { edit: 'user-profile.edit', show: 'user-profile.show' } as const;
      export function Nav({ tab }: { tab: keyof typeof TABS }) {
        const url = useUrl();
        const login = ('auth.login' satisfies string);
        void B.useForm(LOGOUT, {});
        return <><L route={TABS[tab]} /><B.Link route={TABS.edit} /><a href={url(login)} />{B.useRoute()('user-profile.me')}</>;
      }
    `);

    expect(problems).toEqual([]);
    expect(names).toEqual(['auth.login', 'auth.logout', 'user-profile.edit', 'user-profile.me', 'user-profile.show']);
  });

  it('ignores look-alikes: other packages, shadowed names, useForm(initial), type-only imports', () => {
    const { names, problems } = collect(`
      import { Link } from 'react-router';
      import { useForm as form, type Link as TypeOnly } from '@marmeon/react';
      import { useRoute } from '@marmeon/react';
      export function A({ route }: { route: (name: string) => string }) {
        return <Link route={route(dynamicName)} />;     // the parameter shadows nothing of ours
      }
      export function B() {
        const route = useRoute();
        function inner(route: (name: string) => string) { return route(somewhere); }
        void form({ email: '' });
        return inner;
      }
    `);

    expect(problems).toEqual([]);
    expect(names).toEqual([]);
  });

  it('collects the names of compiled JSX, as a package ships it: jsx, jsxs, jsxDEV and createElement, under any local name', () => {
    const { names, problems } = collect(`
      import { Link as L, Form, Island } from '@marmeon/react';
      import { jsx as _jsx, jsxs } from 'react/jsx-runtime';
      import { jsxDEV } from 'react/jsx-dev-runtime';
      import * as runtime from 'react/jsx-runtime';
      import React, { createElement as h } from 'react';
      export const a = _jsx(L, { route: 'user-profile.show', params: { user: 1 }, children: 'x' });
      export const b = jsxs(Form, { 'route': 'auth.login', children: [] });
      export const c = jsxDEV(Island, { route: \`user-profile.me\` }, void 0, false, {}, this);
      export const d = runtime.jsx(L, { route: 'user-profile.edit' });
      export const e = h(L, { route: 'auth.logout' });
      export const f = React.createElement(L, { route: 'user-profile.update' });
      export const g = _jsx(L, { href: '/elsewhere' });
    `);

    expect(problems).toEqual([]);
    expect(names).toEqual([
      'auth.login',
      'auth.logout',
      'user-profile.edit',
      'user-profile.me',
      'user-profile.show',
      'user-profile.update',
    ]);
  });

  it('ignores compiled look-alikes: a jsx from elsewhere, a component that is no sink, a computed key, a props variable', () => {
    const { names, problems } = collect(`
      import { Link } from '@marmeon/react';
      import { jsx } from 'other-runtime';
      import { jsx as real } from 'react/jsx-runtime';
      import { createElement } from 'preact';
      const Box = () => null;
      const props = { route: 'user-profile.show' };
      export const a = jsx(Link, { route: 'user-profile.show' });
      export const b = real(Box, { route: 'user-profile.edit' });
      export const c = real(Link, { ['route']: 'user-profile.me' });
      export const d = createElement(Link, { route: 'user-profile.update' });
      export const e = real(Link, props);
      export const f = real('a', { route: 'auth.login' });
    `);

    expect(problems).toEqual([]);
    expect(names).toEqual([]);
  });

  it('refuses a compiled route that is built at runtime, or hidden behind a spread, as the JSX form does', () => {
    const { problems } = collect(`
      import { Link } from '@marmeon/react';
      import { jsx } from 'react/jsx-runtime';
      export const a = (tab) => jsx(Link, { route: \`user-profile.\${tab}\` });
      export const b = (rest) => jsx(Link, { ...rest, children: 'x' });
      export const c = (rest) => jsx(Link, { ...rest, route: 'user-profile.show' });
    `);

    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('built at runtime');
    expect(problems[1]).toContain('may carry a route name the build cannot see');
  });

  it('refuses a name built at runtime — with the literal prefix matched against the routes ("did you mean")', () => {
    const { problems } = collect(`
      import { useRoute } from '@marmeon/react';
      export function Tabs({ tab, user }: Props) {
        const route = useRoute();
        return route(\`user-profile.\${tab}\`, { user });
      }
    `);

    expect(problems).toEqual([
      'route names sent to the browser must be written out: `user-profile.${tab}` (route()) is built at runtime, so the build cannot tell which ' +
        'routes this page needs. Did you mean one of user-profile.edit, user-profile.me, user-profile.show, user-profile.update? ' +
        "Write them as literals, e.g. tab === 'edit' ? 'user-profile.edit' : 'user-profile.me'.",
    ]);
  });

  it('refuses names from props, concatenations, spreads into a sink and the route function called with a spread', () => {
    const { problems } = collect(`
      import { Link, useForm, useRoute } from '@marmeon/react';
      export function Toast({ toast, rest, args }: Props) {
        const route = useRoute();
        useForm('user-profile.' + toast.kind, {});
        route(...args);
        return <><Link route={toast.action.route}>Undo</Link><Link {...rest} /><Link {...rest} href="/ok" /></>;
      }
    `);

    expect(problems).toHaveLength(4);
    expect(problems[0]).toContain("'user-profile.' + toast.kind (useForm()) is built at runtime");
    expect(problems[0]).toContain(
      'Did you mean one of user-profile.edit, user-profile.me, user-profile.show, user-profile.update?',
    );
    expect(problems[1]).toContain('...args (route()) is not known at build time');
    expect(problems[2]).toContain('toast.action.route (<Link route>) is not known at build time');
    expect(problems[2]).toContain('send its URL instead (router.url() on the server) as href, not its name');
    expect(problems[3]).toBe(
      "<Link {...rest}> may carry a route name the build cannot see, so the browser's route manifest would lack it. " +
        'Write route="…" on the <Link> itself (after the spread), or pass a URL as href.',
    );
  });

  it('<Island href> is no sink: the server’s URL passes, and names no route to the browser', () => {
    const { names, problems } = collect(`
      import { Island } from '@marmeon/react';
      export default function Panels({ panels, rest }: Props) {
        return <>{panels.map((panel) => <Island key={panel.url} href={panel.url} fallback={null} />)}<Island {...rest} href="/dashboard/islands/members" /></>;
      }
    `);

    expect(problems).toEqual([]);
    expect(names).toEqual([]);
  });

  it('refuses a route name for <Island> that comes from props, and points to href', () => {
    const { problems } = collect(`
      import { Island } from '@marmeon/react';
      export default function Panels({ panel }: Props) {
        return <Island route={panel.route} />;
      }
    `);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('panel.route (<Island route>) is not known at build time');
    expect(problems[0]).toContain('send its URL instead (router.url() on the server) as href, not its name');
  });

  it('suggests an href only where the element takes one: <Island> and <Link>, not <Form> or useAction()', () => {
    const { problems } = collect(`
      import { Form, Island, Link, useAction } from '@marmeon/react';
      export default function Page({ panel }: Props) {
        useAction(panel.action);
        return <><Island route={panel.route} /><Link route={panel.route} /><Form route={panel.route} /></>;
      }
    `);

    expect(problems).toHaveLength(4);
    const withHref = 'send its URL instead (router.url() on the server) as href, not its name';
    const withoutHref = 'send its URL instead (router.url() on the server), not its name';

    expect(problems[0]).toContain('(useAction())');
    expect(problems[0]).toContain(withoutHref);
    expect(problems[1]).toContain('<Island route>');
    expect(problems[1]).toContain(withHref);
    expect(problems[2]).toContain('<Link route>');
    expect(problems[2]).toContain(withHref);
    expect(problems[3]).toContain('<Form route>');
    expect(problems[3]).toContain(withoutHref);
  });

  it('reports where: each reference and problem has its offset', () => {
    const code = "import { Link } from '@marmeon/react';\nexport const A = () => <Link route={name} />;\n";
    const { problems } = collectRouteReferences(code, 'A.tsx');

    expect(code.slice(problems[0]!.start, problems[0]!.start + 4)).toBe('name');
  });

  it('leaves modules alone that never import a sink package', () => {
    expect(collectRouteReferences('export const route = (name) => name;\nroute(`x.${y}`);\n', 'x.ts')).toEqual({
      references: [],
      problems: [],
    });
  });
});

const header = "import { Link, useAction, useForm, usePending, useQueryState, useRoute } from '@marmeon/react';\n";

/** Reads `code` after a sink import and returns the exact references (sorted) and the problems. */
function read(code: string) {
  const { references, problems } = collectRouteReferences(header + code, 'modules/cms/views/Page.tsx');

  return { names: references.map((reference) => reference.name).sort(), problems: problems.map((problem) => problem.message) };
}

describe('collectRouteReferences — nested tables', () => {
  it('reads exactly the leaves a member access can reach', () => {
    const table = `
      const CMS = {
        forms: { draft: 'cms.forms.draft', publish: 'cms.forms.publish' },
        menus: { draft: 'cms.menus.draft', publish: 'cms.menus.publish' },
      } as const;
      const KIND = 'forms';
    `;
    const names = (sink: string) => {
      const result = read(`${table} export function A({ k, a, b, flag }) { ${sink} }`);

      expect(result.problems).toEqual([]);

      return result.names;
    };

    expect(names('useAction(CMS[k].draft);')).toEqual(['cms.forms.draft', 'cms.menus.draft']);
    expect(names('useAction(CMS.forms[k]);')).toEqual(['cms.forms.draft', 'cms.forms.publish']);
    expect(names('useAction(CMS[a][b]);')).toEqual([
      'cms.forms.draft',
      'cms.forms.publish',
      'cms.menus.draft',
      'cms.menus.publish',
    ]);
    expect(names("useAction(CMS['forms'].draft);")).toEqual(['cms.forms.draft']);
    expect(names('useAction(CMS[KIND].publish);')).toEqual(['cms.forms.publish']);
    expect(names("useAction(CMS[flag ? 'forms' : 'menus'].draft);")).toEqual(['cms.forms.draft', 'cms.menus.draft']);
    expect(names('useAction(CMS.menus.draft);')).toEqual(['cms.menus.draft']);
  });

  it('reads an array of objects with an opaque member beside the route, and a leaf from a const string', () => {
    const { names, problems } = read(`
      const HOME = 'cms.home';
      const LINKS = [
        { label: t('home'), route: HOME },
        { label: t('about'), route: 'cms.about' },
      ] as const;
      export function Nav({ i }) { return <Link route={LINKS[i].route} />; }
      export function First() { return <Link route={LINKS[0].route} />; }
    `);

    expect(problems).toEqual([]);
    expect(names).toEqual(['cms.about', 'cms.home', 'cms.home']);
  });

  it('reads each sink: useAction, useForm(…, {}), usePending, useQueryState, route(), <Link route> and compiled jsx', () => {
    const { names, problems } = read(`
      import { jsx } from 'react/jsx-runtime';
      const CMS = {
        a: { one: 'cms.1', two: 'cms.2', three: 'cms.3' },
        b: { one: 'cms.4', two: 'cms.5', three: 'cms.6' },
        c: { one: 'cms.7' },
      } as const;
      export function A() {
        const route = useRoute();
        useAction(CMS.a.one);
        useForm(CMS.a.two, {});
        usePending(CMS.a.three);
        useQueryState(CMS.b.one, {});
        route(CMS.b.two);
        return [<Link route={CMS.b.three} />, jsx(Link, { route: CMS.c.one })];
      }
    `);

    expect(problems).toEqual([]);
    expect(names).toEqual(['cms.1', 'cms.2', 'cms.3', 'cms.4', 'cms.5', 'cms.6', 'cms.7']);
  });

  it('reads a flat table beside an opaque member by its static key, and refuses a dynamic key that reaches the opaque member', () => {
    const { names, problems } = read(`
      const TABS = { pin: 'cms.pin', archive: 'cms.archive' } as const;
      const MIXED = { pin: 'cms.mixed', icon: 3 } as const;
      export function A({ tab }) { useAction(TABS[tab]); useAction(MIXED.pin); return <Link route={TABS.pin} />; }
    `);

    expect(problems).toEqual([]);
    expect(names).toEqual(['cms.archive', 'cms.mixed', 'cms.pin', 'cms.pin']);

    const dynamic = read(
      `const MIXED = { pin: 'cms.mixed', icon: 3 } as const; export const A = ({ k }) => useAction(MIXED[k]);`,
    );

    expect(dynamic.names).toEqual([]);
    expect(dynamic.problems).toHaveLength(1);
    expect(dynamic.problems[0]).toContain('must be written out');
  });

  it('a later duplicate key wins, as in JS', () => {
    const { names, problems } = read(`
      const T = { a: { x: 'cms.old' }, b: { x: 'cms.b' }, a: { x: 'cms.new' } } as const;
      export const A = () => useAction(T.a.x);
    `);

    expect(problems).toEqual([]);
    expect(names).toEqual(['cms.new']);
  });

  it('leaves a shadowing local alone: passing or changing a local of the same name does not refuse the outer table', () => {
    const { names, problems } = read(`
      const CMS = { forms: { draft: 'cms.forms.draft' }, menus: { draft: 'cms.menus.draft' } } as const;
      export function A({ k }) {
        const inner = (CMS) => fn(CMS);
        function B() { const CMS = { x: 1 }; CMS.x = 2; return fn(CMS); }
        return useAction(CMS[k].draft);
      }
    `);

    expect(problems).toEqual([]);
    expect(names).toEqual(['cms.forms.draft', 'cms.menus.draft']);
  });

  const refuses = (label: string, code: string) =>
    it(`refuses ${label}: a problem at the sink, no reference`, () => {
      const { names, problems } = read(code);

      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('must be written out');
      expect(problems[0]).toContain('(useAction())');
      expect(names).toEqual([]);
    });
  const nested = `{ forms: { draft: 'cms.forms.draft', publish: 'cms.forms.publish' }, menus: { draft: 'cms.menus.draft' }, list: ['cms.a'] }`;
  // Read on its own, this sink works: each refusal below comes from the table or from how the module uses it.
  const sink = 'export const A = () => useAction(CMS.forms.draft);';

  it('reads the same table when it is only indexed (the control of the refusals below)', () => {
    const { names, problems } = read(`const CMS = ${nested}; ${sink}`);

    expect(problems).toEqual([]);
    expect(names).toEqual(['cms.forms.draft']);
  });

  refuses('a spread in the table', `const CMS = { ...OTHER, forms: { draft: 'cms.d' } } as const; ${sink}`);
  refuses('a spread in a nested literal', `const CMS = { forms: { ...OTHER, draft: 'cms.d' } } as const; ${sink}`);
  refuses('a computed key from a variable', `const CMS = { forms: { [name]: 'cms.d', draft: 'cms.e' } } as const; ${sink}`);
  refuses('a __proto__ key', `const CMS = { __proto__: OTHER, forms: { draft: 'cms.d' } } as const; ${sink}`);
  refuses('a getter', `const CMS = { forms: { get draft() { return 'cms.d'; } } } as const; ${sink}`);
  refuses(
    'a nested value given by identifier',
    `const FORMS = { draft: 'cms.d' }; const CMS = { forms: FORMS, menus: { draft: 'cms.e' } } as const; ${sink}`,
  );
  refuses('a table declared with let', `let CMS = ${nested}; ${sink}`);
  refuses('an imported table', `import { CMS } from './cms.ts'; ${sink}`);
  refuses('an exported table', `export const CMS = ${nested}; ${sink}`);
  refuses('a table in an export list', `const CMS = ${nested}; export { CMS }; ${sink}`);
  refuses('a table passed to a function', `const CMS = ${nested}; fn(CMS); ${sink}`);
  refuses('a table spread into an object', `const CMS = ${nested}; const COPY = { ...CMS }; ${sink}`);
  refuses('Object.assign on a nested table', `const CMS = ${nested}; Object.assign(CMS.forms, { draft: 'x' }); ${sink}`);
  refuses('an assignment to a leaf', `const CMS = ${nested}; CMS.forms.draft = 'x'; ${sink}`);
  refuses('a compound assignment to a leaf', `const CMS = ${nested}; CMS.forms.draft += 'x'; ${sink}`);
  refuses('an assignment to a table member', `const CMS = ${nested}; CMS.forms = { draft: 'x' }; ${sink}`);
  refuses('an increment', `const CMS = ${nested}; CMS.forms.draft++; ${sink}`);
  refuses('a delete', `const CMS = ${nested}; delete CMS.forms; ${sink}`);
  refuses('a call on an array member', `const CMS = ${nested}; CMS.list.push('x'); ${sink}`);
  refuses('a destructuring assignment into the table', `const CMS = ${nested}; [CMS.forms.draft] = ['x']; ${sink}`);
  refuses('an alias of a nested table', `const CMS = ${nested}; const forms = CMS.forms; ${sink}`);
  refuses('a nested table passed on by index', `const CMS = ${nested}; fn(CMS[k]); ${sink}`);
  refuses(
    'a use of the table before the sink in a closure that returns it',
    `const CMS = ${nested}; export const get = () => CMS; ${sink}`,
  );
  refuses('a static key the table lacks', `const CMS = ${nested}; export const A = ({ k }) => useAction(CMS[k].drafts);`);
  refuses(
    'a dynamic key over a node with an opaque member',
    `const CMS = { forms: { draft: 'cms.d', icon: 3 }, menus: { draft: 'cms.e' } } as const; export const A = ({ k }) => useAction(CMS.forms[k]);`,
  );
  refuses('a read that ends at a table', `const CMS = ${nested}; export const A = ({ k }) => useAction(CMS[k]);`);
  refuses('optional chaining', `const CMS = ${nested}; export const A = () => useAction(CMS?.forms.draft);`);
  refuses(
    'a table deeper than the guard',
    `const CMS = ${'{ a: '.repeat(25)}'cms.deep'${' }'.repeat(25)}; export const A = () => useAction(CMS${'.a'.repeat(25)});`,
  );

  refuses('a delete of a leaf', `const CMS = ${nested}; delete CMS.forms.draft; ${sink}`);
  refuses('a leaf with a default in an array pattern', `const CMS = ${nested}; [CMS.forms.draft = 1] = []; ${sink}`);
  refuses('a leaf as a rest target', `const CMS = ${nested}; [...CMS.forms.draft] = []; ${sink}`);
  refuses('a leaf as an object pattern target', `const CMS = ${nested}; ({ a: CMS.forms.draft } = {}); ${sink}`);
  refuses('a leaf as a template tag', 'const CMS = ' + nested + '; CMS.forms.draft`x`; ' + sink);
  refuses('a leaf as a for-of target', `const CMS = ${nested}; for (CMS.forms.draft of []) {} ${sink}`);
  refuses('a member called with new', `const CMS = ${nested}; new CMS.list.push(); ${sink}`);
  refuses('a table passed on with a cast', `const CMS = ${nested}; fn(CMS as any); ${sink}`);
  refuses('an assignment through a cast', `const CMS = ${nested}; (CMS as any).forms.draft = 'x'; ${sink}`);
  refuses('an assignment through a non-null assertion', `const CMS = ${nested}; CMS!.forms.draft = 'x'; ${sink}`);
  refuses('a table in a shorthand property', `const CMS = ${nested}; const o = { CMS }; ${sink}`);
  refuses('a table in a property value', `const CMS = ${nested}; const o = { t: CMS }; ${sink}`);
  refuses('a table in an array', `const CMS = ${nested}; const o = [CMS]; ${sink}`);
  refuses('a default export of the table', `const CMS = ${nested}; export default CMS; ${sink}`);
  refuses('a table passed as a JSX prop', `const CMS = ${nested}; const e = <Foo t={CMS} />; ${sink}`);
  refuses('a table passed to a decorator', `const CMS = ${nested}; @track(CMS) class C {} ${sink}`);
  refuses(
    'a member that is a conditional of two names',
    `const CMS = { forms: { draft: flag ? 'cms.a' : 'cms.b' }, menus: { draft: 'cms.c' } } as const; ${sink}`,
  );
  refuses(
    'a computed key that is a conditional',
    `const CMS = { forms: { [flag ? 'draft' : 'edit']: 'cms.a' }, menus: { draft: 'cms.c' } } as const; ${sink}`,
  );
  refuses(
    'tables that read each other in a cycle',
    `const A = { x: { y: B.p.q } }; const B = { p: { q: A.x.y } }; export const C = () => useAction(A.x.y);`,
  );
  refuses(
    'a table changed through a path a sibling member cannot follow (Object.assign on NOTES[k].inner)',
    `const CMS = { pinned: { inner: { draft: 'cms.d' } }, label: 'Notes' } as const; Object.assign(CMS[k].inner, { draft: 'cms.x' }); export const A = ({ k }) => useAction(CMS.pinned.inner.draft);`,
  );
  refuses(
    'an alias of a table found through a sibling member that lacks it',
    `const CMS = { pinned: { inner: { draft: 'cms.d' } }, label: 'Notes' } as const; const inner = CMS[k].inner; inner.draft = 'cms.x'; export const A = () => useAction(CMS.pinned.inner.draft);`,
  );
  refuses(
    'a flat table with a method that is passed on',
    `const CMS = { draft: 'cms.d', set() {} }; Object.assign(CMS, { draft: 'cms.x' }); export const A = () => useAction(CMS.draft);`,
  );
  refuses(
    'a method called on a flat table that holds a non-name member',
    `const CMS = { draft: 'cms.d', set(name) { this.draft = name; } }; CMS.set('cms.x'); export const A = () => useAction(CMS.draft);`,
  );

  refuses('a delete through optional chaining', `const CMS = ${nested}; delete CMS?.forms.draft; ${sink}`);
  refuses(
    'a change through a chain longer than the guard',
    `const CMS = ${nested}; Object.assign(CMS.forms${'.x'.repeat(25)}, {}); ${sink}`,
  );
  refuses(
    'a change through a key read from a table that is itself changed',
    `const K = { k: 'label' }; K.k = 'pinned'; const CMS = { pinned: { inner: { draft: 'cms.d' } }, label: 'Notes' } as const; Object.assign(CMS[K.k].inner, { draft: 'cms.x' }); export const A = () => useAction(CMS.pinned.inner.draft);`,
  );
  refuses(
    'a name list that is reordered, read by index with a changed list beside it',
    `const ORDER = ['cms.b', 'cms.a', () => 1]; ORDER.reverse(); export const A = () => useAction(ORDER[0]);`,
  );

  it('reads a table by a name list index: every value of a flat list of names, as before', () => {
    const { names, problems } = read(
      `const ORDER = ['cms.b', 'cms.a']; ORDER.reverse(); export const A = () => useAction(ORDER[0]);`,
    );

    expect(problems).toEqual([]);
    expect(names).toEqual(['cms.a', 'cms.b']);
  });

  it('reads a path a sibling member cannot follow, when nothing changes the table', () => {
    const { names, problems } = read(
      `const CMS = { pinned: { inner: { draft: 'cms.d' } }, label: 'Notes' } as const; export const A = ({ k }) => foo(CMS[k].inner.draft, useAction(CMS.pinned.inner.draft));`,
    );

    expect(problems).toEqual([]);
    expect(names).toEqual(['cms.d']);
  });

  it('reads a path through a sibling table that lacks the key, when nothing changes the table', () => {
    const { names, problems } = read(
      `const CMS = { pinned: { inner: { draft: 'cms.d' } }, other: { z: 1 } } as const; export const A = ({ k }) => { foo(CMS[k].inner.draft); return useAction(CMS.pinned.inner.draft); };`,
    );

    expect(problems).toEqual([]);
    expect(names).toEqual(['cms.d']);
  });

  it.each([
    ['a string literal key', `foo(CMS['b'].t);`],
    ['a `const` string key', `const K = 'b'; foo(CMS[K].t);`],
  ])('reads %s exactly, so a read of one member does not pass on the table of another', (_label, use) => {
    const { names, problems } = read(
      `const CMS = { a: { t: { x: 'cms.x' } }, b: { t: 'cms.b' } }; export const A = () => { ${use} return useAction(CMS.a.t.x); };`,
    );

    expect(problems).toEqual([]);
    expect(names).toEqual(['cms.x']);
  });

  it('a key read from another table selects every member, as that table can change', () => {
    const { names, problems } = read(
      `const K = { k: 'forms' }; K.k = 'menus'; const CMS = { forms: { draft: 'cms.forms' }, menus: { draft: 'cms.menus' } } as const; export const A = () => useAction(CMS[K.k].draft);`,
    );

    expect(problems).toEqual([]);
    expect(names).toEqual(['cms.forms', 'cms.menus']);
  });

  it('a computed key in a table literal that is read from another table refuses the table', () => {
    const { names, problems } = read(
      `const K = { k: 'draft' }; K.k = 'edit'; const CMS = { forms: { [K.k]: 'cms.d' }, menus: { draft: 'cms.e' } } as const; export const A = () => useAction(CMS.forms.draft);`,
    );

    expect(problems).toHaveLength(1);
    expect(names).toEqual([]);
  });

  it('reads a table through a cast and a non-null assertion', () => {
    const { names, problems } = read(
      `const CMS = ${nested}; export const A = () => [useAction((CMS as any).forms.draft), useAction(CMS!.menus.draft)];`,
    );

    expect(problems).toEqual([]);
    expect(names).toEqual(['cms.forms.draft', 'cms.menus.draft']);
  });

  describe.each([
    ['an overload signature', 'function f(routes: string): void;\nfunction f(routes: number): void;\nfunction f(routes: any) {}'],
    ['a declared function', 'declare function g(routes: string): void;'],
    ['an abstract method', 'abstract class K { abstract m(routes: string): void }'],
    ['a method overload', 'class K { m(routes: string): void; m(routes: any) {} }'],
    ['an index signature', 'class K { [routes: string]: unknown }'],
    ['a namespace re-export', "export * as routes from './x.ts';"],
  ])('a table named like a name in %s', (_label, extra) => {
    it('is still read', () => {
      const { names, problems } = read(`
        ${extra}
        const routes = { forms: { draft: 'cms.f' }, menus: { draft: 'cms.g' } } as const;
        export const A = ({ k }) => useAction(routes[k].draft);
      `);

      expect(problems).toEqual([]);
      expect(names).toEqual(['cms.f', 'cms.g']);
    });
  });

  it('reads a leaf through a property of a name (`.length`) next to a table that is only indexed', () => {
    const { names, problems } = read(
      `const CMS = { pinned: { toggle: 'cms.t', inner: { x: 'cms.x' } }, label: 'Notes' } as const; export const A = () => [CMS.pinned.toggle.length, useAction(CMS.pinned.toggle)];`,
    );

    expect(problems).toEqual([]);
    expect(names).toEqual(['cms.t']);
  });

  describe.each([
    ['an interface key', 'interface P { meta: string }'],
    ['a type alias key', 'type P = { meta: string; routes: number };'],
    ['an enum member', 'enum E { meta = 1 }'],
    ['an abstract member', 'abstract class K { abstract meta: string; abstract routes(): void }'],
    ['an imported name', "import { meta as other } from './other.ts';"],
    ['import.meta', 'const url = import.meta.url;'],
  ])('a table named like %s', (_label, extra) => {
    it('is still read', () => {
      const { names, problems } = read(`
        ${extra}
        const meta = { forms: { draft: 'cms.d' }, menus: { draft: 'cms.e' } } as const;
        const routes = { forms: { draft: 'cms.f' }, menus: { draft: 'cms.g' } } as const;
        export const A = ({ k }) => [useAction(meta[k].draft), useAction(routes.forms.draft)];
      `);

      expect(problems).toEqual([]);
      expect(names).toEqual(['cms.d', 'cms.e', 'cms.f']);
    });
  });

  it('an escaped nested table is refused for every sink, the one before the escape and the one after it', () => {
    const { names, problems } = read(`
      const CMS = ${nested};
      export const A = () => useAction(CMS.forms.draft);
      fn(CMS);
      export const B = () => useForm(CMS.menus.draft, {});
    `);

    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('(useAction())');
    expect(problems[1]).toContain('(useForm())');
    expect(names).toEqual([]);
  });

  it('a flat table keeps today’s rule: it may be exported and passed on', () => {
    const { names, problems } = read(`
      export const TABS = { pin: 'cms.pin', archive: 'cms.archive' } as const;
      fn(TABS);
      export const A = ({ tab }) => useAction(TABS[tab]);
    `);

    expect(problems).toEqual([]);
    expect(names).toEqual(['cms.archive', 'cms.pin']);
  });

  it('reads a nested table that is also named in a type position (`keyof typeof`)', () => {
    const { names, problems } = read(`
      const CMS = ${nested} as const;
      type Kind = keyof typeof CMS;
      export const A = ({ k }: { k: Kind }) => useAction(CMS.forms.publish);
    `);

    expect(problems).toEqual([]);
    expect(names).toEqual(['cms.forms.publish']);
  });

  it('adds one sentence on tables to the message of a refused table read, saying what applies to that table', () => {
    const guarded = read(`const CMS = ${nested}; fn(CMS); ${sink}`).problems[0]!;

    expect(guarded).toContain('read only if this module just indexes it');
    expect(guarded).toContain('exported, passed on, aliased or changed');

    const alias = read(`const CMS = ${nested}; const Q = CMS; fn(Q); export const A = ({ k }) => useAction(Q[k].draft);`)
      .problems[0]!;

    expect(alias).toContain('read only if this module just indexes it');

    const unreadable = read(`const CMS = { ...OTHER, forms: { draft: 'cms.d' } }; ${sink}`).problems[0]!;

    expect(unreadable).toContain('must be an object or array literal in this module');
    expect(unreadable).toContain('a computed key in it must be a literal or a `const` string');
    expect(unreadable).not.toContain('exported');

    const names = read(`const CMS = { draft: 'cms.d' }; export const A = ({ k }) => useAction(CMS[k].draft);`).problems[0]!;

    expect(names).toContain('must end at a written-out name of the table');
    expect(names).not.toContain('exported');
    expect(read('export const A = ({ props }) => useAction(props.route);').problems[0]).not.toContain('table');
  });
});

describe('collectRouteReferences — changed flat tables', () => {
  const object = "const K = { k: 'n.a', l: 'n.l' };";
  const list = "const O = ['n.a', 'n.b'];";
  const sink = (expression: string) => `export const A = ({ x, i, f }) => useAction(${expression});`;

  /** The names collected (deduplicated, sorted) and the problems of a module that ends in a sink for `expression`. */
  const follow = (table: string, code: string, expression: string) => {
    const { names, problems } = read(`${table}\n${code}\n${sink(expression)}`);

    return { names: [...new Set(names)], problems };
  };
  const collects = (names: string[]) => ({ names, problems: [] });

  describe('collects the written names', () => {
    it.each([
      ['a static member', "K.k = 'n.b';"],
      ['a literal key', "K['k'] = 'n.b';"],
      ['a member through a cast', "(K as any).k = 'n.b';"],
      ['a logical and assignment', "K.k &&= 'n.b';"],
      ['a value that empties the member as well', "K.k = x ? 'n.b' : null;"],
    ])('of %s', (_label, code) => {
      expect(follow(object, code, 'K.k')).toEqual(collects(['n.a', 'n.b']));
    });

    it('of both branches of a conditional', () => {
      expect(follow(object, "K.k = x ? 'n.b' : 'n.c';", 'K.k')).toEqual(collects(['n.a', 'n.b', 'n.c']));
    });

    it('of a chained assignment', () => {
      expect(follow(object, "K.k = K.l = 'n.b';", 'K.k')).toEqual(collects(['n.a', 'n.b']));
    });

    it.each([
      ['an unknown key', object, "K[y] = 'n.b';", ['n.a', 'n.b', 'n.l']],
      ['a key the literal lacks', object, "K.z = 'n.z';", ['n.a', 'n.l', 'n.z']],
      ['a key of an empty table', 'const K = {};', "K.z = 'n.z';", ['n.z']],
    ])('under %s, read by an unknown key', (_label, table, code, names) => {
      expect(follow(table, code, 'K[x]')).toEqual(collects(names));
    });

    it.each([
      ['a source', "Object.assign(K, { k: 'n.b' });"],
      ['a second source', "Object.assign(K, {}, { k: 'n.b' });"],
      ['a source after a spread in it', "Object.assign(K, { ...o, k: 'n.b' });"],
    ])('of Object.assign, in %s', (_label, code) => {
      expect(follow(object, code, 'K.k')).toEqual(collects(['n.a', 'n.b']));
    });

    it('of a destructuring from an array literal', () => {
      expect(follow(object, "[K.k] = ['n.b'];", 'K.k')).toEqual(collects(['n.a', 'n.b']));
    });

    it('of a swap: each target takes the element at its place', () => {
      expect(follow(object, '[K.k, K.l] = [K.l, K.k];', 'K.k')).toEqual(collects(['n.a', 'n.l']));
    });

    it('through a `const` alias', () => {
      expect(follow(object, "const B = K;\nB.k = 'n.b';", 'K.k')).toEqual(collects(['n.a', 'n.b']));
    });

    it('through members that are written to each other', () => {
      expect(follow(object, 'K.k = K.l;\nK.l = K.k;', 'K.k')).toEqual(collects(['n.a', 'n.l']));
      expect(follow(object, "const turn = () => { K.k = K.l; K.l = K.k; };\nK.l = 'n.c';", 'K.k')).toEqual(
        collects(['n.a', 'n.c', 'n.l']),
      );
    });

    it('around a ring of 200 members, read at one of them', () => {
      expect(follow(ring(), '', 'K.m0').names).toHaveLength(200);
    });

    it.each([
      ['a nested table', 'const T = { x: { draft: K.k } };', 'T.x.draft'],
      ['a `const`', 'const d = K.k;', 'd'],
      ['a flat table', 'const T = { d: K.k };', 'T.d'],
    ])('for a member read through %s', (_label, through, expression) => {
      expect(follow(object, `K.k = 'n.b';\n${through}`, expression)).toEqual(collects(['n.a', 'n.b']));
    });

    it.each([
      ['push, read by an unknown index', "O.push('n.c');", 'O[i]', ['n.a', 'n.b', 'n.c']],
      ['splice, read by an unknown index', "O.splice(1, 0, 'n.c');", 'O[i]', ['n.a', 'n.b', 'n.c']],
      ['unshift, read at a fixed index', "O.unshift('n.c');", 'O[0]', ['n.a', 'n.b', 'n.c']],
      ['fill, read at a fixed index', "O.fill('n.c');", 'O[0]', ['n.a', 'n.b', 'n.c']],
      ['reverse, read at a fixed string key', 'O.reverse();', "O['0']", ['n.a', 'n.b']],
    ])('of a list after %s', (_label, code, expression, names) => {
      expect(follow(list, code, expression)).toEqual(collects(names));
    });

    it.each([
      ['a computed `const` key', "const KEY = 'k';\nObject.assign(K, { [KEY]: 'n.b' });"],
      ['a quoted key', "Object.assign(K, { 'k': 'n.b' });"],
    ])('of Object.assign under %s', (_label, code) => {
      expect(follow(object, code, 'K.k')).toEqual(collects(['n.a', 'n.b']));
    });

    it('of a member a list was built from, after a reorder', () => {
      expect(follow(object, "K.k = 'n.z';\nconst O = [K.k, 'n.b'];\nO.reverse();", "O['1']")).toEqual(
        collects(['n.a', 'n.b', 'n.z']),
      );
    });

    it('that splice inserts before an unreadable spread', () => {
      expect(follow(list, "O.splice(0, 0, 'n.c', ...m);", 'O[0]')).toEqual(collects(['n.a', 'n.b', 'n.c']));
    });

    it('of each side of a conditional sink', () => {
      expect(follow(object, "K.k = 'n.b';", 'x ? K.l : K.k')).toEqual(collects(['n.a', 'n.b', 'n.l']));
    });

    it('of a write inside the table that reads the member afterwards', () => {
      expect(follow(object, "const T = { a: [K.k = 'n.z'], c: K.k };", 'T.c')).toEqual(collects(['n.a', 'n.z']));
    });

    it.each([
      ['splice', "O[1] = 'n.c'; O.splice(0, 1);"],
      ['copyWithin', "O[1] = 'n.c'; O.copyWithin(0, 1);"],
    ])('that %s may move to the index read', (_label, code) => {
      expect(follow(list, code, 'O[0]')).toEqual(collects(['n.a', 'n.b', 'n.c']));
    });

    it.each([
      ['`??=` on a member that holds a name', object, "K.k ??= 'n.z';", 'K.k', ['n.a']],
      ['`||=` on a member that holds a name', object, "K.k ||= 'n.z';", 'K.k', ['n.a']],
      ['`??=` on an index a pop may have emptied', list, "O.pop(); O[0] ??= 'n.z';", 'O[0]', ['n.a', 'n.b']],
    ])('of %s, marked `maybe`', (_label, table, code, expression, created) => {
      const { references, problems } = collectRouteReferences(
        `${header}${table}\n${code}\n${sink(expression)}`,
        'modules/cms/views/Page.tsx',
      );

      expect(problems).toEqual([]);
      expect(references.map(({ name, maybe }) => ({ name, maybe }))).toEqual([
        ...created.map((name) => ({ name, maybe: undefined })),
        { name: 'n.z', maybe: true },
      ]);
    });

    it('of a write that may only reach the member read, marked `maybe`', () => {
      const { references, problems } = collectRouteReferences(
        `${header}${object}\nK[y] = 'n.b';\n${sink('K.k')}`,
        'modules/cms/views/Page.tsx',
      );

      expect(problems).toEqual([]);
      expect(references.map(({ name, maybe }) => ({ name, maybe }))).toEqual([
        { name: 'n.a', maybe: undefined },
        { name: 'n.b', maybe: true },
      ]);
    });
  });

  describe('fails where a value that reaches the member cannot be read, and names the write', () => {
    const fails = (table: string, code: string, expression: string, line: number, write: string) => {
      const { names, problems } = follow(table, code, expression);

      expect(names).toEqual([]);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(
        `A member it reads is written at line ${line} with a value the build cannot read: \`${write}\`. Write a name out there as well.`,
      );
    };

    // The sink import is line 1, the table line 2, the code under test starts at line 3.
    it.each([
      ['a call', 'K.k = f();', 'K.k = f()'],
      ['`+=`', "K.k += 'x';", "K.k += 'x'"],
      ['Object.assign', 'Object.assign(K, { k: f() });', 'Object.assign(K, { k: f() })'],
      ['a write to a `const` alias', 'const B = K; B.k = f();', 'B.k = f()'],
      ['a write in a closure', 'export const set = (n) => { K.k = n; };', 'K.k = n'],
      ['array destructuring', '[K.k] = arr;', '[K.k] = arr'],
      ['object destructuring', '({ a: K.k } = o);', '{ a: K.k } = o'],
      ['a destructuring default', "({ a: K.k = 'n.b' } = o);", "{ a: K.k = 'n.b' } = o"],
      ['a rest element', '[...K.k] = o;', '[...K.k] = o'],
      ['a loop target', "for (K.k of ['n.b']) {}", "for (K.k of ['n.b']) {}"],
    ])('%s', (_label, code, write) => {
      fails(object, code, 'K.k', 3, write);
    });

    it.each([
      ['another member', 'K.l = f();', 'K.l = f()'],
      ['an unknown key', 'K[y] = f();', 'K[y] = f()'],
      ['`??=` of a key the literal lacks', 'K.z ??= f();', 'K.z ??= f()'],
    ])('%s, read by an unknown key', (_label, code, write) => {
      fails(object, code, 'K[x]', 3, write);
    });

    it.each([
      ['push, read by an unknown index', list, 'O.push(f());', 'O[i]', 'O.push(f())'],
      ['push of a spread', list, 'O.push(...m);', 'O[i]', 'O.push(...m)'],
      ['push before a sort, read at a fixed index', list, 'O.push(f()); O.sort();', 'O[0]', 'O.push(f())'],
      ['push onto an empty list', 'const O = [];', 'O.push(f());', 'O[0]', 'O.push(f())'],
      ['unshift', list, 'O.unshift(f());', 'O[0]', 'O.unshift(f())'],
      ['fill', list, 'O.fill(f());', 'O[0]', 'O.fill(f())'],
      ['`??=` under an unknown key of an empty table', 'const K = {};', 'K[y] ??= f();', 'K[x]', 'K[y] ??= f()'],
      ['splice with a spread of all arguments', list, 'O.splice(...m);', 'O[i]', 'O.splice(...m)'],
      ['splice with a spread after the start', list, 'O.splice(0, ...m);', 'O[i]', 'O.splice(0, ...m)'],
      ['an index write that a later shift moves', list, 'O[1] = f(); O.shift();', 'O[0]', 'O[1] = f()'],
      ['a `for…in` target', object, 'for (K.k in o) {}', 'K.k', 'for (K.k in o) {}'],
      ['a swap from a spread', object, "[K.l, K.k] = [...arr, 'n.b'];", 'K.k', "[K.l, K.k] = [...arr, 'n.b']"],
      ['a write after a function that copies it', object, 'const g = () => { K.k = K.l; }; K.l = f();', 'K.k', 'K.l = f()'],
    ])('%s', (_label, table, code, expression, write) => {
      fails(table, code, expression, 3, write);
    });

    it.each([
      ['a function declaration', 'function set() { K.k = f(); }'],
      ['a function expression', 'const set = function () { K.k = f(); };'],
      ['a class field', 'class C { x = (K.k = f()); }'],
      ['an accessor field', 'class C { accessor x = (K.k = f()); }'],
    ])('a write in %s after a top-level `const` read the member', (_label, code) => {
      fails(object, `const d = K.k;\n${code}`, 'd', 4, 'K.k = f()');
    });

    it('a write after a function read the member', () => {
      const { names, problems } = read(`${object}\nexport const B = () => { const d = K.k; return useAction(d); };\nK.k = f();`);

      expect(names).toEqual([]);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('A member it reads is written at line 4 with a value the build cannot read: `K.k = f()`.');
    });

    it.each([
      ['for', 'for (;;)'],
      ['for…in', 'for (const key in o)'],
      ['for…of', 'for (const item of o)'],
      ['while', 'while (more)'],
    ])('a write in a %s loop after the value it copies', (_label, head) => {
      fails(object, `${head} { K.k = K.l; K.l = f(); }`, 'K.k', 3, 'K.l = f()');
    });

    it('a write in a do…while loop after the value it copies', () => {
      fails(object, 'do { K.k = K.l; K.l = f(); } while (more);', 'K.k', 3, 'K.l = f()');
    });

    it('a sink in a loop, before a later write', () => {
      const { problems } = read(`${object}\nfor (;;) { useAction(K.k); }\nK.k = f();`);

      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('A member it reads is written at line 4 with a value the build cannot read: `K.k = f()`.');
    });

    it('a member that a nested table holds', () => {
      fails(object, 'K.k = f();\nconst T = { x: { draft: K.k } };', 'T.x.draft', 3, 'K.k = f()');
    });

    it('a write in a function after a top-level `const` read the member', () => {
      fails(object, 'const d = K.k;\nexport const set = () => { K.k = f(); };', 'd', 4, 'K.k = f()');
    });

    it('puts the problem at the sink and a written name at the written value', () => {
      const code = `${header}${object}\nK.k = f();\n${sink('K.k')}`;
      const { problems } = collectRouteReferences(code, 'modules/cms/views/Page.tsx');

      expect(problems.map(({ start }) => start)).toEqual([code.lastIndexOf('K.k')]);

      const written = `${header}${object}\nK.k = 'n.b';\n${sink('K.k')}`;
      const { references } = collectRouteReferences(written, 'modules/cms/views/Page.tsx');

      expect(references.find(({ name }) => name === 'n.b')?.start).toBe(written.indexOf("'n.b'"));
    });
  });

  describe('stays green, with the names it had', () => {
    it.each([
      ['another member gets a value', 'K.l = f();'],
      ['an unknown key gets a value', 'K[y] = f();'],
      ['a new key gets a value', 'K.z = f();'],
      ['Object.assign writes another member', 'Object.assign(K, { l: f() });'],
      ['`??=` on a member that holds a name', 'K.k ??= f();'],
      ['`||=` on an emptied member', 'K.k = null; K.k ||= f();'],
      ['void', 'K.k = void 0;'],
      ['a swap from a shorter array', "[K.l, K.k] = ['n.b'];"],
      ['`||=` on a member that holds a name', 'K.k ||= f();'],
      ['null', 'K.k = null;'],
      ['undefined', 'K.k = undefined;'],
      ['an empty string', "K.k = '';"],
      ['delete', 'delete K.k;'],
      ['an increment', 'K.k++;'],
    ])('%s', (_label, code) => {
      expect(follow(object, code, 'K.k')).toEqual(collects(['n.a']));
    });

    it.each([
      ['reverse', 'O.reverse();'],
      ['sort', 'O.sort((a, b) => 1);'],
      ['shift', 'O.shift();'],
      ['pop', 'O.pop();'],
      ['splice that removes', 'O.splice(0, 1);'],
      ['a new length', 'O.length = n;'],
      ['a shuffle by index', 'const shuffle = (a, b) => { [O[a], O[b]] = [O[b], O[a]]; };'],
      ['a swap through a `const`', 'const swap = () => { const t = O[0]; O[0] = O[1]; O[1] = t; };'],
    ])('a list after %s', (_label, code) => {
      expect(follow(list, code, 'O[0]')).toEqual(collects(['n.a', 'n.b']));
    });

    it.each([
      ['push', 'O.push(f());'],
      ['an index write', 'O[1] = f();'],
      ['splice', 'O.splice(1, 0, f());'],
    ])('a fixed index beside %s of an unreadable value', (_label, code) => {
      expect(follow(list, code, 'O[0]')).toEqual(collects(['n.a', 'n.b']));
    });

    it.each([
      ['an export list', 'export { K };'],
      ['a call', 'fn(K);'],
      ['a return', 'export const get = () => K;'],
      ['a spread', 'const C = { ...K };'],
      ['a `let` alias', "let B = K; B.k = 'n.b';"],
      ['Object.assign from a variable', 'Object.assign(K, props);'],
      ['Object.assign from the table', 'Object.assign({}, K);'],
      ['Reflect.set', "Reflect.set(K, 'k', 'n.b');"],
      ['an imported Object', "import { Object } from './object.ts';\nObject.assign(K, { k: 'n.b' });"],
    ])('a table passed on by %s', (_label, code) => {
      expect(follow(object, code, 'K.k')).toEqual(collects(['n.a']));
    });

    it('a top-level `const` read before a top-level write', () => {
      expect(follow(object, 'const d = K.k;\nK.k = f();', 'd')).toEqual(collects(['n.a']));
    });

    it.each([
      ['a flat', "export const T = { d: K.k, e: 'n.e' };", 'T.e'],
      ['a nested', "const T = { a: { d: K.k }, b: { d: 'n.e' } };", 'T.b.d'],
    ])('another member of %s table beside one with an unreadable write', (_label, table, expression) => {
      expect(follow(object, `K.k = f();\n${table}`, expression)).toEqual(collects(['n.e']));
    });

    it.each([
      ['a parameter default', 'const g = (q = K.k) => q;'],
      ['a computed pattern key', '({ [K.k]: z } = o);'],
      ['a value on the right of an assignment', "let url = ''; url += K.k;"],
      ['a comparison', 'if (K.k === f()) {}'],
      ['a shadowing table that is written', 'const g = (K) => { K.k = f(); };'],
    ])('a member only read: %s', (_label, code) => {
      expect(follow(object, code, 'K.k')).toEqual(collects(['n.a']));
    });

    it('`??=` under an unknown key of a filled table, read by an unknown key', () => {
      expect(follow(object, 'K[y] ??= f();', 'K[x]')).toEqual(collects(['n.a', 'n.l']));
    });

    it('a new length, read by an unknown index', () => {
      expect(follow(list, 'O.length = n;', 'O[i]')).toEqual(collects(['n.a', 'n.b']));
    });

    it('fill from a start index, read before it', () => {
      expect(follow(list, 'O.fill(f(), 1);', 'O[0]')).toEqual(collects(['n.a', 'n.b']));
    });

    it('a list built from a member before a write to it, then reordered', () => {
      expect(follow(object, "const O = [K.k, 'n.b'];\nO.reverse();\nK.k = f();", 'O[1]')).toEqual(collects(['n.a', 'n.b']));
    });

    it('a member copied before its source gets another value', () => {
      expect(follow(object, 'K.k = K.l;\nK.l = f();', 'K.k')).toEqual(collects(['n.a', 'n.l']));
    });

    it('a `const` of a `const` read before a write', () => {
      expect(follow(object, "const d = K.k;\nK.k = 'n.b';\nconst e = d;", 'e')).toEqual(collects(['n.a']));
    });

    it('`??=` under a conditional key with one member the literal holds', () => {
      expect(follow(object, "K[x ? 'k' : 'z'] ??= f();", 'K.k')).toEqual(collects(['n.a']));
    });

    it('a list copied before a write to the member, then reordered', () => {
      expect(follow(object, "const O = [K.k, 'n.b'];\nK.k = f();\nO.reverse();", 'O[1]')).toEqual(collects(['n.a', 'n.b']));
    });

    it('a `const` that holds a member read before a write to it', () => {
      expect(follow(object, 'const v = K.l;\nK.l = f();\nK.k = v;', 'K.k')).toEqual(collects(['n.a', 'n.l']));
    });

    it('a member written to itself', () => {
      expect(follow(object, 'K.k = K.k;', 'K.k')).toEqual(collects(['n.a']));
    });

    it('a ring of 200 members, read by an unknown key: it ends', () => {
      expect(follow(ring(), '', 'K[x]').names).toHaveLength(200);
    });
  });

  describe('takes a value out of a list as any of its members', () => {
    it.each([
      ['a rotation by shift', 'O.push(O.shift());'],
      ['a rotation by pop', 'O.unshift(O.pop());'],
      ['a move by splice', 'O.splice(b, 0, O.splice(a, 1)[0]);'],
      ['a move by a spread splice', 'O.splice(b, 0, ...O.splice(a, 1));'],
      ['a drag to reorder', 'const [m] = O.splice(a, 1);\nO.splice(b, 0, m);'],
      ['a drag to reorder in a function', 'const move = (a, b) => { const [m] = O.splice(a, 1); O.splice(b, 0, m); };'],
      ['a `const` that holds a member', 'const m = O.shift();\nO.push(m);'],
      ['a `const` that holds a part', 'const part = O.slice(1);\nO.push(...part, part[0]);'],
      ['a member by `at`', 'O.push(O.at(0));'],
      ['a member of a slice', 'O.push(O.slice(1)[0]);'],
      ['a sorted copy', 'O.splice(0, O.length, ...O.toSorted());'],
      ['a reversed copy', 'O.push(...O.toReversed());'],
      ['a spread of itself, sorted or reversed', 'O.push(...O, ...O.sort(), ...O.reverse(), ...O.slice());'],
      ['a `const` alias', 'const Q = O;\nO.push(Q.pop(), ...Q);'],
    ])('after %s', (_label, code) => {
      expect(follow(list, code, 'O[i]')).toEqual(collects(['n.a', 'n.b']));
    });

    it.each([
      ['a copy that only moves and removes', 'const C = O.toSorted();\nC.reverse();\nO.splice(0, O.length, ...C);'],
      ['a copy that is only read', 'const C = O.slice();\nC.splice(0, 1);\nC.sort();\nO.push(...C, C[C.length - 1]);'],
      ['a filtered copy', 'O.splice(0, O.length, ...O.filter((item) => item !== x));'],
      ['a member by `find`', 'O.push(O.find((item) => item === x));'],
      ['a member by `findLast`', 'O.push(O.findLast((item) => item === x));'],
    ])('after %s', (_label, code) => {
      expect(follow(list, code, 'O[i]')).toEqual(collects(['n.a', 'n.b']));
    });

    it.each([
      ['a copy taken before', "const P = ['n.c'];\nconst part = P.slice();\nP.push(f());\nO.push(...part);"],
      ['an element taken before', "const P = ['n.c'];\nconst [m] = P.splice(0, 1);\nP.push(f());\nO.push(m);"],
    ])('as the other list was for %s', (_label, code) => {
      expect(follow(list, code, 'O[i]')).toEqual(collects(['n.a', 'n.b', 'n.c']));
    });

    it.each([
      ['sort', 'P.sort()'],
      ['sort and reverse', 'P.sort().reverse()'],
    ])('as the list is now under the name %s returns', (_label, call) => {
      const code = `const P = ['n.c'];\nconst part = ${call};\nP.push('n.d');\nO.push(...part);`;

      expect(follow(list, code, 'O[i]')).toEqual(collects(['n.a', 'n.b', 'n.c', 'n.d']));
    });

    it('as the other list was for a sorted copy', () => {
      const code = "const P = ['n.c'];\nconst part = P.slice().sort();\nP.push(f());\nO.push(...part);";

      expect(follow(list, code, 'O[i]')).toEqual(collects(['n.a', 'n.b', 'n.c']));
    });

    it('brings the names of another list, the written ones too', () => {
      expect(follow(list, "const P = ['n.c'];\nP.push('n.d');\nO.push(P.shift());", 'O[i]')).toEqual(
        collects(['n.a', 'n.b', 'n.c', 'n.d']),
      );
    });

    it('in a write to an object', () => {
      expect(follow(object, "const P = ['n.b'];\nK.k = P.pop();", 'K.k')).toEqual(collects(['n.a', 'n.b']));
    });
  });

  describe('reads a written value', () => {
    it.each([
      ['a `const` null', 'const NONE = null;\nK.k = NONE;'],
      ['a `const` undefined', 'const NONE = undefined;\nK.k = NONE;'],
      ['a `const` empty string', "const NONE = '';\nK.k = NONE;"],
      ['an empty template', 'K.k = ``;'],
      ['a signed number', 'K.k = -1;'],
    ])('that is no name: %s', (_label, code) => {
      expect(follow(object, code, 'K.k')).toEqual(collects(['n.a']));
    });

    it.each([
      ['`??`', "K.k = K.l ?? 'n.b';", ['n.a', 'n.b', 'n.l']],
      ['`||`', "K.k = K.l || 'n.b';", ['n.a', 'n.b', 'n.l']],
      ['`&&`', "K.k = f() && 'n.b';", ['n.a', 'n.b']],
      ['an optional member', 'K.k = K?.l;', ['n.a', 'n.l']],
    ])('with %s', (_label, code, names) => {
      expect(follow(object, code, 'K.k')).toEqual(collects(names));
    });
  });

  describe('fails on a value from a list that is not all names', () => {
    it.each([
      ['a copy that gets a member', "const C = O.slice(); C.push('n.z'); O.splice(0, O.length, ...C);"],
      ['a copy with a changed member', "const C = O.toSorted(); C[0] = 'n.z'; O.push(C[0]);"],
      ['a copy that gets an unreadable member', 'const C = O.splice(0); C.unshift(f()); O.push(...C);'],
      ['a copy that is passed on', 'const C = O.slice(); fn(C); O.push(...C);'],
      ['a copy that a sort returns under another name', 'const C = O.slice(); const D = C.sort(); D.push(f()); O.push(...C);'],
      ['a list with an unreadable member', "const P = [f(), 'n.c']; O.push(P.shift());"],
      ['a mapped copy', 'O.push(...O.map(g));'],
      ['a property of a copy', 'O.push(O.slice().join);'],
      ['a `let` element', 'let [m] = O.splice(a, 1); O.push(m);'],
    ])('%s', (_label, code) => {
      const { names, problems } = follow(list, `const move = () => { ${code} };`, 'O[i]');

      expect(names).toEqual([]);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('A member it reads is written at line 3 with a value the build cannot read');
    });

    it.each([
      ['a list as a member', 'K.k = O.slice();'],
      ['the first branch', "K.k = x ? f() : 'n.b';"],
      ['the second branch', "K.k = x ? 'n.b' : f();"],
      ['the left of `??`', "K.k = f() ?? 'n.b';"],
      ['the right of `??`', "K.k = 'n.b' ?? f();"],
    ])('%s', (_label, code) => {
      const { names, problems } = follow(`${list}\n${object}`, code, 'K.k');

      expect(names).toEqual([]);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('A member it reads is written at line 4 with a value the build cannot read');
    });
  });

  it('fails on an unreadable value added to a list under the name `sort` returns', () => {
    const code = "const P = ['n.c'];\nconst part = P.sort();\nP.push(f());\nO.push(...part);";
    const { names, problems } = follow(list, code, 'O[i]');

    expect(names).toEqual([]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('A member it reads is written at line 5 with a value the build cannot read: `P.push(f())`.');
  });

  describe('a `const` in a block is read once where the block runs once', () => {
    const body = 'const d = K.k; K.k = f(); P = () => useAction(d);';
    const block = (code: string) => read(`${object}\nlet P;\n${code}\nexport { P };`);

    it.each([
      ['a block', `{ ${body} }`],
      ['an `if`', `if (x) { ${body} }`],
      ['a static block', `class C { static { ${body} } }`],
    ])('in %s', (_label, code) => {
      expect(block(code)).toEqual(collects(['n.a']));
    });

    it.each([
      ['a `for` loop', `for (;;) { ${body} }`],
      ['a `for…in` loop', `for (const key in o) { ${body} }`],
      ['a `for…of` loop', `for (const item of o) { ${body} }`],
      ['a `while` loop', `while (more) { ${body} }`],
      ['a `do…while` loop', `do { ${body} } while (more);`],
    ])('not in %s: the later write counts', (_label, code) => {
      const { names, problems } = block(code);

      expect(names).toEqual([]);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('A member it reads is written at line 4 with a value the build cannot read: `K.k = f()`.');
    });
  });

  describe('reads a sink that runs once at its place', () => {
    const element = 'export const el = <Link route={K.k} />;';

    it('without a later write', () => {
      expect(read(`${object}\n${element}\nK.k = f();`)).toEqual(collects(['n.a']));
    });

    it('with an earlier write', () => {
      expect(read(`${object}\nK.k = 'n.b';\n${element}\nK.k = f();`)).toEqual(collects(['n.a', 'n.b']));
    });
  });

  it.each([
    [
      'a nested table that is passed on',
      "K.k = 'n.b';\nconst T = { a: { d: K.k } };\nfn(T);",
      'T.a.d',
      'read only if this module just indexes it',
    ],
    ['a static read of a key the literal lacks', "K.z = 'n.z';", 'K.z', 'The access must end at a written-out name of the table'],
  ])('still refuses %s', (_label, code, expression, sentence) => {
    const { names, problems } = follow(object, code, expression);

    expect(names).toEqual([]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(sentence);
  });

  /** 200 members, each written with its two neighbours. */
  function ring(): string {
    const members = Array.from({ length: 200 }, (_, index) => index);
    const writes = members.map((i) => `K.m${i} = K.m${(i + 1) % 200}; K.m${i} = K.m${(i + 199) % 200};`);

    // In a function: the writes run in any order, any number of times.
    return `const K = { ${members.map((i) => `m${i}: 'n.${i}'`).join(', ')} };\nconst turn = () => {\n${writes.join('\n')}\n};`;
  }
});
