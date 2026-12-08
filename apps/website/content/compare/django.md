# Marmeon vs Django

Marmeon is a TypeScript framework with [React pages](../../../../docs/pages.md#introduction) that brings the pieces of a backend as one set: [routes and controllers](../../../../docs/controllers.md#introduction), [validation](../../../../docs/validation.md#introduction), [policies](../../../../docs/authorization.md#introduction), [sign-in](../../../../docs/authentication.md#introduction), a [database](../../../../docs/database.md#introduction), [jobs](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction), in one codebase. Django is a Python web framework whose documentation covers an ORM with migrations, forms, templates, an automatic admin and an authentication system with permissions. The differences that matter most are the language and the front end. Django renders pages with templates, and Marmeon renders React pages that take their types from the controller, with one type from the database column to the form error.

## What each is

Marmeon is a framework for web apps and APIs. Your routes, controllers, policies and views are TypeScript that runs [directly on Node.js 26.10 or newer](../../../../docs/installation.md#requirements), and [types run from the database column to the form error](../../../../docs/why-marmeon.md#what-it-stands-for). A module keeps its [routes in a routes file](../../../../docs/routing.md#route-files), and the app runs as [a Node process](../../../../docs/deployment.md#roles-and-processes).

Django is a web framework written in Python, and its 6.1 release supports Python 3.12 to 3.15. Its documentation describes a URLconf that designs the URLs of an app, templates that generate HTML, models with an automatically generated database-access API, forms that run validation routines, and a user authentication system that handles user accounts, groups, permissions and cookie-based sessions. Version 6.0 added a tasks framework, and the admin reads the metadata of your models to provide a model-centric interface.

## At a glance

| | Marmeon | Django |
| --- | --- | --- |
| Routing | [Routes declared in each module's routes file](../../../../docs/routing.md#route-files) | A URLconf, a Python module that maps URLs to views |
| Pages | [React components, rendered on the server and hydrated](../../../../docs/pages.md#server-rendering) | Templates, with its own template language and Jinja2 backends |
| Validation | [Validation rules on a route's request](../../../../docs/validation.md#introduction) | Forms that validate their fields, and validators |
| Sign-in | [Passwords](../../../../docs/authentication.md#signing-in), [passkeys](../../../../docs/passkeys.md#passwordless-sign-in) and [two-factor](../../../../docs/two-factor-authentication.md#introduction) | Accounts, groups, permissions and cookie-based sessions |
| Authorization | [Policies in TypeScript](../../../../docs/authorization.md#writing-policies), and [every route decides](../../../../docs/authorization.md#every-route-decides) | A permissions system for users and groups |
| Database | [Kysely](../../../../docs/database.md#introduction), with SQLite, Postgres or [MySQL 8.4 or newer](../../../../docs/database.md#mysql), and [migrations](../../../../docs/migrations.md#introduction) | An ORM and migrations, on PostgreSQL, MariaDB, MySQL, Oracle and SQLite |
| Jobs | [Queues with a database or Redis driver, and workers](../../../../docs/queues.md#running-workers) | A tasks framework that queues tasks; a worker comes from a third-party backend |
| Scheduled work | [A scheduler](../../../../docs/scheduling.md#introduction) | Not covered by the Django documentation |
| Mail | [Mail classes over SMTP, Postmark or Resend, queued to a worker](../../../../docs/mail.md#sending-mails) | Email backends, with SMTP for production |
| Real-time | [Hints over channels](../../../../docs/realtime.md#introduction), with data reloaded through the route | Server-sent events from a streaming response under ASGI |
| Files | [Local or S3 disks](../../../../docs/storage.md#introduction), public or private | File storage, local by default |
| Test fakes | [Fakes](../../../../docs/fakes.md#introduction) for mail, jobs and files, and [a clock you can move](../../../../docs/time.md#moving-the-clock) | A test runner with an in-memory mail outbox, and an in-memory storage class for files |

## How they differ

### Pages and types

Django generates HTML from templates. Its documentation calls them the most common approach, and it ships backends for its own template language and for Jinja2. Forms prepare the data, create the HTML form and process the submission.

Marmeon has one page model. A page is [a React component in a module's views folder](../../../../docs/pages.md#introduction), a controller hands it its props, and [the page takes their types from the controller](../../../../docs/pages.md#props). [Table types](../../../../docs/queries.md#table-types), [route validation](../../../../docs/validation.md#from-schema-to-handler) and [form fields](../../../../docs/forms.md#fields-and-errors) share those types, so one set runs from the column to the form error, on the server and in the browser.

### Validation

A Django form instance has a method that runs the validation routines for all its fields, and the form page shows the errors per field. Validators are a reference of their own.

Marmeon puts the rules on [a route's request](../../../../docs/validation.md#introduction), in a schema, and [the handler receives the checked input](../../../../docs/validation.md#from-schema-to-handler). A form can run the same schema [while the user types](../../../../docs/validation.md#live-validation).

### Accounts and sign-in

The Django authentication documentation says that the system handles user accounts, groups, permissions and cookie-based user sessions. The same page lists password strength checking, throttling of login attempts and authentication against third parties such as OAuth as third-party packages. The Django documentation does not cover passkeys, two-factor sign-in or API tokens.

Marmeon brings these flows in the framework. [Email verification](../../../../docs/verification.md#introduction), [password reset](../../../../docs/passwords.md#introduction), [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction) are documented pages of the framework, and [the starter kit](../../../../docs/starter-kit.md#introduction) writes registration, password reset, address confirmation, two-factor authentication, passkeys and API tokens into a new app as source code. [Social sign-in](../../../../docs/oauth.md#the-built-in-providers) and [API tokens](../../../../docs/api-tokens.md#introduction) have pages of their own.

### Authorization

Django's permissions system assigns permissions to specific users and groups, and a view checks them with a decorator or a mixin. The customization guide says the permission framework has a foundation for object permissions, though there is no implementation for it in the core.

Marmeon has [policies](../../../../docs/authorization.md#writing-policies), and [every route has to say who may call it](../../../../docs/authorization.md#every-route-decides): a route that does not does not start, and the check runs when the app boots, in every environment.

### Jobs, schedules and mail

The Django tasks framework handles task definition, validation, queuing and result handling, and not execution. It provides no worker mechanism, and its built-in backends are for development and testing only, so a production setup uses a third-party backend that supplies a worker process and a durable queue. The documentation has no scheduler; for the expired sessions it suggests a cron job. Django sends mail through email backends, and the SMTP backend is the one that is not mainly for testing and development.

Marmeon's queue has [a database driver, a Redis driver and a synchronous driver](../../../../docs/queues.md#drivers), [workers that run the jobs](../../../../docs/queues.md#running-workers), and a job that sets its `tries` is [retried after its `backoff`](../../../../docs/queues.md#retries-and-failures). [A scheduler](../../../../docs/scheduling.md#introduction) runs tasks on a clock and [catches up a run it missed](../../../../docs/scheduling.md#missed-runs), and [housekeeping commands](../../../../docs/scheduling.md#housekeeping-commands) such as the pruning of expired sessions are tasks in it. A mail that a request queues [is sent by a worker](../../../../docs/mail.md#sending-mails) through the same queue, and [a mail view can be a React component](../../../../docs/mail.md#mail-views-in-react).

### Real-time

Django's request and response documentation describes streaming responses for long-lived requests such as long-polling and server-sent events, and under ASGI such a response need not stop other requests from being served. Django's documentation does not cover WebSockets; Channels, which adds them, is a separate official project outside the core.

Marmeon pushes [hints over Server-Sent Events](../../../../docs/realtime.md#introduction) to followers of a channel, with [authorization of who may follow](../../../../docs/realtime.md#who-may-follow-a-channel), and [a tab reloads its data through the route](../../../../docs/realtime.md#why-hints-not-data). The hints reach [more than one process](../../../../docs/realtime.md#more-than-one-process) through the database or Redis.

### The admin

Django's admin is an automatic interface that reads metadata from your models to provide a model-centric interface for trusted users. The documentation limits its recommended use to an organization's internal management tool. Marmeon's docs have no counterpart that reads your models and builds a management interface. [Data tables](../../../../docs/tables.md#introduction) and [a generated resource](../../../../docs/recipe-resource.md#generate) are code you generate and define per record type.

## When Marmeon is the better choice

- You want jobs that run with workers out of the box. The Django tasks framework queues tasks and leaves execution to infrastructure outside Django, and Marmeon's [queue](../../../../docs/queues.md#introduction) comes with [workers](../../../../docs/queues.md#running-workers), [retries for a job that sets its `tries`](../../../../docs/queues.md#retries-and-failures) and [unique jobs](../../../../docs/queues.md#unique-jobs).
- You want recurring work on a schedule in the framework. The Django documentation does not cover a scheduler, and Marmeon's [scheduler](../../../../docs/scheduling.md#introduction) comes with [housekeeping commands](../../../../docs/scheduling.md#housekeeping-commands) for the framework's own tables.
- You want passkeys, two-factor sign-in, API tokens and social sign-in in the framework. The Django documentation does not cover the first three and lists OAuth among third-party packages, and Marmeon ships [passkeys](../../../../docs/passkeys.md#introduction), [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction), [API tokens](../../../../docs/api-tokens.md#introduction) and [social sign-in](../../../../docs/oauth.md#introduction).
- You want rules per record as policies. Django's core has no implementation of object permissions, and Marmeon has [policies](../../../../docs/authorization.md#writing-policies) and a kernel that checks that [every route decides](../../../../docs/authorization.md#every-route-decides) when the app boots.
- You want live updates without leaving the core. Django's documentation covers streaming responses under ASGI and leaves WebSockets to Channels, and Marmeon's [channels and hints](../../../../docs/realtime.md#introduction) come with [a check of who may follow](../../../../docs/realtime.md#who-may-follow-a-channel).
- You want React pages with props typed from the controller. When a Python server feeds a JavaScript front end, types have to cross a language boundary, by a generator or by hand. In Marmeon [the page's props are the controller's TypeScript type](../../../../docs/pages.md#props). Marmeon's own generators, such as [`marmeon db:types`](../../../../docs/queries.md#table-types), turn TypeScript into TypeScript.
- You want to test the schedule and time. Marmeon's [fakes](../../../../docs/fakes.md#the-schedule) run the schedule on the test's clock, and [the app's clock moves](../../../../docs/time.md#moving-the-clock) with a call.

## When Django is the better choice

- You need the automatic admin. Django builds a model-centric interface for trusted users from the metadata of your models, and Marmeon's docs have no counterpart.
- You need Oracle as your app's database. Django supports it, and Marmeon's [database layer](../../../../docs/database.md#configuration) does not.
- You keep a Python codebase or a Python team. Marmeon is TypeScript on Node.js, and a Django app does not move over without a rewrite.

## Moving from Django

- **URLs and views.** The URLconf becomes [routes in each module's routes file](../../../../docs/routing.md#route-files), and views become [controller classes](../../../../docs/controllers.md#introduction).
- **Models and migrations.** Models become [Kysely tables and repositories](../../../../docs/queries.md#repositories) and migrations become [Marmeon migrations](../../../../docs/migrations.md#introduction). An existing Postgres, [MySQL](../../../../docs/database.md#mysql) or SQLite database can stay, and [tables another tool manages](../../../../docs/database.md#a-database-another-tool-manages) are read from the database's catalog, without a record of migrations, and Marmeon then knows no secret columns, soft deletes or timestamps for them. A MariaDB or Oracle database has no counterpart.
- **Templates.** Templates become [React pages](../../../../docs/pages.md#introduction).
- **Forms and validators.** Forms and validators become [validation rules](../../../../docs/validation.md#introduction) on the route's request and [forms](../../../../docs/forms.md#fields-and-errors) in the page.
- **Accounts and sessions.** The authentication system and its sessions become [sign-in](../../../../docs/authentication.md#introduction) and [the session](../../../../docs/session.md#introduction).
- **Permissions.** Permission checks in views become [policies](../../../../docs/authorization.md#writing-policies).
- **Mail.** Messages become [mail classes](../../../../docs/mail.md#writing-mails), and email backends become [the mail driver](../../../../docs/mail.md#configuration) or [a mail transport](../../../../docs/drivers.md#mail-transports).
- **Tasks and cron.** Tasks with a third-party worker become [job classes](../../../../docs/queues.md#writing-jobs) with [workers](../../../../docs/queues.md#running-workers), and a cron job becomes [a task in a schedule](../../../../docs/scheduling.md#defining-tasks).
- **Files.** File storage becomes [disks](../../../../docs/storage.md#introduction).
- **Tests.** The in-memory outbox, in-memory storage and the immediate task backend become [Marmeon's fakes](../../../../docs/fakes.md#introduction).
- **The admin.** It has no counterpart; [a table](../../../../docs/tables.md#introduction) and [a generated resource](../../../../docs/recipe-resource.md#generate) cover one record type at a time.

## Sources

- [Django documentation](https://docs.djangoproject.com/en/6.1/)
- [Django 6.1.4 release notes](https://docs.djangoproject.com/en/6.1/releases/6.1.4/)
- [Django 6.1 release notes](https://docs.djangoproject.com/en/6.1/releases/6.1/)
- [Download Django](https://www.djangoproject.com/download/)
- [URL dispatcher](https://docs.djangoproject.com/en/6.1/topics/http/urls/)
- [Templates](https://docs.djangoproject.com/en/6.1/topics/templates/)
- [Working with forms](https://docs.djangoproject.com/en/6.1/topics/forms/)
- [Validators](https://docs.djangoproject.com/en/6.1/ref/validators/)
- [User authentication in Django](https://docs.djangoproject.com/en/6.1/topics/auth/)
- [Using the Django authentication system](https://docs.djangoproject.com/en/6.1/topics/auth/default/)
- [Customizing authentication in Django](https://docs.djangoproject.com/en/6.1/topics/auth/customizing/)
- [Models](https://docs.djangoproject.com/en/6.1/topics/db/models/)
- [Migrations](https://docs.djangoproject.com/en/6.1/topics/migrations/)
- [Databases](https://docs.djangoproject.com/en/6.1/ref/databases/)
- [Django's Tasks framework](https://docs.djangoproject.com/en/6.1/topics/tasks/)
- [How to use sessions](https://docs.djangoproject.com/en/6.1/topics/http/sessions/)
- [Sending email](https://docs.djangoproject.com/en/6.1/topics/email/)
- [Request and response objects](https://docs.djangoproject.com/en/6.1/ref/request-response/)
- [Asynchronous support](https://docs.djangoproject.com/en/6.1/topics/async/)
- [Managing files](https://docs.djangoproject.com/en/6.1/topics/files/)
- [File storage API](https://docs.djangoproject.com/en/6.1/ref/files/storage/)
- [Testing tools](https://docs.djangoproject.com/en/6.1/topics/testing/tools/)
- [The Django admin site](https://docs.djangoproject.com/en/6.1/ref/contrib/admin/)
- [Channels adopted as an official Django project](https://www.djangoproject.com/weblog/2016/sep/09/channels-adopted-official-django-project/)
