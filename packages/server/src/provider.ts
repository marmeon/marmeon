import {
  defineConfig,
  env,
  environment,
  type Application,
  type ConfigOf,
  type Container,
  type ServiceProvider,
} from '@marmeon/core';
import { Router } from '@marmeon/router';
import { DevDocument } from './dev-document.ts';
import { DevRequestRecorder, type RequestRecorder } from './error-page/recorder-token.ts';
import { healthPathsOf } from './health.ts';
import { isProxyEntry } from './proxies.ts';
import { ServerTiming } from './server-timing.ts';

const BODY_UNIT_CONVERSION =
  'in whole MB now: `8m` → `8`, bytes ÷ 1,048,576; under 1 MB use `createHttpKernel({ maxBodyBytes })`';

/** The server's configuration: `PORT`, `HOST` and the `SERVER_*` variables. See docs/deployment.md#configuration. */
export const ServerConfig = defineConfig('server', {
  env: env({
    /** The port to listen on; `0` asks the system for a free one (the start line names the port it got). */
    PORT: env.integer().min(0).max(65_535).default(3000),
    /**
     * The interface the server listens on: default `127.0.0.1`, this machine only (`marmeon dev`, behind a proxy on the same
     * host); `0.0.0.0` or `::`: every interface (a container, a PaaS, a phone testing `marmeon dev`).
     */
    HOST: env.string().default('127.0.0.1'),
    /** Largest accepted request body in MB (1,024-based), a whole number from 1 to 1024 (the body is buffered in memory). Less than 1 MB: `createHttpKernel({ maxBodyBytes })`. */
    SERVER_MAX_BODY_MB: env
      .integer('Expected a whole number of MB, like 8')
      .min(1, 'Expected at least 1 MB')
      .max(1024, 'Expected at most 1024 MB (1 GiB); larger files go through upload()')
      .default(8),
    /** Most fields and groups one form body may build, a whole number from 1 to 1000000; more is a 413. See docs/requests.md#configuration. */
    SERVER_MAX_FORM_FIELDS: env
      .integer('Expected a whole number of fields, like 50000')
      .min(1, 'Expected at least 1 field')
      .max(1_000_000, 'Expected at most 1000000 fields')
      .default(50_000),
    /**
     * The app's proxies (load balancers), comma-separated: addresses or ranges — `127.0.0.1,10.0.0.0/8,fd00::/8` — or
     * `*` when the app is only reachable through its own proxy. Only from these, `X-Forwarded-For` sets `ctx.ip` and
     * `X-Forwarded-Proto`/`X-Forwarded-Host` the request's URL (`https://…`). Default: none — the headers are ignored.
     */
    SERVER_TRUSTED_PROXIES: env
      .list(env.string())
      .check(
        (entries) => entries.every(isProxyEntry),
        (entries) =>
          `Expected addresses or ranges like 10.0.0.0/8, or *: ${entries.flatMap((entry, index) => (isProxyEntry(entry) ? [] : `entry ${index + 1}`)).join(', ')} is not one (use * if every peer is your proxy)`,
      )
      .default([]),
    /** Overrides the asset version derived from the build — e.g. the git commit of the deployment. */
    SERVER_ASSET_VERSION: env.string().optional(),
    /**
     * `false`: no server rendering — pages go out without markup and the browser renders them (single pages:
     * `Page.ssr = false`). Not `SSR`: Vite and Vitest set that one themselves.
     */
    SERVER_SSR_ENABLED: env.boolean().default(true),
    /**
     * Where the health endpoints answer: liveness at this path, readiness below it (`/up/ready`). `off`: neither —
     * e.g. when the app's own route needs `/up`.
     */
    SERVER_HEALTH_PATH: env
      .string()
      .regex(/^(?:off|\/[\w./-]*[\w-])$/, 'Expected a path like /up or /healthz (no trailing slash), or off')
      .default('/up'),
    /**
     * Seconds the server keeps taking requests after SIGTERM: `/up/ready` answers 503 at once, so a load balancer stops
     * sending new ones, and only then the server closes and drains. Default 0 — set it (5 is typical) behind a load
     * balancer that learns about a stopping instance only from its probes (kamal-proxy, Traefik, a cloud load balancer).
     */
    SERVER_SHUTDOWN_DELAY_SECONDS: env
      .number('Expected seconds, like 5 or 0.5')
      .min(0, 'Expected seconds, like 5 or 0.5')
      .max(300, 'Expected at most 300 seconds')
      .default(0),
    /**
     * Seconds an idle keep-alive connection stays open. Default 65 — longer than the proxy in front keeps its idle
     * connections to the app (nginx's upstream `keepalive_timeout` 60 s, an AWS load balancer's idle timeout 60 s): the side that
     * closes first must be the proxy, or a request it sends on a connection the app is just closing fails (a 502). Behind a proxy
     * that keeps them longer (a Google load balancer: 600 s) set it above that.
     */
    SERVER_KEEP_ALIVE_TIMEOUT_SECONDS: env
      .integer('Expected seconds, like 65')
      .min(0, 'Expected seconds, like 65')
      .min(1, 'Expected at least 1 second')
      .max(3600, 'Expected at most 3600 seconds')
      .default(65),
    /** The app's own address: the document head's absolute URLs are built from it, and its host is one the development server writes `last-error.md` for (besides the loopback names). */
    APP_URL: env.string().optional(),
    NODE_ENV: env.string().optional(),
  })
    .renamed('MAX_BODY_SIZE', 'SERVER_MAX_BODY_MB', { conversion: BODY_UNIT_CONVERSION })
    .renamed('SERVER_MAX_BODY_SIZE', 'SERVER_MAX_BODY_MB', { conversion: BODY_UNIT_CONVERSION })
    .renamed('HEALTH_PATH', 'SERVER_HEALTH_PATH')
    .renamed('ASSET_VERSION', 'SERVER_ASSET_VERSION')
    .renamed('SHUTDOWN_DELAY', 'SERVER_SHUTDOWN_DELAY_SECONDS')
    .renamed('KEEP_ALIVE_TIMEOUT', 'SERVER_KEEP_ALIVE_TIMEOUT_SECONDS')
    .renamed('TRUSTED_PROXIES', 'SERVER_TRUSTED_PROXIES')
    .renamed('SSR_ENABLED', 'SERVER_SSR_ENABLED'),
  resolve: (e) => ({
    port: e.PORT,
    /** The interface to listen on (env `HOST`, default 127.0.0.1). */
    host: e.HOST,
    maxBodyBytes: e.SERVER_MAX_BODY_MB * 1024 ** 2,
    maxFormFields: e.SERVER_MAX_FORM_FIELDS,
    assetVersion: e.SERVER_ASSET_VERSION,
    appUrl: e.APP_URL,
    trustedProxies: e.SERVER_TRUSTED_PROXIES,
    ssr: e.SERVER_SSR_ENABLED,
    /** The liveness path of the health endpoints (readiness: `<path>/ready`), or `false` without them. */
    health: e.SERVER_HEALTH_PATH === 'off' ? (false as const) : e.SERVER_HEALTH_PATH,
    /** How long the server keeps taking requests after SIGTERM, not ready any more, in milliseconds. */
    shutdownDelayMs: Math.round(e.SERVER_SHUTDOWN_DELAY_SECONDS * 1000),
    /** How long an idle keep-alive connection stays open, in milliseconds — above the proxy's (`SERVER_KEEP_ALIVE_TIMEOUT_SECONDS`). */
    keepAliveTimeoutMs: e.SERVER_KEEP_ALIVE_TIMEOUT_SECONDS * 1000,
    /** The `Server-Timing` header: only when `NODE_ENV=development` — not in tests, never in production. */
    serverTiming: environment.isDevelopment(e),
    /**
     * Development error handling: the error page with code, request, queries and solutions, exception details in
     * JSON errors, the Vite overlay for server-rendering errors. Only when `NODE_ENV=development` — never "not production":
     * a production or test server shows the plain error page, whatever `APP_ENV` says.
     */
    debug: environment.isDevelopment(e),
  }),
});
export type ServerConfig = ConfigOf<typeof ServerConfig>;

/**
 * Brings the server's configuration — and, in development only, the `Server-Timing` header and the error page's
 * request recorder: both listen to the app's channels until the app shuts down. In production neither is loaded,
 * and no channel gets a subscriber. Found by `marmeon discover` like any package the app lists.
 */
export class ServerServiceProvider implements ServiceProvider {
  static config = [ServerConfig];

  #timing: ServerTiming | undefined;
  #recorder: RequestRecorder | undefined;

  register(container: Container): void {
    // What packages add to the development documents (the devtools' link) — bound before any provider boots, never in production.
    if (container.make(ServerConfig).debug) container.instance(DevDocument, new DevDocument());
  }

  async boot(app: Application): Promise<void> {
    const config = app.container.make(ServerConfig);

    // So `claimedBy()` knows where the health check answers in a command too, where no kernel starts.
    if (app.container.has(Router)) app.container.make(Router).bindHealthPaths(healthPathsOf(config.health));
    if (config.serverTiming) {
      this.#timing = new ServerTiming(app);
      app.container.instance(ServerTiming, this.#timing);
    }

    if (config.debug) {
      // Loaded only here: a production server never imports the error page's code.
      const { createRequestRecorder } = await import('./error-page/recorder.ts');

      this.#recorder = createRequestRecorder(app);
      app.container.instance(DevRequestRecorder, this.#recorder);
    }
  }

  shutdown(): void {
    this.#timing?.close();
    this.#timing = undefined;
    this.#recorder?.close();
    this.#recorder = undefined;
  }
}
