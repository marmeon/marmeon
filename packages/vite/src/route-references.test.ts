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
