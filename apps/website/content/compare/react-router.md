# Marmeon vs React Router

Marmeon is a TypeScript framework with [React pages](../../../../docs/pages.md#introduction) that brings the pieces of a backend as one set: [routes and controllers](../../../../docs/controllers.md#introduction), [validation](../../../../docs/validation.md#introduction), [policies](../../../../docs/authorization.md#introduction), [sign-in](../../../../docs/authentication.md#introduction), a [database](../../../../docs/database.md#introduction), [jobs](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction), in one codebase. React Router is a router for React that you can use as a full framework, with loaders, actions and server rendering. The difference that matters most is what sits behind a loader or an action: React Router connects the UI to a backend, and Marmeon is the backend, with its pages in front.

## What each is

Marmeon is a framework for web apps and APIs. Your routes, controllers, policies and views are TypeScript that runs [directly on Node.js 26.10 or newer](../../../../docs/installation.md#requirements), and [types run from the database column to the form error](../../../../docs/why-marmeon.md#what-it-stands-for). A module keeps its [routes in a routes file](../../../../docs/routing.md#route-files), and the app runs as [a Node process](../../../../docs/deployment.md#roles-and-processes).

React Router calls itself a multi-strategy router for React, one that you can use as a React framework or as minimally as you want. It has three modes, Declarative, Data and Framework, and each adds features to the one before. Framework mode wraps Data mode with a Vite plugin and adds type-safe routes and the SPA, SSR and static rendering strategies. Its makers describe React Router as their React meta-framework, and they say they are taking Remix in a different direction: Remix is a separate framework that they develop next to React Router.

## At a glance

| | Marmeon | React Router |
| --- | --- | --- |
| What you run | [A Node process or a Docker image](../../../../docs/deployment.md#the-docker-image) | A server for server rendering, or static files for a single-page app or pre-rendered pages |
| Runtime | [Node.js 26.10 or newer](../../../../docs/installation.md#requirements) | Node.js 22.22.0 or newer, as of 8.5.3 |
| Routing | [Routes declared in each module's routes file](../../../../docs/routing.md#route-files) | Routes configured in a routes file, each with a URL pattern and a route module |
| Pages | [React components, rendered on the server and hydrated](../../../../docs/pages.md#server-rendering) | Client rendering, server rendering or pre-rendering, as you choose |
| Handling a request | [Controllers](../../../../docs/controllers.md#introduction) | Loaders for reading data and actions for changing it |
| Request checks | [Middleware](../../../../docs/middleware.md#introduction) | Middleware on a route or a common ancestor |
| Database | [Kysely](../../../../docs/database.md#introduction), with SQLite, Postgres or [MySQL 8.4 or newer](../../../../docs/database.md#mysql) | A database client that your loaders and actions call |
| Sign-in | [Passwords](../../../../docs/authentication.md#signing-in), [remember me](../../../../docs/authentication.md#remember-me), [passkeys](../../../../docs/passkeys.md#passwordless-sign-in) and [two-factor](../../../../docs/two-factor-authentication.md#introduction) | Cookie and session storage; the sign-in itself you write |
| Authorization | [Policies in TypeScript](../../../../docs/authorization.md#writing-policies), and [every route decides](../../../../docs/authorization.md#every-route-decides) | Checks you write in each loader and action |
| Sessions | [A session store with several drivers](../../../../docs/session.md#introduction) | Cookie, memory, file and database-backed session storage, used in loaders and actions |
| Bundling | [Vite](../../../../docs/vite.md#introduction) | A Vite plugin in framework mode |

## How they differ

### What sits behind a loader

In React Router, a loader reads data and an action changes it, and the framework revalidates the page's loader data after an action. Its backend-for-frontend guide says React Router can be your full-stack application, and that the services it needs are your database, a mailer, job queues and existing backend APIs. Its documentation describes no database layer, mailer or job queue of its own: those are services your server connects to.

Marmeon brings these pieces as one set in one codebase: [routes and controllers](../../../../docs/controllers.md#introduction), [validation](../../../../docs/validation.md#introduction), [policies](../../../../docs/authorization.md#writing-policies), [sign-in](../../../../docs/authentication.md#introduction), [a database layer](../../../../docs/database.md#introduction), [queues](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction). You test mail, queued jobs, storage and the schedule with [fakes](../../../../docs/fakes.md#introduction).

### Who may call a route

React Router's data loading guide says a parent loader cannot protect the loaders and actions of its child routes: each protected loader and action must authenticate the request and authorize access to the data or operation. Middleware on a protected route or a common ancestor can run the shared checks, and you write them.

In Marmeon, every route must decide who may call it, or [the app does not start](../../../../docs/authorization.md#every-route-decides). The decision is the route's `authorize`, usually [a policy](../../../../docs/authorization.md#writing-policies), so a route you forgot cannot go live open.

### Sessions and sign-in

React Router's sessions guide says its session storage parses and generates cookies and stores session data in a database or on a filesystem. It has no user model or sign-in route: the sign-in is code you write in your loaders and actions.

Marmeon has [a session store](../../../../docs/session.md#introduction) and builds [sign-in](../../../../docs/authentication.md#introduction) on it, with [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction).

### Routes and pages

Marmeon declares routes in code. Each module has [a routes file](../../../../docs/routing.md#route-files), and a route has [a name that is checked wherever you link to it](../../../../docs/routing.md#typed-route-names). React Router configures routes in a routes file too, and it generates types for each route module. In Marmeon, [a controller hands a page its props](../../../../docs/pages.md#props), and the page takes their types from the controller.

Marmeon renders [every page on the server first and streams it](../../../../docs/pages.md#server-rendering), then the browser hydrates it. You can [turn server rendering off for a page](../../../../docs/pages.md#server-rendering). React Router lets you choose between client rendering, server rendering and pre-rendering, and it says server rendering needs a deployment that supports it.

### Deployment

You run [Marmeon as one Node process or a Docker image](../../../../docs/deployment.md#roles-and-processes), with [a queue worker and a scheduler](../../../../docs/deployment.md#roles-and-processes) as processes of their own. React Router can be deployed two ways, as fullstack hosting or as static hosting, and its documentation lists templates for Node.js with Docker and for several hosting providers.

## When Marmeon is the better choice

- You want sign-in, sessions and two-factor in the framework. Marmeon has [sign-in](../../../../docs/authentication.md#introduction), [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction), where React Router ships cookie and session storage and leaves the sign-in to you.
- You want access rules as policies, with a check that every route decides. Marmeon writes them as [policies](../../../../docs/authorization.md#writing-policies) and [refuses to start when a route does not decide](../../../../docs/authorization.md#every-route-decides), where React Router has you authorize in each loader and action.
- You want validation with rules and messages in your users' language, shown at the form's fields. Marmeon has [validation](../../../../docs/validation.md#introduction) with [messages](../../../../docs/validation.md#messages) and [field errors in forms](../../../../docs/forms.md#fields-and-errors), where the React Router guide returns field errors from checks you write and suggests a third-party validation library.
- You want a data layer with migrations in the framework. Marmeon has [a database layer](../../../../docs/database.md#introduction) and [migrations](../../../../docs/migrations.md#introduction), where React Router's loaders and actions call a database client you choose.
- You run background jobs and scheduled tasks. Marmeon has [jobs on queues](../../../../docs/queues.md#introduction) with workers and [a scheduler](../../../../docs/scheduling.md#introduction), where React Router treats job queues as services your server connects to and its documentation does not cover scheduling.
- You send mail. Marmeon has [mail](../../../../docs/mail.md#introduction) with [views written in React](../../../../docs/mail.md#mail-views-in-react), where React Router treats a mailer as a service your server connects to.
- You want pages that follow a channel and update when something changes. Marmeon has [real-time updates](../../../../docs/realtime.md#introduction), which the React Router documentation does not cover.
- You want tests that assert on mail, jobs, files and the clock. Marmeon has [fakes for them](../../../../docs/fakes.md#introduction), [HTTP tests](../../../../docs/http-tests.md#introduction) and [a clock you can move](../../../../docs/time.md#moving-the-clock), where React Router ships a route stub for components and recommends end-to-end tests against a running application.

## When React Router is the better choice

- You only need a router in an existing React single-page app. React Router's declarative and data modes add routing and data loading to the app you have, where Marmeon is a whole app with its own pages.
- You host static files. React Router's SPA mode and pre-rendering produce files at build time that any static host can serve, where a Marmeon app always runs as [a Node process](../../../../docs/deployment.md#roles-and-processes).
- You deploy to a serverless or edge platform that has its own React Router template. Marmeon runs as long-lived processes: [web, queue worker and scheduler](../../../../docs/deployment.md#roles-and-processes).
- You keep a backend in another language, such as Ruby, PHP or Elixir, and want a new web layer in front of it. React Router's backend-for-frontend guide describes exactly that, where Marmeon brings its own backend.

## Using Marmeon with React Router

A React Router app in framework mode can keep its routes and pages and call Marmeon as its backend, from its loaders and actions. Marmeon's [API routes](../../../../docs/routing.md#api-routes) answer with [JSON](../../../../docs/responses.md#json), and a route that uses [`authenticate('api')`](../../../../docs/api-tokens.md#authenticating-requests) reads an [API token](../../../../docs/api-tokens.md#creating-tokens) from the `Authorization: Bearer` header. A request with a bad token gets a 401, and [abilities](../../../../docs/api-tokens.md#abilities) limit what a token may do. [A policy can check them](../../../../docs/authorization.md#policies-and-api-tokens) on the same route.

On the React Router side, the backend-for-frontend guide shows a loader that calls a backend with fetch and a bearer token from an environment variable, and says that this keeps tokens and secrets out of client bundles. A loader is removed from the client bundles, so keep the Marmeon token in a loader or an action and never call Marmeon with it from the browser.

## Moving from React Router

- **Routes.** The routes file and its route modules become entries in [a routes file](../../../../docs/routing.md#route-files), each with [a controller](../../../../docs/controllers.md#introduction).
- **Loaders.** A loader becomes a controller that answers with [a page and its props](../../../../docs/responses.md#pages). Data that streams in later moves to [deferred props](../../../../docs/deferred-props.md#introduction).
- **Actions and forms.** An action becomes [a controller with its request declared](../../../../docs/controllers.md#defining-what-a-controller-accepts), and forms post to it as [forms by route name](../../../../docs/forms.md#forms-by-route-name) with [field errors](../../../../docs/forms.md#fields-and-errors).
- **Sessions.** Cookie session storage and flash messages become [the session](../../../../docs/session.md#introduction) and [flash data](../../../../docs/session.md#flash-data).
- **Middleware.** Middleware exports become [middleware on routes](../../../../docs/middleware.md#on-routes).
- **Resource routes.** A route that returns JSON becomes [a controller that returns JSON](../../../../docs/responses.md#json).
- **Types.** The generated route types become [typed route names](../../../../docs/routing.md#typed-route-names) and typed props.
- **Tests.** Route stubs and end-to-end tests become [page tests](../../../../docs/testing-pages.md#introduction) and [HTTP tests](../../../../docs/http-tests.md#introduction).
- **Rendering.** Marmeon renders pages on the server by default and can [turn that off per page](../../../../docs/pages.md#server-rendering). React Router renders on the server when you choose server rendering.

## Sources

- [React Router home](https://reactrouter.com/home)
- [Picking a mode](https://reactrouter.com/start/modes)
- [Routing](https://reactrouter.com/start/framework/routing)
- [Rendering strategies](https://reactrouter.com/start/framework/rendering)
- [Data loading](https://reactrouter.com/start/framework/data-loading)
- [Actions](https://reactrouter.com/start/framework/actions)
- [Deploying](https://reactrouter.com/start/framework/deploying)
- [Testing](https://reactrouter.com/start/framework/testing)
- [Sessions and cookies](https://reactrouter.com/explanation/sessions-and-cookies)
- [Backend for frontend](https://reactrouter.com/explanation/backend-for-frontend)
- [Form validation](https://reactrouter.com/how-to/form-validation)
- [Middleware](https://reactrouter.com/how-to/middleware)
- [File uploads](https://reactrouter.com/how-to/file-uploads)
- [Single page app](https://reactrouter.com/how-to/spa)
- [Pre-rendering](https://reactrouter.com/how-to/pre-rendering)
- [React Router v8](https://remix.run/blog/react-router-v8)
- [react-router on npm](https://www.npmjs.com/package/react-router)
