import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { editDefinition, editDefinitionFile, importedBindings, type DefinitionEdit } from '@marmeon/core';
import {
  bindingNameOf,
  migrationTimestamp,
  newestMigration,
  packageJsonText,
  parseSync,
  stampsBehind,
  writeProjectFile,
} from '@marmeon/core/internal';
import { CommandArgumentsError, CommandRegistry, isReservedCommand, RESERVED_COMMANDS, type CommandInput } from '../command.ts';
import { style } from '../output.ts';
import { leavesProject, refusesOverwrite } from '../write-guard.ts';

export const PASCAL = /^[A-Z][A-Za-z0-9]*$/;
export const KEBAB = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** Shared checks and file writing for the `make:*` generators. */
export function write(input: CommandInput, file: string, contents: string): boolean {
  if (leavesProject(input, [file])) return false;
  if (input.options.force === true && refusesOverwrite(input, [file])) return false;
  if (existsSync(file) && input.options.force !== true) {
    input.output.error(`${relative(input.root, file)} already exists (use --force to overwrite).`);

    return false;
  }

  writeProjectFile(file, contents);
  input.output.success(`Created ${relative(input.root, file)}`);

  return true;
}

export function moduleDir(input: CommandInput): string | undefined {
  const module = input.options.module;

  if (typeof module !== 'string' || !KEBAB.test(module)) {
    throw new CommandArgumentsError('Pass the module: --module=<kebab-case-name>');
  }

  const dir = join(input.root, 'modules', module);

  if (!existsSync(dir)) {
    input.output.error(`Module "${module}" does not exist. Create it first: marmeon make:module ${module}`);

    return undefined;
  }

  // Registering edits the module's entry at its real location: a link out of the project is not followed.
  if (input.options['no-register'] !== true && leavesProject(input, [join(dir, 'index.ts')])) return undefined;

  return dir;
}

export function className(input: CommandInput, suffix = ''): string | undefined {
  const [name] = input.args;

  if (!name || !PASCAL.test(name)) {
    throw new CommandArgumentsError(`Pass a PascalCase name, e.g. ${suffix ? `Show${suffix}` : 'OrderShipped'}.`);
  }

  return suffix && !name.endsWith(suffix) ? `${name}${suffix}` : name;
}

export const moduleOption = { module: { type: 'string', short: 'm' }, force: { type: 'boolean' } } as const;

const registeringOption = { ...moduleOption, 'no-register': { type: 'boolean' } } as const;

/** What `registerInModule` says; a missing `added` or `present` line prints nothing for that outcome. */
interface RegisterMessages {
  readonly added?: string;
  readonly present?: string;
  /** The line above the dim lines when nothing is edited (`--no-register`). */
  readonly heading: string;
  /** The lines to add by hand. */
  readonly manual: readonly string[];
  /** Edit this file instead of the module's index.ts, shown as `shown` (an app-relative path). A missing file prints the lines as `--no-register` does. */
  readonly target?: { readonly file: string; readonly shown: string };
}

const indexOf = (module: string) => `modules/${module}/index.ts`;

/** Adds what a generator wrote to its module's index.ts (or to `messages.target`, such as bootstrap/app.ts) — or prints the lines to add (see docs/console.md#generators). */
export function registerInModule(
  input: CommandInput,
  module: string,
  dir: string,
  edit: DefinitionEdit,
  messages: RegisterMessages,
): 'added' | 'present' | 'manual' | 'printed' {
  const shown = messages.target?.shown ?? indexOf(module);
  const printLines = () => {
    for (const line of messages.manual) input.output.line(style('dim', `  ${line}`));
  };
  const notRegistered = (reason: string) => {
    input.output.line();
    input.output.warn(`Not registered — ${shown}: ${reason}. Add it yourself:`);
    printLines();
  };
  const file = messages.target?.file ?? join(dir, 'index.ts');

  if (input.options['no-register'] === true || (messages.target !== undefined && !existsSync(file))) {
    input.output.line();
    input.output.line(messages.heading);
    printLines();

    return 'printed';
  }

  if (leavesProject(input, [file])) return 'printed';
  const outcome = editDefinitionFile(file, edit, shown);

  if (outcome.status === 'added') {
    if (messages.added !== undefined) {
      input.output.line();
      input.output.success(messages.added);
    }
  } else if (outcome.status === 'present') {
    if (messages.present !== undefined) {
      input.output.line();
      input.output.line(messages.present);
    }
  } else notRegistered(outcome.reason);

  return outcome.status === 'manual' ? 'manual' : outcome.status;
}

/** Adds the module to `modules` in bootstrap/app.ts — or prints the lines to add. */
export function registerModule(input: CommandInput, name: string, dir: string): ReturnType<typeof registerInModule> {
  const variable = bindingNameOf(name);

  return registerInModule(
    input,
    name,
    dir,
    {
      define: { name: 'defineApplication', from: '@marmeon/core' },
      key: 'modules',
      add: { element: (names) => names[variable]!, position: 'last' },
      imports: [{ name: variable, from: `#modules/${name}`, kind: 'default' }],
    },
    {
      added: 'Registered the module in bootstrap/app.ts',
      present: `${name} is already registered in bootstrap/app.ts`,
      heading: 'Register it in bootstrap/app.ts:',
      manual: [`import ${variable} from '#modules/${name}';`, `modules: [..., ${variable}]`],
      target: { file: join(input.root, 'bootstrap', 'app.ts'), shown: 'bootstrap/app.ts' },
    },
  );
}

export class MakeModuleCommand {
  static command = 'make:module';
  static description = 'Create a feature module';
  static usage = '<name> [--no-routes] [--no-register]';
  static options = { force: { type: 'boolean' }, 'no-routes': { type: 'boolean' }, 'no-register': { type: 'boolean' } } as const;
  static boots = false;

  handle(input: CommandInput): number | Promise<number> {
    const [name] = input.args;

    if (!name || !KEBAB.test(name)) {
      throw new CommandArgumentsError('Pass a kebab-case name, e.g. marmeon make:module billing');
    }

    const dir = join(input.root, 'modules', name);

    if (input.options['no-register'] !== true && leavesProject(input, [join(input.root, 'bootstrap', 'app.ts')])) return 1;
    const routes = input.options['no-routes'] !== true;

    if (!routes && existsSync(join(dir, 'routes.ts'))) {
      input.output.error(
        `${relative(input.root, join(dir, 'routes.ts'))} exists, and a module without routes would leave it unlisted. Remove it first, or leave out --no-routes.`,
      );

      return 1;
    }

    const ok =
      write(input, join(dir, 'index.ts'), MODULE(name, routes)) && (!routes || write(input, join(dir, 'routes.ts'), ROUTES));

    if (!ok) return 1;

    const registered = registerModule(input, name, dir);

    // The app sees the module only once it is registered; `db:types` lists the modules the app registers.
    if (!dependsOn(input.root, '@marmeon/database')) return 0;
    if (registered === 'added' || registered === 'present') return this.#writeTypes(input, name);
    // Registered by hand, the module reaches the types only after `db:types` runs again.
    input.output.line(style('dim', '  marmeon db:types'));

    return 0;
  }

  /** The module is made either way: a failing `db:types` leaves a line to run it, not a failed exit. */
  async #writeTypes(input: CommandInput, name: string): Promise<number> {
    input.output.line();
    const code = await input.spawn('db:types').catch(() => 1);

    if (code !== 0) input.output.warn(`Run marmeon db:types before you use Database<'${name}'>.`);

    return 0;
  }
}

export class MakeControllerCommand {
  static command = 'make:controller';
  static description = 'Create an invokable controller (one endpoint)';
  static usage = '<Name> --module=<module> [--view] [--request]';
  static options = { ...moduleOption, view: { type: 'boolean' }, request: { type: 'boolean' } } as const;
  static boots = false;

  handle(input: CommandInput): number {
    const dir = moduleDir(input);
    const name = className(input, 'Controller');

    if (!dir || !name) return 1;

    const module = input.options.module as string;
    const page = name.replace(/Controller$/, '');
    const withView = input.options.view === true;
    // A GET has no body: a reading endpoint (Show…, List…, Create… as the page of a form) gets a `query` schema, any other a body `schema`.
    const reads = READING.test(name);

    // A writing endpoint answers its form with a redirect: a page beside it would never render.
    if (withView && input.options.request === true && !reads) {
      throw new CommandArgumentsError(
        `--view renders a page, and ${name} answers a form with a redirect (--request on a name that does not read). Name a reading endpoint (Show…, List…, Index…, Search…, Get…, Find…, Browse…, Create…, New…) for a page (Create… is the page of a form, Store… sends it), or leave out --view.`,
      );
    }

    const template =
      input.options.request === true
        ? reads
          ? QUERY_REQUEST_CONTROLLER(name, page, withView ? `${module}/${page}` : undefined)
          : REQUEST_CONTROLLER(name, page)
        : CONTROLLER(name, withView ? `${module}/${page}` : undefined);

    if (!write(input, join(dir, 'controllers', `${name}.ts`), template)) return 1;
    if (withView && !write(input, join(dir, 'views', `${page}.tsx`), VIEW(name, page))) return 1;

    input.output.line();
    const method = input.options.request === true && !reads ? 'post' : 'get';
    const route = `Route.${method}('/…', ${name}).name('${module}.…');`;

    if (existsSync(join(dir, 'routes.ts'))) {
      input.output.line(`Add a route in modules/${module}/routes.ts:`);
      input.output.line(style('dim', `  ${route}`));
    } else {
      // The module was made with --no-routes: nothing is written for it, the lines are the module's to add.
      input.output.line(`${indexOf(module)} lists no routes yet. Create modules/${module}/routes.ts:`);
      for (const line of [
        "import { defineRoutes } from '@marmeon/http';",
        `import { ${name} } from './controllers/${name}.ts';`,
        '',
        'export default defineRoutes((Route) => {',
        `  ${route}`,
        '});',
      ]) {
        input.output.line(style('dim', `  ${line}`));
      }

      input.output.line(`Then list it in ${indexOf(module)}:`);
      input.output.line(style('dim', "  import routes from './routes.ts';"));
      input.output.line(style('dim', '  defineModule({ …, routes })'));
    }

    input.output.line(
      style(
        'dim',
        'Say who may call it: `authorize: can(Policy, …)` in its request, or `Route.authorize(…)` on its registrar; `everyone` if anyone may.',
      ),
    );

    return 0;
  }
}

export class MakeEventCommand {
  static command = 'make:event';
  static description = 'Create an event class';
  static usage = '<Name> --module=<module>';
  static options = moduleOption;
  static boots = false;

  handle(input: CommandInput): number {
    const dir = moduleDir(input);
    const name = className(input);

    if (!dir || !name) return 1;

    return write(input, join(dir, 'events', `${name}.ts`), EVENT(name)) ? 0 : 1;
  }
}

export class MakeListenerCommand {
  static command = 'make:listener';
  static description = 'Create an event listener (--queued: run by a worker, with a stable name)';
  static usage = '<Name> --event=<Event> --module=<module> [--queued] [--no-register]';
  static options = { ...registeringOption, event: { type: 'string', short: 'e' }, queued: { type: 'boolean' } } as const;
  static boots = false;

  handle(input: CommandInput): number {
    const dir = moduleDir(input);
    const name = className(input);
    const event = input.options.event;

    if (!dir || !name) return 1;
    if (typeof event !== 'string' || !PASCAL.test(event)) {
      throw new CommandArgumentsError('Pass the event: --event=<EventName>');
    }

    const module = input.options.module as string;
    const source = eventSource(dir, module, event);

    // A listener importing an event that is not there would not compile, so nothing is written.
    if (source.problem !== undefined) {
      input.output.error(`${source.problem}. Nothing was written.`);

      return 1;
    }

    const listener = input.options.queued
      ? QUEUED_LISTENER(
          name,
          event,
          source.listenerFrom,
          source.listenerImport,
          `${module}.${stableName(name, 'Listener') || 'listener'}`,
        )
      : LISTENER(name, event, source.listenerFrom, source.listenerImport);

    if (!write(input, join(dir, 'listeners', `${name}.ts`), listener)) return 1;

    registerInModule(
      input,
      module,
      dir,
      {
        define: { name: 'defineModule', from: '@marmeon/core' },
        key: 'listeners',
        add: { element: (names) => `${names.listen}(${names[event]}, ${names[name]})` },
        imports: [
          { name: 'listen', from: '@marmeon/core' },
          { name: event, from: source.indexFrom, reuseAnyBinding: source.followed },
          { name, from: `./listeners/${name}.ts` },
        ],
      },
      {
        added: `Registered ${name} in ${indexOf(module)} (listeners)`,
        present: `${name} is already registered in ${indexOf(module)}`,
        heading: `Register it in ${indexOf(module)}:`,
        manual: [
          `import { listen } from '@marmeon/core';`,
          `import { ${event} } from '${source.indexFrom}';`,
          `import { ${name} } from './listeners/${name}.ts';`,
          `listeners: [listen(${event}, ${name})]`,
        ],
      },
    );

    return 0;
  }
}

/**
 * Where a listener finds its event: the module's own `events/`, else the value import `index.ts` already
 * has for it (a package's event, another module's). Anything else is not guessed.
 */
function eventSource(
  dir: string,
  module: string,
  event: string,
): { indexFrom: string; listenerFrom: string; listenerImport: string; followed: boolean; problem?: string } {
  const own = `events/${event}.ts`;
  const ownSource = { indexFrom: `./${own}`, listenerFrom: `../${own}`, listenerImport: event, followed: false };

  if (existsSync(join(dir, own))) return ownSource;
  const index = join(dir, 'index.ts');
  const text = existsSync(index) ? readFileSync(index, 'utf8') : undefined;
  const binding = text === undefined ? undefined : importedBindings(text, 'index.ts').get(event);

  if (binding && !binding.typeOnly && binding.imported !== 'default' && binding.imported !== '*') {
    const from = binding.from;
    const listenerFrom = from.startsWith('./') ? `../${from.slice(2)}` : from.startsWith('../') ? `../${from}` : from;

    return {
      indexFrom: from,
      listenerFrom,
      listenerImport: binding.imported === event ? event : `${binding.imported} as ${event}`,
      followed: true,
    };
  }

  // A file that does not parse has no bindings; the editor names that reason, not a missing event.
  const probe =
    text === undefined
      ? undefined
      : editDefinition(text, 'index.ts', {
          define: { name: 'defineModule', from: '@marmeon/core' },
          key: 'probe',
          add: { value: '0' },
        });

  if (probe?.status === 'manual' && probe.reason.includes('parse'))
    return { ...ownSource, problem: `${indexOf(module)} does not parse. Fix it and run the command again` };

  return {
    ...ownSource,
    problem: `${event} is neither in modules/${module}/events/ nor imported by ${indexOf(module)}. Create it with make:event, or import it in ${indexOf(module)} first`,
  };
}

export class MakeJobCommand {
  static command = 'make:job';
  static description = 'Create a queued job (a class with handle(), a stable name and a payload schema)';
  static usage = '<Name> --module=<module> [--no-register]';
  static options = registeringOption;
  static boots = false;

  handle(input: CommandInput): number {
    const dir = moduleDir(input);
    const name = className(input, 'Job');

    if (!dir || !name) return 1;
    const module = input.options.module as string;

    // The stable name the queue stores — from the class name once; renaming the class later keeps it.
    if (!write(input, join(dir, 'jobs', `${name}.ts`), JOB(name, `${module}.${stableName(name, 'Job') || 'job'}`))) return 1;

    registerInModule(
      input,
      module,
      dir,
      {
        define: { name: 'defineModule', from: '@marmeon/core' },
        key: 'jobs',
        add: { element: (names) => names[name]! },
        imports: [{ name, from: `./jobs/${name}.ts` }],
      },
      {
        added: `Registered ${name} in ${indexOf(module)} (jobs)`,
        present: `${name} is already registered in ${indexOf(module)}`,
        heading: `Register it in ${indexOf(module)}:`,
        manual: [`import { ${name} } from './jobs/${name}.ts';`, `jobs: [${name}]`],
      },
    );
    input.output.line(
      style('dim', `Dispatch it: await queue.dispatch(${name}, { id: 1 });   (constructor(queue: Queue), from @marmeon/queue)`),
    );

    return 0;
  }
}

/** `SendInvoiceReminderJob` → `send-invoice-reminder`: the kebab-case part of a stable name, without the class suffix. */
function stableName(name: string, suffix: string): string {
  return name
    .replace(new RegExp(`${suffix}$`), '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1-$2')
    .toLowerCase();
}

export class MakeNotificationCommand {
  static command = 'make:notification';
  static description = 'Create a notification (a stable name, the schema of its data, via() and a to…() per channel)';
  static usage = '<Name> --module=<module> [--no-register]';
  static options = registeringOption;
  static boots = false;

  handle(input: CommandInput): number {
    const dir = moduleDir(input);
    const name = className(input, 'Notification');

    if (!dir || !name) return 1;
    const module = input.options.module as string;

    // The stable name the queue and the notifications table store — from the class name once, like a job's.
    if (
      !write(
        input,
        join(dir, 'notifications', `${name}.ts`),
        NOTIFICATION(name, `${module}.${stableName(name, 'Notification') || 'notification'}`),
      )
    )
      return 1;

    registerInModule(
      input,
      module,
      dir,
      {
        define: { name: 'defineModule', from: '@marmeon/core' },
        key: 'notifications',
        add: { element: (names) => names[name]! },
        imports: [{ name, from: `./notifications/${name}.ts` }],
      },
      {
        added: `Registered ${name} in ${indexOf(module)} (notifications)`,
        present: `${name} is already registered in ${indexOf(module)}`,
        heading: `Register it in ${indexOf(module)}:`,
        manual: [`import { ${name} } from './notifications/${name}.ts';`, `notifications: [${name}]`],
      },
    );
    input.output.line(
      style(
        'dim',
        `Send it: await notifications.send({ type: 'user', id: user.id }, ${name}, { id: 1 });   (constructor(notifications: Notifications), from @marmeon/notifications)`,
      ),
    );
    input.output.line(
      style('dim', 'An app without the notifications table: marmeon make:notifications-table && marmeon migrate'),
    );

    return 0;
  }
}

export class MakeMailCommand {
  static command = 'make:mail';
  static description =
    "Create a mail (envelope(), content() in the app's layout and a static preview()); with a React view in an app that has @marmeon/react";

  static usage = '<Name> --module=<module> [--layout=<module>] [--template | --html]';
  static options = {
    ...moduleOption,
    layout: { type: 'string' },
    template: { type: 'boolean' },
    html: { type: 'boolean' },
  } as const;

  static boots = false;

  handle(input: CommandInput): number {
    const dir = moduleDir(input);
    const name = className(input, 'Mail');

    if (!dir || !name) return 1;
    if (input.options.html === true && (input.options.layout !== undefined || input.options.template === true)) {
      throw new CommandArgumentsError('--html writes a mail without a frame: it cannot be combined with --layout or --template');
    }

    // A React view when the app has the adapter, the template (MJML without React) when it has not or --template says so.
    const kind =
      input.options.html === true
        ? 'html'
        : input.options.template === true || !dependsOn(input.root, '@marmeon/react')
          ? 'template'
          : 'react';
    const shared = sharedLayoutModule(input, kind === 'react');

    if (shared === null) return 1;
    for (const [name, why] of [
      ['@marmeon/mail', 'A mail is sent by the Mailer of'],
      ['@marmeon/i18n', 'A mail speaks the language of its recipient with the Translators of'],
    ] as const) {
      if (!dependsOn(input.root, name)) {
        input.output.error(`${why} ${name}: marmeon add ${name.replace('@marmeon/', '')}`);

        return 1;
      }
    }

    const module = input.options.module as string;
    const mailDir = join(dir, 'mail');
    const file = join(mailDir, `${name}.ts`);

    if (kind === 'html') {
      if (!write(input, file, MAIL_HTML(name))) return 1;
    } else if (kind === 'template') {
      // The mail goes first: when it exists and is not overwritten, nothing else is written either.
      if (!write(input, file, MAIL(name, shared === undefined ? './layout.ts' : `#modules/${shared.module}`))) return 1;
    } else {
      const view = `${name.slice(0, -'Mail'.length)}View`;
      const viewFile = join(mailDir, `${view}.tsx`);

      // Both files are checked first, so a mail that is there is never left with a view of the new one.
      for (const existing of [file, viewFile]) {
        if (input.options.force !== true && existsSync(existing)) {
          input.output.error(`${relative(input.root, existing)} already exists (use --force to overwrite).`);

          return 1;
        }
      }

      // The frame as the module has it: a `Layout.tsx` is a component the view wraps itself in; a template `layout.ts` a function
      // the class nests the view's body into. A module without either gets the component.
      const own = existsSync(join(mailDir, 'Layout.tsx'))
        ? 'component'
        : existsSync(join(mailDir, 'layout.ts'))
          ? 'function'
          : undefined;
      const frame = shared ?? { module: undefined, kind: own ?? 'component' };
      // The guards of every file this writes run before the first of them is written.
      const frameFile = join(mailDir, frame.kind === 'component' ? 'Layout.tsx' : 'layout.ts');
      const files = shared === undefined && own === undefined ? [file, viewFile, frameFile] : [file, viewFile];

      if (leavesProject(input, files) || (input.options.force === true && refusesOverwrite(input, files))) return 1;
      const from =
        shared === undefined ? (frame.kind === 'component' ? './Layout.tsx' : './layout.ts') : `#modules/${shared.module}`;

      if (!write(input, file, MAIL_CLASS_VIEW(name, view, frame.kind === 'function' ? from : undefined))) return 1;
      if (!write(input, viewFile, frame.kind === 'function' ? MAIL_VIEW_BODY(name, view) : MAIL_VIEW(name, view, from))) return 1;
      if (!dependsOn(input.root, 'oxc-transform')) {
        input.output.warn('Mail views are compiled by oxc-transform, which this app does not list: pnpm add -D oxc-transform');
      }
    }

    if (shared !== undefined) {
      const exportName = shared.kind === 'component' ? 'Layout' : 'layout';
      const line =
        shared.kind === 'component'
          ? "  export { Layout } from './mail/Layout.tsx';"
          : "  export { layout } from './mail/layout.ts';";
      const exported = exportsName(join(input.root, 'modules', shared.module, 'index.ts'), exportName);

      if (exported === 'unparsable') {
        input.output.line();
        input.output.warn(`modules/${shared.module}/index.ts does not parse; check that it exports ${exportName}:`);
        input.output.line(style('dim', line));
      } else if (exported === 'missing') {
        input.output.line();
        input.output.warn(`modules/${shared.module}/index.ts does not export ${exportName}. Add it yourself:`);
        input.output.line(style('dim', line));
      }
    } else if (kind !== 'html') {
      // The layout belongs to the app, not to the mail: a layout that is there stays, even with --force.
      const component = kind === 'react' && (existsSync(join(mailDir, 'Layout.tsx')) || !existsSync(join(mailDir, 'layout.ts')));
      const layout = join(mailDir, component ? 'Layout.tsx' : 'layout.ts');

      if (existsSync(layout)) input.output.line(style('dim', `Using ${relative(input.root, layout)}`));
      else if (!write(input, layout, component ? MAIL_LAYOUT_COMPONENT : MAIL_LAYOUT)) return 1;
    }

    input.output.line(style('dim', `Preview it in development: /_marmeon/mail/${module}/${name}`));
    input.output.line(
      style(
        'dim',
        `Send it: await mailer.send(new ${name}({ address: user.email, name: user.name }, translators.for(user.locale)));   (Mailer from @marmeon/mail, Translators from @marmeon/i18n)`,
      ),
    );
    input.output.line(
      style('dim', shared === undefined ? 'See docs/mail.md#writing-mails' : 'See docs/mail.md#one-frame-for-several-modules'),
    );

    return 0;
  }
}

/** A frame another module exports: a React component (`Layout.tsx`) or a function over a template (`layout.ts`). */
interface SharedLayout {
  readonly module: string;
  readonly kind: 'component' | 'function';
}

/**
 * The module named by `--layout` whose frame the mail imports, `undefined` without the option (or when it names the mail's own
 * module), `null` after an error — checked before anything is written. A React view takes either kind of frame, preferring the component.
 */
function sharedLayoutModule(input: CommandInput, react: boolean): SharedLayout | undefined | null {
  const shared = input.options.layout;

  if (shared === undefined) return undefined;
  if (typeof shared !== 'string' || !KEBAB.test(shared))
    throw new CommandArgumentsError('Pass the module of the frame: --layout=<kebab-case-name>');
  if (shared === input.options.module) return undefined;
  const dir = join(input.root, 'modules', shared);

  if (!existsSync(dir)) {
    input.output.error(
      `Module "${shared}" does not exist, so there is no frame to import. Create it first: marmeon make:module ${shared}`,
    );

    return null;
  }

  const entry = join(dir, 'index.ts');

  // The files of the module's mail/ decide; the entry's exports only when neither is there (`Layout` is also a common page's name).
  if (react && existsSync(join(dir, 'mail', 'Layout.tsx'))) return { module: shared, kind: 'component' };
  if (existsSync(join(dir, 'mail', 'layout.ts'))) return { module: shared, kind: 'function' };
  if (react && exportsName(entry, 'Layout') === 'exported') return { module: shared, kind: 'component' };
  if (exportsName(entry, 'layout') === 'exported') return { module: shared, kind: 'function' };
  input.output.error(
    `Module "${shared}" has no frame: marmeon make:mail <Mail> --module=${shared} writes the frame there first.`,
  );

  return null;
}

/** Whether a file exports `name` as a value. Type-only exports do not count, and `export *` is not followed: it counts as missing, and the generator prints the line to add. */
function exportsName(file: string, name: string): 'exported' | 'missing' | 'unparsable' {
  if (!existsSync(file)) return 'missing';
  const { program, errors } = parseSync(file, readFileSync(file, 'utf8'));

  if (errors.length > 0) return 'unparsable';
  const named = (node: { type: string; name?: string; value?: unknown }) =>
    node.type === 'Literal' ? node.value === name : node.name === name;

  for (const declaration of program.body as Array<Record<string, any>>) {
    // A type-only export cannot be imported as the value the mail calls.
    if (declaration.type !== 'ExportNamedDeclaration' || declaration.exportKind === 'type') continue;
    if (
      (declaration.specifiers as Array<Record<string, any>>).some(
        (specifier) => specifier.exportKind !== 'type' && named(specifier.exported),
      )
    )
      return 'exported';
    const inner = declaration.declaration as Record<string, any> | null;

    if (inner?.id !== undefined && inner.id !== null && inner.id.name === name) return 'exported';
    if (inner?.type === 'VariableDeclaration' && inner.declarations.some((d: Record<string, any>) => d.id.name === name))
      return 'exported';
  }

  return 'missing';
}

/** `notes:prune`, `prune`: kebab-case words joined by colons. Goes into a string literal of the template. */
const COMMAND_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*(:[a-z][a-z0-9]*(-[a-z0-9]+)*)*$/;

export class MakeCommandCommand {
  static command = 'make:command';
  static description = 'Create a console command (listed by marmeon list)';
  static usage = '<Name> --module=<module> [--command=<name>] [--no-register]';
  static options = { ...registeringOption, command: { type: 'string' } } as const;
  // The app as `marmeon build` has it — every provider registered, none booted — so the name is checked against the
  // packages' commands too, and no `.env` is needed.
  static boots = 'build' as const;

  readonly #commands: CommandRegistry;

  constructor(commands: CommandRegistry) {
    this.#commands = commands;
  }

  handle(input: CommandInput): number {
    const dir = moduleDir(input);
    const name = className(input, 'Command');

    if (!dir || !name) return 1;
    const module = input.options.module as string;
    // The name typed on the command line — from the class name once (renaming the class later keeps it), or the one passed.
    const chosen = input.options.command;

    if (chosen !== undefined && (typeof chosen !== 'string' || !COMMAND_NAME.test(chosen) || isReservedCommand(chosen))) {
      throw new CommandArgumentsError(
        `--command is the name typed on the command line: kebab-case words, with a colon before a group, e.g. --command=${module}:prune. ${RESERVED_COMMANDS.map((name) => `"${name}"`).join(', ')} are marmeon's own.`,
      );
    }

    const command = chosen ?? `${module}:${stableName(name, 'Command') || 'command'}`;
    const file = join(dir, 'commands', `${name}.ts`);
    // The registry is what the start checks: a file no module lists is not a command yet. The same class in this module
    // is a regeneration (`--force` over the file this writes), not a clash.
    const taken = this.#commands.owner(command);
    const regeneration = existsSync(file) && taken?.source === `module ${module}` && taken.command.name === name;

    if (taken && !regeneration) {
      input.output.error(
        `${command} is already the name of ${taken.command.name} (${taken.source}): two commands cannot share a name. Rename the class, choose another module or pass another --command.`,
      );

      return 1;
    }

    if (!write(input, file, COMMAND(name, command))) return 1;

    registerInModule(
      input,
      module,
      dir,
      {
        define: { name: 'defineModule', from: '@marmeon/core' },
        key: 'commands',
        add: { element: (names) => names[name]! },
        imports: [{ name, from: `./commands/${name}.ts` }],
      },
      {
        added: `Registered ${name} in ${indexOf(module)} (commands)`,
        present: `${name} is already registered in ${indexOf(module)}`,
        heading: `Register it in ${indexOf(module)}:`,
        manual: [`import { ${name} } from './commands/${name}.ts';`, `commands: [${name}]`],
      },
    );

    return 0;
  }
}

export class MakeSeederCommand {
  static command = 'make:seeder';
  static description = 'Create a seeder (a class with handle(), run by db:seed)';
  static usage = '<Name> --module=<module> [--no-register]';
  static options = registeringOption;
  static boots = false;

  handle(input: CommandInput): number {
    const dir = moduleDir(input);
    const name = className(input, 'Seeder');

    if (!dir || !name) return 1;
    const module = input.options.module as string;

    if (!write(input, join(dir, 'seeders', `${name}.ts`), SEEDER(name))) return 1;

    const outcome = registerInModule(
      input,
      module,
      dir,
      {
        define: { name: 'defineModule', from: '@marmeon/core' },
        key: 'seeders',
        add: { element: (names) => names[name]! },
        imports: [{ name, from: `./seeders/${name}.ts` }],
      },
      {
        added: `Registered ${name} in ${indexOf(module)} (seeders)`,
        present: `${name} is already registered in ${indexOf(module)}`,
        heading: `Register it in ${indexOf(module)}:`,
        manual: [`import { ${name} } from './seeders/${name}.ts';`, `seeders: [${name}]`],
      },
    );

    // Seeders run in the order of the list, and the generator cannot know where this one belongs.
    if (outcome === 'added')
      input.output.line(
        style(
          'dim',
          `Seeders run in the order of \`seeders\`; ${name} was added last. Move it after the seeders whose rows it needs.`,
        ),
      );

    return 0;
  }
}

export class MakeMiddlewareCommand {
  static command = 'make:middleware';
  static description = 'Create a middleware class';
  static usage = '<Name> --module=<module>';
  static options = moduleOption;
  static boots = false;

  handle(input: CommandInput): number {
    const dir = moduleDir(input);
    const name = className(input);

    if (!dir || !name) return 1;

    return write(input, join(dir, 'middleware', `${name}.ts`), MIDDLEWARE(name)) ? 0 : 1;
  }
}

/** An ability name: one camelCase identifier. */
const ABILITY = /^[a-z][A-Za-z0-9]*$/;
// `before` is a hook, `then` makes the policy a thenable that never settles when awaited, and the names of Object.prototype are not abilities.
const ABILITY_NOT_A_METHOD = new Set(['before', 'then', ...Object.getOwnPropertyNames(Object.prototype)]);

export class MakePolicyCommand {
  static command = 'make:policy';
  static description = 'Create a policy that allows the owner of a record only, or has one ability decided by the user alone';
  static usage = '<Name> --module=<module> [--ability=<name>]';
  static options = { ...moduleOption, ability: { type: 'string' } } as const;
  static boots = false;

  handle(input: CommandInput): number {
    const dir = moduleDir(input);
    const name = className(input, 'Policy');

    if (!dir || !name) return 1;
    const ability = input.options.ability;

    if (ability !== undefined && (typeof ability !== 'string' || !ABILITY.test(ability) || ABILITY_NOT_A_METHOD.has(ability))) {
      throw new CommandArgumentsError(
        '--ability is the name of one method: camelCase, e.g. --ability=exportReports. `before` is a hook, `then` would make the policy a thenable, and `constructor` and the other names every object has are not abilities.',
      );
    }

    if (!dependsOn(input.root, '@marmeon/auth')) {
      input.output.error(
        'A policy answers with `deny…` of @marmeon/auth: marmeon add auth (it publishes migrations, so the app must boot; otherwise pnpm add -E @marmeon/auth@<version of your app>)',
      );

      return 1;
    }

    const source = ability === undefined ? POLICY(name, 'Owned', OWNED) : USER_POLICY(name, ability);

    if (!write(input, join(dir, 'policies', `${name}.ts`), source)) return 1;
    input.output.line(
      style(
        'dim',
        `Use it in a request: authorize: can(${name}, ${ability === undefined ? "'update', '<param>'" : `'${ability}'`})`,
      ),
    );
    input.output.line(style('dim', 'See docs/authorization.md#writing-policies'));

    return 0;
  }
}

/** A URL path that goes into a string literal of the template: no quote, backslash, space or `?`/`#`. */
const TEST_PATH = /^\/[A-Za-z0-9._~/:-]*$/;

export class MakeTestCommand {
  static command = 'make:test';
  static description = 'Create a test of a module against the booted app';
  static usage = '<name> --module=<module> [--path=/…]';
  static options = { ...moduleOption, path: { type: 'string' } } as const;
  static boots = false;

  handle(input: CommandInput): number {
    const [name] = input.args;

    if (!name || !KEBAB.test(name)) {
      throw new CommandArgumentsError('Pass a kebab-case name, e.g. marmeon make:test checkout --module=shop');
    }

    const dir = moduleDir(input);

    if (!dir) return 1;
    const path = input.options.path ?? `/${input.options.module}`;

    if (typeof path !== 'string' || !TEST_PATH.test(path)) {
      throw new CommandArgumentsError(
        'Pass --path as a URL path that starts with /, e.g. --path=/shop (letters, digits and . _ ~ / : - only).',
      );
    }

    if (!write(input, join(dir, `${name}.test.ts`), TEST(name.replaceAll('-', ' '), path))) return 1;
    input.output.line(style('dim', `The test fails until ${path} answers 200 — change it to what you test.`));
    input.output.line(style('dim', 'See docs/http-tests.md#making-requests'));

    return 0;
  }
}

/** Whether the app's package.json lists `name` in its dependencies or devDependencies. */
export function dependsOn(root: string, name: string): boolean {
  try {
    const manifest = JSON.parse(packageJsonText(readFileSync(join(root, 'package.json')))) as Record<string, unknown>;

    return ['dependencies', 'devDependencies'].some((field) => {
      const group = manifest[field];

      return typeof group === 'object' && group !== null && name in group;
    });
  } catch {
    return false;
  }
}

// --- Templates ---------------------------------------------------------------

/** Whether a module's source sets `migrations` (the test `marmeon publish:migration` uses too). */
const MIGRATIONS_PROPERTY = /migrations\s*:/;

export const SNAKE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

/**
 * Creates a migration in a module. The name decides the template: `create_users_table` creates the
 * table, `add_bio_to_users_table` (…_to_/_from_/_in_…_table) changes it, anything else is blank.
 */
export class MakeMigrationCommand {
  static command = 'make:migration';
  static description = 'Create a migration in a module';
  static usage = '<snake_case_name> --module=<module> [--no-register]';
  static options = registeringOption;
  static boots = false;

  handle(input: CommandInput): number {
    const [name] = input.args;

    if (!name || !SNAKE.test(name)) {
      throw new CommandArgumentsError(
        'Pass a snake_case name, e.g. marmeon make:migration create_invoices_table --module=billing',
      );
    }

    const dir = moduleDir(input);

    if (!dir) return 1;
    const stamp = nextStamp(input, dir);
    const create = /^create_(\w+?)_table$/.exec(name)?.[1];
    const alter = /_(?:to|from|in)_(\w+?)_table$/.exec(name)?.[1];
    const contents = create ? CREATE_MIGRATION(create) : alter ? ALTER_MIGRATION(alter) : BLANK_MIGRATION;

    if (!write(input, join(dir, 'migrations', `${stamp}_${name}.ts`), contents)) return 1;

    const module = input.options.module as string;
    const index = join(dir, 'index.ts');

    // A module that already says `migrations:` (also in a definition built elsewhere, which the editor cannot read) needs neither
    // an edit nor the hint.
    if (existsSync(index) && MIGRATIONS_PROPERTY.test(readFileSync(index, 'utf8'))) return 0;
    registerInModule(
      input,
      module,
      dir,
      {
        define: { name: 'defineModule', from: '@marmeon/core' },
        key: 'migrations',
        add: { value: "new URL('./migrations/', import.meta.url)" },
      },
      {
        added: `Registered the migrations folder in ${indexOf(module)}`,
        heading: 'Register the directory in the module (once):',
        manual: ["defineModule({ …, migrations: new URL('./migrations/', import.meta.url) })"],
      },
    );

    return 0;
  }
}

const MODULE = (name: string, routes: boolean) => `import { defineModule } from '@marmeon/core';
${routes ? "import routes from './routes.ts';\n" : ''}
export default defineModule({
  name: '${name}',
${routes ? '  routes,\n' : ''}});
`;

const ROUTES = `import { defineRoutes } from '@marmeon/http';

// Take the registrar as a parameter once there is a route: defineRoutes((Route) => { … }).
export default defineRoutes(() => {
  // Route.get('/path', ShowSomethingController).name('module.something');
});
`;

const CONTROLLER = (name: string, page: string | undefined) => `import { Controller, type HttpContext } from '@marmeon/http';

/** One endpoint. Dependencies go into the constructor — they are injected automatically. */
export class ${name} extends Controller {
  handle(ctx: HttpContext) {
${page ? `    return this.view('${page}', {});` : `    return this.json({ path: new URL(ctx.request.url).pathname });`}
  }
}
`;

/** Controllers that read (GET routes) — their request validates the query, never a body. */
const READING = /^(Show|List|Index|Search|Get|Find|Browse|Create|New)[A-Z]/;

/** REPR for a GET: the query schema (every field optional or with a default — an invalid one falls back to it). */
const QUERY_REQUEST_CONTROLLER = (
  name: string,
  subject: string,
  page: string | undefined,
) => `import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { rules as r } from '@marmeon/validation';

export const ${subject}Request = defineRequest({
  // The URL's query, parsed: \`ctx.query\` is typed, and so are \`<Link query>\` and \`useQueryState\`. The URL has strings —
  // r.integer() takes their spelling; every field needs a default (an invalid one falls back to it) or must be optional.
  query: r.query({
    // q: r.string().trim().max(100).default(''),
    // page: r.integer().min(1).default(1),
  }),
});

/** One endpoint. The query is parsed before \`handle\` runs; dependencies are injected into the constructor. */
export class ${name} extends Controller {
  static request = ${subject}Request;

  handle(ctx: ContextOf<typeof ${subject}Request>) {
${page ? `    return this.view('${page}', { query: ctx.query });` : `    return this.json({ query: ctx.query });`}
  }
}
`;

/** REPR: the request (schema), the endpoint and its answer in one file. */
const REQUEST_CONTROLLER = (
  name: string,
  subject: string,
) => `import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { rules as r } from '@marmeon/validation';

export const ${subject}Request = defineRequest({
  // The rules of @marmeon/validation, typed — messages in the request's language.
  schema: r.object({
    // name: r.string().trim().required().max(255),
  }),
});

/** One endpoint. The body is validated before \`handle\` runs; dependencies are injected into the constructor. */
export class ${name} extends Controller {
  static request = ${subject}Request;

  handle(ctx: ContextOf<typeof ${subject}Request>) {
    void ctx;
    // A flash message: shown once by the page the user sees next — \`useFlash('toast', …)\` in the layout.
    return this.back().flash('toast', { kind: 'success', message: 'Saved.' });
  }
}
`;

const VIEW = (controller: string, page: string) => `import type { PageProps } from '@marmeon/http';
import type { ${controller} } from '../controllers/${controller}.ts';

type Props = PageProps<${controller}>;

export default function ${page}(props: Props) {
  return <main>{JSON.stringify(props)}</main>;
}
`;

const EVENT = (name: string) => `export class ${name} {
  // Makes the class nominal: TypeScript would otherwise treat events of the same shape as one type.
  readonly #event = true;

  constructor() {}
}
`;

const LISTENER = (name: string, event: string, from: string, imported = event) => `import type { ${imported} } from '${from}';

/** Dependencies go into the constructor — they are injected automatically. */
export class ${name} {
  handle(event: ${event}): void {
    void event;
  }
}
`;

const QUEUED_LISTENER = (
  name: string,
  event: string,
  from: string,
  imported: string,
  listener: string,
) => `import type { EventPayload } from '@marmeon/core';
import type { ${imported} } from '${from}';

/**
 * Queued: a worker runs it with the event's payload (its \`static schema\` — the event needs \`static event\` and
 * \`static schema\`). Dependencies go into the constructor — they are injected automatically.
 */
export class ${name} {
  /** Stable — queued jobs carry this name, never the class name. */
  static readonly listener = '${listener}';
  static readonly queue = {}; // { queue: 'mail', tries: 3, backoff: [10, 60] }

  handle(payload: EventPayload<typeof ${event}>): void {
    void payload;
  }
}
`;

const JOB = (name: string, job: string) => `import type { JobContext, JobPayload } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';

/**
 * A queued job: dependencies go into the constructor (injected per attempt), the data into the payload — JSON, checked
 * against the schema when dispatched and before it runs. Pass IDs, not records. A job can run more than once (a worker
 * may stop after the work, before the acknowledgement): make it safe to repeat.
 */
export class ${name} {
  /** Stable — the queue stores this name, never the class name. */
  static readonly job = '${job}';
  static readonly schema = r.object({ id: r.integer() });
  // static readonly tries = 3;            // attempts in all (default 1)
  // static readonly backoff = [10, 60];   // seconds before each retry
  // static readonly timeout = 60;         // seconds; then job.signal aborts

  async handle(payload: JobPayload<typeof ${name}>, job: JobContext): Promise<void> {
    void payload;
    void job; // job.signal aborts at the timeout — pass it on: fetch(url, { signal: job.signal })
  }

  // Runs at most once when the job fails for good (its last attempt fails or times out, job.fail(), a release on the last attempt,
  // a worker that died in every attempt): set a delivery log to \`failed\`. job.signal aborts at the timeout.
  // async failed(payload: JobPayload<typeof ${name}>, error: Error, job: JobContext): Promise<void> {}
}
`;

const NOTIFICATION = (
  name: string,
  notification: string,
) => `import type { DatabaseInput, NotificationData } from '@marmeon/notifications';
import { rules as r } from '@marmeon/validation';

/**
 * A notification: sent to recipients as data — \`notifications.send({ type: 'user', id }, ${name}, { id })\` —
 * and delivered by a worker through the channels \`via()\` returns, in the recipient's language. Dependencies go into
 * the constructor (injected per delivery), the data into the schema — JSON, checked when sent and before delivery.
 * Pass IDs, not records. \`implements Notification<'user'>\` checks \`via()\` against a kind of recipient where it is written.
 */
export class ${name} {
  /** Stable — the queue and the notifications table store this name, never the class name. */
  static readonly notification = '${notification}';
  static readonly schema = r.object({ id: r.integer() });
  /** What the database channel keeps — the inbox reads it back typed (notificationData(row, ${name})). */
  static readonly database = r.object({ id: r.integer() });
  // static readonly queue = { queue: 'mail' };   // its job (and its mail) on the \`mail\` queue

  via(recipient: unknown) {
    void recipient;
    return ['database'] as const; // and 'mail' with toMail(recipient, data, t) — t in the recipient's language
  }

  toDatabase(data: NotificationData<typeof ${name}>): DatabaseInput<typeof ${name}> {
    return { id: data.id };
  }
}
`;

const MAIL = (name: string, layoutFrom: string) => `import { Translators, type Translator } from '@marmeon/i18n';
import { mjml, type Address, type Mailable, type MailPreviewContext } from '@marmeon/mail';
import { layout } from '${layoutFrom}';

/**
 * A mail: \`envelope()\` says to whom and about what, \`content()\` is the body inside the app's layout. \`t\` speaks the
 * recipient's language — \`translators.for(user.locale)\`, not the request's.
 * Send it with \`mailer.send(new ${name}(…))\`, or \`mailer.queue(…)\` from a request.
 */
export class ${name} implements Mailable {
  readonly #to: Address;
  readonly #t: Translator;

  constructor(to: Address, t: Translator) {
    this.#to = to;
    this.#t = t;
  }

  /** The preview (\`/_marmeon/mail/<module>/${name}\`, development only), with sample data: nothing is stored. */
  static preview({ make, locale }: MailPreviewContext): ${name} {
    return new ${name}({ address: 'ada@example.com', name: 'Ada Lovelace' }, make(Translators).for(locale));
  }

  envelope() {
    // Texts that differ by language: \`this.#t.get('<module>.mail.<name>.subject')\`, with the keys in lang/.
    return { to: this.#to, subject: 'A message for you' };
  }

  content() {
    const t = this.#t;
    return layout(t, {
      preview: 'A message for you',
      body: mjml\`
        <mj-text>Hello,</mj-text>
        <mj-text>This is the text of ${name}.</mj-text>\`,
    });
  }
}
`;

const MAIL_LAYOUT = `import type { Translator } from '@marmeon/i18n';
import { mjml, type Html } from '@marmeon/mail';

/**
 * The frame of the app's mails — a function returning \`mjml\`, so each mail nests its body into it. \`t\` speaks the
 * recipient's language, which also goes into \`<mjml lang>\`. The mail loads no
 * font and no image of someone else's host: serve what you add yourself. See docs/mail.md#writing-mails.
 */
export function layout(t: Translator, { preview, body }: { preview: string; body: Html }) {
  return mjml\`<mjml lang="\${t.locale}">
  <mj-head>
    <mj-preview>\${preview}</mj-preview>
    <mj-attributes>
      <mj-all font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif" />
      <mj-text font-size="15px" line-height="1.5" color="#1f2933" />
      <mj-button background-color="#1f2933" color="#ffffff" border-radius="6px" font-size="15px" />
    </mj-attributes>
  </mj-head>
  <mj-body background-color="#f4f5f7" width="560px">
    <mj-section background-color="#ffffff" padding="24px">
      <mj-column>\${body}</mj-column>
    </mj-section>
  </mj-body>
</mjml>\`;
}
`;

/** The class of a mail whose body is a React view. With `layoutFrom` the module has a template `layout()`, and the class nests the view's body into it. */
const MAIL_CLASS_VIEW = (
  name: string,
  view: string,
  layoutFrom: string | undefined,
) => `import { Translators, type Translator } from '@marmeon/i18n';
import type { Address, Mailable, MailPreviewContext } from '@marmeon/mail';
import { toMjml } from '@marmeon/react/mail';
${layoutFrom === undefined ? '' : `import { layout } from '${layoutFrom}';\n`}import { ${view} } from './${view}.tsx';

/**
 * A mail: \`envelope()\` says to whom and about what, \`content()\` renders the view \`${view}.tsx\`. \`t\` speaks the
 * recipient's language — \`translators.for(user.locale)\`, not the request's.
 * Send it with \`mailer.send(new ${name}(…))\`, or \`mailer.queue(…)\` from a request.
 */
export class ${name} implements Mailable {
  readonly #to: Address;
  readonly #t: Translator;

  constructor(to: Address, t: Translator) {
    this.#to = to;
    this.#t = t;
  }

  /** The preview (\`/_marmeon/mail/<module>/${name}\`, development only), with sample data: nothing is stored. */
  static preview({ make, locale }: MailPreviewContext): ${name} {
    return new ${name}({ address: 'ada@example.com', name: 'Ada Lovelace' }, make(Translators).for(locale));
  }

  envelope() {
    // Texts that differ by language: \`this.#t.get('<module>.mail.<name>.subject')\`, with the keys in lang/.
    return { to: this.#to, subject: 'A message for you' };
  }

  content() {
    const to = this.#to;
    const name = typeof to === 'string' ? to : (to.name ?? to.address);
${
  layoutFrom === undefined
    ? `    return toMjml(${view}, { t: this.#t, name });`
    : `    return layout(this.#t, { preview: 'A message for you', body: toMjml(${view}, { name }) });`
}
  }
}
`;

/** The view of a mail, inside the module's `Layout` component. React escapes the name. */
const MAIL_VIEW = (name: string, view: string, layoutFrom: string) => `import type { Translator } from '@marmeon/i18n';
import { MjmlText } from '@marmeon/react/mail';
import { Layout } from '${layoutFrom}';

export interface ${view}Props {
  readonly t: Translator;
  readonly name: string;
}

/** The body of \`${name}\`: a React component, rendered to MJML by \`toMjml\`. See docs/mail.md#mail-views-in-react. */
export function ${view}({ t, name }: ${view}Props) {
  return (
    <Layout t={t} preview="A message for you">
      <MjmlText>Hello {name},</MjmlText>
      <MjmlText>This is the text of ${name}.</MjmlText>
    </Layout>
  );
}
`;

/** The view for a module whose frame is a template `layout()`: only the tags inside `mj-body`, which the class nests into it. */
const MAIL_VIEW_BODY = (name: string, view: string) => `import { MjmlText } from '@marmeon/react/mail';

export interface ${view}Props {
  readonly name: string;
}

/** The body of \`${name}\`, nested into the module's \`layout()\` by the class. See docs/mail.md#mail-views-in-react. */
export function ${view}({ name }: ${view}Props) {
  return (
    <>
      <MjmlText>Hello {name},</MjmlText>
      <MjmlText>This is the text of ${name}.</MjmlText>
    </>
  );
}
`;

const MAIL_LAYOUT_COMPONENT = `import type { Translator } from '@marmeon/i18n';
import { MjmlAll, MjmlAttributes, MjmlBody, MjmlButton, MjmlColumn, MjmlDocument, MjmlHead, MjmlPreview, MjmlSection, MjmlText } from '@marmeon/react/mail';
import type { ReactNode } from 'react';

export interface LayoutProps {
  readonly t: Translator;
  /** The line a mail client shows next to the subject. */
  readonly preview: string;
  readonly children: ReactNode;
}

/**
 * The frame of the app's mails — a component, so each view wraps its content in it. \`t\` speaks the recipient's language, which
 * also goes into \`<mjml lang>\`. The mail loads no font and no image of someone else's host: serve what you add yourself.
 * See docs/mail.md#writing-mails.
 */
export function Layout({ t, preview, children }: LayoutProps) {
  return (
    <MjmlDocument lang={t.locale}>
      <MjmlHead>
        <MjmlPreview>{preview}</MjmlPreview>
        <MjmlAttributes>
          <MjmlAll fontFamily="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif" />
          <MjmlText fontSize={15} lineHeight="1.5" color="#1f2933" />
          <MjmlButton backgroundColor="#1f2933" color="#ffffff" borderRadius={6} fontSize={15} />
        </MjmlAttributes>
      </MjmlHead>
      <MjmlBody backgroundColor="#f4f5f7" width={560}>
        <MjmlSection backgroundColor="#ffffff" padding={24}>
          <MjmlColumn>{children}</MjmlColumn>
        </MjmlSection>
      </MjmlBody>
    </MjmlDocument>
  );
}
`;

const MAIL_HTML = (name: string) => `import { Translators, type Translator } from '@marmeon/i18n';
import { html, type Address, type Mailable, type MailPreviewContext } from '@marmeon/mail';

/**
 * A mail in plain HTML, with no frame. MJML — a React view or an \`mjml\` template — is the way to a mail that renders the same
 * in Outlook; \`make:mail\` without \`--html\` writes it. \`t\` speaks the recipient's language — \`translators.for(user.locale)\`.
 * Send it with \`mailer.send(new ${name}(…))\`, or \`mailer.queue(…)\` from a request.
 */
export class ${name} implements Mailable {
  readonly #to: Address;
  readonly #t: Translator;

  constructor(to: Address, t: Translator) {
    this.#to = to;
    this.#t = t;
  }

  /** The preview (\`/_marmeon/mail/<module>/${name}\`, development only), with sample data: nothing is stored. */
  static preview({ make, locale }: MailPreviewContext): ${name} {
    return new ${name}({ address: 'ada@example.com', name: 'Ada Lovelace' }, make(Translators).for(locale));
  }

  envelope() {
    return { to: this.#to, subject: 'A message for you' };
  }

  content() {
    return html\`<p lang="\${this.#t.locale}">Hello,</p>
<p>This is the text of ${name}.</p>\`;
  }
}
`;

const COMMAND = (name: string, command: string) => `import type { CommandInput } from 'marmeon';

/** Dependencies go into the constructor — they are injected automatically. */
export class ${name} {
  /** The name typed on the command line; a part before the colon groups it in \`marmeon list\`. */
  static command = '${command}';
  static description = ''; // shown in \`marmeon list\`
  // static usage = '[--force]';
  // static options = { force: { type: 'boolean' } } as const;

  handle({ output }: CommandInput): number {
    output.success('Done.');
    return 0;
  }
}
`;

const SEEDER = (name: string) => `import type { SeedContext } from '@marmeon/database';

/** Dependencies go into the constructor — they are injected automatically. Runs in the order of \`seeders\` in the module. */
export class ${name} {
  async handle({ db, factory }: SeedContext): Promise<void> {
    void db;
    void factory; // await factory(UserFactory).count(10).create()
  }
}
`;

/** The record type of a policy without a table: the structure the policy reads, so the file compiles on its own. */
const OWNED = `// With a table, use its \`Row<'…'>\` instead.
type Owned = { readonly user_id: AuthUser['id'] };
`;

/**
 * Fail-closed: only the owner passes, everyone else gets the answer for a record that does not exist
 * (a 403 would confirm the id exists). `declaration` brings `recordType` into the file, with its import if it needs one.
 */
export const POLICY = (
  name: string,
  recordType: string,
  declaration: string,
) => `import { denyAsNotFound, type AuthUser } from '@marmeon/auth';

${declaration}

/**
 * Only the owner of a record may act on it; everyone else gets a 404, so nobody can probe which ids exist.
 * Use it in a request: \`authorize: can(${name}, 'update', '<param>')\`. See docs/authorization.md#writing-policies.
 */
export class ${name} {
  view(user: AuthUser, record: ${recordType}) {
    return record.user_id === user.id || denyAsNotFound();
  }

  update(user: AuthUser, record: ${recordType}) {
    return record.user_id === user.id || denyAsNotFound();
  }

  delete(user: AuthUser, record: ${recordType}) {
    return record.user_id === user.id || denyAsNotFound();
  }
}
`;

/** Fail-closed: the ability answers `false` until you say who may. */
const USER_POLICY = (name: string, ability: string) => `import type { AuthUser } from '@marmeon/auth';

/**
 * One ability that needs no record. Use it in a request: \`authorize: can(${name}, '${ability}')\`.
 * See docs/authorization.md#writing-policies.
 */
export class ${name} {
  ${ability}(user: AuthUser) {
    // Decide from the user alone: a column of the user, a value of the module's config. Closed until you do.
    void user;
    return false;
  }
}
`;

/** The app of a test, booted on a refreshed database for each test — shared by `make:test` and `make:resource`. */
export const TEST_SETUP = `let app: TestApp;
// Every test boots the app on a refreshed database — seconds on a busy machine, so its hook and tests get 30 s.
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh' });
}, 30_000);
`;

/** Red until the route answers: an `it.todo` would read as green. Needs `@marmeon/testing` and `vitest` in the app. */
const TEST = (words: string, path: string) => `import { createTestApp, type TestApp } from '@marmeon/testing';
import { beforeEach, describe, it } from 'vitest';
import application from '../../bootstrap/app.ts';

${TEST_SETUP}
describe('${words}', { timeout: 30_000 }, () => {
  it('answers ${path}', async () => {
    // Fails until the route answers 200. Sign in with app.actingAs(user), check a page with assertPage('…'): docs/http-tests.md#making-requests.
    await app.get('${path}').assertOk();
  });
});
`;

const MIDDLEWARE = (name: string) => `import type { HttpContext, Next } from '@marmeon/http';

/** Built per request from the container. What you pass to next() becomes available downstream. */
export class ${name} {
  handle(ctx: HttpContext, next: Next<{}>) {
    return next();
  }
}
`;

/**
 * The stamp of the migration a command writes next: behind the migrations of every module. A newest stamp in the future with a field
 * out of range or that leaves no room, or a `migrations` folder of another module that is not readable (EACCES, EPERM), is printed as a warning
 * and the file is stamped behind its own module's migrations whose stamps are dates, so a generator still writes its file when a
 * foreign stamp or folder is broken. Any other filesystem error is not caught.
 */
export function nextStamp(input: CommandInput, dir: string): string {
  let newest: ReturnType<typeof newestMigration>;

  try {
    newest = newestMigration(join(input.root, 'modules'));
  } catch (error) {
    const { code, path } = error as NodeJS.ErrnoException;

    if (code !== 'EACCES' && code !== 'EPERM') throw error;
    input.output.warn(
      `${path === undefined ? 'A migrations folder' : relative(input.root, path)} cannot be read, so a new migration is stamped behind its own module only.`,
    );

    return ownStamp(dir);
  }

  const next = stampsBehind(newest, 1, input.root, 'a new migration');

  if (!('error' in next)) return migrationTimestamp(next.stamps[0]!);
  input.output.warn(next.error);

  return ownStamp(dir);
}

function ownStamp(dir: string): string {
  const own = migrationStamp(join(dir, 'migrations'));

  // The module's own newest may leave no room either: a year beyond four digits is no name the migrator reads.
  return /^\d{4}_\d\d_\d\d_\d{6}$/.test(own) ? own : migrationTimestamp(new Date());
}

/**
 * `YYYY_MM_DD_HHMMSS` now — but always after the module's latest migration: two generated in the
 * same second would otherwise sort by name, and `add_…_to_invoices` could run before `create_invoices`.
 */
function migrationStamp(directory: string): string {
  const format = (date: Date) => date.toISOString().replace(/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d).*$/, '$1_$2_$3_$4$5$6');
  const latest = existsSync(directory)
    ? readdirSync(directory)
        .map((file) => /^(\d{4})_(\d\d)_(\d\d)_(\d\d)(\d\d)(\d\d)_/.exec(file))
        .filter((match) => match !== null)
        .map(([, y, mo, d, h, mi, se]) => Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se)))
        .reduce((max, time) => Math.max(max, time), 0)
    : 0;

  return format(new Date(Math.max(Date.now(), latest + 1000)));
}

const CREATE_MIGRATION = (table: string) => `import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) =>
    schema.create('${table}', (table) => {
      table.id();
      table.timestamps();
    }),
  down: (schema) => schema.drop('${table}'),
});
`;

const ALTER_MIGRATION = (table: string) => `import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) =>
    schema.alter('${table}', (table) => {
      // table.string('nickname').nullable();
    }),
  down: (schema) =>
    schema.alter('${table}', (table) => {
      // table.dropColumn('nickname');
    }),
});
`;

const BLANK_MIGRATION = `import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) => {
    // schema.create(…) / schema.alter(…) for tables, schema.data(async (db) => …) for data
  },
  down: (schema) => {},
});
`;
