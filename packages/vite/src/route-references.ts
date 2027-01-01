import { parseSync } from 'oxc-parser';

/**
 * A place where client code hands a route name to the framework — what the browser's route manifest is built from.
 * Sinks are keyed by the package that exports them, so another UI adapter brings its own rows.
 *
 * - `element`: a JSX attribute, `<Link route="…">`.
 * - `call`: an argument of a function, `useForm('…', …)`. `minArguments`: calls with fewer arguments take no name
 *   (`useForm(initial)` types a form by controller instead).
 * - `route-function`: the function a hook returns, called with the name first: `const route = useRoute(); route('…')`.
 *
 * An `element` sink is also found in compiled JSX, as a package ships it: `jsx(Link, { route: '…' })` (also `jsxs`, `jsxDEV`) imported from
 * `react/jsx-runtime` or `react/jsx-dev-runtime`, and `createElement(Link, { route: '…' })` from `react`.
 */
export type RouteSink =
  | { readonly module: string; readonly export: string; readonly kind: 'element'; readonly prop: string }
  | {
      readonly module: string;
      readonly export: string;
      readonly kind: 'call';
      readonly argument: number;
      readonly minArguments?: number;
    }
  | { readonly module: string; readonly export: string; readonly kind: 'route-function' };

const REACT = '@marmeon/react';

/** The functions compiled JSX calls with the component first and its props as an object literal second: module → exports. */
const ELEMENT_FACTORIES: Readonly<Record<string, readonly string[]>> = {
  'react/jsx-runtime': ['jsx', 'jsxs'],
  'react/jsx-dev-runtime': ['jsxDEV'],
  react: ['createElement'],
};

/**
 * The sinks of the React adapter. A layer link needs no row of its own: `layer` is a flag, the name is the `route` row's.
 * `usePendingSubmissions(name)` only compares names (no URL), so it needs no row. See docs/urls.md#which-routes-the-browser-knows.
 */
export const ROUTE_SINKS: readonly RouteSink[] = [
  { module: REACT, export: 'Link', kind: 'element', prop: 'route' },
  { module: REACT, export: 'Island', kind: 'element', prop: 'route' },
  { module: REACT, export: 'Form', kind: 'element', prop: 'route' },
  { module: REACT, export: 'useRoute', kind: 'route-function' },
  { module: REACT, export: 'useForm', kind: 'call', argument: 0, minArguments: 2 },
  { module: REACT, export: 'useAction', kind: 'call', argument: 0 },
  { module: REACT, export: 'usePending', kind: 'call', argument: 0 },
  { module: REACT, export: 'useQueryState', kind: 'call', argument: 0 },
];

/** A route name written out in client code. */
export interface RouteReference {
  readonly name: string;
  /** Offset of the expression that names it. */
  readonly start: number;
  /** From a write that may not reach the member read (`TABLE[key] = '…'`, `??=`), so it must not fail a build. */
  readonly maybe?: true;
}

/** A route name the build cannot see: built at runtime, passed in from elsewhere, or hidden in a spread. */
export interface RouteReferenceProblem {
  readonly message: string;
  readonly start: number;
}

export interface CollectOptions {
  readonly sinks?: readonly RouteSink[];
  /** The route names of the app, for "did you mean" (the names the browser may learn). */
  readonly names?: readonly string[];
}

type Node = { type: string; start: number; end: number; [key: string]: any };

type Binding =
  | { readonly kind: 'import'; readonly module: string; readonly imported: string }
  | { readonly kind: 'namespace'; readonly module: string }
  | ConstBinding
  // `elementOf`: a name of a `const` array pattern, for reading it as a written value only.
  | { readonly kind: 'other'; readonly elementOf?: { readonly init: Node; readonly scope: Scope } };

/**
 * A `const` binding, with every use of it in the module (filled while visiting). `escaped` and `chains` decide for a guarded
 * table, which is read only if no use lets its values change or leave the module; `writes` counts for a flat one.
 */
interface ConstBinding {
  readonly kind: 'const';
  readonly init: Node | undefined;
  readonly scope: Scope;
  /** A use that is not a plain read of one member chain: the binding is passed on, exported, assigned or changed. */
  escaped: boolean;
  /** Member chains rooted at the binding, outermost first, with the scope they are written in. */
  readonly chains: { readonly top: Node; readonly scope: Scope }[];
  /** `undefined` until decided; `'busy'` while it is being decided (a cycle counts as refused). */
  refused: boolean | 'busy' | undefined;
  /** A use that may add to or change a list the binding holds: a copy of a list then no longer counts as its members. */
  altered: boolean;
  /** Writes to members of the literal the binding holds, made through it or a `const` alias. */
  readonly writes: Write[];
}

/** A place that writes members of a table. */
interface Write {
  /** What the message shows: the whole assignment, loop or call. */
  readonly node: Node;
  readonly scope: Scope;
  /** The keys written; `'some'`: the build cannot tell which; `'every'`: any member may change. */
  readonly keys: readonly string[] | 'some' | 'every';
  /** The new value; `'members'`: other members of the same table; `'unknown'`: not readable. */
  readonly value: Node | 'members' | 'unknown';
  /** `??=` and `||=`: written only where the member is empty, which only a literal that lacks it proves. */
  readonly ifEmpty: boolean;
  /** Runs while the module is evaluated: a top-level `const` above it was read before. */
  readonly inline: boolean;
  /** `inline` and in no loop: what the value reads is read here, once. */
  readonly once: boolean;
}

/** A member of a flat table that names were read from; `key` is `undefined` where any member may have been read. */
interface Cell {
  readonly binding: ConstBinding;
  readonly table: Table;
  readonly key: string | undefined;
  /** Set for a read that happens once: where it ends, as inline writes after that cannot change what it read. */
  readonly before: number | undefined;
}

/** What an expression evaluates to: the names its tables are created with, and the members they were read from. */
interface Names {
  readonly names: readonly string[];
  readonly cells: readonly Cell[];
}

/** What a member of a route table is: a name, a nested table, or something the build cannot read. */
type TableNode =
  | { readonly kind: 'leaf'; readonly name: string; readonly cells: readonly Cell[] }
  | { readonly kind: 'opaque' }
  | { readonly kind: 'table'; readonly members: Map<string, TableNode> };

type Table = Extract<TableNode, { kind: 'table' }>;

/** The table a member access starts at, as `selectNodes` found it. */
interface TableRoot {
  guarded: boolean;
  binding?: ConstBinding;
  table?: Table;
}

const GUARD_DEPTH = 20;

class Scope {
  readonly parent: Scope | undefined;
  readonly bindings = new Map<string, Binding>();
  /** Whether what it declares is evaluated once, with the module: a top-level block is, a function or loop body is not. */
  readonly once: boolean;

  constructor(parent?: Scope, once = true) {
    this.parent = parent;
    this.once = once;
  }

  lookup(name: string): Binding | undefined {
    for (let scope: Scope | undefined = this; scope; scope = scope.parent) {
      const binding = scope.bindings.get(name);

      if (binding) return binding;
    }

    return undefined;
  }
}

/** Keys that hold types or other things no route name flows through. */
const SKIPPED_KEYS = new Set(['typeAnnotation', 'typeParameters', 'typeArguments', 'returnType', 'superTypeArguments']);

/**
 * The route names a module hands to the framework, and the places where it hands one the build cannot know.
 *
 * Seen: string literals, templates without expressions, both branches of a conditional, `as const` / `satisfies` /
 * parentheses, and `const` bindings of those — an `as const` object or array indexed by a variable gives all its values.
 * Tables may nest (`CMS[kind].draft`): an access gives exactly the string members it can reach, and only if each reached
 * member is a name. A table is an object or array literal in this module, without a spread, a getter, a `__proto__` key or a
 * computed key that is not a literal or a `const` string. One that holds a nested table or a member that is not a name must also
 * be used only by indexing — not exported, passed on, aliased or changed.
 * A flat table is read with the names it is created with and the names this module writes to its members (assignments,
 * `Object.assign` with object literals, `push`, `unshift`, `splice`, `fill`). A write that certainly reaches the member read with
 * a value that is not written out is a problem. Not seen: changes made where the table is passed on, and what
 * docs/urls.md#names-written-out lists.
 * Imports are resolved by binding (`import { Link as L }`, `import * as B`). Anything else is a problem: the browser's
 * manifest would lack the name. See docs/urls.md#names-written-out.
 */
export function collectRouteReferences(
  code: string,
  filename: string,
  options: CollectOptions = {},
): { references: RouteReference[]; problems: RouteReferenceProblem[] } {
  const sinks = options.sinks ?? ROUTE_SINKS;
  const references: RouteReference[] = [];
  const problems: RouteReferenceProblem[] = [];
  const modules = new Set(sinks.map((sink) => sink.module));

  if (![...modules].some((module) => code.includes(module))) return { references, problems };

  const { program, errors } = parseSync(filename, code);

  if (errors.length > 0) return { references, problems }; // Vite reports syntax errors itself

  const names = options.names ?? [];
  const sinkOf = (binding: Binding | undefined, member?: string): readonly RouteSink[] => {
    if (binding?.kind === 'import')
      return sinks.filter((sink) => sink.module === binding.module && sink.export === binding.imported);
    if (binding?.kind === 'namespace' && member)
      return sinks.filter((sink) => sink.module === binding.module && sink.export === member);

    return [];
  };
  /** The sinks a callee or element name refers to: `useForm`, `B.useForm`, `<Link>`, `<B.Link>`. */
  const sinksAt = (node: Node, scope: Scope): readonly RouteSink[] => {
    if (node.type === 'Identifier' || node.type === 'JSXIdentifier') return sinkOf(scope.lookup(node.name));
    if ((node.type === 'MemberExpression' && !node.computed) || node.type === 'JSXMemberExpression') {
      const object = node.object as Node;
      const property = node.property as Node;

      if ((object.type === 'Identifier' || object.type === 'JSXIdentifier') && property.name)
        return sinkOf(scope.lookup(object.name), property.name);
    }

    return [];
  };
  /** Whether `node` evaluates to the function a `route-function` sink returns (`useRoute()`). */
  const isRouteFunctionCall = (node: Node | undefined, scope: Scope): boolean =>
    node?.type === 'CallExpression' && sinksAt(unwrap(node.callee), scope).some((sink) => sink.kind === 'route-function');
  const isRouteFunction = (callee: Node, scope: Scope): boolean => {
    const target = unwrap(callee);

    if (isRouteFunctionCall(target, scope)) return true;
    if (target.type !== 'Identifier') return false;
    const binding = scope.lookup(target.name);

    return binding?.kind === 'const' && isRouteFunctionCall(binding.init && unwrap(binding.init), binding.scope);
  };

  /** Sinks are decided after the whole module is visited: a table's uses can follow the sink that reads it. */
  const pending: {
    expression: Node;
    scope: Scope;
    sink: string;
    once: boolean;
    slot: { message: string; start: number };
  }[] = [];
  const check = (expression: Node, scope: Scope, sink: string): void => {
    // The slot keeps the problem where the sink stands among the others; a sink that reads fine gives its slot up.
    const slot = { message: '', start: expression.start };

    problems.push(slot);
    pending.push({ expression, scope, sink, once: runsOnce(ancestors), slot });
  };
  /** Names from writes already reported: several sinks that read one member report each once. */
  const reported = new Set<string>();
  /** What each write's value was read as, once for all sinks. */
  const values = new Map<Write, Names | undefined>();
  const decide = ({ expression, scope, sink, once, slot }: (typeof pending)[number]): void => {
    const read = staticNames(expression, scope, 0);
    const result = read && once ? { names: read.names, cells: readAt(expression.end, read.cells) } : read;
    const followed = result && followWrites(result, values);

    if (!result || !followed || 'unread' in followed) {
      const cause = followed && 'unread' in followed ? followed.unread : readsTable(expression, scope);

      slot.message = dynamicMessage(code, expression, sink, names, cause);

      return;
    }

    for (const name of result.names) references.push({ name, start: expression.start });
    for (const reference of followed.references) {
      const id = `${reference.start} ${reference.maybe} ${reference.name}`;

      if (!reported.has(id)) references.push(reference);
      reported.add(id);
    }

    problems.splice(problems.indexOf(slot), 1);
  };

  const ancestors: Node[] = [];
  /** Records a use of a `const` binding: a read of a member chain is kept, anything else lets the value escape or change. */
  const recordUse = (identifier: Node, scope: Scope): void => {
    const binding = scope.lookup(identifier.name);

    if (binding?.kind !== 'const') return;
    let top = identifier;
    let steps = 0;
    let index = ancestors.length - 2;

    for (; index >= 0; index--) {
      const parent = ancestors[index]!;

      if (parent.type === 'MemberExpression' && parent.object === top) steps++;
      else if (!(WRAPPERS.has(parent.type) && parent.expression === top)) break;
      top = parent;
    }

    const parent = ancestors[index];

    if (!parent) return;
    binding.altered ||= !keepsMembers(top, steps, ancestors.slice(0, index + 1));
    const table = tableBinding(binding);

    if (table) table.writes.push(...writesAt(top, steps, ancestors.slice(0, index + 1), scope, table));
    if (steps === 0 || changesOrLeaves(top, parent, ancestors[index - 1])) binding.escaped = true;
    else binding.chains.push({ top, scope });
  };

  const visit = (node: unknown, scope: Scope): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, scope);

      return;
    }

    if (!node || typeof node !== 'object' || typeof (node as Node).type !== 'string') return;
    ancestors.push(node as Node);

    try {
      visitNode(node as Node, scope);
    } finally {
      ancestors.pop();
    }
  };

  /** Whether `callee` is `jsx`, `jsxs`, `jsxDEV` or `createElement` as imported (under any local name, or as a member of the module). */
  const isElementFactory = (callee: Node, scope: Scope): boolean => {
    const target = unwrap(callee);
    const factory = (module: string, name: string) => ELEMENT_FACTORIES[module]?.includes(name) === true;

    if (target.type === 'Identifier') {
      const binding = scope.lookup(target.name);

      return binding?.kind === 'import' && factory(binding.module, binding.imported);
    }

    if (
      target.type === 'MemberExpression' &&
      !target.computed &&
      target.object.type === 'Identifier' &&
      target.property.type === 'Identifier'
    ) {
      const binding = scope.lookup(target.object.name);

      if (binding?.kind === 'namespace') return factory(binding.module, target.property.name);

      // `import React from 'react'`: `React.createElement(…)`.
      return (
        binding?.kind === 'import' &&
        binding.imported === 'default' &&
        binding.module === 'react' &&
        target.property.name === 'createElement'
      );
    }

    return false;
  };

  /** `jsx(Link, { route: '…' })`: the props of a compiled element, read as `visitElement` reads a JSX element's attributes. */
  const visitCompiledElement = (node: Node, scope: Scope): void => {
    const args = node.arguments as Node[];

    if (args.length < 2 || args[0]!.type === 'SpreadElement' || args[1]!.type === 'SpreadElement') return;
    const elementSinks = sinksAt(unwrap(args[0]!), scope).filter(
      (sink): sink is RouteSink & { kind: 'element' } => sink.kind === 'element',
    );
    const props = unwrap(args[1]!);

    if (elementSinks.length === 0 || props.type !== 'ObjectExpression') return;
    const element = elementSinks[0]!.export;
    const wanted = new Set(elementSinks.map((sink) => sink.prop));
    const members = props.properties as Node[];
    const keyOf = (member: Node): string | undefined =>
      member.type !== 'Property' || member.kind !== 'init' || member.computed
        ? undefined
        : ((member.key.type === 'Identifier' ? member.key.name : member.key.value) as string | undefined);
    const lastSpread = members.findLastIndex((member) => member.type === 'SpreadElement');

    if (lastSpread !== -1) {
      const explicit = members.slice(lastSpread + 1).some((member) => {
        const key = keyOf(member);

        return key !== undefined && (wanted.has(key) || key === 'href');
      });

      if (!explicit) {
        const spread = members[lastSpread]!;

        problems.push({
          message:
            `${element}'s props ${code.slice(spread.start, spread.end)} may carry a route name the build cannot see, so the browser's route manifest would lack it. ` +
            `Write ${elementSinks[0]!.prop}: '…' on the ${element} itself (after the spread), or pass a URL as href.`,
          start: spread.start,
        });
      }
    }

    for (const member of members) {
      const key = keyOf(member);

      if (key !== undefined && wanted.has(key)) check(member.value as Node, scope, `${element} ${key}`);
    }
  };

  const visitCall = (node: Node, scope: Scope): void => {
    const args = node.arguments as Node[];

    if (isElementFactory(node.callee, scope)) {
      visitCompiledElement(node, scope);

      return;
    }

    if (isRouteFunction(node.callee, scope)) {
      if (args[0] && args[0].type !== 'SpreadElement') check(args[0], scope, 'route()');
      else problems.push({ message: dynamicMessage(code, args[0] ?? node, 'route()', names), start: (args[0] ?? node).start });

      return;
    }

    for (const sink of sinksAt(unwrap(node.callee), scope)) {
      if (sink.kind !== 'call') continue;
      if (args.some((arg) => arg.type === 'SpreadElement')) {
        problems.push({ message: dynamicMessage(code, node, `${sink.export}()`, names), start: node.start });
        continue;
      }

      if (args.length < (sink.minArguments ?? sink.argument + 1)) continue;
      check(args[sink.argument]!, scope, `${sink.export}()`);
    }
  };

  const visitElement = (node: Node, scope: Scope): void => {
    const elementSinks = sinksAt(node.name, scope).filter(
      (sink): sink is RouteSink & { kind: 'element' } => sink.kind === 'element',
    );

    if (elementSinks.length === 0) return;
    const attributes = node.attributes as Node[];
    const element = elementSinks[0]!.export;
    const props = new Set(elementSinks.map((sink) => sink.prop));
    const lastSpread = attributes.findLastIndex((attribute) => attribute.type === 'JSXSpreadAttribute');

    if (lastSpread !== -1) {
      const explicit = attributes
        .slice(lastSpread + 1)
        .some(
          (attribute) => attribute.type === 'JSXAttribute' && (props.has(attribute.name.name) || attribute.name.name === 'href'),
        );

      if (!explicit) {
        const spread = attributes[lastSpread]!;

        problems.push({
          message:
            `<${element} ${code.slice(spread.start, spread.end)}> may carry a route name the build cannot see, so the browser's route manifest would lack it. ` +
            `Write ${elementSinks[0]!.prop}="…" on the <${element}> itself (after the spread), or pass a URL as href.`,
          start: spread.start,
        });
      }
    }

    for (const attribute of attributes) {
      if (attribute.type !== 'JSXAttribute' || attribute.name.type !== 'JSXIdentifier' || !props.has(attribute.name.name))
        continue;
      const value = attribute.value as Node | null;

      if (!value) continue;
      const expression = value.type === 'JSXExpressionContainer' ? (value.expression as Node) : value;

      if (expression.type === 'JSXEmptyExpression') continue;
      check(expression, scope, `<${element} ${attribute.name.name}>`);
    }
  };

  const visitNode = (current: Node, scope: Scope): void => {
    let inner = scope;

    switch (current.type) {
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        inner = new Scope(scope, runsOnce(ancestors));
        if (current.type === 'FunctionExpression' && current.id) inner.bindings.set(current.id.name, { kind: 'other' });
        for (const param of current.params as Node[]) declarePattern(param, inner);
        if (current.body?.type === 'BlockStatement') {
          declareStatements(current.body.body, inner);
          visit(current.params, inner);
          visit(current.body.body, inner);

          return;
        }

        break;
      }

      case 'BlockStatement':
      case 'StaticBlock':
        inner = new Scope(scope, runsOnce(ancestors));
        declareStatements(current.body, inner);
        break;
      case 'SwitchStatement':
        inner = new Scope(scope, runsOnce(ancestors));
        declareStatements(
          (current.cases as Node[]).flatMap((entry) => entry.consequent as Node[]),
          inner,
        );
        break;
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        inner = new Scope(scope, runsOnce(ancestors));
        const head = (current.init ?? current.left) as Node | null;

        if (head?.type === 'VariableDeclaration') declareStatements([head], inner);
        break;
      }

      case 'CatchClause':
        inner = new Scope(scope, runsOnce(ancestors));
        if (current.param) declarePattern(current.param, inner);
        break;
      case 'CallExpression':
        visitCall(current, scope);
        break;
      case 'JSXOpeningElement':
        visitElement(current, scope);
        break;
      case 'Identifier':
        if (isReference(current, ancestors[ancestors.length - 2])) recordUse(current, scope);
        break;
      case 'TSInterfaceDeclaration':
      case 'TSTypeAliasDeclaration':
      case 'TSDeclareFunction':
      case 'TSEmptyBodyFunctionExpression':
      case 'TSIndexSignature':
        return; // types and signatures without a body: their names and `typeof TABLE` read no value
      case 'ExportNamedDeclaration':
        if (current.declaration?.type === 'VariableDeclaration') {
          for (const declarator of current.declaration.declarations as Node[]) {
            const binding = declarator.id.type === 'Identifier' ? scope.lookup(declarator.id.name) : undefined;

            if (binding?.kind === 'const') binding.escaped = binding.altered = true;
          }
        }

        break;
    }

    for (const key of Object.keys(current)) {
      if (key === 'type' || key === 'start' || key === 'end' || SKIPPED_KEYS.has(key)) continue;
      const value = current[key];

      if (value && typeof value === 'object') visit(value, inner);
    }
  };

  const root = new Scope();

  declareStatements(program.body as Node[], root);
  visit(program.body, root);
  for (const entry of pending) decide(entry);

  return { references, problems };
}

/** Declares what a statement list binds — hoisted for the whole block, as imports, functions, `let` and `const` are. */
function declareStatements(statements: readonly Node[], scope: Scope): void {
  for (const statement of statements) {
    const node =
      statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
        ? (statement.declaration as Node | null)
        : statement;

    if (!node) continue;
    if (node.type === 'ImportDeclaration') {
      if (node.importKind === 'type') continue;
      const module = node.source.value as string;

      for (const specifier of node.specifiers as Node[]) {
        if (specifier.importKind === 'type') continue;
        const local = specifier.local.name as string;

        if (specifier.type === 'ImportNamespaceSpecifier') scope.bindings.set(local, { kind: 'namespace', module });
        else if (specifier.type === 'ImportDefaultSpecifier')
          scope.bindings.set(local, { kind: 'import', module, imported: 'default' });
        else
          scope.bindings.set(local, {
            kind: 'import',
            module,
            imported: (specifier.imported.name ?? specifier.imported.value) as string,
          });
      }
    } else if (node.type === 'VariableDeclaration') {
      for (const declarator of node.declarations as Node[]) {
        if (node.kind === 'const' && declarator.id.type === 'Identifier')
          scope.bindings.set(declarator.id.name, {
            kind: 'const',
            init: declarator.init ?? undefined,
            scope,
            escaped: false,
            chains: [],
            refused: undefined,
            altered: false,
            writes: [],
          });
        else {
          declarePattern(declarator.id, scope);
          const elements = declarator.id.type === 'ArrayPattern' ? (declarator.id.elements as (Node | null)[]) : [];
          const { init } = declarator;

          if (node.kind !== 'const' || !init || !elements.every((element) => !element || element.type === 'Identifier')) continue;
          for (const element of elements)
            if (element) scope.bindings.set(element.name, { kind: 'other', elementOf: { init, scope } });
        }
      }
    } else if (
      (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration' || node.type === 'TSEnumDeclaration') &&
      node.id
    ) {
      scope.bindings.set(node.id.name, { kind: 'other' });
    }
  }
}

/** Every identifier a binding pattern declares (`{ a, b: [c] }`, defaults, rest). */
function declarePattern(pattern: Node | null | undefined, scope: Scope): void {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier':
      scope.bindings.set(pattern.name, { kind: 'other' });
      break;
    case 'ObjectPattern':
      for (const property of pattern.properties as Node[])
        declarePattern(property.type === 'RestElement' ? property.argument : property.value, scope);
      break;
    case 'ArrayPattern':
      for (const element of pattern.elements as (Node | null)[]) declarePattern(element, scope);
      break;
    case 'AssignmentPattern':
      declarePattern(pattern.left, scope);
      break;
    case 'RestElement':
      declarePattern(pattern.argument, scope);
      break;
    case 'TSParameterProperty':
      declarePattern(pattern.parameter, scope);
      break;
  }
}

const WRAPPERS = new Set([
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
]);

function unwrap(node: Node): Node {
  let current = node;

  while (WRAPPERS.has(current.type)) current = current.expression as Node;

  return current;
}

/**
 * The names an expression can evaluate to with its tables as created, if the build can know them all; otherwise `undefined`.
 * What is written to those tables later is `followWrites`' part.
 */
function staticNames(node: Node, scope: Scope, depth: number): Names | undefined {
  if (depth > GUARD_DEPTH) return undefined;
  const expression = unwrap(node);

  switch (expression.type) {
    case 'Literal':
      return typeof expression.value === 'string' ? { names: [expression.value], cells: [] } : undefined;
    case 'TemplateLiteral':
      return expression.expressions.length === 0
        ? { names: [expression.quasis[0].value.cooked as string], cells: [] }
        : undefined;
    case 'ConditionalExpression': {
      const consequent = staticNames(expression.consequent, scope, depth + 1);
      const alternate = consequent && staticNames(expression.alternate, scope, depth + 1);

      return consequent && alternate ? either(consequent, alternate) : undefined;
    }

    case 'Identifier': {
      const binding = scope.lookup(expression.name);

      if (binding?.kind !== 'const' || !binding.init) return undefined;
      const read = staticNames(binding.init, binding.scope, depth + 1);

      return read && { names: read.names, cells: readBy(binding, read.cells) };
    }

    case 'MemberExpression': {
      const root: TableRoot = { guarded: false };
      const selected = selectNodes(expression, scope, depth + 1, false, root);

      if (!selected || !selected.every((member): member is TableNode & { kind: 'leaf' } => member.kind === 'leaf'))
        return undefined;

      const { binding, table } = root as Required<TableRoot>;
      const leafCells = selected.flatMap((member) => member.cells);
      const cells = [...readBy(binding, leafCells)];

      // A flat table is read in one step; a guarded one is refused if it is written.
      if (!root.guarded) {
        for (const key of stepKeys(expression, scope, depth + 1) ?? [undefined])
          cells.push({ binding, table, key, before: undefined });
      }

      // A key the build cannot know (`TABS[tab]`) selected every member: all of them are names.
      return { names: [...new Set(selected.map((member) => member.name))], cells };
    }

    default:
      return undefined;
  }
}

const either = (a: Names, b: Names): Names => ({ names: [...a.names, ...b.names], cells: [...a.cells, ...b.cells] });

/** The cells as read once, by an expression that ends at `before`; an earlier read of theirs stands. */
const readAt = (before: number, cells: readonly Cell[]): readonly Cell[] =>
  cells.map((cell) => (cell.before === undefined ? { ...cell, before } : cell));

/** The cells as `binding` read them: a `const` that is evaluated once read them at its place. */
function readBy(binding: { readonly scope: Scope; readonly init: Node | undefined }, cells: readonly Cell[]): readonly Cell[] {
  return binding.scope.once ? readAt(binding.init!.end, cells) : cells;
}

/** The keys a member access names, if they are written out. */
function stepKeys(member: Node, scope: Scope, depth: number): readonly string[] | undefined {
  const property = member.property as Node;

  if (!member.computed) return [property.name as string];
  if (property.type === 'Literal' && typeof property.value === 'number') return [String(property.value)];

  return writtenKey(property, scope, depth);
}

/** The binding of the table literal `binding` holds: itself, or the one it is a `const` alias of. */
function tableBinding(binding: ConstBinding): ConstBinding | undefined {
  let current = binding;

  for (let hops = 0; hops <= GUARD_DEPTH; hops++) {
    const init = current.init && unwrap(current.init);

    if (!init) return undefined;
    if (isLiteral(init)) return current;
    const next = init.type === 'Identifier' ? current.scope.lookup(init.name) : undefined;

    if (next?.kind !== 'const') return undefined;
    current = next;
  }

  return undefined;
}

/** Whether `node` is a list itself and no copy of it: a name for it, also through methods that return their list. */
function isSameList(node: Node, scope: Scope, depth: number): boolean {
  if (depth > GUARD_DEPTH) return false;
  const expression = unwrap(node);

  if (expression.type === 'ChainExpression') return isSameList(expression.expression, scope, depth + 1);
  if (expression.type === 'Identifier') {
    const binding = scope.lookup(expression.name);

    if (binding?.kind !== 'const' || !binding.init) return false;

    return tableBinding(binding) !== undefined || isSameList(binding.init, binding.scope, depth + 1);
  }

  if (expression.type !== 'CallExpression') return false;
  const callee = unwrap(expression.callee);

  return (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    RETURNS_ITSELF.has(callee.property.name) &&
    isSameList(callee.object, scope, depth + 1)
  );
}

/** What runs later than the module that holds it. */
const DEFERRED = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'PropertyDefinition',
  'AccessorProperty',
]);

const LOOPS = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement']);

/** Whether what these nodes surround runs once, as the module is evaluated. */
const runsOnce = (around: readonly Node[]): boolean => !around.some((node) => DEFERRED.has(node.type) || LOOPS.has(node.type));

/** The list methods that return one of the list's members, and those that return a list of them. */
const GIVES_MEMBER = new Set(['shift', 'pop', 'at', 'find', 'findLast']);
const GIVES_LIST = new Set(['splice', 'slice', 'toSorted', 'toReversed', 'sort', 'reverse', 'filter']);

/** The list methods that change their list and return it: the result is another name for it. */
const RETURNS_ITSELF = new Set(['sort', 'reverse', 'copyWithin']);

/** The list methods that add nothing to their list (`splice` only without items to insert). */
const ADDS_NOTHING = new Set([
  ...GIVES_MEMBER,
  ...GIVES_LIST,
  ...RETURNS_ITSELF,
  'forEach',
  'map',
  'includes',
  'indexOf',
  'join',
]);

/** Whether a use of a list leaves it with no value it did not hold: a member read, a spread, or a method that adds nothing. */
function keepsMembers(top: Node, steps: number, outer: readonly Node[]): boolean {
  const parent = outer.at(-1)!;

  if (steps === 0) return parent.type === 'SpreadElement';
  if (parent.type !== 'CallExpression' || parent.callee !== top) return !changesOrLeaves(top, parent, outer.at(-2));
  const member = unwrap(top);
  const method = steps === 1 && !member.computed ? (member.property.name as string) : '';
  const args = parent.arguments as Node[];

  if (method === 'splice' && (args.length > 2 || args.some((argument) => argument.type === 'SpreadElement'))) return false;
  if (RETURNS_ITSELF.has(method) && !['ExpressionStatement', 'SpreadElement'].includes(outer.at(-2)!.type)) return false;

  return ADDS_NOTHING.has(method);
}

/** The list methods that move values: after them `'every'` member, or `'some'`, may hold another value of the list. */
const MOVES: Readonly<Record<string, 'some' | 'every'>> = {
  reverse: 'every',
  sort: 'every',
  shift: 'every',
  unshift: 'every',
  splice: 'some',
  copyWithin: 'some',
};

/** The writes one use of a table makes: `top` is the table or a member of it, `outer` the nodes around `top`, the closest last. */
function writesAt(top: Node, steps: number, outer: readonly Node[], scope: Scope, table: ConstBinding): Write[] {
  const parent = outer.at(-1)!;
  const inline = !outer.some((node) => DEFERRED.has(node.type));
  const once = runsOnce(outer);
  const write = (node: Node, keys: Write['keys'], value: Write['value'], ifEmpty = false): Write => ({
    node,
    scope,
    keys,
    value,
    ifEmpty,
    inline,
    once,
  });

  if (steps === 0) {
    if (parent.type !== 'CallExpression' || parent.arguments[0] !== top || !isObjectAssign(parent.callee, scope)) return [];

    return (parent.arguments as Node[]).slice(1).flatMap((argument) => {
      const source = unwrap(argument);

      if (source.type !== 'ObjectExpression') return [];

      return (source.properties as Node[])
        .filter((property) => property.type === 'Property')
        .map((property) => {
          const keys = property.computed
            ? (writtenKey(property.key, scope, 0) ?? 'some')
            : [String(property.key.name ?? property.key.value)];

          return write(parent, keys, property.value);
        });
    });
  }

  const member = unwrap(top);

  if (steps !== 1 || member.type !== 'MemberExpression') return [];
  const keys = stepKeys(member, scope, 0) ?? 'some';
  const list = unwrap(table.init!).type === 'ArrayExpression';

  if (list && keys[0] === 'length') return [];
  /** For a target in a pattern or a loop head: the statement or expression that assigns. */
  const around = () => outer.findLast((node) => node.type === 'AssignmentExpression' || node.type.startsWith('For')) ?? top;

  switch (parent.type) {
    case 'AssignmentExpression':
      if (parent.left !== top) return [];
      if (parent.operator === '=' || parent.operator === '&&=') return [write(parent, keys, parent.right)];
      if (parent.operator === '??=' || parent.operator === '||=') return [write(parent, keys, parent.right, true)];

      // The other operators make no route name.
      return parent.operator === '+=' ? [write(parent, keys, 'unknown')] : [];
    case 'ForInStatement':
    case 'ForOfStatement':
    case 'AssignmentPattern':
      return parent.left === top ? [write(around(), keys, 'unknown')] : [];
    case 'RestElement':
      return [write(around(), keys, 'unknown')];
    case 'Property':
      return parent.value === top && outer.at(-2)?.type === 'ObjectPattern' ? [write(around(), keys, 'unknown')] : [];
    case 'ArrayPattern': {
      // `[T.a, T.b] = [T.b, T.a]`: each target takes the element at its place.
      const assignment = outer.at(-2);
      const right =
        assignment?.type === 'AssignmentExpression' && assignment.left === parent ? unwrap(assignment.right) : undefined;
      const at = (parent.elements as (Node | null)[]).indexOf(top);
      const elements = right?.type === 'ArrayExpression' ? (right.elements as (Node | null)[]).slice(0, at + 1) : undefined;

      if (!elements || elements.some((element) => element?.type === 'SpreadElement')) return [write(around(), keys, 'unknown')];

      const element = elements[at];

      return element ? [write(assignment!, keys, element)] : [];
    }

    case 'CallExpression': {
      if (!list || parent.callee !== top || keys === 'some') return [];
      const method = keys[0]!;
      const args = parent.arguments as Node[];
      // A spread in `splice`'s start or delete count may insert as well.
      const spread = args.slice(0, 2).findIndex((argument) => argument.type === 'SpreadElement');
      const inserted =
        method === 'push' || method === 'unshift'
          ? args
          : method === 'splice'
            ? args.slice(spread === -1 ? 2 : spread)
            : method === 'fill'
              ? args.slice(0, 1)
              : [];
      const where = method === 'unshift' || (method === 'fill' && args.length === 1) ? 'every' : 'some';
      const writes = inserted.map((value) => write(parent, where, value));

      if (Object.hasOwn(MOVES, method)) writes.push(write(parent, MOVES[method]!, 'members'));

      return writes;
    }

    default:
      return [];
  }
}

/** Whether `callee` is `Object.assign` of the global `Object`. */
function isObjectAssign(callee: Node, scope: Scope): boolean {
  const target = unwrap(callee);

  return (
    target.type === 'MemberExpression' &&
    !target.computed &&
    target.property.name === 'assign' &&
    target.object.type === 'Identifier' &&
    target.object.name === 'Object' &&
    !scope.lookup('Object')
  );
}

/** `null`, a number, `''` and the like: nothing to collect. */
const NO_NAME: Names = { names: [], cells: [] };

/** Any member of a flat table: the names it is created with, and what every write to it brings. */
function anyMember(binding: ConstBinding, table: Table): Names {
  const leaves = [...table.members.values()].filter((member) => member.kind === 'leaf');
  const leafCells = leaves.flatMap((leaf) => leaf.cells);
  const cells = [...readBy(binding, leafCells), { binding, table, key: undefined, before: undefined }];

  return { names: leaves.map((leaf) => leaf.name), cells };
}

/**
 * A written value taken out of a flat list of this module (`O.shift()`, `...O.slice(1)`): any member of that list. `many`:
 * the expression gives a list of them, as a spread needs, rather than one.
 */
function takenFrom(node: Node, scope: Scope, many: boolean, depth: number): Names | undefined {
  if (depth > GUARD_DEPTH) return undefined;
  const expression = unwrap(node);

  switch (expression.type) {
    case 'ChainExpression':
      return takenFrom(expression.expression, scope, many, depth + 1);
    case 'Identifier': {
      const binding = scope.lookup(expression.name);

      if (binding?.kind === 'other' && binding.elementOf && !many) {
        const taken = takenFrom(binding.elementOf.init, binding.elementOf.scope, true, depth + 1);

        return taken && { names: taken.names, cells: readBy(binding.elementOf, taken.cells) };
      }

      if (binding?.kind !== 'const' || !binding.init) return undefined;
      const owner = tableBinding(binding);

      if (!owner) {
        // A member is a string and stays what it was; a copied list is what the code makes of it.
        if (many && binding.altered) return undefined;
        const taken = takenFrom(binding.init, binding.scope, many, depth + 1);

        // `const part = P.sort()` is `P`, so it reads nothing at its place.
        if (!taken || isSameList(binding.init, binding.scope, depth + 1)) return taken;

        return { names: taken.names, cells: readBy(binding, taken.cells) };
      }

      const literal = unwrap(owner.init!);
      const table = many && literal.type === 'ArrayExpression' ? readLiteral(literal, owner.scope, depth + 1) : undefined;

      return table && [...table.members.values()].every((member) => member.kind === 'leaf') ? anyMember(owner, table) : undefined;
    }

    case 'MemberExpression':
      // `O.splice(a, 1)[0]`
      return !many && expression.computed ? takenFrom(expression.object, scope, true, depth + 1) : undefined;
    case 'CallExpression': {
      const callee = unwrap(expression.callee);

      if (callee.type !== 'MemberExpression' || callee.computed || !(many ? GIVES_LIST : GIVES_MEMBER).has(callee.property.name))
        return undefined;

      return takenFrom(callee.object, scope, true, depth + 1);
    }

    default:
      return undefined;
  }
}

/** `undefined` if the build cannot read the value. */
function writtenValue(write: Write, binding: ConstBinding, table: Table): Names | undefined {
  if (write.value === 'unknown') return undefined;
  if (write.value === 'members') return anyMember(binding, table);

  const read = (node: Node, scope: Scope, depth: number): Names | undefined => {
    if (depth > GUARD_DEPTH) return undefined;
    const value = unwrap(node);

    switch (value.type) {
      case 'SpreadElement':
        return takenFrom(value.argument, scope, true, depth + 1);
      case 'ChainExpression':
        return read(value.expression, scope, depth + 1);
      case 'AssignmentExpression':
        return value.operator === '=' ? read(value.right, scope, depth + 1) : undefined;
      case 'ConditionalExpression':
      case 'LogicalExpression': {
        // `a && b` is `b`, or a value of `a` that is no name.
        if (value.operator === '&&') return read(value.right, scope, depth + 1);
        const first = read(value.consequent ?? value.left, scope, depth + 1);
        const second = first && read(value.alternate ?? value.right, scope, depth + 1);

        return first && second && either(first, second);
      }

      case 'Literal':
        if (typeof value.value !== 'string' || value.value === '') return NO_NAME;
        break;
      case 'TemplateLiteral':
        if (value.expressions.length === 0 && value.quasis[0].value.cooked === '') return NO_NAME;
        break;
      case 'UnaryExpression':
        if (value.operator === 'void' || typeof value.argument.value === 'number') return NO_NAME;
        break;
      case 'Identifier': {
        const binding = scope.lookup(value.name);

        if (!binding && value.name === 'undefined') return NO_NAME;
        if (binding?.kind !== 'const' || !binding.init) break;
        const held = read(binding.init, binding.scope, depth + 1);

        return held && { names: held.names, cells: readBy(binding, held.cells) };
      }
    }

    return staticNames(value, scope, depth) ?? takenFrom(value, scope, false, depth);
  };

  return read(write.value, write.scope, 0);
}

/**
 * The names written to the members an expression was read from, or the write that reaches one with a value the build cannot
 * read. A write is followed at most twice, first as one that only may reach the member and then as one that does, so cycles end.
 */
function followWrites(
  { names: created, cells }: Names,
  values: Map<Write, Names | undefined>,
): { references: RouteReference[] } | { unread: Write } {
  const references: RouteReference[] = [];
  /** The writes followed: whether as one that certainly reaches. */
  const followed = new Map<Write, boolean>();
  const queue = cells.map((cell) => ({ cell, sure: true }));
  /** The cells walked, per table. */
  const walked = new Map<ConstBinding, Set<string>>();

  // The queue grows while it is walked.
  for (const { cell, sure } of queue) {
    const { binding, table, key, before } = cell;
    const id = JSON.stringify([key ?? null, before ?? null, sure]);
    let seen = walked.get(binding);

    if (!seen) walked.set(binding, (seen = new Set()));
    if (seen.has(id)) continue;
    seen.add(id);

    for (const write of binding.writes) {
      if (key !== undefined && typeof write.keys !== 'string' && !write.keys.includes(key)) continue;
      if (before !== undefined && write.inline && write.node.start > before) continue;
      // `TABLE[key] = …` may mean another member than the one read, unless the read takes any or only writes can fill it.
      const reaches =
        sure &&
        (key === undefined || write.keys !== 'some' || !table.members.has(key)) &&
        (!write.ifEmpty || isAbsent(table, write.keys));

      if (followed.get(write) || (followed.has(write) && !reaches)) continue;
      followed.set(write, reaches);
      if (!values.has(write)) values.set(write, writtenValue(write, binding, table));
      const value = values.get(write);

      if (!value) {
        if (reaches) return { unread: write };
        continue;
      }

      const start = typeof write.value === 'string' ? write.node.start : write.value.start;

      for (const name of value.names) {
        if (!created.includes(name)) references.push(reaches ? { name, start } : { name, start, maybe: true });
      }

      for (const next of write.once ? readAt(write.node.end, value.cells) : value.cells)
        queue.push({ cell: next, sure: reaches });
    }
  }

  return { references };
}

/** Whether the literal proves the members written under `keys` absent. */
function isAbsent(table: Table, keys: Write['keys']): boolean {
  return table.members.size === 0 || (typeof keys !== 'string' && keys.every((key) => !table.members.has(key)));
}

/**
 * Reads an object or array literal as a table. Unreadable (`undefined`) if a member could be something other than what is
 * written: a spread, a getter or setter, a computed key the build cannot resolve, a hole, or a `__proto__` key (it sets the
 * prototype, so other keys could resolve through it). The later of two equal keys wins, as in JS.
 */
function readLiteral(literal: Node, scope: Scope, depth: number): Table | undefined {
  if (depth > GUARD_DEPTH) return undefined;
  const members = new Map<string, TableNode>();
  const add = (key: string, value: Node): boolean => {
    const node = readValue(value, scope, depth + 1);

    if (!node) return false;
    members.set(key, node);

    return true;
  };

  if (literal.type === 'ObjectExpression') {
    for (const property of literal.properties as Node[]) {
      if (property.type !== 'Property' || property.kind !== 'init') return undefined;
      let key: string | undefined;

      if (property.computed) {
        const names = writtenKey(property.key, scope, depth + 1);

        key = names?.length === 1 ? names[0] : undefined;
      } else {
        key = (property.key.name ?? String(property.key.value)) as string;
        if (key === '__proto__') return undefined;
      }

      if (key === undefined || !add(key, property.value)) return undefined;
    }
  } else {
    for (const [index, element] of (literal.elements as (Node | null)[]).entries()) {
      if (!element || element.type === 'SpreadElement' || !add(String(index), element)) return undefined;
    }
  }

  return { kind: 'table', members };
}

const isLiteral = (node: Node): boolean => node.type === 'ObjectExpression' || node.type === 'ArrayExpression';

/** A member's value: a table for a literal, a leaf for exactly one name, otherwise opaque (`t('x')`, a number, another object). */
function readValue(node: Node, scope: Scope, depth: number): TableNode | undefined {
  const value = unwrap(node);

  if (isLiteral(value)) return readLiteral(value, scope, depth);
  const names = staticNames(value, scope, depth);

  return names?.names.length === 1 ? { kind: 'leaf', name: names.names[0]!, cells: names.cells } : { kind: 'opaque' };
}

/** Whether a `const` table that holds more than names is used other than by reading member chains (see `ConstBinding`). */
function isRefused(binding: ConstBinding): boolean {
  if (binding.refused === 'busy') return true;
  if (binding.refused !== undefined) return binding.refused;
  binding.refused = 'busy';
  let refused = binding.escaped;

  for (const chain of binding.chains) {
    if (refused) break;
    // A chain the walk cannot read at all (`undefined`) refuses: nothing says it leaves the table alone.
    refused = selectNodes(chain.top, chain.scope, 0, true)?.some((member) => member.kind === 'table') ?? true;
  }

  binding.refused = refused;

  return refused;
}

/**
 * The members an expression can evaluate to, of a table written in this module: the root is a `const` bound to an object or
 * array literal, each `.key` / `[key]` step selects members — a key the build cannot know selects all of them. `undefined`
 * if a step cannot be followed (a key the table lacks, a step into a name or an opaque member, an unreadable or escaping
 * table). `walk` is how `isRefused` follows a chain to see which tables it can reach: it does not ask whether the table is
 * refused, and a step that finds nothing (a name, an opaque member, a missing key) adds nothing instead of ending the read.
 * The end may be any kind of member; the caller decides what it needs.
 */
function selectNodes(
  node: Node,
  scope: Scope,
  depth: number,
  walk = false,
  root: TableRoot = { guarded: false },
): TableNode[] | undefined {
  if (depth > GUARD_DEPTH) return undefined;
  const target = unwrap(node);

  if (target.type === 'Identifier') {
    const binding = scope.lookup(target.name);

    if (binding?.kind !== 'const' || !binding.init) return undefined;
    const literal = unwrap(binding.init);

    if (!isLiteral(literal)) return undefined;
    const table = readLiteral(literal, binding.scope, depth + 1);

    if (!table) return undefined;
    // The values stay what was read only while nothing changes or passes on a table that holds more than names.
    root.guarded = [...table.members.values()].some((member) => member.kind !== 'leaf');
    root.binding = binding;
    root.table = table;
    if (!walk && root.guarded && isRefused(binding)) return undefined;

    return [table];
  }

  if (target.type !== 'MemberExpression') return undefined;
  const objects = selectNodes(target.object, scope, depth + 1, walk, root);

  if (!objects) return undefined;
  const property = target.property as Node;
  const numeric = target.computed && property.type === 'Literal' && typeof property.value === 'number';
  // A key is read only where it is written out: one read from another table may be changed there.
  const key = stepKeys(target, scope, depth + 1);
  const selected = new Set<TableNode>();

  for (const object of objects) {
    if (object.kind !== 'table') {
      if (walk) continue;

      return undefined;
    }

    // A list of names that nothing guards (`ORDER.reverse()`) may be in another order: any index selects every value it is
    // created with.
    if (!key || (numeric && !walk && !root.guarded)) {
      for (const member of object.members.values()) selected.add(member);
      continue;
    }

    for (const name of key) {
      const member = object.members.get(name);

      if (member) selected.add(member);
      else if (!walk) return undefined;
    }
  }

  return [...selected];
}

/** A key given as a literal, a template without expressions, a `const` string, or a conditional of those; otherwise `undefined`. */
function writtenKey(node: Node, scope: Scope, depth: number): readonly string[] | undefined {
  if (depth > GUARD_DEPTH) return undefined;
  const key = unwrap(node);

  if (key.type === 'Literal' || key.type === 'TemplateLiteral') return staticNames(key, scope, depth)?.names;
  if (key.type === 'ConditionalExpression') {
    const consequent = writtenKey(key.consequent, scope, depth + 1);
    const alternate = consequent && writtenKey(key.alternate, scope, depth + 1);

    return consequent && alternate ? [...consequent, ...alternate] : undefined;
  }

  if (key.type !== 'Identifier') return undefined;
  const binding = scope.lookup(key.name);

  return binding?.kind === 'const' && binding.init ? writtenKey(binding.init, binding.scope, depth + 1) : undefined;
}

/** Whether an identifier node is a use of a binding (not a property name, a declared name or a label). */
function isReference(node: Node, parent: Node | undefined): boolean {
  if (!parent) return false;

  switch (parent.type) {
    case 'MemberExpression':
      return parent.object === node || parent.computed;
    case 'Property':
      return parent.value === node || (parent.computed && parent.key === node);
    case 'MethodDefinition':
    case 'PropertyDefinition':
    case 'AccessorProperty':
    case 'TSAbstractMethodDefinition':
    case 'TSAbstractPropertyDefinition':
    case 'TSAbstractAccessorProperty':
      return parent.value === node || (parent.computed && parent.key === node);
    case 'TSEnumMember':
      return parent.initializer === node;
    case 'VariableDeclarator':
      return parent.id !== node;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ClassDeclaration':
    case 'ClassExpression':
    case 'TSEnumDeclaration':
      return parent.id !== node;
    case 'ImportSpecifier':
    case 'ImportDefaultSpecifier':
    case 'ImportNamespaceSpecifier':
    case 'MetaProperty':
    case 'ExportAllDeclaration':
    case 'LabeledStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      return false;
    case 'ExportSpecifier':
      return parent.local === node;
    default:
      return true;
  }
}

/** Whether a member chain `top` (child of `parent`) is written to, called, or destructured into: its table could change. */
function changesOrLeaves(top: Node, parent: Node, grandparent: Node | undefined): boolean {
  switch (parent.type) {
    case 'AssignmentExpression':
      return parent.left === top;
    case 'UpdateExpression':
    case 'ChainExpression':
    case 'ArrayPattern':
    case 'AssignmentPattern':
    case 'RestElement':
      return true;
    case 'UnaryExpression':
      return parent.operator === 'delete';
    case 'CallExpression':
    case 'NewExpression':
      return parent.callee === top;
    case 'TaggedTemplateExpression':
      return parent.tag === top;
    case 'ForInStatement':
    case 'ForOfStatement':
      return parent.left === top;
    case 'Property':
      return grandparent?.type === 'ObjectPattern';
    default:
      return false;
  }
}

/** How a failed member read relates to a table of names: its root is a `const` (or an alias of one) bound to a literal. */
type TableRead = 'unreadable' | 'guarded' | 'names';

function readsTable(node: Node, scope: Scope): TableRead | undefined {
  let current = unwrap(node);

  while (current.type === 'ChainExpression' || current.type === 'MemberExpression')
    current = unwrap(current.type === 'ChainExpression' ? current.expression : current.object);
  if (current === unwrap(node)) return undefined;
  let where = scope;

  // `const Q = R; Q[k].t`: follow aliases of a name to the table (a few hops).
  for (let hops = 0; hops < 5 && current.type === 'Identifier'; hops++) {
    const binding = where.lookup(current.name);

    if (binding?.kind !== 'const' || !binding.init) return undefined;
    const init = unwrap(binding.init);

    if (isLiteral(init)) {
      const table = readLiteral(init, binding.scope, 0);

      if (!table) return 'unreadable';

      return [...table.members.values()].some((member) => member.kind !== 'leaf') ? 'guarded' : 'names';
    }

    current = init;
    where = binding.scope;
  }

  return undefined;
}

// -- Messages ---------------------------------------------------------------------------------------------------

/** The literal start of a name built at runtime: `user-profile.` of `` `user-profile.${tab}` `` or `'user-profile.' + tab`. */
function prefixOf(node: Node): string {
  const expression = unwrap(node);

  if (expression.type === 'TemplateLiteral') return expression.quasis[0].value.cooked as string;
  if (expression.type === 'BinaryExpression' && expression.operator === '+') {
    const left = unwrap(expression.left);

    if (left.type === 'Literal' && typeof left.value === 'string') return left.value;

    return prefixOf(left);
  }

  return '';
}

/** Names starting with `prefix`, the closest first (no further dot), at most five. */
function suggestions(prefix: string, names: readonly string[]): string[] {
  if (!prefix) return [];
  const matching = names.filter((name) => name.startsWith(prefix) && name !== prefix);
  const near = matching.filter((name) => !name.slice(prefix.length).includes('.'));

  return (near.length > 0 ? near : matching).sort();
}

/** A node's source on one line, cut for a message. */
function excerpt(code: string, node: Node): string {
  const source = code.slice(node.start, node.end).replace(/\s+/g, ' ');

  return source.length > 60 ? `${source.slice(0, 57)}…` : source;
}

/** `cause`: how the failed read relates to a table, or the write to the member it reads that has an unreadable value. */
function dynamicMessage(code: string, node: Node, sink: string, names: readonly string[], cause?: TableRead | Write): string {
  const shown = excerpt(code, node);
  const prefix = prefixOf(node);
  const near = suggestions(prefix, names);
  const listed = near.length > 5 ? `${near.slice(0, 5).join(', ')}, …` : near.join(', ');
  const lines = [
    `route names sent to the browser must be written out: ${shown} (${sink}) is ${prefix ? 'built at runtime' : 'not known at build time'}, ` +
      'so the build cannot tell which routes this page needs.',
  ];

  if (near.length === 1) {
    lines.push(`Did you mean ${near[0]}? Write it as a literal: '${near[0]}'.`);
  } else if (near.length > 1) {
    const expression = unwrap(node);
    const variable =
      expression.type === 'TemplateLiteral' && expression.expressions.length === 1
        ? code.slice(expression.expressions[0].start, expression.expressions[0].end)
        : 'condition';
    const [first, second] = near as [string, string];
    const example =
      variable === 'condition'
        ? `condition ? '${first}' : '${second}'`
        : `${variable} === '${first.slice(prefix.length)}' ? '${first}' : '${second}'`;

    lines.push(`Did you mean one of ${listed}? Write them as literals, e.g. ${example}.`);
  } else {
    // Only `<Link>` and `<Island>` take a URL as `href`; a form or an action names its route.
    const takesHref = /^<(Link|Island) /.test(sink);

    lines.push(
      "Write the name as a literal — a conditional of literals works too (isOwn ? 'a.edit' : 'a.show'). " +
        (takesHref
          ? 'A route that comes from props or the server: send its URL instead (router.url() on the server) as href, not its name.'
          : 'A route that comes from props or the server: send its URL instead (router.url() on the server), not its name.'),
    );
  }

  if (typeof cause === 'object') {
    const line = code.slice(0, cause.node.start).split('\n').length;

    lines.push(
      `A member it reads is written at line ${line} with a value the build cannot read: \`${excerpt(code, cause.node)}\`. Write a name out there as well.`,
    );
  } else if (cause === 'unreadable')
    lines.push(
      'A table of names must be an object or array literal in this module, without a spread, a getter or a `__proto__` key; ' +
        'a computed key in it must be a literal or a `const` string.',
    );
  else if (cause === 'guarded')
    lines.push(
      'A table with a nested table or a member that is not a written-out name is read only if this module just indexes it ' +
        '(`TABLE[kind].draft`) — it is not exported, passed on, aliased or changed — and the access names a key the table has and ends at a written-out name.',
    );
  else if (cause === 'names') lines.push('The access must end at a written-out name of the table (`TABLE[kind]`).');

  return lines.join(' ');
}
