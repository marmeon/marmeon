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
  | { readonly kind: 'other' };

/**
 * A `const` binding, with every use of it in the module (filled while visiting): a nested table is read only if no use
 * lets its values change or leave the module.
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
}

/** What a member of a route table is: a name, a nested table, or something the build cannot read. */
type TableNode =
  | { readonly kind: 'leaf'; readonly name: string }
  | { readonly kind: 'opaque' }
  | { readonly kind: 'table'; readonly members: Map<string, TableNode> };

type Table = Extract<TableNode, { kind: 'table' }>;

const GUARD_DEPTH = 20;

class Scope {
  readonly parent: Scope | undefined;
  readonly bindings = new Map<string, Binding>();

  constructor(parent?: Scope) {
    this.parent = parent;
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
  const pending: { expression: Node; scope: Scope; sink: string; slot: { message: string; start: number } }[] = [];
  const check = (expression: Node, scope: Scope, sink: string): void => {
    // The slot keeps the problem where the sink stands among the others; a sink that reads fine gives its slot up.
    const slot = { message: '', start: expression.start };

    problems.push(slot);
    pending.push({ expression, scope, sink, slot });
  };
  const decide = ({ expression, scope, sink, slot }: (typeof pending)[number]): void => {
    const result = staticNames(expression, scope, 0);

    if (result) {
      for (const name of result) references.push({ name, start: expression.start });
      problems.splice(problems.indexOf(slot), 1);

      return;
    }

    slot.message = dynamicMessage(code, expression, sink, names, readsTable(expression, scope));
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
        inner = new Scope(scope);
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
        inner = new Scope(scope);
        declareStatements(current.body, inner);
        break;
      case 'SwitchStatement':
        inner = new Scope(scope);
        declareStatements(
          (current.cases as Node[]).flatMap((entry) => entry.consequent as Node[]),
          inner,
        );
        break;
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        inner = new Scope(scope);
        const head = (current.init ?? current.left) as Node | null;

        if (head?.type === 'VariableDeclaration') declareStatements([head], inner);
        break;
      }

      case 'CatchClause':
        inner = new Scope(scope);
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

            if (binding?.kind === 'const') binding.escaped = true;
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
          });
        else declarePattern(declarator.id, scope);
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

/** The names an expression can evaluate to, if the build can know them all; otherwise `undefined`. */
function staticNames(node: Node, scope: Scope, depth: number): string[] | undefined {
  if (depth > GUARD_DEPTH) return undefined;
  const expression = unwrap(node);

  switch (expression.type) {
    case 'Literal':
      return typeof expression.value === 'string' ? [expression.value] : undefined;
    case 'TemplateLiteral':
      return expression.expressions.length === 0 ? [expression.quasis[0].value.cooked as string] : undefined;
    case 'ConditionalExpression': {
      const consequent = staticNames(expression.consequent, scope, depth + 1);
      const alternate = consequent && staticNames(expression.alternate, scope, depth + 1);

      return consequent && alternate ? [...consequent, ...alternate] : undefined;
    }

    case 'Identifier': {
      const binding = scope.lookup(expression.name);

      return binding?.kind === 'const' && binding.init ? staticNames(binding.init, binding.scope, depth + 1) : undefined;
    }

    case 'MemberExpression': {
      const selected = selectNodes(expression, scope, depth + 1);

      if (!selected || !selected.every((member): member is TableNode & { kind: 'leaf' } => member.kind === 'leaf'))
        return undefined;

      // A key the build cannot know (`TABS[tab]`) selected every member: all of them are names.
      return [...new Set(selected.map((member) => member.name))];
    }

    default:
      return undefined;
  }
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

  return names?.length === 1 ? { kind: 'leaf', name: names[0]! } : { kind: 'opaque' };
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
function selectNodes(node: Node, scope: Scope, depth: number, walk = false, root = { guarded: false }): TableNode[] | undefined {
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
    if (!walk && root.guarded && isRefused(binding)) return undefined;

    return [table];
  }

  if (target.type !== 'MemberExpression') return undefined;
  const objects = selectNodes(target.object, scope, depth + 1, walk, root);

  if (!objects) return undefined;
  const property = target.property as Node;
  const numeric = target.computed && property.type === 'Literal' && typeof property.value === 'number';
  // A key is read only where it is written out: one read from another table may be changed there.
  const key = !target.computed
    ? [property.name as string]
    : numeric
      ? [String(property.value)]
      : writtenKey(property, scope, depth + 1);
  const selected = new Set<TableNode>();

  for (const object of objects) {
    if (object.kind !== 'table') {
      if (walk) continue;

      return undefined;
    }

    // A list of names that nothing guards (`ORDER.reverse()`) may be in another order: any index selects every value.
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
function writtenKey(node: Node, scope: Scope, depth: number): string[] | undefined {
  if (depth > GUARD_DEPTH) return undefined;
  const key = unwrap(node);

  if (key.type === 'Literal' || key.type === 'TemplateLiteral') return staticNames(key, scope, depth);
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

function dynamicMessage(code: string, node: Node, sink: string, names: readonly string[], tableRead?: TableRead): string {
  const source = code.slice(node.start, node.end).replace(/\s+/g, ' ');
  const shown = source.length > 60 ? `${source.slice(0, 57)}…` : source;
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

  if (tableRead === 'unreadable')
    lines.push(
      'A table of names must be an object or array literal in this module, without a spread, a getter or a `__proto__` key; ' +
        'a computed key in it must be a literal or a `const` string.',
    );
  else if (tableRead === 'guarded')
    lines.push(
      'A table with a nested table or a member that is not a written-out name is read only if this module just indexes it ' +
        '(`TABLE[kind].draft`) — it is not exported, passed on, aliased or changed — and the access names a key the table has and ends at a written-out name.',
    );
  else if (tableRead === 'names') lines.push('The access must end at a written-out name of the table (`TABLE[kind]`).');

  return lines.join(' ');
}
