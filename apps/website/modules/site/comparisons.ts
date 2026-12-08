import { COMPARE_URL } from './links.ts';

/**
 * The twelve things a comparison page rates, in this order. Each row has a `key` (the key of every claim), the `label` that names it
 * and the `docs` page and anchor that back Marmeon's side. The comment above a row says what counts as `built-in` when the other tool's
 * makers ship it. `deployment` is left out on purpose: every tool deploys somehow, so a status would say nothing.
 */
export const FEATURES = [
  // URL-to-code mapping of their own
  { key: 'routing', label: 'Routing', docs: '/docs/routing#introduction' },
  // HTML pages rendered on the server from components or templates
  { key: 'pages', label: 'Pages', docs: '/docs/pages#introduction' },
  // request-input rules that answer with field errors
  { key: 'validation', label: 'Validation', docs: '/docs/validation#introduction' },
  // sign-in with sessions or tokens
  { key: 'authentication', label: 'Sign-in', docs: '/docs/authentication#introduction' },
  // a place for access rules (policies, permissions, abilities)
  { key: 'authorization', label: 'Authorization', docs: '/docs/authorization#introduction' },
  // a data layer and migrations
  { key: 'database', label: 'Database', docs: '/docs/database#introduction' },
  // background jobs on a queue with workers
  { key: 'queues', label: 'Jobs', docs: '/docs/queues#introduction' },
  // recurring tasks on a schedule
  { key: 'scheduling', label: 'Scheduling', docs: '/docs/scheduling#introduction' },
  // mail sending through transports
  { key: 'mail', label: 'Mail', docs: '/docs/mail#introduction' },
  // updates pushed to browsers (WebSockets, server-sent events)
  { key: 'realtime', label: 'Real-time', docs: '/docs/realtime#introduction' },
  // file storage on disks or object stores
  { key: 'storage', label: 'Files', docs: '/docs/storage#introduction' },
  // fakes or test doubles for mail, jobs, files or time in their test tools
  { key: 'testing', label: 'Test fakes', docs: '/docs/fakes#introduction' },
] as const satisfies readonly { readonly key: string; readonly label: string; readonly docs: `/docs/${string}` }[];
export type FeatureKey = (typeof FEATURES)[number]['key'];

/**
 * The four statuses. A first-party package the other tool's docs describe counts as `built-in`, the yardstick Marmeon's own packages
 * are measured by. Beta and alpha go into the note, not into a status.
 */
export const STATUSES = {
  'built-in': {
    label: 'Built in',
    meaning: 'Its makers ship it, in the framework or a first-party package its docs describe, and it runs in your app.',
  },
  partly: { label: 'Partly', meaning: 'Its makers ship part of it; the note says which part and what you add.' },
  hosted: { label: 'Hosted service', meaning: 'Its makers run it as a service of their platform, and your app calls it.' },
  'bring-your-own': {
    label: 'Bring your own',
    meaning: "Its docs point you to a library or service you choose, or say where the tool's scope ends.",
  },
} as const;
export type FeatureStatus = keyof typeof STATUSES;

/**
 * The other tool's status for one key: what its official docs say, at `source` (an https URL listed under the page's `## Sources`).
 * Only `bring-your-own` may instead rest on the scope rule: the other tool's official docs define what it ships, and a piece they do
 * not cover is bring-your-own. Such a claim sets `scope: true`, has no `source`, and its note starts with "Not covered by".
 */
export type FeatureClaim =
  | { readonly status: 'built-in'; readonly source: string; readonly note?: string }
  | { readonly status: Exclude<FeatureStatus, 'built-in' | 'bring-your-own'>; readonly source: string; readonly note: string }
  | { readonly status: 'bring-your-own'; readonly source: string; readonly note: string; readonly scope?: never }
  | { readonly status: 'bring-your-own'; readonly scope: true; readonly note: string; readonly source?: never };

/** Marmeon's own statuses: each is backed by the docs page of its feature (`FEATURES[].docs`). */
export const MARMEON_FEATURES: Readonly<Record<FeatureKey, FeatureStatus>> = {
  routing: 'built-in',
  pages: 'built-in',
  validation: 'built-in',
  authentication: 'built-in',
  authorization: 'built-in',
  database: 'built-in',
  queues: 'built-in',
  scheduling: 'built-in',
  mail: 'built-in',
  realtime: 'built-in',
  storage: 'built-in',
  testing: 'built-in',
};

/** The groups a comparison belongs to, in the order the registry lists its entries (the content test enforces it). */
export const GROUPS = ['React frameworks', 'JavaScript server frameworks', 'Backend platforms', 'Other languages'] as const;
export type ComparisonGroup = (typeof GROUPS)[number];

/** A tool the website compares Marmeon with: the data behind `content/compare/<slug>.md`. Client-safe: no server imports. */
export interface Comparison {
  /** URL segment and file name: `/compare/<slug>`, `content/compare/<slug>.md`. Lower-case words with dashes. */
  readonly slug: string;
  /** The other tool's name as its makers write it, used in the title `Marmeon vs <name>`. */
  readonly name: string;
  /** What kind of tool it is, one short phrase for the overview: 'React framework', 'Backend as a service'. */
  readonly kind: string;
  /** One sentence for the overview card. */
  readonly summary: string;
  /** The meta description, 50 to 160 characters. */
  readonly description: string;
  /** When the facts about the other tool were checked, and against which version: `{ month: 'December 2026', version: 'Example 1.0' }`. */
  readonly asOf: { readonly month: string; readonly version: string };
  /** The other tool's name where it stands alone, as the title of its card under "What each is"; defaults to `name`: 'T3 Stack' for 'the T3 Stack'. */
  readonly label?: string;
  /** `name` names more than one tool ('Express and Fastify'): the headings read "are the better choice". */
  readonly plural?: true;
  readonly group: ComparisonGroup;
  /** The other tool's status per key. Build-time data: the sources never reach a view's props. */
  readonly features: Readonly<Record<FeatureKey, FeatureClaim>>;
}

/** The comparisons in the order the overview lists them: grouped in `GROUPS` order, within a group in the order of writing. */
export const COMPARISONS: readonly Comparison[] = [
  {
    slug: 'nextjs',
    name: 'Next.js',
    kind: 'React framework',
    summary: "A React framework for rendering and routing, next to a framework that also brings the server's pieces.",
    description:
      'Marmeon and Next.js compared: routing, rendering, data, sign-in and deployment, and when Next.js is the better choice for your app.',
    asOf: { month: 'December 2026', version: 'Next.js 16.5.1' },
    group: 'React frameworks',
    features: {
      routing: { status: 'built-in', source: 'https://nextjs.org/docs/app/getting-started/installation' },
      pages: { status: 'built-in', source: 'https://nextjs.org/docs/app/getting-started/server-and-client-components' },
      validation: {
        status: 'bring-your-own',
        source: 'https://nextjs.org/docs/app/guides/forms',
        note: 'Server-side checks through a schema library such as Zod or Valibot',
      },
      authentication: {
        status: 'bring-your-own',
        source: 'https://nextjs.org/docs/app/guides/authentication',
        note: 'The docs recommend an auth library and list a dozen, from Auth.js to Clerk',
      },
      authorization: {
        status: 'bring-your-own',
        source: 'https://nextjs.org/docs/app/guides/authentication',
        note: 'Checks live in a Data Access Layer you write',
      },
      database: {
        status: 'bring-your-own',
        source: 'https://nextjs.org/docs/app/getting-started/fetching-data',
        note: 'Queries run through an ORM or database client of your choice',
      },
      queues: {
        status: 'bring-your-own',
        source: 'https://nextjs.org/docs/app/guides/background-jobs',
        note: 'Best-effort work uses after(); a queue means the Workflow SDK, a separate library',
      },
      scheduling: {
        status: 'bring-your-own',
        source: 'https://nextjs.org/docs/app/guides/background-jobs',
        note: 'Delayed steps come from the Workflow SDK, a separate library',
      },
      mail: {
        status: 'bring-your-own',
        source: 'https://nextjs.org/docs/app/guides/backend-for-frontend',
        note: 'Guides send mail through a helper you write',
      },
      realtime: {
        status: 'partly',
        source: 'https://nextjs.org/docs/app/guides/streaming',
        note: 'Route Handlers can stream responses such as Server-Sent Events',
      },
      storage: {
        status: 'bring-your-own',
        source: 'https://nextjs.org/docs/app/guides/backend-for-frontend',
        note: 'User files belong in a storage service you choose',
      },
      testing: {
        status: 'bring-your-own',
        source: 'https://nextjs.org/docs/app/guides/testing',
        note: 'Setup guides for Jest, Vitest, Playwright and Cypress',
      },
    },
  },
  {
    slug: 'react-router',
    name: 'React Router',
    kind: 'React framework',
    summary: "A router for React with a framework mode, next to a framework that also brings the server's pieces.",
    description:
      'Marmeon and React Router compared: routing, loaders and actions, sign-in, data and deployment, and when React Router is the better choice.',
    asOf: { month: 'December 2026', version: 'React Router 8.5.3' },
    group: 'React frameworks',
    features: {
      routing: { status: 'built-in', source: 'https://reactrouter.com/start/framework/routing' },
      pages: { status: 'built-in', source: 'https://reactrouter.com/start/framework/rendering' },
      validation: {
        status: 'bring-your-own',
        source: 'https://reactrouter.com/how-to/form-validation',
        note: 'Actions return field errors from checks you write; the guide suggests a validation library',
      },
      authentication: {
        status: 'partly',
        source: 'https://reactrouter.com/explanation/sessions-and-cookies',
        note: 'Cookie and session storage ship; the sign-in itself you write',
      },
      authorization: {
        status: 'bring-your-own',
        source: 'https://reactrouter.com/start/framework/data-loading',
        note: 'Each loader and action, or middleware you write, checks access',
      },
      database: {
        status: 'bring-your-own',
        source: 'https://reactrouter.com/explanation/backend-for-frontend',
        note: 'Loaders and actions call a database client you choose',
      },
      queues: {
        status: 'bring-your-own',
        source: 'https://reactrouter.com/explanation/backend-for-frontend',
        note: 'Job queues are services your server connects to',
      },
      scheduling: { status: 'bring-your-own', scope: true, note: 'Not covered by the React Router docs' },
      mail: {
        status: 'bring-your-own',
        source: 'https://reactrouter.com/explanation/backend-for-frontend',
        note: 'A mailer is a service your server connects to',
      },
      realtime: { status: 'bring-your-own', scope: true, note: 'Not covered by the React Router docs' },
      storage: {
        status: 'partly',
        source: 'https://reactrouter.com/how-to/file-uploads',
        note: 'The uploads guide uses a local-disk storage package; you write the upload handler and the file route',
      },
      testing: {
        status: 'bring-your-own',
        source: 'https://reactrouter.com/start/framework/testing',
        note: 'A route stub for components; route tests run end to end, for example in Playwright',
      },
    },
  },
  {
    slug: 'redwoodjs',
    name: 'RedwoodJS',
    kind: 'Full-stack framework',
    summary:
      'A React framework with a GraphQL API, now winding down, next to a framework that reaches pages through routes and controllers.',
    description:
      'Marmeon and RedwoodJS compared: request path, pages, sign-in, jobs and real-time, when RedwoodJS fits, and how to move an existing Redwood app.',
    asOf: { month: 'December 2026', version: 'RedwoodJS 8.9.0 (now Redwood GraphQL)' },
    group: 'React frameworks',
    features: {
      routing: { status: 'built-in', source: 'https://docs.redwoodjs.com/docs/router' },
      pages: {
        status: 'partly',
        source: 'https://docs.redwoodjs.com/docs/prerender',
        note: 'React pages run in the browser; Redwood prerenders chosen routes at build time',
      },
      validation: { status: 'built-in', source: 'https://docs.redwoodjs.com/docs/services' },
      authentication: { status: 'built-in', source: 'https://docs.redwoodjs.com/docs/authentication' },
      authorization: { status: 'built-in', source: 'https://docs.redwoodjs.com/docs/how-to/role-based-access-control-rbac' },
      database: { status: 'built-in', source: 'https://docs.redwoodjs.com/docs/tutorial/chapter0/what-is-redwood' },
      queues: { status: 'built-in', source: 'https://docs.redwoodjs.com/docs/background-jobs' },
      scheduling: {
        status: 'partly',
        source: 'https://docs.redwoodjs.com/docs/background-jobs',
        note: 'No recurring syntax yet; a job schedules its next run itself',
      },
      mail: { status: 'built-in', source: 'https://docs.redwoodjs.com/docs/mailer' },
      realtime: {
        status: 'built-in',
        source: 'https://docs.redwoodjs.com/docs/realtime',
        note: 'GraphQL subscriptions and live queries; needs a serverful deployment',
      },
      storage: {
        status: 'built-in',
        source: 'https://docs.redwoodjs.com/docs/uploads',
        note: 'Experimental; disk and in-memory adapters',
      },
      testing: {
        status: 'partly',
        source: 'https://docs.redwoodjs.com/docs/mailer',
        note: 'Mail goes to an in-memory handler in tests; uploads can use in-memory storage',
      },
    },
  },
  {
    slug: 't3-stack',
    name: 'the T3 Stack',
    label: 'T3 Stack',
    kind: 'Next.js starter',
    summary:
      'A starter that wires Next.js, tRPC, Prisma or Drizzle, NextAuth.js and Tailwind once, next to one framework with one upgrade path.',
    description:
      'Marmeon and the T3 Stack compared: a starter of separate libraries against one framework, with sign-in, jobs, mail, and when the T3 Stack fits.',
    asOf: { month: 'December 2026', version: 'create-t3-app 7.40.0' },
    group: 'React frameworks',
    features: {
      routing: { status: 'built-in', source: 'https://create.t3.gg/en/why' },
      pages: { status: 'built-in', source: 'https://create.t3.gg/en/introduction' },
      validation: {
        status: 'partly',
        source: 'https://create.t3.gg/en/usage/trpc',
        note: 'Zod checks tRPC inputs and returns field errors, wired when you choose tRPC at creation',
      },
      authentication: {
        status: 'partly',
        source: 'https://create.t3.gg/en/usage/next-auth',
        note: 'NextAuth.js with a Discord provider, wired when you choose it at creation; further providers you add',
      },
      authorization: {
        status: 'bring-your-own',
        source: 'https://create.t3.gg/en/usage/next-auth',
        note: 'A protected procedure checks for a session; roles and rules you write',
      },
      database: {
        status: 'partly',
        source: 'https://create.t3.gg/en/usage/drizzle',
        note: 'Prisma or Drizzle, wired when you choose it at creation',
      },
      queues: {
        status: 'bring-your-own',
        source: 'https://create.t3.gg/en/introduction',
        note: 'Not in the docs; the introduction expects you to bring your own libraries',
      },
      scheduling: {
        status: 'bring-your-own',
        source: 'https://create.t3.gg/en/introduction',
        note: 'Not in the docs; the introduction expects you to bring your own libraries',
      },
      mail: {
        status: 'bring-your-own',
        source: 'https://create.t3.gg/en/introduction',
        note: 'Not in the docs; the introduction expects you to bring your own libraries',
      },
      realtime: {
        status: 'bring-your-own',
        source: 'https://create.t3.gg/en/other-recs',
        note: 'Contributors suggest Pusher or Soketi for serverless WebSockets; not official',
      },
      storage: {
        status: 'bring-your-own',
        source: 'https://create.t3.gg/en/introduction',
        note: 'Not in the docs; the introduction expects you to bring your own libraries',
      },
      testing: {
        status: 'bring-your-own',
        source: 'https://create.t3.gg/en/usage/trpc',
        note: 'The docs show a sample Vitest test of a router with a mocked session',
      },
    },
  },
  {
    slug: 'nestjs',
    name: 'NestJS',
    kind: 'Node.js server framework',
    summary:
      'A decorator-and-module framework for API backends, next to a framework that has no decorators and brings its pages.',
    description:
      'Marmeon and NestJS compared: decorators and modules against generated constructor lists, pages, jobs, real-time, and when NestJS is the better choice.',
    asOf: { month: 'December 2026', version: 'NestJS 12.6.3' },
    group: 'JavaScript server frameworks',
    features: {
      routing: {
        status: 'built-in',
        source: 'https://docs.nestjs.com/controllers',
        note: 'Decorators on controller classes map routes',
      },
      pages: {
        status: 'partly',
        source: 'https://docs.nestjs.com/http/mvc',
        note: 'Templates render through an engine you install, such as Handlebars',
      },
      validation: {
        status: 'built-in',
        source: 'https://docs.nestjs.com/application/validation',
        note: 'Pipes validate incoming requests',
      },
      authentication: {
        status: 'built-in',
        source: 'https://docs.nestjs.com/security/authentication',
        note: 'A first-party authentication package signs users in',
      },
      authorization: {
        status: 'built-in',
        source: 'https://docs.nestjs.com/security/authorization',
        note: 'A first-party authorization package expresses permissions as policies',
      },
      database: {
        status: 'built-in',
        source: 'https://docs.nestjs.com/data/overview',
        note: 'First-party modules for Drizzle, TypeORM, Sequelize and Mongoose',
      },
      queues: {
        status: 'built-in',
        source: 'https://docs.nestjs.com/application/queues',
        note: 'BullMQ through a first-party package',
      },
      scheduling: {
        status: 'built-in',
        source: 'https://docs.nestjs.com/application/task-scheduling',
        note: 'Cron, intervals and timeouts through a first-party package',
      },
      mail: {
        status: 'built-in',
        source: 'https://docs.nestjs.com/application/mail',
        note: 'Mail classes over SMTP or an email API',
      },
      realtime: {
        status: 'built-in',
        source: 'https://docs.nestjs.com/websockets/gateways',
        note: 'WebSocket gateways with Socket.IO or ws, and Server-Sent Events',
      },
      storage: {
        status: 'built-in',
        source: 'https://docs.nestjs.com/application/file-storage',
        note: 'Local, S3 and S3-compatible disks with signed URLs',
      },
      testing: {
        status: 'built-in',
        source: 'https://docs.nestjs.com/application/mail',
        note: 'An in-memory mail transport and an in-memory file disk; the testing module replaces providers',
      },
    },
  },
  {
    slug: 'adonisjs',
    name: 'AdonisJS',
    kind: 'Full-stack TypeScript framework',
    summary:
      'The closest relative: a backend-first TypeScript framework with Lucid and Edge or Inertia, next to Kysely and React pages without decorators.',
    description:
      'Marmeon and AdonisJS compared: Lucid against Kysely, Edge and Inertia against React pages, accounts, queues and mail, and when AdonisJS is the better choice.',
    asOf: { month: 'December 2026', version: 'AdonisJS 7.7.2' },
    group: 'JavaScript server frameworks',
    features: {
      routing: { status: 'built-in', source: 'https://docs.adonisjs.com/guides/basics/routing' },
      pages: {
        status: 'built-in',
        source: 'https://docs.adonisjs.com/guides/frontend/edgejs',
        note: 'Edge templates, or Inertia with React or Vue and optional server rendering',
      },
      validation: { status: 'built-in', source: 'https://docs.adonisjs.com/guides/basics/validation' },
      authentication: {
        status: 'built-in',
        source: 'https://docs.adonisjs.com/guides/auth/introduction',
        note: 'Session and access-token guards; registration and password recovery are outside its scope',
      },
      authorization: { status: 'built-in', source: 'https://docs.adonisjs.com/guides/auth/authorization' },
      database: { status: 'built-in', source: 'https://docs.adonisjs.com/guides/database/lucid' },
      queues: {
        status: 'built-in',
        source: 'https://docs.adonisjs.com/guides/digging-deeper/queues',
        note: 'An experimental package; its API may change between minor releases',
      },
      scheduling: {
        status: 'built-in',
        source: 'https://docs.adonisjs.com/guides/digging-deeper/queues',
        note: 'Recurring jobs of the experimental queue package',
      },
      mail: { status: 'built-in', source: 'https://docs.adonisjs.com/guides/digging-deeper/mail' },
      realtime: { status: 'built-in', source: 'https://docs.adonisjs.com/guides/digging-deeper/server-sent-events' },
      storage: { status: 'built-in', source: 'https://docs.adonisjs.com/guides/digging-deeper/drive' },
      testing: { status: 'built-in', source: 'https://docs.adonisjs.com/guides/testing/test-doubles' },
    },
  },
  {
    slug: 'express-fastify',
    name: 'Express and Fastify',
    plural: true,
    kind: 'Node.js web frameworks',
    summary: 'Minimal HTTP frameworks you build a stack on, next to one framework that ships sign-in, a database, jobs and mail.',
    description:
      'Marmeon compared with Express and Fastify: minimal Node.js frameworks you assemble, against one set with sign-in, policies, jobs, mail and fakes.',
    asOf: { month: 'December 2026', version: 'Express 5.3.0 and Fastify 5.12.8' },
    group: 'JavaScript server frameworks',
    features: {
      routing: { status: 'built-in', source: 'https://expressjs.com/en/guide/routing.html' },
      pages: {
        status: 'bring-your-own',
        source: 'https://expressjs.com/en/guide/using-template-engines.html',
        note: 'Express renders templates of an engine you pick; Fastify leaves rendering to a plugin',
      },
      validation: {
        status: 'bring-your-own',
        source: 'https://expressjs.com/en/advanced/best-practice-security.html',
        note: 'Fastify validates with JSON Schema; Express leaves input checks to you',
      },
      authentication: {
        status: 'bring-your-own',
        source: 'https://expressjs.com/en/resources/middleware/session.html',
        note: "Express documents session middleware, sign-in is yours; Fastify's docs leave it to plugins",
      },
      authorization: { status: 'bring-your-own', scope: true, note: 'Not covered by the Express or Fastify documentation' },
      database: {
        status: 'bring-your-own',
        source: 'https://expressjs.com/en/guide/database-integration.html',
        note: 'Both point to a driver or ORM you choose; Fastify adds connection plugins',
      },
      queues: { status: 'bring-your-own', scope: true, note: 'Not covered by the Express or Fastify documentation' },
      scheduling: {
        status: 'bring-your-own',
        source: 'https://fastify.dev/ecosystem/',
        note: 'Fastify: an official plugin for periodic jobs; Express: none',
      },
      mail: { status: 'bring-your-own', scope: true, note: 'Not covered by the Express or Fastify documentation' },
      realtime: {
        status: 'bring-your-own',
        source: 'https://fastify.dev/ecosystem/',
        note: 'Fastify: official SSE and WebSocket plugins; Express: none',
      },
      storage: {
        status: 'bring-your-own',
        source: 'https://expressjs.com/en/resources/middleware.html',
        note: 'Express documents an upload middleware; Fastify points to a plugin; storage is yours',
      },
      testing: {
        status: 'bring-your-own',
        source: 'https://fastify.dev/docs/latest/Guides/Testing/',
        note: 'Fastify fakes HTTP requests; neither has fakes for mail, jobs, files or time',
      },
    },
  },
  {
    slug: 'hono',
    name: 'Hono',
    kind: 'Web framework on Web Standards',
    summary:
      'A small router on Web Standards that runs on many runtimes, next to a framework that ships sign-in, a database, jobs and mail.',
    description:
      'Marmeon compared with Hono: a small web framework for many runtimes against one Node.js set with sign-in, policies, a database, jobs and mail.',
    asOf: { month: 'December 2026', version: 'Hono 5.0.0' },
    group: 'JavaScript server frameworks',
    features: {
      routing: { status: 'built-in', source: 'https://hono.dev/docs/api/routing' },
      pages: {
        status: 'built-in',
        source: 'https://hono.dev/docs/guides/jsx',
        note: 'Server-rendered JSX through its own renderer, not React',
      },
      validation: {
        status: 'partly',
        source: 'https://hono.dev/docs/helpers/handler',
        note: 'A thin validator, and experimental request checks in handlers; rules and messages come from a schema library',
      },
      authentication: {
        status: 'partly',
        source: 'https://hono.dev/docs/middleware/builtin/bearer-auth',
        note: 'Checks Basic, bearer and JWT credentials; sign-in and sessions come from third-party middleware',
      },
      authorization: {
        status: 'bring-your-own',
        source: 'https://hono.dev/docs/middleware/builtin/jwk',
        note: 'Access rules go into middleware you write after the token check',
      },
      database: { status: 'bring-your-own', scope: true, note: 'Not covered by the Hono documentation' },
      queues: { status: 'bring-your-own', scope: true, note: 'Not covered by the Hono documentation' },
      scheduling: { status: 'bring-your-own', scope: true, note: 'Not covered by the Hono documentation' },
      mail: { status: 'bring-your-own', scope: true, note: 'Not covered by the Hono documentation' },
      realtime: {
        status: 'built-in',
        source: 'https://hono.dev/docs/helpers/streaming',
        note: 'A helper for Server-Sent Events, and one for WebSockets',
      },
      storage: { status: 'bring-your-own', scope: true, note: 'Not covered by the Hono documentation' },
      testing: {
        status: 'bring-your-own',
        source: 'https://hono.dev/docs/guides/testing',
        note: 'Tests send requests to the app, by code or with the Hono CLI, and a typed client; platform bindings you mock yourself',
      },
    },
  },
  {
    slug: 'supabase',
    name: 'Supabase',
    kind: 'Backend as a service',
    summary: 'A hosted Postgres with sign-in, files and an API, next to a backend you write in TypeScript.',
    description:
      'Marmeon and Supabase compared: a backend you write and run in TypeScript, or a hosted Postgres with auth, storage and an API. When each fits.',
    asOf: { month: 'December 2026', version: 'the hosted platform and Supabase CLI 3.5' },
    group: 'Backend platforms',
    features: {
      routing: {
        status: 'partly',
        source: 'https://supabase.com/docs/guides/functions/routing',
        note: 'Edge Functions answer under their own name; routes inside one come from Hono, Oak or Express',
      },
      pages: {
        status: 'bring-your-own',
        source: 'https://supabase.com/docs/guides/getting-started/quickstarts/nextjs',
        note: 'Pages come from the front end you pick, such as a Next.js app that queries Supabase',
      },
      validation: {
        status: 'partly',
        source: 'https://supabase.com/docs/guides/database/extensions/pg_jsonschema',
        note: 'JSON Schema checks on json columns in Postgres, through the pg_jsonschema extension',
      },
      authentication: {
        status: 'hosted',
        source: 'https://supabase.com/docs/guides/auth',
        note: 'Supabase Auth: passwords, magic links, OTP, social sign-in and SAML SSO, as a service',
      },
      authorization: {
        status: 'hosted',
        source: 'https://supabase.com/docs/guides/getting-started/features',
        note: "Row Level Security policies written in SQL, enforced by the project's Postgres",
      },
      database: {
        status: 'hosted',
        source: 'https://supabase.com/docs/guides/database/overview',
        note: 'A full Postgres per project; migrations through the Supabase CLI',
      },
      queues: {
        status: 'hosted',
        source: 'https://supabase.com/docs/guides/getting-started/features',
        note: 'Supabase Queues, in public alpha',
      },
      scheduling: {
        status: 'hosted',
        source: 'https://supabase.com/docs/guides/getting-started/features',
        note: 'Supabase Cron, in beta',
      },
      mail: {
        status: 'partly',
        source: 'https://supabase.com/docs/guides/auth/auth-smtp',
        note: 'Auth emails can go over your own SMTP server',
      },
      realtime: {
        status: 'hosted',
        source: 'https://supabase.com/docs/guides/realtime',
        note: 'Broadcast, Presence and Postgres changes over websockets, as a service',
      },
      storage: {
        status: 'hosted',
        source: 'https://supabase.com/docs/guides/storage',
        note: 'Supabase Storage: buckets with an S3-compatible API, CDN and image transforms',
      },
      testing: {
        status: 'partly',
        source: 'https://supabase.com/docs/guides/functions/unit-test',
        note: 'Deno tests for Edge Functions',
      },
    },
  },
  {
    slug: 'firebase',
    name: 'Firebase',
    kind: 'Backend as a service',
    summary:
      "Google's hosted platform with a document database, sign-in, files and functions, next to a backend you write in TypeScript with SQL.",
    description:
      'Marmeon and Firebase compared: a backend you write and run in TypeScript with SQL, or hosted Firestore, Auth and Functions. When each fits.',
    asOf: { month: 'December 2026', version: 'the hosted platform and Firebase CLI 15.38' },
    group: 'Backend platforms',
    features: {
      routing: {
        status: 'partly',
        source: 'https://firebase.google.com/docs/functions/http-events',
        note: 'Each function answers at its own URL; routes inside one come from Express or Flask',
      },
      pages: {
        status: 'bring-your-own',
        source: 'https://firebase.google.com/docs/app-hosting',
        note: 'Pages come from the framework you deploy, such as Next.js or Angular on App Hosting',
      },
      validation: {
        status: 'partly',
        source: 'https://firebase.google.com/docs/firestore/security/rules-conditions',
        note: "Security Rules can check the data of a client's write before it is stored",
      },
      authentication: {
        status: 'hosted',
        source: 'https://firebase.google.com/docs/auth',
        note: 'Firebase Authentication: passwords, phone, social providers and anonymous sign-in, as a service',
      },
      authorization: {
        status: 'hosted',
        source: 'https://firebase.google.com/docs/rules',
        note: 'Security Rules for Firestore, Realtime Database and Cloud Storage, deployed apart from your app',
      },
      database: {
        status: 'hosted',
        source: 'https://firebase.google.com/docs/firestore',
        note: 'Firestore stores schemaless documents; SQL Connect adds a managed Postgres with migrations',
      },
      queues: {
        status: 'hosted',
        source: 'https://firebase.google.com/docs/functions/task-functions',
        note: 'Task queue functions on Google Cloud Tasks, with retry and rate limits set in code',
      },
      scheduling: {
        status: 'hosted',
        source: 'https://firebase.google.com/docs/functions/schedule-functions',
        note: 'Scheduled functions, run by Cloud Scheduler',
      },
      mail: {
        status: 'partly',
        source: 'https://firebase.google.com/docs/extensions/official/firestore-send-email',
        note: 'Auth sends its own emails; the Trigger Email extension sends others until March 2027',
      },
      realtime: {
        status: 'hosted',
        source: 'https://firebase.google.com/docs/firestore',
        note: 'Firestore listeners push changed documents to clients, with an offline cache on mobile and web',
      },
      storage: {
        status: 'hosted',
        source: 'https://firebase.google.com/docs/storage',
        note: 'Cloud Storage for Firebase: files in a Google Cloud Storage bucket, guarded by Security Rules',
      },
      testing: {
        status: 'partly',
        source: 'https://firebase.google.com/docs/functions/unit-testing',
        note: 'Local emulators; in offline mode the functions test SDK needs stubs for Firebase calls',
      },
    },
  },
  {
    slug: 'rails',
    name: 'Ruby on Rails',
    label: 'Rails',
    kind: 'Ruby framework',
    summary:
      'The full-stack framework whose guides cover most of the pieces, in Ruby with Hotwire, next to TypeScript with React pages typed from the controller.',
    description:
      'Marmeon and Ruby on Rails compared: Ruby with Hotwire against TypeScript with React pages, sign-in, policies, jobs and real-time, and when Rails fits.',
    asOf: { month: 'December 2026', version: 'Rails 8.1.4.1' },
    group: 'Other languages',
    features: {
      routing: { status: 'built-in', source: 'https://guides.rubyonrails.org/routing.html' },
      pages: {
        status: 'built-in',
        source: 'https://guides.rubyonrails.org/action_view_overview.html',
        note: 'ERB templates, partials and layouts; Hotwire is the default front end',
      },
      validation: {
        status: 'built-in',
        source: 'https://guides.rubyonrails.org/active_record_basics.html',
        note: 'Rules live on models and run before a save',
      },
      authentication: {
        status: 'built-in',
        source: 'https://guides.rubyonrails.org/security.html',
        note: 'The generator covers sign-in, sessions and password reset; sign-up is written by hand',
      },
      authorization: {
        status: 'bring-your-own',
        source: 'https://guides.rubyonrails.org/sign_up_and_settings.html',
        note: 'The guides write access checks by hand, as scoped queries or a controller concern',
      },
      database: { status: 'built-in', source: 'https://guides.rubyonrails.org/active_record_basics.html' },
      queues: {
        status: 'built-in',
        source: 'https://guides.rubyonrails.org/active_job_basics.html',
        note: 'Solid Queue, which stores jobs in the database, is the default backend',
      },
      scheduling: {
        status: 'built-in',
        source: 'https://guides.rubyonrails.org/active_job_basics.html',
        note: 'Recurring tasks of Solid Queue',
      },
      mail: { status: 'built-in', source: 'https://guides.rubyonrails.org/action_mailer_basics.html' },
      realtime: {
        status: 'built-in',
        source: 'https://guides.rubyonrails.org/action_cable_overview.html',
        note: 'Action Cable WebSockets; the default adapter is async, Solid Cable uses the database',
      },
      storage: { status: 'built-in', source: 'https://guides.rubyonrails.org/active_storage_overview.html' },
      testing: { status: 'built-in', source: 'https://guides.rubyonrails.org/testing.html' },
    },
  },
  {
    slug: 'django',
    name: 'Django',
    kind: 'Python framework',
    summary:
      'The Python framework with an ORM, migrations, the admin, auth with permissions, forms and templates, next to TypeScript with React pages typed from the controller.',
    description:
      'Marmeon and Django compared: Python with templates against TypeScript with React pages, sign-in, jobs, real-time, and when Django is the better choice.',
    asOf: { month: 'December 2026', version: 'Django 6.1.4' },
    group: 'Other languages',
    features: {
      routing: { status: 'built-in', source: 'https://docs.djangoproject.com/en/6.1/topics/http/urls/' },
      pages: { status: 'built-in', source: 'https://docs.djangoproject.com/en/6.1/topics/templates/' },
      validation: { status: 'built-in', source: 'https://docs.djangoproject.com/en/6.1/topics/forms/' },
      authentication: { status: 'built-in', source: 'https://docs.djangoproject.com/en/6.1/topics/auth/' },
      authorization: { status: 'built-in', source: 'https://docs.djangoproject.com/en/6.1/topics/auth/default/' },
      database: { status: 'built-in', source: 'https://docs.djangoproject.com/en/6.1/topics/migrations/' },
      queues: {
        status: 'partly',
        source: 'https://docs.djangoproject.com/en/6.1/topics/tasks/',
        note: 'Defines and queues tasks; a worker and a production backend come from a third-party package',
      },
      scheduling: { status: 'bring-your-own', scope: true, note: 'Not covered by the Django documentation' },
      mail: { status: 'built-in', source: 'https://docs.djangoproject.com/en/6.1/topics/email/' },
      realtime: {
        status: 'partly',
        source: 'https://docs.djangoproject.com/en/6.1/ref/request-response/',
        note: 'Streams server-sent events from a view under ASGI; WebSockets come from Channels, a separate package',
      },
      storage: { status: 'built-in', source: 'https://docs.djangoproject.com/en/6.1/topics/files/' },
      testing: { status: 'built-in', source: 'https://docs.djangoproject.com/en/6.1/topics/testing/tools/' },
    },
  },
  {
    slug: 'laravel',
    name: 'Laravel',
    kind: 'PHP framework',
    summary:
      'The PHP framework with its own set of pieces and Inertia for JavaScript front ends, next to one TypeScript codebase with pages typed from the controller.',
    description:
      'Marmeon and Laravel compared: PHP with Inertia against one TypeScript codebase, sign-in, jobs, real-time, and when Laravel is the better choice.',
    asOf: { month: 'December 2026', version: 'Laravel 13.46.0' },
    group: 'Other languages',
    features: {
      routing: { status: 'built-in', source: 'https://laravel.com/php/docs/13.x/routing' },
      pages: {
        status: 'built-in',
        source: 'https://laravel.com/php/docs/13.x/blade',
        note: 'Blade templates; the starter kits add Inertia with React, Svelte or Vue, or Livewire',
      },
      validation: {
        status: 'built-in',
        source: 'https://laravel.com/php/docs/13.x/validation',
        note: 'Forms get a redirect with errors, XHR requests a 422 JSON response',
      },
      authentication: {
        status: 'built-in',
        source: 'https://laravel.com/php/docs/13.x/authentication',
        note: 'Session guard; Sanctum for API tokens, Fortify in the starter kits',
      },
      authorization: { status: 'built-in', source: 'https://laravel.com/php/docs/13.x/authorization' },
      database: { status: 'built-in', source: 'https://laravel.com/php/docs/13.x/eloquent' },
      queues: { status: 'built-in', source: 'https://laravel.com/php/docs/13.x/queues' },
      scheduling: { status: 'built-in', source: 'https://laravel.com/php/docs/13.x/scheduling' },
      mail: { status: 'built-in', source: 'https://laravel.com/php/docs/13.x/mail' },
      realtime: {
        status: 'built-in',
        source: 'https://laravel.com/php/docs/13.x/broadcasting',
        note: 'Broadcasting over WebSockets with Reverb, Pusher Channels, Ably or Mercure',
      },
      storage: { status: 'built-in', source: 'https://laravel.com/php/docs/13.x/filesystem' },
      testing: { status: 'built-in', source: 'https://laravel.com/php/docs/13.x/mocking' },
    },
  },
];

export const comparisonPath = (slug: string) => `${COMPARE_URL}/${slug}`;
