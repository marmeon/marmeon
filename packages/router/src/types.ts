import type { Constructor, Token } from '@marmeon/core';
import type { NoReservedKeys, ReservedContextKey } from './middleware.ts';
import type { BodyOf, RequestDefinition, StandardSchemaV1, WithQuery } from './request-definition.ts';
import type { RequestState } from './request.ts';
import type { RouteDefinition } from './route-definition.ts';

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';

export type EmptyObject = {};

/** Flattens intersections so editor tooltips show `{ id: string; user: User }` instead of `A & B`. */
export type Simplify<T> = { [K in keyof T]: T[K] } & {};

/** Right-biased merge: keys in `B` override keys in `A`. */
export type Merge<A, B> = Simplify<Omit<A, keyof B> & B>;

// ---------------------------------------------------------------------------
// Path parameters
// ---------------------------------------------------------------------------

/** `id`, `id?`, `id*` or `id{[0-9]+}` -> `{ id: string }` / `{ id?: string }`; `id*` takes the rest of the path, `''` at its root. */
type ParamEntry<Segment extends string> = Segment extends `${infer Name}{${string}}`
  ? ParamEntry<Name>
  : Segment extends `${infer Name}?`
    ? { [K in Name]?: string }
    : Segment extends `${infer Name}*`
      ? { [K in Name]: string }
      : { [K in Segment]: string };

/**
 * Extracts typed parameters from a Hono-style path. A parameter is a whole segment (`/:name`); a `:` inside a segment is text,
 * as everywhere else a pattern is read.
 *
 * @example ExtractParams<'/teams/:team/users/:id?'> // { team: string; id?: string }
 */
export type ExtractParams<Path extends string> = Path extends `:${string}`
  ? ExtractParams<`/${Path}`>
  : Path extends `${string}/:${infer Segment}/${infer Rest}`
    ? ParamEntry<Segment> & ExtractParams<`/${Rest}`>
    : Path extends `${string}/:${infer Segment}`
      ? ParamEntry<Segment>
      : EmptyObject;

// ---------------------------------------------------------------------------
// Context & middleware
// ---------------------------------------------------------------------------

/** What every handler and middleware gets: the raw request, its route and parameters, plus query, input and cookies. */
export interface RequestContext<TParams extends object = EmptyObject> extends RequestState {
  readonly request: Request;
  readonly params: TParams;
  readonly route: RouteDefinition;
}

/**
 * What a handler or middleware receives: the request context plus everything
 * that upstream middleware added via `next({ ... })`.
 */
export type HttpContext<TState extends object = EmptyObject, TParams extends object = EmptyObject> = RequestContext<TParams> &
  TState;

/**
 * Middleware that adds nothing may call `next()`; otherwise the extension is mandatory, also when only some
 * member of a union adds keys. `any` (the only `object` that `unknown` extends) counts as nothing declared, so a
 * middleware without declared keys fits where a pipeline takes any middleware.
 */
export type Next<TAdd extends object> = unknown extends TAdd
  ? (extension?: TAdd) => Promise<Response>
  : [TAdd] extends [never]
    ? (extension: TAdd) => Promise<Response>
    : [AddedKeys<TAdd>] extends [never]
      ? (extension?: TAdd) => Promise<Response>
      : (extension: TAdd) => Promise<Response>;

/** The keys any member of a union adds; `keyof` alone would keep only the keys every member shares. */
type AddedKeys<T> = T extends unknown ? Exclude<keyof T, ReservedContextKey> : never;

/**
 * A pipeline stage. `TRequires` is the context it needs from earlier middleware,
 * `TAdds` is what it contributes to later middleware and the final handler.
 *
 * `handle` is a property, not a method: property function types are checked contravariantly under
 * `strictFunctionTypes`, so middleware whose requirements are unmet is a compile error.
 */
export interface MiddlewareHandler<TRequires extends object = EmptyObject, TAdds extends object & NoReservedKeys = EmptyObject> {
  readonly handle: (ctx: HttpContext<TRequires>, next: Next<TAdds>) => Response | Promise<Response>;
  /**
   * Runs after the response has been handed off — for work the client should not
   * wait for (cleanup, metrics). Errors are logged, never sent.
   */
  readonly terminate?: (ctx: HttpContext<TRequires>, response: Response) => void | Promise<void>;
}

/** Middleware as a plain object, from `defineMiddleware`. */
export interface Middleware<
  TRequires extends object = EmptyObject,
  TAdds extends object & NoReservedKeys = EmptyObject,
> extends MiddlewareHandler<TRequires, TAdds> {
  readonly name: string;
  /** The keys it adds to the context; see `DefineMiddlewareOptions`. */
  readonly adds?: readonly string[];
}

/**
 * Middleware as a class: built per request from the container, so it gets
 * constructor injection like a controller. See docs/middleware.md#middleware-classes.
 */
export type MiddlewareClass<TRequires extends object = any, TAdds extends object & NoReservedKeys = any> = new (
  ...args: any[]
) => MiddlewareHandler<TRequires, TAdds>;

export type MiddlewareLike<TRequires extends object = EmptyObject, TAdds extends object & NoReservedKeys = EmptyObject> =
  | Middleware<TRequires, TAdds>
  | MiddlewareClass<TRequires, TAdds>;

export type AnyMiddleware = MiddlewareLike<any, any>;

// ---------------------------------------------------------------------------
// Actions (closures & invokable controllers)
// ---------------------------------------------------------------------------

export type Handler<TCtx, TResult = unknown> = (ctx: TCtx) => TResult;

/**
 * What a controller instance must offer to serve a route with context `TCtx`. `handle` is a property, so a controller
 * that needs more context than the route provides is a compile error (checked contravariantly).
 */
export interface Invokable<TCtx, TResult = unknown> {
  readonly handle: (ctx: TCtx) => TResult;
}

/**
 * An invokable controller (REPR): one class per endpoint, one `handle(ctx)`.
 * Constructor arguments are the container's concern.
 *
 * With `static request = defineRequest(…)`, `authorize(ctx)` must accept the route's context, and `handle` gets it
 * plus the validated `body` and the parsed `query`. One type with an optional `request`: a union of "with" and
 * "without request" lets an `authorize` that needs more context slip through the "without" branch.
 */
export type ControllerClass<
  TCtx = any,
  TSchema extends StandardSchemaV1 = any,
  TQuery extends StandardSchemaV1 = any,
  TResult = unknown,
> = (new (...args: any[]) => Invokable<WithQuery<TCtx, TQuery> & BodyOf<TSchema>, TResult>) & {
  readonly request?: RequestDefinition<TSchema, TCtx, TQuery>;
};

// ---------------------------------------------------------------------------
// Route binding
// ---------------------------------------------------------------------------

/**
 * Turns a route parameter into what the controller works with.
 * The router stays free of any database: repositories — or any injectable class — implement it.
 * Returning `undefined` answers 404.
 */
export interface RouteBinder<T> {
  resolveRouteBinding(value: string, binding: RouteBindingContext): T | undefined | Promise<T | undefined>;
  /**
   * Types only, never set: what `Route.bind(…, { with })` may name for this binder, and what it then resolves to — a
   * {@link RouteBindingWith}. A binder without it takes no `with`. See docs/routing.md#loading-relations-with-the-record.
   */
  readonly routeBindingWith?: RouteBindingWith;
}

/**
 * What a binder loads besides the record (`Route.bind('post', PostRepository, { with: ['author'] })`), as a type: `with` lists the
 * names, and `value` — an interface member that reads `this['with']` — is the record with the named ones loaded. Repositories have
 * one. See docs/routing.md#loading-relations-with-the-record.
 */
export interface RouteBindingWith {
  readonly with: readonly string[];
  readonly value: unknown;
}

/**
 * What a binder gets besides the value. `TState` is the state of its route the binder reads (`RouteBindingContext<Authenticated>` for
 * `ctx.user`); `Route.bind()` accepts it only on a route that has it. See docs/routing.md#your-own-binder.
 */
export interface RouteBindingContext<TState extends object = {}> {
  readonly ctx: HttpContext<TState, Readonly<Record<string, string>>>;
  /** Scoped bindings (`{ scopedBy: 'team' }`): the parent it must belong to, and the column that points at it. */
  readonly scope?: { readonly param: string; readonly parent: unknown; readonly column: string };
  /** What the route asks to load with the record (`{ with: ['author'] }`) — names from the code, never from the request. */
  readonly with?: readonly string[];
}

/** The state keys the binder class (or any member of a union) reads that the registrar's routes lack — `never` when there are none. */
type MissingState<B, TState extends object> = B extends new (...args: any[]) => {
  resolveRouteBinding(value: any, binding: infer C): any;
}
  ? C extends { readonly ctx: infer Needed }
    ? HttpContext<TState, Readonly<Record<string, string>>> extends Needed
      ? never
      : Exclude<keyof Needed, keyof HttpContext<TState, Readonly<Record<string, string>>>> | 'state'
    : never
  : never;

/**
 * `unknown` when the routes of a registrar with state `TState` give binder class `B` the context it reads; otherwise an object whose
 * property names the problem. Used by `Route.bind()`; any member of a union that reads more makes it fail.
 */
export type CheckBinderState<B, TState extends object> = [MissingState<B, TState>] extends [never]
  ? unknown
  : {
      readonly 'the binder reads more of the request than this route has — bind it behind the middleware that adds it (authenticate(), …), or drop it from its RouteBindingContext<…>': MissingState<
        B,
        TState
      >;
    };

/** A class that binds route parameters — built per request from the container. */
export type RouteBinderClass<T = unknown> = (new (...args: any[]) => RouteBinder<T>) & {
  /**
   * `true` on a binder that reads `binding.scope` and finds the record only within its parent (a repository does). Only such a binder
   * takes `scopedBy`; see docs/routing.md#your-own-binder.
   */
  readonly routeBindingScoped?: true;
};

/** The binder's {@link RouteBindingWith} — never for one that declares none. */
type WithOf<B> = B extends new (...args: any[]) => infer I
  ? 'routeBindingWith' extends keyof I
    ? I extends { readonly routeBindingWith?: infer L extends RouteBindingWith | undefined }
      ? NonNullable<L>
      : never
    : never
  : never;

/** The names `Route.bind(param, B, { with })` takes — none for a binder without a `routeBindingWith`. */
export type BindingWith<B> = [WithOf<B>] extends [never]
  ? never
  : WithOf<B> extends { readonly with: readonly (infer N extends string)[] }
    ? N
    : never;

/** What a binder class resolves to — with the relations `W` loaded when `Route.bind()` names some. */
export type BoundValue<B, W extends string = never> = [W] extends [never]
  ? B extends new (...args: any[]) => RouteBinder<infer T>
    ? T
    : never
  : (WithOf<B> & { readonly with: readonly W[] })['value'];

/**
 * A binder class with a static `table` (a repository) must name the table its instances are typed for —
 * `static table = 'articles'` on a `Repository<'users'>` is caught here.
 */
export type ConsistentBinder<B> = B extends { readonly table: infer S }
  ? InstanceType<B & (new (...args: any[]) => unknown)> extends { readonly table: infer I }
    ? [S] extends [I]
      ? unknown
      : { readonly table: { expected: I } } // an object, so the message names it (two literals would collapse to never)
    : unknown
  : unknown;

export interface RouteBinding {
  readonly param: string;
  readonly binder: RouteBinderClass;
  readonly scopedBy?: string;
  readonly column?: string;
  readonly with?: readonly string[];
  /** The record may be found by its key by anyone who may call the route (`bind(…, { public: true })`). */
  readonly public?: true;
}

/**
 * Builds a class from the request's container, or gives what a token is bound to (`resolve(Translator)`, `resolve(Clock)`).
 * Without a container (a router built on its own) a class is built with `new` and a token throws. See
 * docs/routing.md#after-the-checks.
 */
export type ClassResolver = <T>(key: Constructor<T> | Token<T>) => T;

/**
 * A closure or a controller class. `TSchema` and `TQuery` are inferred from the controller's `request` (`never` without
 * them), `TResult` from what it returns (the routes of other methods than GET refuse an island, see `Route.post`).
 */
export type Action<TCtx, TSchema extends StandardSchemaV1 = never, TQuery extends StandardSchemaV1 = never, TResult = unknown> =
  | Handler<TCtx, TResult>
  | ControllerClass<TCtx, TSchema, TQuery, TResult>;

/**
 * What a region result carries — `this.island(…)` of @marmeon/http — so the router can tell an island's controller
 * by its type alone (it never imports http): islands are GET routes, `<Island route>` takes only them, `<Link>` none.
 */
export interface RegionResultMarker {
  readonly region: 'island';
}

/**
 * What a layer result carries — `this.view(…).layer({ base })` of @marmeon/http — so the router's types can tell a
 * layer route by its controller alone: `<Link layer>` takes only them.
 */
export interface LayerResultMarker {
  readonly region: 'layer';
}

export type AnyAction = Action<any, any, any>;

/**
 * One page a route with parameters puts in the sitemap: the parameters of its path, and when it last changed.
 * See docs/seo.md#sitemap-and-robotstxt.
 */
export interface SitemapEntry<TParams = Record<string, string | number>> {
  readonly params: TParams;
  readonly lastModified?: Date;
  /**
   * The language versions of this page, itself included, by hreflang (`de`, `en-GB`, `x-default`), each as the parameters of the same
   * route; written as `<xhtml:link>`s. See docs/seo.md#sitemap-and-robotstxt.
   */
  readonly alternates?: Readonly<Record<string, TParams>>;
}

/**
 * What a controller's `sitemap()` returns for a route marked with `.sitemap()`: its entries, as a list, a generator or a
 * promise of a list. See docs/seo.md#sitemap-and-robotstxt.
 */
export type SitemapEntries<TParams = Record<string, string | number>> =
  | Iterable<SitemapEntry<TParams>>
  | AsyncIterable<SitemapEntry<TParams>>
  | Promise<readonly SitemapEntry<TParams>[]>;
