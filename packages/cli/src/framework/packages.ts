/** What `marmeon add` knows of one framework package. */
export interface FrameworkPackage {
  /** Installed as a development dependency (the app's tooling, not its runtime). */
  readonly dev: boolean;
  /** Ships migrations (`stubs/migrations`), which `marmeon publish` copies into the app. */
  readonly migrations: boolean;
  /** The slug of its page for `marmeon docs <slug>`. */
  readonly docs: string;
  /**
   * The framework packages with service providers it needs at any depth, through `dependencies` and peers that are not optional: the app
   * has to list them, or discovery does not register them. A test computes it from the manifests.
   */
  readonly needs: readonly string[];
}

/**
 * Every published framework package `marmeon add` may install, by full name (`create-marmeon` is not a dependency of an app). The only
 * names that ever reach a package manager's argument list; a test holds it to the packages of the repository.
 */
export const FRAMEWORK_PACKAGES: ReadonlyMap<string, FrameworkPackage> = new Map<string, FrameworkPackage>([
  [
    'marmeon',
    { dev: false, migrations: false, docs: 'installation', needs: ['@marmeon/encryption', '@marmeon/http', '@marmeon/server'] },
  ],
  [
    '@marmeon/auth',
    {
      dev: false,
      migrations: true,
      docs: 'authentication',
      needs: ['@marmeon/cache', '@marmeon/database', '@marmeon/encryption', '@marmeon/http', '@marmeon/session'],
    },
  ],
  ['@marmeon/cache', { dev: false, migrations: true, docs: 'cache', needs: [] }],
  ['@marmeon/chat-notifications', { dev: false, migrations: false, docs: 'chat-notifications', needs: ['@marmeon/fetch'] }],
  ['@marmeon/core', { dev: false, migrations: false, docs: 'container', needs: [] }],
  ['@marmeon/database', { dev: false, migrations: false, docs: 'database', needs: [] }],
  ['@marmeon/devtools', { dev: true, migrations: false, docs: 'devtools', needs: [] }],
  ['@marmeon/encryption', { dev: false, migrations: false, docs: 'encryption', needs: [] }],
  ['@marmeon/fetch', { dev: false, migrations: false, docs: 'http-client', needs: [] }],
  ['@marmeon/http', { dev: false, migrations: false, docs: 'requests', needs: ['@marmeon/encryption'] }],
  [
    '@marmeon/i18n',
    { dev: false, migrations: false, docs: 'localization', needs: ['@marmeon/encryption', '@marmeon/http', '@marmeon/session'] },
  ],
  ['@marmeon/live', { dev: false, migrations: true, docs: 'realtime', needs: ['@marmeon/encryption', '@marmeon/http'] }],
  ['@marmeon/log', { dev: false, migrations: false, docs: 'logging', needs: [] }],
  ['@marmeon/mail', { dev: false, migrations: false, docs: 'mail', needs: [] }],
  [
    '@marmeon/mcp',
    {
      dev: false,
      migrations: false,
      docs: 'mcp-endpoints',
      needs: [
        '@marmeon/auth',
        '@marmeon/cache',
        '@marmeon/database',
        '@marmeon/encryption',
        '@marmeon/http',
        '@marmeon/server',
        '@marmeon/session',
      ],
    },
  ],
  ['@marmeon/notifications', { dev: false, migrations: true, docs: 'notifications', needs: ['@marmeon/database'] }],
  [
    '@marmeon/oauth',
    {
      dev: false,
      migrations: true,
      docs: 'oauth',
      needs: [
        '@marmeon/auth',
        '@marmeon/cache',
        '@marmeon/database',
        '@marmeon/encryption',
        '@marmeon/fetch',
        '@marmeon/http',
        '@marmeon/session',
      ],
    },
  ],
  ['@marmeon/otel', { dev: false, migrations: false, docs: 'observability', needs: [] }],
  ['@marmeon/queue', { dev: false, migrations: true, docs: 'queues', needs: [] }],
  ['@marmeon/react', { dev: false, migrations: false, docs: 'pages', needs: ['@marmeon/encryption', '@marmeon/http'] }],
  ['@marmeon/redis', { dev: false, migrations: false, docs: 'redis', needs: [] }],
  ['@marmeon/router', { dev: false, migrations: false, docs: 'navigation', needs: [] }],
  ['@marmeon/scheduler', { dev: false, migrations: false, docs: 'scheduling', needs: ['@marmeon/cache'] }],
  ['@marmeon/search', { dev: false, migrations: true, docs: 'full-text-search', needs: ['@marmeon/database'] }],
  ['@marmeon/server', { dev: false, migrations: false, docs: 'deployment', needs: ['@marmeon/encryption', '@marmeon/http'] }],
  ['@marmeon/session', { dev: false, migrations: true, docs: 'session', needs: ['@marmeon/encryption', '@marmeon/http'] }],
  ['@marmeon/storage', { dev: false, migrations: true, docs: 'storage', needs: [] }],
  [
    '@marmeon/table',
    {
      dev: false,
      migrations: false,
      docs: 'tables',
      needs: ['@marmeon/auth', '@marmeon/cache', '@marmeon/database', '@marmeon/encryption', '@marmeon/http', '@marmeon/session'],
    },
  ],
  [
    '@marmeon/testing',
    { dev: true, migrations: false, docs: 'testing', needs: ['@marmeon/encryption', '@marmeon/http', '@marmeon/server'] },
  ],
  ['@marmeon/validation', { dev: false, migrations: false, docs: 'validation', needs: [] }],
  ['@marmeon/vite', { dev: true, migrations: false, docs: 'vite', needs: [] }],
]);
