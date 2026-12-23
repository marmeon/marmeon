# @marmeon/testing

## 1.5.1

### Security hardening

- Build an ascending index column named like a direction on that column by @maxeckel in https://github.com/marmeon/marmeon/pull/1278
- Ignore a second release of a MySQL lease and refuse statements after it by @maxeckel in https://github.com/marmeon/marmeon/pull/1280
- Wait at least a chat job's own backoff when a webhook asks to retry sooner by @maxeckel in https://github.com/marmeon/marmeon/pull/1283
- Refuse a nested transaction() or db.transaction() begun beside a running db.transaction() by @maxeckel in https://github.com/marmeon/marmeon/pull/1286
- Keep a route's restricting Cache-Control directives on a page that must not be stored by @maxeckel in https://github.com/marmeon/marmeon/pull/1288
- Refuse a statement queued beside a running nested transaction() or savepoint write by @maxeckel in https://github.com/marmeon/marmeon/pull/1294
- Take no HEIF image for an MP4 and no bare ID3 tag for an MP3 in uploads by @maxeckel in https://github.com/marmeon/marmeon/pull/1290
- Require mysql2 3.26.5, and ask a MySQL server for its key only on loopback by @maxeckel in https://github.com/marmeon/marmeon/pull/1319

### Fixes

- Refuse a factory's create() on MySQL beside another savepoint of the same transaction by @maxeckel in https://github.com/marmeon/marmeon/pull/1277
- Return from cancelling a response body at once, and keep the deadline for the transport's cancel by @maxeckel in https://github.com/marmeon/marmeon/pull/1279
- Drop a nested transaction's after-commit work when the db.transaction() around it rolls back by @maxeckel in https://github.com/marmeon/marmeon/pull/1281
- Count a retried failure of a cancelled batch as failed and keep its entry by @maxeckel in https://github.com/marmeon/marmeon/pull/1282
- Take back a dispatch that a plugin starts without await inside a refused batch, with its JobQueued by @maxeckel in https://github.com/marmeon/marmeon/pull/1287
- Let after-commit work of a transaction that ends late follow the transactions around it by @maxeckel in https://github.com/marmeon/marmeon/pull/1301
- Announce no provider sign-in whose link is gone, and keep the count of password sign-ins by @maxeckel in https://github.com/marmeon/marmeon/pull/1302
- Report a linked provider account that could not be taken out again when the session check fails by @maxeckel in https://github.com/marmeon/marmeon/pull/1306
- Refuse links in make:auth, publish and make:*-table before the first write by @maxeckel in https://github.com/marmeon/marmeon/pull/1296
- Keep the package lookup of publish within the install root when a folder vanishes by @maxeckel in https://github.com/marmeon/marmeon/pull/1303
- Refuse a dependency folder without a package.json in tinker --sandbox, add and upgrade by @maxeckel in https://github.com/marmeon/marmeon/pull/1300
- Delete a starter kit account through AccountSessions.forget() by @maxeckel in https://github.com/marmeon/marmeon/pull/1298
- Show the path of a package linked from outside the workspace in the build's missing-entry message only when it is path-shaped by @maxeckel in https://github.com/marmeon/marmeon/pull/1314
- Run the first-use table check of a call inside a transaction on its own connection by @maxeckel in https://github.com/marmeon/marmeon/pull/1292
- Keep the row of an S3 upload until its POST policy can no longer create the file by @maxeckel in https://github.com/marmeon/marmeon/pull/1293
- Keep a failing logger from breaking OAuth, search, mail and chat notifications by @maxeckel in https://github.com/marmeon/marmeon/pull/1295
- Take a new passkey or authenticator out again when a check after its commit fails by @maxeckel in https://github.com/marmeon/marmeon/pull/1297
- Mask the error of a command registry that throws, instead of Node's raw dump by @maxeckel in https://github.com/marmeon/marmeon/pull/1299
- Keep only one set of recovery codes when two requests replace them at once by @maxeckel in https://github.com/marmeon/marmeon/pull/1309
- Mask secrets in a scheduled task's name in the log by @maxeckel in https://github.com/marmeon/marmeon/pull/1304
- Mask failures of the app that marmeon doctor boots for migrations with the patterns from boot() by @maxeckel in https://github.com/marmeon/marmeon/pull/1307
- Fire the flash messages of a failed instant visit on the page that stays, not over its placeholder by @maxeckel in https://github.com/marmeon/marmeon/pull/1310
- Put the last dist/client and dist/server back when a Vite build of marmeon build fails by @maxeckel in https://github.com/marmeon/marmeon/pull/1313
- Keep a streamed island on screen while its view loads after a reload by @maxeckel in https://github.com/marmeon/marmeon/pull/1315
- Load a package linked from below an install root that carries the sticky bit, such as /tmp by @maxeckel in https://github.com/marmeon/marmeon/pull/1316
- Lock an account's sign-ins and passkeys in id order before deleting it by @maxeckel in https://github.com/marmeon/marmeon/pull/1308
- Name the folder Node takes in the packages check, and keep a route's site below a folder named like node_modules by @maxeckel in https://github.com/marmeon/marmeon/pull/1312
- Run each catalog read of the driver as one turn of its connection by @maxeckel in https://github.com/marmeon/marmeon/pull/1305
- Keep the prepared statements of a MySQL connection in the lease, not in mysql2 by @maxeckel in https://github.com/marmeon/marmeon/pull/1318
- Keep the process alive when Postgres ends a connection in use by @maxeckel in https://github.com/marmeon/marmeon/pull/1320
- Load the schema on the waiting connection when another connection's load hangs by @maxeckel in https://github.com/marmeon/marmeon/pull/1321
- Remove CDN cache headers from action, validation, reload and island answers by @maxeckel in https://github.com/marmeon/marmeon/pull/1324
- Keep the lock and the session writes of a route whatever Accept or the upload header says by @maxeckel in https://github.com/marmeon/marmeon/pull/1323
- Keep CDN cache headers off credential pages, signed files and other no-store answers by @maxeckel in https://github.com/marmeon/marmeon/pull/1325

### Documentation

- Name the reserved _back, _form and _old in the 1.5.0 upgrade guide by @maxeckel in https://github.com/marmeon/marmeon/pull/1284
- Document how a page shows the result of an action after its redirect by @maxeckel in https://github.com/marmeon/marmeon/pull/1289

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v1.5.0...v1.5.1

## 1.5.0

### Security hardening

- Name the declared route, never the request's path, when a redirect needs a session, an island answers a non-GET request or a read-only rule drops a write by @maxeckel in https://github.com/marmeon/marmeon/pull/1187
- Refuse a server module the browser loads through a plugin's module, a package, import.meta.glob or new URL() by @maxeckel in https://github.com/marmeon/marmeon/pull/1191
- Match routes in Marmeon's router, so every constraint reads as documented by @maxeckel in https://github.com/marmeon/marmeon/pull/1219
- Answer Node requests through Marmeon's own listener instead of @hono/node-server by @maxeckel in https://github.com/marmeon/marmeon/pull/1221
- Let a route for HEAD alone answer HEAD, and refuse a parameter value that holds a dot segment by @maxeckel in https://github.com/marmeon/marmeon/pull/1225
- Refuse a request path that holds a dot segment instead of resolving it by @maxeckel in https://github.com/marmeon/marmeon/pull/1227
- Abort the request's signal once the answer to a HEAD is sent by @maxeckel in https://github.com/marmeon/marmeon/pull/1229
- Dispatch SignedIn and SignedOut only once the session is saved by @maxeckel in https://github.com/marmeon/marmeon/pull/1234
- Seal a password reset link to the account it was made for by @maxeckel in https://github.com/marmeon/marmeon/pull/1239
- Hold after-commit and after-rollback work in a savepoint until it ends by @maxeckel in https://github.com/marmeon/marmeon/pull/1240
- Refuse to load a package from a folder discovery would not trust for its dependencies by @maxeckel in https://github.com/marmeon/marmeon/pull/1233
- Refuse the exports forms Node refuses where discovery would take a file by @maxeckel in https://github.com/marmeon/marmeon/pull/1236
- Refuse an answer that reaches a second request, also on HEAD by @maxeckel in https://github.com/marmeon/marmeon/pull/1246
- Refuse a queue claim on MySQL inside a transaction not begun at READ COMMITTED by @maxeckel in https://github.com/marmeon/marmeon/pull/1245
- End the sign-in row of a sign-out later when the sign-in store fails by @maxeckel in https://github.com/marmeon/marmeon/pull/1267
- Keep the sign-ins and rows of a deleted account from opening a new account with the same id by @maxeckel in https://github.com/marmeon/marmeon/pull/1270
- Refuse a kept response at the layer that hands it to a second request by @maxeckel in https://github.com/marmeon/marmeon/pull/1268
- Check the MySQL tables of the auth and OAuth stores on first use by @maxeckel in https://github.com/marmeon/marmeon/pull/1263
- End a sign-in whose saved session no longer holds it by @maxeckel in https://github.com/marmeon/marmeon/pull/1266
- Name the declared route, never the request's path, in the shared-nonce warning and the island and layer-base error lines by @maxeckel in https://github.com/marmeon/marmeon/pull/1272

### Features

- Add a focusFirstError option to &lt;Form> that focuses the first invalid field after a rejected submit by @maxeckel in https://github.com/marmeon/marmeon/pull/1185
- Let an index sort some of its columns descending by @maxeckel in https://github.com/marmeon/marmeon/pull/1186
- Send a refused form back to the page its _back field names by @maxeckel in https://github.com/marmeon/marmeon/pull/1188
- Let a page with several forms show a rejected submit's errors only in the form it came from by @maxeckel in https://github.com/marmeon/marmeon/pull/1190
- Refill a form refused without JavaScript with the input it was sent back with by @maxeckel in https://github.com/marmeon/marmeon/pull/1192
- Let a package declare flash keys of its own without closing the app's FlashData by @maxeckel in https://github.com/marmeon/marmeon/pull/1197
- Export ChatDriverError so an app can tell a driver failure a retry may fix by @maxeckel in https://github.com/marmeon/marmeon/pull/1199
- Let chat.send() take an AbortSignal that ends the request by @maxeckel in https://github.com/marmeon/marmeon/pull/1203
- Mark a link current by the route parameters of the page by @maxeckel in https://github.com/marmeon/marmeon/pull/1202
- Read route names from nested const tables, so one table per kind serves several actions by @maxeckel in https://github.com/marmeon/marmeon/pull/1204
- Let confirmedPassword() return to the form's page after confirming a POST by @maxeckel in https://github.com/marmeon/marmeon/pull/1207
- Add TestRouter to render components with the router hooks in a unit test by @maxeckel in https://github.com/marmeon/marmeon/pull/1196
- Let a package read its guard's effective settings through GuardDefinition.Settings by @maxeckel in https://github.com/marmeon/marmeon/pull/1210
- Add createTokenForTrustedCaller() to tell an unknown address from a throttled one by @maxeckel in https://github.com/marmeon/marmeon/pull/1209
- Let confirmedPassword() ask for the password after the route's checks by @maxeckel in https://github.com/marmeon/marmeon/pull/1205
- Add RequestLocale.negotiated to read the locale SetLocale chose after use() by @maxeckel in https://github.com/marmeon/marmeon/pull/1208
- Let a package send its mails in the app's frame, with mail views of its own by @maxeckel in https://github.com/marmeon/marmeon/pull/1213
- Let a package guard issue and check personal API tokens by @maxeckel in https://github.com/marmeon/marmeon/pull/1218
- Let an app or a package serve its own MCP server with @marmeon/mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/1220
- Write a rule's JSON Schema with toJsonSchema() and Standard JSON Schema by @maxeckel in https://github.com/marmeon/marmeon/pull/1231
- Add AccountSessions.forget() to end what is left of a deleted account by @maxeckel in https://github.com/marmeon/marmeon/pull/1232
- Build a workspace package from its sources when NODE_OPTIONS names @marmeon/source by @maxeckel in https://github.com/marmeon/marmeon/pull/1230
- Let dimensions of an upload rule measure its images beside PDFs and ZIPs by @maxeckel in https://github.com/marmeon/marmeon/pull/1242
- Let a request reject a query with keys its schema drops by @maxeckel in https://github.com/marmeon/marmeon/pull/1243
- Let a test remove a binding with container.unbind() by @maxeckel in https://github.com/marmeon/marmeon/pull/1251
- Key useAction errors and clearErrors by field paths and _ by @maxeckel in https://github.com/marmeon/marmeon/pull/1253
- Let an upload field take a list of files with &lt;FileInput multiple> by @maxeckel in https://github.com/marmeon/marmeon/pull/1255

### Fixes

- Load nothing when a dialog closed before its request's answer leaves the app by @maxeckel in https://github.com/marmeon/marmeon/pull/1183
- Return no old input from a session that is not started instead of throwing by @maxeckel in https://github.com/marmeon/marmeon/pull/1194
- Report a framework peer a package resolves in another version, and say that apps pin every framework package exactly by @maxeckel in https://github.com/marmeon/marmeon/pull/1206
- Stop discovery at the first node_modules folder of a name, as Node does, and refuse built-in specifiers by @maxeckel in https://github.com/marmeon/marmeon/pull/1212
- Reject a live listen that a close() overtakes on the database backend, and keep its old loop from waking up by @maxeckel in https://github.com/marmeon/marmeon/pull/1211
- Refuse a back reference in a route constraint by @maxeckel in https://github.com/marmeon/marmeon/pull/1216
- Answer a HEAD on the live and devtools streams without opening a stream by @maxeckel in https://github.com/marmeon/marmeon/pull/1223
- Send the Content-Length of a GET with a HEAD whose body the framework sized by @maxeckel in https://github.com/marmeon/marmeon/pull/1224
- Send with a HEAD the default Content-Type its GET gets by @maxeckel in https://github.com/marmeon/marmeon/pull/1226
- Answer TRACE with 501 in the Node listener and log a body that closed before its head by @maxeckel in https://github.com/marmeon/marmeon/pull/1228
- Pre-bundle browser dependencies of package components and virtual modules in Vite by @maxeckel in https://github.com/marmeon/marmeon/pull/1237
- Refuse a db.transaction() begun beside a running nested transaction() by @maxeckel in https://github.com/marmeon/marmeon/pull/1238
- Write the discovery manifest again when a node_modules folder a lookup looked at in the workspace changes by @maxeckel in https://github.com/marmeon/marmeon/pull/1235
- Keep the file of an upload that store() is moving through uploads:prune by @maxeckel in https://github.com/marmeon/marmeon/pull/1241
- Answer a refused route header with a 500 that carries nothing of the route by @maxeckel in https://github.com/marmeon/marmeon/pull/1244
- Refuse a fake whose binding the test replaced by @maxeckel in https://github.com/marmeon/marmeon/pull/1250
- End the sign-in row of a sign-in whose session is not saved by @maxeckel in https://github.com/marmeon/marmeon/pull/1254
- Give a package entry's document the viewport meta tag by @maxeckel in https://github.com/marmeon/marmeon/pull/1256
- Make a class unresolvable when Node refuses the package.json of its home by @maxeckel in https://github.com/marmeon/marmeon/pull/1257
- Say what discovery found when the start fails before the providers register by @maxeckel in https://github.com/marmeon/marmeon/pull/1258
- Delete files without a row from the uploads disk in uploads:prune by @maxeckel in https://github.com/marmeon/marmeon/pull/1259
- Refuse rate limits below one attempt and check the window of RateLimiter.hit() by @maxeckel in https://github.com/marmeon/marmeon/pull/1261
- Keep a signed link working on a query route that redirects invalid fields by @maxeckel in https://github.com/marmeon/marmeon/pull/1262
- Build a scoped service anew in an open scope after its key is bound again by @maxeckel in https://github.com/marmeon/marmeon/pull/1264
- Warn about routes an optional parameter or a free locale segment keeps from answering by @maxeckel in https://github.com/marmeon/marmeon/pull/1271
- Send an action's oversized flash messages in its body by @maxeckel in https://github.com/marmeon/marmeon/pull/1274
- Answer invalid input on a route without a session with a 422 by @maxeckel in https://github.com/marmeon/marmeon/pull/1273

### Documentation

- Explain how to put a download behind sudo mode or a sign-in by @maxeckel in https://github.com/marmeon/marmeon/pull/1198
- Document the ways out when a component library renders style attributes under a strict policy by @maxeckel in https://github.com/marmeon/marmeon/pull/1200
- Show the whole trusted-caller reset command in the passwords docs, so the titled block can be copied by @maxeckel in https://github.com/marmeon/marmeon/pull/1214
- Say in the package docs when Node runs a class's code as CommonJS by @maxeckel in https://github.com/marmeon/marmeon/pull/1215
- Drop the claim that Marmeon's server uses Hono from the Hono comparison by @maxeckel in https://github.com/marmeon/marmeon/pull/1222
- Override glob 13 and minimatch 10 with their fixed majors by @maxeckel in https://github.com/marmeon/marmeon/pull/1248
- Document that search index methods must be free of side effects by @maxeckel in https://github.com/marmeon/marmeon/pull/1252
- Name the check before a run in the D3 entry of the error list by @maxeckel in https://github.com/marmeon/marmeon/pull/1260

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v1.4.1...v1.5.0

## 1.4.1

### Security hardening

- Read packages in discovery the way Node does, and judge the folders of a package lookup again at every start by @maxeckel in https://github.com/marmeon/marmeon/pull/1136
- Keep a process that stalls from writing a file cache lock, entry or session after its guard was taken over by @maxeckel in https://github.com/marmeon/marmeon/pull/1161
- Keep a sending link's button from sending its form elsewhere: no formAction, formMethod, formTarget or formEncType by @maxeckel in https://github.com/marmeon/marmeon/pull/1177

### Fixes

- Keep a Redis connection reconnecting when the app's logger throws or rejects by @maxeckel in https://github.com/marmeon/marmeon/pull/1098
- Keep a worker database whose process the check cannot prove gone by @maxeckel in https://github.com/marmeon/marmeon/pull/1099
- Keep the live database poller going when the app's logger throws by @maxeckel in https://github.com/marmeon/marmeon/pull/1101
- Refuse the connection itself in queue.using(), on the real queue and the fake by @maxeckel in https://github.com/marmeon/marmeon/pull/1102
- Run a scheduled task once when the scheduler cannot write its last tick by @maxeckel in https://github.com/marmeon/marmeon/pull/1103
- Find the entry of a package whose "exports" Node ignores through its "main" by @maxeckel in https://github.com/marmeon/marmeon/pull/1104
- Make a MySQL claim on every queue but some lock only the job it takes by @maxeckel in https://github.com/marmeon/marmeon/pull/1105
- Land every concurrent session write-back under load, and queue a process's waiters for a file guard by @maxeckel in https://github.com/marmeon/marmeon/pull/1107
- Fold a locale segment in ASCII only, as localeKey does by @maxeckel in https://github.com/marmeon/marmeon/pull/1108
- Refuse queue:retry for a failed job that its cancelled batch counts as failed by @maxeckel in https://github.com/marmeon/marmeon/pull/1109
- Delete the documents search cannot vouch for when it gives up on rows that keep changing by @maxeckel in https://github.com/marmeon/marmeon/pull/1110
- Keep a failing log sink from costing a live stream its answer or a committed change its success by @maxeckel in https://github.com/marmeon/marmeon/pull/1113
- Keep the database pool and its queries working when the app's logger throws or rejects by @maxeckel in https://github.com/marmeon/marmeon/pull/1114
- Free the overlap lock of a run that takes it after schedule:work gives up on its runs by @maxeckel in https://github.com/marmeon/marmeon/pull/1115
- Delete the documents of a sync job's keys when its last attempt leaves the index unvouched by @maxeckel in https://github.com/marmeon/marmeon/pull/1116
- Read "main" from a package.json the way Node does by @maxeckel in https://github.com/marmeon/marmeon/pull/1117
- Delete what search wrote when reading the rows again or a further write fails by @maxeckel in https://github.com/marmeon/marmeon/pull/1118
- Keep the Redis live backend's log lines from ending the process when the app's logger rejects by @maxeckel in https://github.com/marmeon/marmeon/pull/1119
- Answer 500 when a block() route cannot save its session by @maxeckel in https://github.com/marmeon/marmeon/pull/1120
- Name why discovery refuses a folder in its warnings by @maxeckel in https://github.com/marmeon/marmeon/pull/1121
- Order the queue's writes through a transaction by its connection, also through handles derived from it by @maxeckel in https://github.com/marmeon/marmeon/pull/1124
- Keep a block() route's session lock while its request runs, and save nothing once it is lost by @maxeckel in https://github.com/marmeon/marmeon/pull/1122
- Lock a user's OAuth accounts in provider order, so two unlinks queue instead of failing with a deadlock by @maxeckel in https://github.com/marmeon/marmeon/pull/1130
- Keep a failing logger from stopping the start, a committed session end or a live stream by @maxeckel in https://github.com/marmeon/marmeon/pull/1127
- Answer 500 and keep the session when the file session store cannot read it by @maxeckel in https://github.com/marmeon/marmeon/pull/1128
- Keep the document a later job of a row wrote when a sync job fails for good by @maxeckel in https://github.com/marmeon/marmeon/pull/1129
- Warn when a route without block() cannot save a session another request rewrote by @maxeckel in https://github.com/marmeon/marmeon/pull/1131
- Throw when the file cache cannot read a lock or an entry by @maxeckel in https://github.com/marmeon/marmeon/pull/1133
- End marmeon check and doctor without process.exit(), so a V8 background thread cannot hang them by @maxeckel in https://github.com/marmeon/marmeon/pull/1132
- Order the queue's writes without using() through the transaction of the call chain by @maxeckel in https://github.com/marmeon/marmeon/pull/1134
- Warn about a controller route:types cannot import only when the app defines it by @maxeckel in https://github.com/marmeon/marmeon/pull/1139
- Give a call without its auth middleware error A13 and name the route by @maxeckel in https://github.com/marmeon/marmeon/pull/1141
- Refuse a nested transaction that ends or sets its savepoint after the transaction around it by @maxeckel in https://github.com/marmeon/marmeon/pull/1143
- Name the workspace package and the command that builds it when its built entry is missing by @maxeckel in https://github.com/marmeon/marmeon/pull/1142
- Pre-bundle the browser dependencies of a package's client entry and views before the first visit by @maxeckel in https://github.com/marmeon/marmeon/pull/1145
- Let useAction take query for a route a package's own type check does not know by @maxeckel in https://github.com/marmeon/marmeon/pull/1147
- Keep a failing logger from stopping the start and the stop, and write the warnings of the start to stderr instead by @maxeckel in https://github.com/marmeon/marmeon/pull/1148
- Fire the flash messages of an action that follows its redirect once the page it visits is on screen by @maxeckel in https://github.com/marmeon/marmeon/pull/1146
- Keep a failed job forgotten inside connections.transaction() when a batch beside it is taken back by @maxeckel in https://github.com/marmeon/marmeon/pull/1149
- Lock and delete a user's OAuth accounts, sign-ins and passkeys one row at a time in a fixed order, so other users' sign-ins don't wait and removals don't deadlock by @maxeckel in https://github.com/marmeon/marmeon/pull/1150
- Keep the result of finished work when the lock around it cannot be freed afterwards by @maxeckel in https://github.com/marmeon/marmeon/pull/1151
- Mask a failure of app code in marmeon check that comes while tsc or oxlint still run or while the app loads by @maxeckel in https://github.com/marmeon/marmeon/pull/1152
- Keep a failing logger from failing the password reset that takes the provider links of an unconfirmed account by @maxeckel in https://github.com/marmeon/marmeon/pull/1153
- Refuse a search write that arrives after the app's transaction has ended instead of dropping it by @maxeckel in https://github.com/marmeon/marmeon/pull/1154
- Discovery looks up injected imports where Node does and shows only name- and path-shaped text in its messages by @maxeckel in https://github.com/marmeon/marmeon/pull/1155
- Fire a page's flash messages with the page of the visit under way, not with a revalidation or a placeholder drawn meanwhile by @maxeckel in https://github.com/marmeon/marmeon/pull/1156
- Show module paths, export names and folders of a package outside the workspace in discovery messages only when they are shaped by @maxeckel in https://github.com/marmeon/marmeon/pull/1158
- Mask an error of marmeon check or marmeon doctor itself with the app's redactor and still write the report by @maxeckel in https://github.com/marmeon/marmeon/pull/1160
- Keep a failing logger from changing the server's answer to a request or leaving an unhandled rejection by @maxeckel in https://github.com/marmeon/marmeon/pull/1159
- Refuse a statement of a transaction that waited for the schema until after the transaction ended, instead of sending it outside the transaction by @maxeckel in https://github.com/marmeon/marmeon/pull/1163
- Lock only an account's own rows when ending its sign-ins, revoking its tokens or replacing its recovery codes by @maxeckel in https://github.com/marmeon/marmeon/pull/1164
- Refuse a package's missing server entry before marmeon build empties dist/client, so a failed build leaves no new client assets next to an old server by @maxeckel in https://github.com/marmeon/marmeon/pull/1165
- Keep a failing logger from failing a confirmation through a linked account or replacing the error of a link that could not be taken out again by @maxeckel in https://github.com/marmeon/marmeon/pull/1166
- Let &lt;Link route> to a route a package's own type check does not know take a link's props (prefetch, target, activeMatch) without method by @maxeckel in https://github.com/marmeon/marmeon/pull/1167
- Roll back a transaction that ends while a batch or flow of queue.using(trx) is still being written, instead of committing half of it by @maxeckel in https://github.com/marmeon/marmeon/pull/1169
- Open the controller of a request's route in the devtools editor link, not a same-named class of the app by @maxeckel in https://github.com/marmeon/marmeon/pull/1170
- Keep a failing logger from failing paused(), pause() and resume() when the cache holds no valid list of paused queues by @maxeckel in https://github.com/marmeon/marmeon/pull/1172
- Ask the navigation guard when a partial reload or a dialog's request is answered with another view by @maxeckel in https://github.com/marmeon/marmeon/pull/1173
- Keep a failing log sink from ending a queue job: guard the worker's Processing/Processed lines and the fake's result warning by @maxeckel in https://github.com/marmeon/marmeon/pull/1174
- Free a lock after its work within 2 seconds when the cache does not answer: queue jobs, block() routes and scheduled runs by @maxeckel in https://github.com/marmeon/marmeon/pull/1176
- Refuse a statement on a lease of Kysely's own transaction once the lease was released by @maxeckel in https://github.com/marmeon/marmeon/pull/1178
- Refuse a stream on trx that nobody awaited when its transaction ends before the stream's turn, instead of running it after the rollback by @maxeckel in https://github.com/marmeon/marmeon/pull/1179
- Ask the navigation guard when the server's closeLayer() answer closes a dialog the request did not ask about by @maxeckel in https://github.com/marmeon/marmeon/pull/1175
- Refuse savepoints of a bound repository and of Kysely's savepoint() beside a running batch or nested transaction by @maxeckel in https://github.com/marmeon/marmeon/pull/1181
- Refuse a statement on the trx of a nested transaction whose savepoint rollback failed, once the transaction around it ended by @maxeckel in https://github.com/marmeon/marmeon/pull/1182
- Ask the navigation guard when a partial reload or a dialog's request is answered with another document by @maxeckel in https://github.com/marmeon/marmeon/pull/1180

### Documentation

- Add a release label hardening for a security hardening that may break in a patch by @maxeckel in https://github.com/marmeon/marmeon/pull/1125
- Say that a page's flash list is there on the server only, and that a toast takes useFlash() by @maxeckel in https://github.com/marmeon/marmeon/pull/1137
- Correct readiness, flash, route:types and source map docs by @maxeckel in https://github.com/marmeon/marmeon/pull/1138
- Document deleting an account of a package's guard by @maxeckel in https://github.com/marmeon/marmeon/pull/1140
- Show an autosave that sends one save at a time instead of a keyed action by @maxeckel in https://github.com/marmeon/marmeon/pull/1144
- Say which index entries a queue claim on MySQL keeps locked, and stage the claims of the skip-locked test by @maxeckel in https://github.com/marmeon/marmeon/pull/1171

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v1.4.0...v1.4.1

## 1.4.0

### Features

- Send mail through the Postmark and Resend APIs by @maxeckel in https://github.com/marmeon/marmeon/pull/953
- Dispatch MailSent when a mail is handed to its transport by @maxeckel in https://github.com/marmeon/marmeon/pull/954
- Add full-text search with database and Meilisearch drivers by @maxeckel in https://github.com/marmeon/marmeon/pull/958
- Let queue drivers renew a claim by @maxeckel in https://github.com/marmeon/marmeon/pull/971
- Add exponential backoff, jitter and a retry delay function to jobs by @maxeckel in https://github.com/marmeon/marmeon/pull/970
- Wake Redis workers on a push instead of polling by @maxeckel in https://github.com/marmeon/marmeon/pull/974
- Add useAbsoluteUrl() for absolute addresses in structured data by @maxeckel in https://github.com/marmeon/marmeon/pull/969
- Run several jobs at once in one worker by @maxeckel in https://github.com/marmeon/marmeon/pull/973
- Bound job retries by time and by thrown errors by @maxeckel in https://github.com/marmeon/marmeon/pull/972
- Renew claims while a job runs by @maxeckel in https://github.com/marmeon/marmeon/pull/976
- Add queue:restart and --memory, ending workers with reason 'restart' or 'memory' by @maxeckel in https://github.com/marmeon/marmeon/pull/977
- Add --block to queue:work for drivers that can wait for a push by @maxeckel in https://github.com/marmeon/marmeon/pull/979
- Dispatch jobs with a priority by @maxeckel in https://github.com/marmeon/marmeon/pull/999
- Order database claims by priority, with a migration for every app by @maxeckel in https://github.com/marmeon/marmeon/pull/992
- Assert releases and failures in job unit tests, and match dispatches by queue and delay by @maxeckel in https://github.com/marmeon/marmeon/pull/997
- Add rateLimited() and skipIf() job middleware, releasing with reason 'rate-limited' by @maxeckel in https://github.com/marmeon/marmeon/pull/986
- Add throttleExceptions() job middleware, releasing with reason 'throttled' by @maxeckel in https://github.com/marmeon/marmeon/pull/991
- Limit how many jobs of a queue start per window by @maxeckel in https://github.com/marmeon/marmeon/pull/995
- Order Redis claims by priority by @maxeckel in https://github.com/marmeon/marmeon/pull/996
- Add queue:clear by @maxeckel in https://github.com/marmeon/marmeon/pull/987
- Let job classes name their queue and connection by @maxeckel in https://github.com/marmeon/marmeon/pull/998
- Pause and resume queues by @maxeckel in https://github.com/marmeon/marmeon/pull/990
- Keep a unique lock until it expires with uniqueUntil: 'expiry' by @maxeckel in https://github.com/marmeon/marmeon/pull/994
- Read job records of version 2 by @maxeckel in https://github.com/marmeon/marmeon/pull/1002
- Settle batches and flows in the memory driver by @maxeckel in https://github.com/marmeon/marmeon/pull/1003
- Ship the job_batches and job_results tables by @maxeckel in https://github.com/marmeon/marmeon/pull/1004
- Keep batches and results in the Redis driver by @maxeckel in https://github.com/marmeon/marmeon/pull/1005
- Return results from jobs by @maxeckel in https://github.com/marmeon/marmeon/pull/1006
- Keep batches and results in the database driver by @maxeckel in https://github.com/marmeon/marmeon/pull/1007
- Batch jobs with then, catch and finally by @maxeckel in https://github.com/marmeon/marmeon/pull/1008
- Cancel a batch and add jobs to it by @maxeckel in https://github.com/marmeon/marmeon/pull/1009
- Run a parent job after its children by @maxeckel in https://github.com/marmeon/marmeon/pull/1010
- Nest flows by @maxeckel in https://github.com/marmeon/marmeon/pull/1011
- Run batches and flows on the sync connection by @maxeckel in https://github.com/marmeon/marmeon/pull/1013
- Assert batches and flows with the queue fake by @maxeckel in https://github.com/marmeon/marmeon/pull/1014
- Report batches and flows ('batch', 'flow') on the queue.dispatch channel by @maxeckel in https://github.com/marmeon/marmeon/pull/1015
- Show batches, flows and results in the web-app by @maxeckel in https://github.com/marmeon/marmeon/pull/1016
- Prune finished batches and expired results by @maxeckel in https://github.com/marmeon/marmeon/pull/1012
- Harden batches, flows and job results after the deep review by @maxeckel in https://github.com/marmeon/marmeon/pull/1017
- Live streams catch up after the live backend may have missed messages by @maxeckel in https://github.com/marmeon/marmeon/pull/1050
- Create the passkeys of new apps with a unique hash of the credential id by @maxeckel in https://github.com/marmeon/marmeon/pull/1070
- Make 'mysql' selectable in DB_DRIVER and defineConnection by @maxeckel in https://github.com/marmeon/marmeon/pull/1083
- Run every test suite on MySQL and document MySQL in the starter by @maxeckel in https://github.com/marmeon/marmeon/pull/1084

### Fixes

- Fail a chat message's last try with its delivery error instead of releasing it by @maxeckel in https://github.com/marmeon/marmeon/pull/952
- Empty FTS5 tables correctly when a test empties its SQLite database by @maxeckel in https://github.com/marmeon/marmeon/pull/956
- Hand out copies of the schema facts every request shares by @maxeckel in https://github.com/marmeon/marmeon/pull/964
- Skip only an existing link in attach() and sync(), not any unique violation by @maxeckel in https://github.com/marmeon/marmeon/pull/966
- Abort job.signal at the timeout on the sync queue connection by @maxeckel in https://github.com/marmeon/marmeon/pull/968
- Show the job name and notification channels in the devtools bar by @maxeckel in https://github.com/marmeon/marmeon/pull/975
- Keep Redis wait timers within what a Node timer holds by @maxeckel in https://github.com/marmeon/marmeon/pull/978
- Bound every timer of the queue through one helper by @maxeckel in https://github.com/marmeon/marmeon/pull/981
- Keep the markup after a masked link in the devtools mail preview by @maxeckel in https://github.com/marmeon/marmeon/pull/980
- Refuse a delay that is not finite or too long in every queue driver by @maxeckel in https://github.com/marmeon/marmeon/pull/982
- Return infrastructure connections to their pool during shutdown by @maxeckel in https://github.com/marmeon/marmeon/pull/989
- Cap delays, backoff and lock spans where jobs set them by @maxeckel in https://github.com/marmeon/marmeon/pull/984
- Keep a failure that happens while queue:retry runs by @maxeckel in https://github.com/marmeon/marmeon/pull/1019
- Update dependencies and refuse a route constraint that is no regular expression on its own by @maxeckel in https://github.com/marmeon/marmeon/pull/1020
- Update vite to 8.4 and keep request data out of the dev renderer's document path by @maxeckel in https://github.com/marmeon/marmeon/pull/1021
- Compare keys exactly on MySQL by @maxeckel in https://github.com/marmeon/marmeon/pull/1024
- Keep secret columns from leaving the database through more query-builder forms by @maxeckel in https://github.com/marmeon/marmeon/pull/1028
- Refuse a relation callback that joins the outer table under its name by @maxeckel in https://github.com/marmeon/marmeon/pull/1034
- Mark statements as secret while a connection does not know all its secret tables by @maxeckel in https://github.com/marmeon/marmeon/pull/1037
- Keep a negated negative value from starting an SQL comment and check function names on every connection by @maxeckel in https://github.com/marmeon/marmeon/pull/1039
- Discover only the packages an app lists in its package.json by @maxeckel in https://github.com/marmeon/marmeon/pull/1040
- Check secret columns where a select list names one, and stop refusing queries the check could not read by @maxeckel in https://github.com/marmeon/marmeon/pull/1048
- Stop only the listener a Redis subscription registered by @maxeckel in https://github.com/marmeon/marmeon/pull/1041
- Render a chat message once per stage and post exactly what was checked by @maxeckel in https://github.com/marmeon/marmeon/pull/1044
- Keep the app's shutdown going when the OpenTelemetry SDK fails to flush by @maxeckel in https://github.com/marmeon/marmeon/pull/1043
- Give cache values and counters the same answer on every store by @maxeckel in https://github.com/marmeon/marmeon/pull/1049
- Judge a chat webhook's answer by its status before its size by @maxeckel in https://github.com/marmeon/marmeon/pull/1047
- Refuse in the queue fake what the real queue refuses in a transaction by @maxeckel in https://github.com/marmeon/marmeon/pull/1051
- Give each test worker its own MySQL database, and compare a Postgres test URL's query string by @maxeckel in https://github.com/marmeon/marmeon/pull/1064
- End a query stream that another query needs instead of blocking its connection by @maxeckel in https://github.com/marmeon/marmeon/pull/1066
- Keep an upload's row until its file is gone, and check store()'s target before using the upload up by @maxeckel in https://github.com/marmeon/marmeon/pull/1055
- Find a locale's texts in any spelling of its tag by @maxeckel in https://github.com/marmeon/marmeon/pull/1056
- Check a limiter's answer once before a route, a live validation or a job counts by @maxeckel in https://github.com/marmeon/marmeon/pull/1057
- Settle a session in one step, so a failed sign-in or sign-out leaves no credential and still ends what the store removed by @maxeckel in https://github.com/marmeon/marmeon/pull/1058
- Read the rows again after an after-commit driver's remove(), so a late removal cannot take out a newer document by @maxeckel in https://github.com/marmeon/marmeon/pull/1072
- Take a social account's link claim through the shared claim transaction, at read committed on every driver by @maxeckel in https://github.com/marmeon/marmeon/pull/1073
- End a raw sql fragment's line comment with a line break, so it cannot swallow the rest of the query by @maxeckel in https://github.com/marmeon/marmeon/pull/1074
- Notice a raw commit in a Postgres refresh test and empty the worker database before the next test by @maxeckel in https://github.com/marmeon/marmeon/pull/1075
- Write search documents after the commit at REPEATABLE READ and SERIALIZABLE on Postgres, so they never carry an older snapshot by @maxeckel in https://github.com/marmeon/marmeon/pull/1076
- Tell a live table without its id column from a missing one, qualify Postgres catalog names, and keep the secrets test out of the root directory by @maxeckel in https://github.com/marmeon/marmeon/pull/1078
- Give only the build's own files the year-long cache under /assets/ by @maxeckel in https://github.com/marmeon/marmeon/pull/1088
- Tick the minute a slow tick or a late start ran into instead of skipping it by @maxeckel in https://github.com/marmeon/marmeon/pull/1091
- Write every waiting log line at exit while the reader keeps taking them by @maxeckel in https://github.com/marmeon/marmeon/pull/1094

### Documentation

- Show how a language switcher leaves the query out by @maxeckel in https://github.com/marmeon/marmeon/pull/967
- Link the YouTube channel on the website by @maxeckel in https://github.com/marmeon/marmeon/pull/1018
- Describe db:query's secret-column check as help and show a role that cannot read secret columns by @maxeckel in https://github.com/marmeon/marmeon/pull/1038
- Say when search checks the Meilisearch version and refuses MySQL by @maxeckel in https://github.com/marmeon/marmeon/pull/1052
- List every Redis command and key the queue needs, with a whole ACL for it by @maxeckel in https://github.com/marmeon/marmeon/pull/1054
- Compare Marmeon with other tools on the website by @maxeckel in https://github.com/marmeon/marmeon/pull/1022

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v1.3.0...v1.4.0

## 1.3.0

### Features

- Let a provider register jobs with static [providerJobs] by @maxeckel in https://github.com/marmeon/marmeon/pull/892
- Add r.string().wellFormed() to refuse lone surrogates by @maxeckel in https://github.com/marmeon/marmeon/pull/893
- Let a disk open one range of a file by @maxeckel in https://github.com/marmeon/marmeon/pull/908
- Document sources of a package in an app's workspace by @maxeckel in https://github.com/marmeon/marmeon/pull/900
- Stamp a new migration behind those of every module by @maxeckel in https://github.com/marmeon/marmeon/pull/903
- Open ranges on S3 disks by @maxeckel in https://github.com/marmeon/marmeon/pull/909
- Answer Range requests for files of a disk by @maxeckel in https://github.com/marmeon/marmeon/pull/910
- Share one instance of a workspace package in an app's tests by @maxeckel in https://github.com/marmeon/marmeon/pull/899
- List the jobs of providers in modules:list and the app overview by @maxeckel in https://github.com/marmeon/marmeon/pull/929
- Serve the default locale without a prefix when APP_LOCALE_PREFIX is false by @maxeckel in https://github.com/marmeon/marmeon/pull/945

### Fixes

- Count a provider's jobs as listed in modules:check, check and tinker by @maxeckel in https://github.com/marmeon/marmeon/pull/894
- Warn when the sync connection ignores a delay by @maxeckel in https://github.com/marmeon/marmeon/pull/895
- Warn when a scheduled job's name belongs to another class by @maxeckel in https://github.com/marmeon/marmeon/pull/898
- Name a name that Postgres cut as the cause of D3 by @maxeckel in https://github.com/marmeon/marmeon/pull/896
- Name the copy under node_modules when type stripping refuses a source by @maxeckel in https://github.com/marmeon/marmeon/pull/897
- Warn about a second copy of a framework package in one version by @maxeckel in https://github.com/marmeon/marmeon/pull/902
- Free a unique job's lock when its dispatch fails before the job exists by @maxeckel in https://github.com/marmeon/marmeon/pull/914
- Refuse a NUL character in password() by @maxeckel in https://github.com/marmeon/marmeon/pull/915
- Refuse a cookie value with half of a surrogate pair when it is set by @maxeckel in https://github.com/marmeon/marmeon/pull/916
- Find tinker's db, jobs, mail, repos and sandbox by their package's class by @maxeckel in https://github.com/marmeon/marmeon/pull/918
- Exit schedule:work with its code when a run hangs at the stop by @maxeckel in https://github.com/marmeon/marmeon/pull/919
- Refuse a response status outside 200 to 599 in json() and view() by @maxeckel in https://github.com/marmeon/marmeon/pull/920
- Treat a job as encrypted wherever its payload is encrypted by @maxeckel in https://github.com/marmeon/marmeon/pull/922
- Discover again when a package of the app's workspace changes its package.json by @maxeckel in https://github.com/marmeon/marmeon/pull/927
- End a thief's sessions before logging the theft by @maxeckel in https://github.com/marmeon/marmeon/pull/935
- Ask Postgres whether a migration's index and constraint names fit by @maxeckel in https://github.com/marmeon/marmeon/pull/930
- Answer claimedBy() in a command as in a request by @maxeckel in https://github.com/marmeon/marmeon/pull/942
- Name a dispatched job apart from the job that is running in queue log lines by @maxeckel in https://github.com/marmeon/marmeon/pull/923
- Find the injection list of a class a package imports and exports again by @maxeckel in https://github.com/marmeon/marmeon/pull/926
- Look for an app's packages only up to its workspace by @maxeckel in https://github.com/marmeon/marmeon/pull/936
- Refuse a NUL character in a table's search and row keys by @maxeckel in https://github.com/marmeon/marmeon/pull/932
- Refuse an upload name with a NUL character and cut it by code points by @maxeckel in https://github.com/marmeon/marmeon/pull/933
- Refuse to drop or rename a table or column by a name Postgres would cut by @maxeckel in https://github.com/marmeon/marmeon/pull/931
- Refuse a job key that names the lock of another job, and warn at queue:work start by @maxeckel in https://github.com/marmeon/marmeon/pull/924
- Name the package of a provider that is no class at boot by @maxeckel in https://github.com/marmeon/marmeon/pull/939
- Keep a failed log write from throwing or hanging the process by @maxeckel in https://github.com/marmeon/marmeon/pull/941
- Keep a failing log sink from changing how auth's failure paths end by @maxeckel in https://github.com/marmeon/marmeon/pull/944
- Emit JobFailed even when the logger's error() rejects by @maxeckel in https://github.com/marmeon/marmeon/pull/938
- Stop the database's lockfile search at the last trusted folder above the app by @maxeckel in https://github.com/marmeon/marmeon/pull/943
- Refuse a tinker sandbox when a second copy of the database package is installed by @maxeckel in https://github.com/marmeon/marmeon/pull/937
- Refuse a table name with a dot in schema.create() and schema.rename() by @maxeckel in https://github.com/marmeon/marmeon/pull/934
- Update dependencies and raise the vite peer floor to 8.3.6 by @maxeckel in https://github.com/marmeon/marmeon/pull/947
- Update Kysely to 0.29.9 and keep its aborted-commit error inside the driver by @maxeckel in https://github.com/marmeon/marmeon/pull/948
- Refuse a statement that reaches a transaction's connection after its commit or rollback by @maxeckel in https://github.com/marmeon/marmeon/pull/949

### Documentation

- Say when pnpm installs a framework package twice by @maxeckel in https://github.com/marmeon/marmeon/pull/901
- Show how to test a generated migration by @maxeckel in https://github.com/marmeon/marmeon/pull/904
- Show generators how a data step holds its content by @maxeckel in https://github.com/marmeon/marmeon/pull/905
- Say that a Response with a body serves one request by @maxeckel in https://github.com/marmeon/marmeon/pull/917
- Say that a logger handles the failures of its own writes by @maxeckel in https://github.com/marmeon/marmeon/pull/925
- Say which newest migration stamps are refused by @maxeckel in https://github.com/marmeon/marmeon/pull/940
- Make package development a docs section of its own by @maxeckel in https://github.com/marmeon/marmeon/pull/946

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v1.2.3...v1.3.0

## 1.2.3

### Fixes

- Hold a response to its Content-Length on startServer and refuse a fetched Response by @maxeckel in https://github.com/marmeon/marmeon/security/advisories/GHSA-mxg6-hmhw-47gq

### Documentation

- Count the layers of the chain in the hero stats, not its typos by @maxeckel in https://github.com/marmeon/marmeon/pull/889

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v1.2.2...v1.2.3

## 1.2.2

### Features

- Give coding agents a database's tables and row counts through marmeon mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/772
- Publish browser reports from the dev server on a browser.log channel by @maxeckel in https://github.com/marmeon/marmeon/pull/775
- Record browser reports as devtools entries by @maxeckel in https://github.com/marmeon/marmeon/pull/777
- Give coding agents the app's commands and their options through marmeon mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/774
- Send a page's console errors, uncaught errors and rejections to the devtools by @maxeckel in https://github.com/marmeon/marmeon/pull/779
- Tell coding agents the Node version and which environment variables the app reads by @maxeckel in https://github.com/marmeon/marmeon/pull/776
- Add marmeon db:query to run one read-only query against a connection by @maxeckel in https://github.com/marmeon/marmeon/pull/780
- Give coding agents one read-only SQL query through marmeon mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/781
- Teach the debugging skill the query tool and tinker --sandbox by @maxeckel in https://github.com/marmeon/marmeon/pull/782
- Teach the debugging skill the database and commands tools, browser entries and the app's environment by @maxeckel in https://github.com/marmeon/marmeon/pull/783
- List a sitemap entry's versions in other languages by @maxeckel in https://github.com/marmeon/marmeon/pull/784
- Add a path parameter that takes the rest of the path by @maxeckel in https://github.com/marmeon/marmeon/pull/785
- Warn when two routes answer the same method and path by @maxeckel in https://github.com/marmeon/marmeon/pull/786
- Answer every path no route takes with Route.fallback() by @maxeckel in https://github.com/marmeon/marmeon/pull/787
- Ask the router whether a path is taken with claimedBy() by @maxeckel in https://github.com/marmeon/marmeon/pull/788
- Put a fallback under the visitor's locale with Route.localized().fallback() by @maxeckel in https://github.com/marmeon/marmeon/pull/789
- Give each language version of a page its own parameters by @maxeckel in https://github.com/marmeon/marmeon/pull/790
- Let a package declare its namespace, pages, entry and texts by @maxeckel in https://github.com/marmeon/marmeon/pull/792
- Bundle a package's pages and components with the app's Vite by @maxeckel in https://github.com/marmeon/marmeon/pull/794
- Type and resolve a package's pages as `ns::View` by @maxeckel in https://github.com/marmeon/marmeon/pull/793
- Build every entry in one client build without sharing first-load code by @maxeckel in https://github.com/marmeon/marmeon/pull/795
- Load a package's texts on the server and let the app reword them by @maxeckel in https://github.com/marmeon/marmeon/pull/797
- Render a package's pages in a document of their own by @maxeckel in https://github.com/marmeon/marmeon/pull/798
- Send a package's texts to the browser of the entry that shows them by @maxeckel in https://github.com/marmeon/marmeon/pull/799
- Load the page fully when a visit crosses into another entry by @maxeckel in https://github.com/marmeon/marmeon/pull/800
- Give every document of a package entry a strict policy unless a route sets one by @maxeckel in https://github.com/marmeon/marmeon/pull/802
- Let a package register a guard on users of its own by @maxeckel in https://github.com/marmeon/marmeon/pull/809
- Protect a package guard's routes and refuse another guard's middleware by @maxeckel in https://github.com/marmeon/marmeon/pull/810
- Know a route's guard before its first middleware runs by @maxeckel in https://github.com/marmeon/marmeon/pull/812
- Offer two-factor authentication to a package guard by @maxeckel in https://github.com/marmeon/marmeon/pull/811
- Offer passkeys to a package guard by @maxeckel in https://github.com/marmeon/marmeon/pull/814
- Let a policy name the guard whose users it judges by @maxeckel in https://github.com/marmeon/marmeon/pull/815
- Drop loginRoute from a package guard's factor middleware by @maxeckel in https://github.com/marmeon/marmeon/pull/816
- Let the operator commands act on a package guard by @maxeckel in https://github.com/marmeon/marmeon/pull/818
- Let a package choose at boot whose users its policies and routes judge by @maxeckel in https://github.com/marmeon/marmeon/pull/819
- Sign in as a package guard's user in tests by @maxeckel in https://github.com/marmeon/marmeon/pull/821
- Give a package guard events of its own by @maxeckel in https://github.com/marmeon/marmeon/pull/822
- Give a guard slot events that follow its binding by @maxeckel in https://github.com/marmeon/marmeon/pull/825
- Refuse a guard slot whose listeners can never hear an event by @maxeckel in https://github.com/marmeon/marmeon/pull/826
- Tell from a guard's Auth whether the request's route is its own by @maxeckel in https://github.com/marmeon/marmeon/pull/834
- Refuse uploaded images whose header states too many pixels by @maxeckel in https://github.com/marmeon/marmeon/pull/839
- Report a package's migration that changed since the app published it by @maxeckel in https://github.com/marmeon/marmeon/pull/842
- Let a controller answer a stale save with a conflict that useAction reports by @maxeckel in https://github.com/marmeon/marmeon/pull/841
- Declare partial indexes in a migration's plan by @maxeckel in https://github.com/marmeon/marmeon/pull/844
- Add @marmeon/fetch: outgoing HTTP that refuses private addresses, with a fake for tests by @maxeckel in https://github.com/marmeon/marmeon/pull/840
- Bring a conflict back to useForm and Form after a stale save by @maxeckel in https://github.com/marmeon/marmeon/pull/843
- Give every new app @marmeon/fetch by @maxeckel in https://github.com/marmeon/marmeon/pull/846
- Add 'mysql' to Driver and ConnectionOptions by @maxeckel in https://github.com/marmeon/marmeon/pull/862
- Add marmeon doctor to check that a machine can run the app by @maxeckel in https://github.com/marmeon/marmeon/pull/855
- Report each migration that has not run in marmeon doctor by @maxeckel in https://github.com/marmeon/marmeon/pull/866
- Add marmeon add to install a framework package at the app's version by @maxeckel in https://github.com/marmeon/marmeon/pull/868
- Add marmeon upgrade to move every framework package to one version by @maxeckel in https://github.com/marmeon/marmeon/pull/870
- Point the framework's install hints at marmeon add by @maxeckel in https://github.com/marmeon/marmeon/pull/871
- Add @marmeon/oauth: providers, the flow, OpenID Connect and a test fake by @maxeckel in https://github.com/marmeon/marmeon/pull/863
- Add social accounts to @marmeon/oauth: sign in, register, link and confirm by @maxeckel in https://github.com/marmeon/marmeon/pull/864
- Generate the oauth module, show it in the web app, and publish @marmeon/oauth by @maxeckel in https://github.com/marmeon/marmeon/pull/873
- Add @marmeon/chat-notifications: Slack, Discord and Teams messages through incoming webhooks, with a fake for tests by @maxeckel in https://github.com/marmeon/marmeon/pull/872

### Fixes

- Keep the package default policy off the app's error page and warn on shared caching by @maxeckel in https://github.com/marmeon/marmeon/pull/803
- Expect A9 when a package guard's factor middleware runs before its sign-in by @maxeckel in https://github.com/marmeon/marmeon/pull/813
- Refuse a guard registered after the auth provider has booted by @maxeckel in https://github.com/marmeon/marmeon/pull/823
- Let credentialWriter() write the users of a package guard by @maxeckel in https://github.com/marmeon/marmeon/pull/828
- Make "Done" on the recovery codes a link that works without JavaScript by @maxeckel in https://github.com/marmeon/marmeon/pull/833
- Keep the page a guest wanted per guard by @maxeckel in https://github.com/marmeon/marmeon/pull/836
- Refuse retiring a fixed-default column unless no unique index can collide on it by @maxeckel in https://github.com/marmeon/marmeon/pull/847
- Keep a refused form's errors and input for the page of its own submit by @maxeckel in https://github.com/marmeon/marmeon/pull/850
- Refuse a database driver a package has no SQL for by @maxeckel in https://github.com/marmeon/marmeon/pull/858
- Close the pool of a connection only the migrator or an inspection opened by @maxeckel in https://github.com/marmeon/marmeon/pull/878
- Run migrations on MySQL by @maxeckel in https://github.com/marmeon/marmeon/pull/876
- Mask code and state wherever the redactor shows a query by @maxeckel in https://github.com/marmeon/marmeon/pull/856
- Answer 404 before a lab route's own limit counts by @maxeckel in https://github.com/marmeon/marmeon/pull/879
- Throw when an optional package of createTestApp is installed but does not load by @maxeckel in https://github.com/marmeon/marmeon/pull/880
- Load the chat package through importOptional, like the other optional packages by @maxeckel in https://github.com/marmeon/marmeon/pull/882
- Load @marmeon/auth before the boot and close what runs when createTestApp fails after it by @maxeckel in https://github.com/marmeon/marmeon/pull/883
- Load @marmeon/storage without its optional peer @marmeon/database by @maxeckel in https://github.com/marmeon/marmeon/pull/884

### Documentation

- Show the OpenSSF Best Practices badge in the README by @maxeckel in https://github.com/marmeon/marmeon/pull/771
- Show a component of a package hydrating on an app page by @maxeckel in https://github.com/marmeon/marmeon/pull/801
- Show a package with its own area in the web app by @maxeckel in https://github.com/marmeon/marmeon/pull/804
- Drop the second copy of "Events of a guard slot" by @maxeckel in https://github.com/marmeon/marmeon/pull/827
- Show a package with a guard of its own in the web app by @maxeckel in https://github.com/marmeon/marmeon/pull/829
- Add two-factor sign-in and passkeys to the back office by @maxeckel in https://github.com/marmeon/marmeon/pull/830
- Move "A package with users of its own" to docs/package-users.md by @maxeckel in https://github.com/marmeon/marmeon/pull/831
- Rebuild the website in the Carved look, with a ⌘K docs search by @maxeckel in https://github.com/marmeon/marmeon/pull/845
- Open the landing's narrow menu as a full-screen sheet with groups to step into by @maxeckel in https://github.com/marmeon/marmeon/pull/852
- Say why the dimensions of an upload rule do not measure AVIF by @maxeckel in https://github.com/marmeon/marmeon/pull/849

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v1.1.0...v1.2.2

## 1.1.0

### Features

- Declare an app's own server folders once for build, tests and lint by @maxeckel in https://github.com/marmeon/marmeon/pull/768

### Fixes

- Refuse RSA passkeys shorter than 2048 bits by @maxeckel in https://github.com/marmeon/marmeon/pull/765

### Documentation

- Say that Marmeon is at 1.0 in the README and the release policy by @maxeckel in https://github.com/marmeon/marmeon/pull/761
- Say which versions get security fixes now that 1.0 is out by @maxeckel in https://github.com/marmeon/marmeon/pull/764
- Show how a module can group its files by feature by @maxeckel in https://github.com/marmeon/marmeon/pull/766

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v1.0.0...v1.1.0

## 1.0.0

### Breaking changes

- Remove the pages and lang options of the Vite plugin by @maxeckel in https://github.com/marmeon/marmeon/pull/351
- Write every span of time as seconds or as a Duration object by @maxeckel in https://github.com/marmeon/marmeon/pull/337
- Declare primary keys in the generated table types by @maxeckel in https://github.com/marmeon/marmeon/pull/338
- Say the unit of every size in an environment variable's name by @maxeckel in https://github.com/marmeon/marmeon/pull/342
- Let packages bring mail transports and return the provider's message id by @maxeckel in https://github.com/marmeon/marmeon/pull/341
- Refuse a list of files or a file in an optional object when the routes load by @maxeckel in https://github.com/marmeon/marmeon/pull/346
- Make @marmeon/live stable by @maxeckel in https://github.com/marmeon/marmeon/pull/339
- Make @marmeon/devtools stable by @maxeckel in https://github.com/marmeon/marmeon/pull/340
- Give the message types of @marmeon/i18n names of their own by @maxeckel in https://github.com/marmeon/marmeon/pull/348
- Make the adapter interface of the client core stable by @maxeckel in https://github.com/marmeon/marmeon/pull/343
- Make the data tables stable by @maxeckel in https://github.com/marmeon/marmeon/pull/353
- Name the client's errors and the React router and action types apart by @maxeckel in https://github.com/marmeon/marmeon/pull/352
- Say the unit of retryAfter by @maxeckel in https://github.com/marmeon/marmeon/pull/354
- Rename the remaining names that two packages export by @maxeckel in https://github.com/marmeon/marmeon/pull/355
- Move the machinery of notifications, queue, database, auth, core and uploads to internal by @maxeckel in https://github.com/marmeon/marmeon/pull/356
- Keep the command classes internal and their names and flags public by @maxeckel in https://github.com/marmeon/marmeon/pull/359
- Name the unit of the client's spans of time by @maxeckel in https://github.com/marmeon/marmeon/pull/378
- Scope once props by the page's language, and drop the RegExp modifier by @maxeckel in https://github.com/marmeon/marmeon/pull/385
- Give a stopped job its attempt back, and keep queue.using(trx) inside its transaction by @maxeckel in https://github.com/marmeon/marmeon/pull/390
- Write the spans of time of core, router and the checks as Duration by @maxeckel in https://github.com/marmeon/marmeon/pull/391
- Refuse a /0 proxy range and show development details only to allowed hosts by @maxeckel in https://github.com/marmeon/marmeon/pull/392
- Connect to Postgres with a timeout and keep its session in UTC by @maxeckel in https://github.com/marmeon/marmeon/pull/393
- Make the context of every encryption explicit by @maxeckel in https://github.com/marmeon/marmeon/pull/397
- Give signed URLs one shape with a visible expiry by @maxeckel in https://github.com/marmeon/marmeon/pull/398
- Refuse an empty prefix on a named Redis connection by @maxeckel in https://github.com/marmeon/marmeon/pull/399
- Refuse a middleware list that would drop a layer by @maxeckel in https://github.com/marmeon/marmeon/pull/401
- Send a string as text and only Html as HTML by @maxeckel in https://github.com/marmeon/marmeon/pull/402
- Remove the remembered-field patterns deprecated for 0.5 by @maxeckel in https://github.com/marmeon/marmeon/pull/396
- Give twitter.image the shape of openGraph.image by @maxeckel in https://github.com/marmeon/marmeon/pull/403
- Let only a binder that scopes take scopedBy by @maxeckel in https://github.com/marmeon/marmeon/pull/387
- Reserve dev and start, and keep the launcher's entry out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/394
- Give access tokens, password changes and reset links safe defaults by @maxeckel in https://github.com/marmeon/marmeon/pull/400
- Read route patterns with one tokenizer everywhere by @maxeckel in https://github.com/marmeon/marmeon/pull/407
- Settle the scheduler's spans of time, time zone and task definition by @maxeckel in https://github.com/marmeon/marmeon/pull/408
- Write the spans of time of http and the server as Duration or with their unit by @maxeckel in https://github.com/marmeon/marmeon/pull/410
- Close the schema builder, transactions and migrator of @marmeon/database by @maxeckel in https://github.com/marmeon/marmeon/pull/411
- Refuse a signed link without an expiry unless the route allows it by @maxeckel in https://github.com/marmeon/marmeon/pull/409
- Never send a password or secret field with a live validation by @maxeckel in https://github.com/marmeon/marmeon/pull/405
- Move the machinery of @marmeon/http to internal by @maxeckel in https://github.com/marmeon/marmeon/pull/412
- Move the plumbing of server, storage, testing, table and devtools to internal by @maxeckel in https://github.com/marmeon/marmeon/pull/413
- Move the machinery of core, router and validation to internal by @maxeckel in https://github.com/marmeon/marmeon/pull/414
- Write the spans of time of queue, notifications and cache as Duration or with their unit by @maxeckel in https://github.com/marmeon/marmeon/pull/416
- Exit with 2 for every argument a command refuses by @maxeckel in https://github.com/marmeon/marmeon/pull/415
- Mark the live stream with its protocol version by @maxeckel in https://github.com/marmeon/marmeon/pull/418
- Name the units of the auth and session configs and take a Duration in their middleware by @maxeckel in https://github.com/marmeon/marmeon/pull/417
- Keep the constructors of the auth and session services out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/420
- Take the interval of usePoll and createPoll in their options by @maxeckel in https://github.com/marmeon/marmeon/pull/422
- Keep the constructors of the services the container builds out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/423
- Take a span or an options object where a parameter could be mistaken by @maxeckel in https://github.com/marmeon/marmeon/pull/425
- Move the names only the framework uses out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/426
- Keep a table's definition out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/429
- Take createPinoLogger's destination and app as options, and fix the locales once booted by @maxeckel in https://github.com/marmeon/marmeon/pull/430
- Keep the constructors and plumbing of core out of the API, and make Html only through html and raw() by @maxeckel in https://github.com/marmeon/marmeon/pull/431
- Keep the router's plumbing out of the API, and take block()'s spans by name by @maxeckel in https://github.com/marmeon/marmeon/pull/432
- List hidden commands apart from the API by @maxeckel in https://github.com/marmeon/marmeon/pull/441
- Cap temporary URLs at seven days on every disk, and keep the storage fake's plumbing internal by @maxeckel in https://github.com/marmeon/marmeon/pull/436
- Keep the request state and the page props' machinery out of @marmeon/http by @maxeckel in https://github.com/marmeon/marmeon/pull/433
- Keep the connections' plumbing internal, and name the Postgres options by @maxeckel in https://github.com/marmeon/marmeon/pull/434
- Keep the queue's and scheduler's plumbing internal, and name what sizes and due times mean by @maxeckel in https://github.com/marmeon/marmeon/pull/435
- Keep the auth stores, the session layout and the policy response out of the API, and require a name in abilities() by @maxeckel in https://github.com/marmeon/marmeon/pull/440
- Keep the session's lifecycle and the CSRF switch out of the API, and name flash data by @maxeckel in https://github.com/marmeon/marmeon/pull/437
- Name WhenVisible's reload, take resolveRoute options, and check an island's protocol by @maxeckel in https://github.com/marmeon/marmeon/pull/438
- Name the asset version and the live retry, and keep the mail fake and notification store internal by @maxeckel in https://github.com/marmeon/marmeon/pull/439
- Take a rate limit's numbers by name, and return a Result from a lock that waits by @maxeckel in https://github.com/marmeon/marmeon/pull/444
- Keep the members only the framework uses out of the API, and drop the pending list by @maxeckel in https://github.com/marmeon/marmeon/pull/445
- Keep the last types and members only the framework uses out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/448
- Keep the launcher's environment, the session id and the codec's encrypts out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/455
- Keep the framework's plumbing out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/456
- End a user's API tokens and reset links with their sessions by @maxeckel in https://github.com/marmeon/marmeon/pull/458
- Move the error pages and the layer backdrop into the system module by @maxeckel in https://github.com/marmeon/marmeon/pull/469
- Stop mails from loading web fonts nobody asked for by @maxeckel in https://github.com/marmeon/marmeon/pull/488
- Let * in a CSRF exclusion match within one path segment by @maxeckel in https://github.com/marmeon/marmeon/pull/490
- Type the query of unique() and exists() by their repository by @maxeckel in https://github.com/marmeon/marmeon/pull/496
- Join equal hints of one transaction into one by @maxeckel in https://github.com/marmeon/marmeon/pull/499
- Refuse MJML components that would load a third party's image by @maxeckel in https://github.com/marmeon/marmeon/pull/521
- Type a binder's context by the state of its route by @maxeckel in https://github.com/marmeon/marmeon/pull/550
- Type a boolean field of a form as boolean by @maxeckel in https://github.com/marmeon/marmeon/pull/559
- Attach a table's endpoints to its page with endpoints() by @maxeckel in https://github.com/marmeon/marmeon/pull/581
- Check a .when() against the fields of the .when()s before it by @maxeckel in https://github.com/marmeon/marmeon/pull/591
- Type a form's number fields as numbers and its defaulted fields as present by @maxeckel in https://github.com/marmeon/marmeon/pull/601
- Type a standalone describeAccess() check's context as HttpContext by @maxeckel in https://github.com/marmeon/marmeon/pull/614
- Link a page's chunks and stylesheets under Vite's base by @maxeckel in https://github.com/marmeon/marmeon/pull/620
- Resolve a token in a route's checks and hooks, and tell a hook whether the session may change by @maxeckel in https://github.com/marmeon/marmeon/pull/631
- Type a table's filters by name and its actions' answers by their handlers by @maxeckel in https://github.com/marmeon/marmeon/pull/633
- Embed an island the server chooses with &lt;Island href> by @maxeckel in https://github.com/marmeon/marmeon/pull/651
- Refuse a Redis queue name whose keys would collide with another queue's by @maxeckel in https://github.com/marmeon/marmeon/pull/653
- Give a JSON column the type of its value with JsonTypes by @maxeckel in https://github.com/marmeon/marmeon/pull/655
- Leave the session's islands of a page without a session to the browser by @maxeckel in https://github.com/marmeon/marmeon/pull/686
- Log only the recipients and subject of a mail outside development and tests by @maxeckel in https://github.com/marmeon/marmeon/pull/700
- Refuse an island request to a route that is no island before any middleware runs by @maxeckel in https://github.com/marmeon/marmeon/pull/754

### Features

- Make @marmeon/otel stable by @maxeckel in https://github.com/marmeon/marmeon/pull/345
- Make marmeon tinker stable by @maxeckel in https://github.com/marmeon/marmeon/pull/349
- Run a command by its name in an app's tests by @maxeckel in https://github.com/marmeon/marmeon/pull/357
- Serve a group of routes under the locale in the URL by @maxeckel in https://github.com/marmeon/marmeon/pull/361
- Catch a page's error in its nearest layout, with a retry by @maxeckel in https://github.com/marmeon/marmeon/pull/362
- Preload the fonts an app names by @maxeckel in https://github.com/marmeon/marmeon/pull/365
- Render a page's placeholder in a test by @maxeckel in https://github.com/marmeon/marmeon/pull/372
- Warn in development about a slow visit without a placeholder by @maxeckel in https://github.com/marmeon/marmeon/pull/373
- Show errors/&lt;status> before errors/Error by @maxeckel in https://github.com/marmeon/marmeon/pull/368
- Give a named font a fallback with matching metrics by @maxeckel in https://github.com/marmeon/marmeon/pull/369
- Prefetch a link's page when it scrolls into view by @maxeckel in https://github.com/marmeon/marmeon/pull/364
- Give Head fields for search engines and link previews by @maxeckel in https://github.com/marmeon/marmeon/pull/363
- Serve a sitemap and robots.txt from the routes by @maxeckel in https://github.com/marmeon/marmeon/pull/370
- Put structured data into the document head by @maxeckel in https://github.com/marmeon/marmeon/pull/367
- Load a link's code ahead without asking the server by @maxeckel in https://github.com/marmeon/marmeon/pull/374
- Take the request's locale from the URL first by @maxeckel in https://github.com/marmeon/marmeon/pull/366
- Keep the page's locale in links and route() by @maxeckel in https://github.com/marmeon/marmeon/pull/371
- List every locale of a localized route in the sitemap by @maxeckel in https://github.com/marmeon/marmeon/pull/375
- Name every language of a localized page in its head by @maxeckel in https://github.com/marmeon/marmeon/pull/376
- Add Image with responsive sources by @maxeckel in https://github.com/marmeon/marmeon/pull/377
- Build responsive images from the app's files by @maxeckel in https://github.com/marmeon/marmeon/pull/379
- Verify the signature of an incoming webhook by @maxeckel in https://github.com/marmeon/marmeon/pull/384
- Take the table's query-builder needs from @marmeon/database by @maxeckel in https://github.com/marmeon/marmeon/pull/470
- Let an app add patterns the redactor masks, and give every redactor the app's additions by @maxeckel in https://github.com/marmeon/marmeon/pull/471
- Let an app reword and translate the framework's texts by @maxeckel in https://github.com/marmeon/marmeon/pull/473
- Leave the fields an app marks as secret out of flashed input by @maxeckel in https://github.com/marmeon/marmeon/pull/474
- Publish the framework's texts into an app with publish --only=lang by @maxeckel in https://github.com/marmeon/marmeon/pull/475
- Run a route's afterAuthorize hooks once every check has passed by @maxeckel in https://github.com/marmeon/marmeon/pull/483
- Let an app authorize a live channel at every connection by @maxeckel in https://github.com/marmeon/marmeon/pull/484
- Test locks on a real pool with database: 'isolated' by @maxeckel in https://github.com/marmeon/marmeon/pull/485
- Make and find link tokens with linkToken() and hashLinkToken() by @maxeckel in https://github.com/marmeon/marmeon/pull/487
- Check that every @marmeon package has the app's version by @maxeckel in https://github.com/marmeon/marmeon/pull/492
- Compare a hashed secret column in where() with secretEquals() by @maxeckel in https://github.com/marmeon/marmeon/pull/489
- Leave a validly signed route out of CSRF with signed({ withoutCsrf: true }) by @maxeckel in https://github.com/marmeon/marmeon/pull/491
- Send the headers of a page whose URL is a credential with credentialPage() by @maxeckel in https://github.com/marmeon/marmeon/pull/500
- Accept a text file of any type with upload({ text: true }) by @maxeckel in https://github.com/marmeon/marmeon/pull/501
- Build a request's schema from its context, also asynchronously by @maxeckel in https://github.com/marmeon/marmeon/pull/502
- Set a request's locale from a record with RequestLocale by @maxeckel in https://github.com/marmeon/marmeon/pull/503
- Let a table's query take its module's Database by @maxeckel in https://github.com/marmeon/marmeon/pull/507
- Report an object's rule at a field of its choice by @maxeckel in https://github.com/marmeon/marmeon/pull/515
- Give a test request a client address with withIp() by @maxeckel in https://github.com/marmeon/marmeon/pull/517
- Give the mail fake a message id and let it fail with failNext() by @maxeckel in https://github.com/marmeon/marmeon/pull/518
- Call a job's failed() when it fails for good by @maxeckel in https://github.com/marmeon/marmeon/pull/519
- Name the columns of a duplicate in tryInsert() and tryUpdate() by @maxeckel in https://github.com/marmeon/marmeon/pull/523
- Say that a table with two unique foreign keys is no pivot with table.notPivot() by @maxeckel in https://github.com/marmeon/marmeon/pull/532
- Validate a value outside a request with validate() by @maxeckel in https://github.com/marmeon/marmeon/pull/533
- Escape a leading quote in an export so a reader can undo it by @maxeckel in https://github.com/marmeon/marmeon/pull/535
- Read an uploaded image's width and height with dimensions() by @maxeckel in https://github.com/marmeon/marmeon/pull/514
- Read a CSV file with readCsv() by @maxeckel in https://github.com/marmeon/marmeon/pull/536
- Let ContextOf take the parameters a registrar binds by @maxeckel in https://github.com/marmeon/marmeon/pull/537
- Give row and bulk actions an input schema by @maxeckel in https://github.com/marmeon/marmeon/pull/538
- Validate a local date and time in a zone with r.localDateTime() by @maxeckel in https://github.com/marmeon/marmeon/pull/539
- Read a test response's bytes with bytes() by @maxeckel in https://github.com/marmeon/marmeon/pull/540
- Ask modules before an account is deleted with AccountDeleting by @maxeckel in https://github.com/marmeon/marmeon/pull/541
- Constrain a column to a list with oneOf() and add check constraints by @maxeckel in https://github.com/marmeon/marmeon/pull/542
- Add make:mail by @maxeckel in https://github.com/marmeon/marmeon/pull/543
- Read an upload's bytes without storing it by @maxeckel in https://github.com/marmeon/marmeon/pull/544
- Filter a table by a relation and by options per request by @maxeckel in https://github.com/marmeon/marmeon/pull/545
- Send the starter kit's sign-ins to one route by @maxeckel in https://github.com/marmeon/marmeon/pull/546
- Insert many rows in chunks with insertMany() by @maxeckel in https://github.com/marmeon/marmeon/pull/547
- Keep an upload for a later request with keep() and staged() by @maxeckel in https://github.com/marmeon/marmeon/pull/548
- Type a form component shared by two controllers with FormPart by @maxeckel in https://github.com/marmeon/marmeon/pull/549
- Register a table's endpoints under more than one page by @maxeckel in https://github.com/marmeon/marmeon/pull/555
- Record an export with exportCsv().onExport() by @maxeckel in https://github.com/marmeon/marmeon/pull/560
- Give a factory definition the app's time with now() by @maxeckel in https://github.com/marmeon/marmeon/pull/564
- Choose an export's delimiter and translate column labels per request by @maxeckel in https://github.com/marmeon/marmeon/pull/565
- Give a table's export, bulk and action endpoints middleware of their own by @maxeckel in https://github.com/marmeon/marmeon/pull/566
- Add make:repository, make:factory and make:table for an existing module by @maxeckel in https://github.com/marmeon/marmeon/pull/567
- Hang routes on a page route with attach() by @maxeckel in https://github.com/marmeon/marmeon/pull/580
- Export contentDisposition() to name a download your code makes by @maxeckel in https://github.com/marmeon/marmeon/pull/596
- Send the headers of a credential only when the query carries it with credentialPage({ query }) by @maxeckel in https://github.com/marmeon/marmeon/pull/593
- Write a CSV file of your own with writeCsv() by @maxeckel in https://github.com/marmeon/marmeon/pull/610
- Refuse a large body on one route with maxBodyBytes() by @maxeckel in https://github.com/marmeon/marmeon/pull/618
- Carry cookies from one test request to the next with keepingCookies() by @maxeckel in https://github.com/marmeon/marmeon/pull/624
- Generate a module without routes, a policy with one ability and a command with its own name by @maxeckel in https://github.com/marmeon/marmeon/pull/636
- Show an instant in the app's time zone with APP_TIMEZONE by @maxeckel in https://github.com/marmeon/marmeon/pull/639
- Name an export per request and list a table's exports without its rows by @maxeckel in https://github.com/marmeon/marmeon/pull/642
- Report a custom check's message at a path below its field by @maxeckel in https://github.com/marmeon/marmeon/pull/643
- Write a mail into the frame another module exports with make:mail --layout by @maxeckel in https://github.com/marmeon/marmeon/pull/644
- Insert only the missing rows with insertMissing() and return what insertMany() wrote by @maxeckel in https://github.com/marmeon/marmeon/pull/646
- Queue many jobs in a few statements with the driver's pushMany() by @maxeckel in https://github.com/marmeon/marmeon/pull/647
- Derive a factory's column from the row it makes by @maxeckel in https://github.com/marmeon/marmeon/pull/648
- Give each row of readCsv() the line it starts in by @maxeckel in https://github.com/marmeon/marmeon/pull/649
- Clean a string before its checks with normalize() by @maxeckel in https://github.com/marmeon/marmeon/pull/650
- Give a table's base query the request's resolver by @maxeckel in https://github.com/marmeon/marmeon/pull/652
- Let a seeder report what it made through output by @maxeckel in https://github.com/marmeon/marmeon/pull/654
- Choose an export's columns and keep a column for the file only by @maxeckel in https://github.com/marmeon/marmeon/pull/656
- Tie an existing column to another table in alter() with foreign() by @maxeckel in https://github.com/marmeon/marmeon/pull/657
- Change the list of an existing oneOf() column in alter() by @maxeckel in https://github.com/marmeon/marmeon/pull/658
- Ship skills for coding agents in the marmeon package by @maxeckel in https://github.com/marmeon/marmeon/pull/660
- Serve the app's routes and last error to coding agents with marmeon mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/661
- List the devtools' entries with devtools:list by @maxeckel in https://github.com/marmeon/marmeon/pull/662
- Search and read the installed documentation from marmeon mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/663
- Install the framework's skills and its MCP server into an app with agents:install by @maxeckel in https://github.com/marmeon/marmeon/pull/664
- Run the app's checks from marmeon mcp with the check tool by @maxeckel in https://github.com/marmeon/marmeon/pull/665
- Give coding agents the schema the migrations describe through marmeon mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/666
- Name agents:install in the agents block and check the installed skills by @maxeckel in https://github.com/marmeon/marmeon/pull/667
- Give coding agents the devtools' entries through marmeon mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/668
- Say which connection each migration runs on in migrate:status by @maxeckel in https://github.com/marmeon/marmeon/pull/687
- Give coding agents the migrations that ran and are pending through marmeon mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/690
- List the app's modules, events and packages with modules:list by @maxeckel in https://github.com/marmeon/marmeon/pull/688
- Ship a skill for writing tests in a Marmeon app by @maxeckel in https://github.com/marmeon/marmeon/pull/689
- Ship a skill for a page with an island and a form by @maxeckel in https://github.com/marmeon/marmeon/pull/691
- Give coding agents an overview of the app through marmeon mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/692
- Ship a skill for debugging a Marmeon app by @maxeckel in https://github.com/marmeon/marmeon/pull/694
- Offer the coding-agent skills and the MCP server when create-marmeon creates an app by @maxeckel in https://github.com/marmeon/marmeon/pull/696
- Tell coding agents which skills and MCP tools the app has in AGENTS.md by @maxeckel in https://github.com/marmeon/marmeon/pull/698
- Write mails as React views with @marmeon/react/mail by @maxeckel in https://github.com/marmeon/marmeon/pull/742
- Let make:mail write a React view and its frame when the app has @marmeon/react by @maxeckel in https://github.com/marmeon/marmeon/pull/743
- Send the starter kit's auth mails from React views by @maxeckel in https://github.com/marmeon/marmeon/pull/744
- Accept a @graph block in &lt;Head jsonLd> by @maxeckel in https://github.com/marmeon/marmeon/pull/755
- Add LIVE_DRIVER=database for live updates without Redis by @maxeckel in https://github.com/marmeon/marmeon/pull/756
- Give every new app storage, live updates and notifications by @maxeckel in https://github.com/marmeon/marmeon/pull/752

### Fixes

- List @marmeon/encryption among the packages a new app has by @maxeckel in https://github.com/marmeon/marmeon/pull/347
- Give each test process its own SQLite database file by @maxeckel in https://github.com/marmeon/marmeon/pull/381
- Keep the locale when closeLayer() redirects to a localized route by @maxeckel in https://github.com/marmeon/marmeon/pull/382
- Keep the scripts and styles of Head when the page hydrates by @maxeckel in https://github.com/marmeon/marmeon/pull/388
- Begin SQLite transactions at once, and count distinct pages right by @maxeckel in https://github.com/marmeon/marmeon/pull/389
- Keep the values of encrypted jobs out of failed_jobs and the log by @maxeckel in https://github.com/marmeon/marmeon/pull/406
- Pin an uploaded S3 object by its ETag and stream it into place by @maxeckel in https://github.com/marmeon/marmeon/pull/419
- Write the devtools' files for their owner only by @maxeckel in https://github.com/marmeon/marmeon/pull/442
- Keep a reset link when the password cannot be hashed, and refuse to write outside the project by @maxeckel in https://github.com/marmeon/marmeon/pull/443
- Name a test database by its process, so two test files never share one by @maxeckel in https://github.com/marmeon/marmeon/pull/449
- Let the newer visit win when an older one's view is still loading by @maxeckel in https://github.com/marmeon/marmeon/pull/450
- Roll back a Postgres transaction whose failed statement was caught inside it by @maxeckel in https://github.com/marmeon/marmeon/pull/451
- Keep answers of a session out of shared caches by @maxeckel in https://github.com/marmeon/marmeon/pull/453
- Keep the page and its input when a form gets an answer that is no page by @maxeckel in https://github.com/marmeon/marmeon/pull/454
- Hold a job this worker cannot decrypt, and say when an old key may go by @maxeckel in https://github.com/marmeon/marmeon/pull/457
- Keep a log call's context from overwriting the framework's fields by @maxeckel in https://github.com/marmeon/marmeon/pull/460
- Let uploads past the nginx template's body limit by @maxeckel in https://github.com/marmeon/marmeon/pull/461
- Cap the input and errors a failed form flashes into the session by @maxeckel in https://github.com/marmeon/marmeon/pull/464
- Keep negative decimals numbers in a CSV export, and freeze the export in a fixture by @maxeckel in https://github.com/marmeon/marmeon/pull/462
- Answer a new build's 409 with a local location that no cache keeps by @maxeckel in https://github.com/marmeon/marmeon/pull/463
- Stop listing API tokens with the new recovery codes by @maxeckel in https://github.com/marmeon/marmeon/pull/468
- Tell a renamed environment variable apart from a missing one in the start's advice by @maxeckel in https://github.com/marmeon/marmeon/pull/482
- Name the app's version in the install commands of framework messages by @maxeckel in https://github.com/marmeon/marmeon/pull/494
- Stop taking text behind a byte order mark for MP3 by @maxeckel in https://github.com/marmeon/marmeon/pull/495
- Resolve useQueryState's route with the page's parameters and locale by @maxeckel in https://github.com/marmeon/marmeon/pull/486
- Keep keys of type never and stop at JSON values when a page prop is serialized by @maxeckel in https://github.com/marmeon/marmeon/pull/497
- Accept can() as a table's authorize by @maxeckel in https://github.com/marmeon/marmeon/pull/498
- Refuse a migration whose foreign key would shadow its relation, before it runs by @maxeckel in https://github.com/marmeon/marmeon/pull/504
- Name the class and parameter of a dependency that is undefined by @maxeckel in https://github.com/marmeon/marmeon/pull/505
- Read the app's Clock when the kit confirms an address by @maxeckel in https://github.com/marmeon/marmeon/pull/506
- Run after-commit work once the transaction has given up its turn by @maxeckel in https://github.com/marmeon/marmeon/pull/508
- Let the file session store collect only its own files by @maxeckel in https://github.com/marmeon/marmeon/pull/509
- Name a check of your own in the H3 message for an open binding by @maxeckel in https://github.com/marmeon/marmeon/pull/510
- Point a development CSRF refusal at the Origin header by @maxeckel in https://github.com/marmeon/marmeon/pull/511
- Name the app file where loading the application failed by @maxeckel in https://github.com/marmeon/marmeon/pull/512
- Create a test run's worker databases when the configured one is missing by @maxeckel in https://github.com/marmeon/marmeon/pull/516
- Keep images in proportion in the starter kit's stylesheet by @maxeckel in https://github.com/marmeon/marmeon/pull/520
- Write no listener when make:listener cannot find its event by @maxeckel in https://github.com/marmeon/marmeon/pull/526
- Refuse DB_DRIVER=pgsql with the SQLite database :memory: by @maxeckel in https://github.com/marmeon/marmeon/pull/531
- Accept Create and New controllers with a view in make:controller by @maxeckel in https://github.com/marmeon/marmeon/pull/534
- Generate the table types when make:module adds a module by @maxeckel in https://github.com/marmeon/marmeon/pull/513
- Let an app declare more than one flash key for useFlash() by @maxeckel in https://github.com/marmeon/marmeon/pull/552
- Resolve a factory's later dependencies without its build chain by @maxeckel in https://github.com/marmeon/marmeon/pull/553
- Refuse a column of another table in a relation's query by @maxeckel in https://github.com/marmeon/marmeon/pull/554
- Name the starter kit's token POST StoreAccessTokenController by @maxeckel in https://github.com/marmeon/marmeon/pull/556
- Stamp created_at and updated_at with the app's clock by @maxeckel in https://github.com/marmeon/marmeon/pull/557
- Escape a formula behind spaces, invisible characters and full-width signs in an export by @maxeckel in https://github.com/marmeon/marmeon/pull/562
- Name the line of a syntax error only V8 reports when the app fails to load by @maxeckel in https://github.com/marmeon/marmeon/pull/563
- Keep a oneOf() literal in a factory's attributes without as const by @maxeckel in https://github.com/marmeon/marmeon/pull/570
- Ask about each account after the earlier ones of a deletion are gone by @maxeckel in https://github.com/marmeon/marmeon/pull/571
- Take only a named time zone in r.timeZone() and spell it as IANA does by @maxeckel in https://github.com/marmeon/marmeon/pull/572
- Remove the files of an earlier kit that make:auth --force no longer writes by @maxeckel in https://github.com/marmeon/marmeon/pull/574
- Empty a table whose trigger refuses TRUNCATE in database: 'isolated' by @maxeckel in https://github.com/marmeon/marmeon/pull/575
- Export ProjectedCheck from @marmeon/database by @maxeckel in https://github.com/marmeon/marmeon/pull/577
- Drop the views, functions, types and sequences of the app's schemas in migrate:fresh by @maxeckel in https://github.com/marmeon/marmeon/pull/579
- Refuse two tables on one page that would share their keys in the URL by @maxeckel in https://github.com/marmeon/marmeon/pull/582
- Link the entry's stylesheets in the head of a development page by @maxeckel in https://github.com/marmeon/marmeon/pull/587
- Let a table's query entries spread into r.query() when it has filters or a cursor by @maxeckel in https://github.com/marmeon/marmeon/pull/589
- Read a table's sort in its query schema when no sortable column is everyone's by @maxeckel in https://github.com/marmeon/marmeon/pull/590
- Leave a development page's Content-Security-Policy to the app's middleware in devOnly() by @maxeckel in https://github.com/marmeon/marmeon/pull/592
- Find a list item, link, button or table content the browser would move in assertHydrates() by @maxeckel in https://github.com/marmeon/marmeon/pull/594
- Put the framework's styles in the cascade layer marmeon and give the confirm dialog its own frame by @maxeckel in https://github.com/marmeon/marmeon/pull/595
- Show a calendar day as that day in every time zone by @maxeckel in https://github.com/marmeon/marmeon/pull/598
- Send the value of set() with a submit() in the same handler by @maxeckel in https://github.com/marmeon/marmeon/pull/599
- Settle every lazy prop before a page fails and release a pinned test connection once by @maxeckel in https://github.com/marmeon/marmeon/pull/602
- Name the cause when a module entry reaches a component or exposes changed by @maxeckel in https://github.com/marmeon/marmeon/pull/603
- Keep the schedule:work loop from ticking the minute it started in by @maxeckel in https://github.com/marmeon/marmeon/pull/605
- Refuse a JSON array where r.object() expects an object by @maxeckel in https://github.com/marmeon/marmeon/pull/606
- Say what to do next when a view is not registered yet or a public parent binds a write by @maxeckel in https://github.com/marmeon/marmeon/pull/604
- Put the starter kit's styles in the cascade layer kit by @maxeckel in https://github.com/marmeon/marmeon/pull/597
- Type a form's error paths eight levels deep by @maxeckel in https://github.com/marmeon/marmeon/pull/600
- Link a page's stylesheets in the head of its first production document by @maxeckel in https://github.com/marmeon/marmeon/pull/609
- Limit each provider's shutdown() to APP_SHUTDOWN_TIMEOUT_SECONDS by @maxeckel in https://github.com/marmeon/marmeon/pull/611
- Save what a submit sent as the form's baseline, not what is rendered when it succeeds by @maxeckel in https://github.com/marmeon/marmeon/pull/612
- Restore a remembered form's nested fields that were not kept from its initial values by @maxeckel in https://github.com/marmeon/marmeon/pull/613
- Refuse to seed the starter kit's test account outside development and tests by @maxeckel in https://github.com/marmeon/marmeon/pull/616
- Keep the type of a field an object spreads in only sometimes by @maxeckel in https://github.com/marmeon/marmeon/pull/619
- Name the derived table where a table or query refuses a computed value, and date an export by the app's clock by @maxeckel in https://github.com/marmeon/marmeon/pull/622
- Leave row-lock clauses out of SQLite queries by @maxeckel in https://github.com/marmeon/marmeon/pull/628
- Allow a table only when its authorize returns exactly true by @maxeckel in https://github.com/marmeon/marmeon/pull/630
- Let the queue fake drop a job dispatched through using(trx) when that transaction rolls back by @maxeckel in https://github.com/marmeon/marmeon/pull/637
- Mark the Settings link on every settings page of the kit and the web-app by @maxeckel in https://github.com/marmeon/marmeon/pull/640
- Build a request's error map and old input from own keys only by @maxeckel in https://github.com/marmeon/marmeon/pull/645
- Refuse to write into a .marmeon that leads out of the app by @maxeckel in https://github.com/marmeon/marmeon/pull/670
- Refuse to read through a .marmeon that leads out of the app by @maxeckel in https://github.com/marmeon/marmeon/pull/678
- Keep a layer's deep link from shared caches when its base belongs to a session by @maxeckel in https://github.com/marmeon/marmeon/pull/672
- Insert the page object at the template's own head end by @maxeckel in https://github.com/marmeon/marmeon/pull/673
- Trim cookie names in linear time by @maxeckel in https://github.com/marmeon/marmeon/pull/674
- Stop parsing a form field name at its depth limit by @maxeckel in https://github.com/marmeon/marmeon/pull/675
- Read code frames for the overlay only from the app and its dependencies by @maxeckel in https://github.com/marmeon/marmeon/pull/676
- Compare a reset token before deleting its expired row by @maxeckel in https://github.com/marmeon/marmeon/pull/677
- Refuse an interceptor's request that also asks for a live validation by @maxeckel in https://github.com/marmeon/marmeon/pull/679
- Read streamed data blocks and the app origin through getters markup cannot shadow by @maxeckel in https://github.com/marmeon/marmeon/pull/680
- Escape the entry id on the devtools' not-found page by @maxeckel in https://github.com/marmeon/marmeon/pull/681
- Watch an image only once it is a file the dev server may load by @maxeckel in https://github.com/marmeon/marmeon/pull/684
- Greet by name only in mail to an address the account has confirmed by @maxeckel in https://github.com/marmeon/marmeon/pull/685
- Revoke API tokens when a password reset proves an address the account has not confirmed by @maxeckel in https://github.com/marmeon/marmeon/pull/671
- Escape control characters in what queue:failed and queue:retry print by @maxeckel in https://github.com/marmeon/marmeon/pull/683
- Look up a file extension's MIME type among the table's own entries by @maxeckel in https://github.com/marmeon/marmeon/pull/682
- Resolve a link the way the system does before writing through it by @maxeckel in https://github.com/marmeon/marmeon/pull/701
- Derive a mail's text and find the URLs it loads in linear time by @maxeckel in https://github.com/marmeon/marmeon/pull/699
- Mask names added to the redactor in JSON and in quoted values by @maxeckel in https://github.com/marmeon/marmeon/pull/702
- Decode a Postgres json column loaded through a relation only once by @maxeckel in https://github.com/marmeon/marmeon/pull/703
- Write control characters out in everything the CLI prints by @maxeckel in https://github.com/marmeon/marmeon/pull/704
- Write control characters out in the names database commands print by @maxeckel in https://github.com/marmeon/marmeon/pull/705
- Keep the project's .npmrc out of the image make:docker writes by @maxeckel in https://github.com/marmeon/marmeon/pull/706
- Resolve real paths with the system's realpath in every containment check by @maxeckel in https://github.com/marmeon/marmeon/pull/707
- Trim an export's file name in linear time by @maxeckel in https://github.com/marmeon/marmeon/pull/708
- End a signed-out session's live stream that was still opening by @maxeckel in https://github.com/marmeon/marmeon/pull/709
- Mask and escape task errors and names in the output of the schedule commands by @maxeckel in https://github.com/marmeon/marmeon/pull/711
- Log auth errors as errors so the redactor masks their whole message by @maxeckel in https://github.com/marmeon/marmeon/pull/712
- Escape every key and value in pretty logs and keep child bindings off pino's fields by @maxeckel in https://github.com/marmeon/marmeon/pull/710
- Mask the errors the CLI prints for a failed command or boot by @maxeckel in https://github.com/marmeon/marmeon/pull/713
- Keep a log call from throwing on the data it logs by @maxeckel in https://github.com/marmeon/marmeon/pull/715
- Mask a string cause and string aggregate errors like an error's message by @maxeckel in https://github.com/marmeon/marmeon/pull/714
- Run the regular expressions that read request text in linear time by @maxeckel in https://github.com/marmeon/marmeon/pull/718
- Deny an app's private files on the dev server also when its path has a backslash or a glob character by @maxeckel in https://github.com/marmeon/marmeon/pull/723
- Write bootstrap/routes.ts and bootstrap/database.d.ts only through the project's link guard by @maxeckel in https://github.com/marmeon/marmeon/pull/725
- Turn a mail's HTML into text in linear time by @maxeckel in https://github.com/marmeon/marmeon/pull/726
- Pass an island's 304 on, so a revalidated island keeps its content by @maxeckel in https://github.com/marmeon/marmeon/pull/737
- Treat tests next to a page as no page by @maxeckel in https://github.com/marmeon/marmeon/pull/738
- Write the landing's NoteSharedMail as a React view, as make:mail now does by @maxeckel in https://github.com/marmeon/marmeon/pull/749
- Keep the site and docs headers on one line on a phone by @maxeckel in https://github.com/marmeon/marmeon/pull/748

### Documentation

- Say which other surfaces are public API by @maxeckel in https://github.com/marmeon/marmeon/pull/395
- Show a webhook endpoint as a recipe by @maxeckel in https://github.com/marmeon/marmeon/pull/404
- Say which more surfaces are API, and fix the docs the audits found by @maxeckel in https://github.com/marmeon/marmeon/pull/446
- Say what every export is for by @maxeckel in https://github.com/marmeon/marmeon/pull/447
- Say which more promises 1.0 makes, and which interfaces an app is only given by @maxeckel in https://github.com/marmeon/marmeon/pull/465
- Fix the docs the third audit found wrong or missing by @maxeckel in https://github.com/marmeon/marmeon/pull/466
- Say which variables the tracing SDK leaves unread by @maxeckel in https://github.com/marmeon/marmeon/pull/478
- Describe the starter kit's auth module as make:auth writes it by @maxeckel in https://github.com/marmeon/marmeon/pull/481
- Install framework packages in the app's version by @maxeckel in https://github.com/marmeon/marmeon/pull/493
- Show how an open page sends a guest to sign in and back by @maxeckel in https://github.com/marmeon/marmeon/pull/522
- Show replacing a stored file and a file private until its record is published by @maxeckel in https://github.com/marmeon/marmeon/pull/524
- Name the message a failing action passes to the page by @maxeckel in https://github.com/marmeon/marmeon/pull/525
- Show an audit trail that commits with its change, and one event per batch by @maxeckel in https://github.com/marmeon/marmeon/pull/527
- Say how mail templates join lists and how to preview a stored template by @maxeckel in https://github.com/marmeon/marmeon/pull/528
- Say that the browser logs the 409 of a sign-in that changed by @maxeckel in https://github.com/marmeon/marmeon/pull/529
- Show testing in a browser and the hydration mark to wait for by @maxeckel in https://github.com/marmeon/marmeon/pull/530
- Point the docs at notPivot(), the test database and nested field errors by @maxeckel in https://github.com/marmeon/marmeon/pull/551
- Say that a view's session data does not carry to its next request by @maxeckel in https://github.com/marmeon/marmeon/pull/561
- Show tenants with roles and a token in the path in authorization.md by @maxeckel in https://github.com/marmeon/marmeon/pull/569
- Say what hashLinkToken() hashes and how to move from a hash of your own by @maxeckel in https://github.com/marmeon/marmeon/pull/573
- Center the docs page and keep code clear of the copy button by @maxeckel in https://github.com/marmeon/marmeon/pull/584
- Say that a table's URL for a kind it does not have is a 404 by @maxeckel in https://github.com/marmeon/marmeon/pull/588
- Show invitations that keep the token out of the session, with and without an account by @maxeckel in https://github.com/marmeon/marmeon/pull/617
- Show how a lock test proves the lock and test lock order, refused statements and statement counts by @maxeckel in https://github.com/marmeon/marmeon/pull/621
- Show absolute public URLs, an upload that answers with its record, a pixel limit and throttled uploads by @maxeckel in https://github.com/marmeon/marmeon/pull/623
- Say what a hook after the checks may do, the locale of a missing route and how to test a development route by @maxeckel in https://github.com/marmeon/marmeon/pull/625
- Show optimistic locking, comment-only migration changes, mail previews and one mail frame by @maxeckel in https://github.com/marmeon/marmeon/pull/626
- Say what assertSee() searches and keep browser test output out of the dev server's folder by @maxeckel in https://github.com/marmeon/marmeon/pull/627
- Say what a table's query, key, pagination, tie-break, export, abilities and bulk actions do by @maxeckel in https://github.com/marmeon/marmeon/pull/629
- Say how a string is cleaned and checked, how a JSON column is written, where factories come from and how a oneOf list grows by @maxeckel in https://github.com/marmeon/marmeon/pull/632
- Show a keyed hash for a short code, markup built from an allowlist and rows the database makes up by @maxeckel in https://github.com/marmeon/marmeon/pull/634
- Say what a queued mail reports, what bulk() costs, what a recorded dispatch carries and that every process needs NODE_ENV by @maxeckel in https://github.com/marmeon/marmeon/pull/635
- Show where an app's shared pieces and the kit's switches live by @maxeckel in https://github.com/marmeon/marmeon/pull/638
- Say what the first day after a release installs by @maxeckel in https://github.com/marmeon/marmeon/pull/641
- Give the website a white look with a petrol accent and rebuild the landing's hero by @maxeckel in https://github.com/marmeon/marmeon/pull/728
- Rebuild the devtools picture as a clickable copy with sample data by @maxeckel in https://github.com/marmeon/marmeon/pull/732
- Let readers click through the typo chain and see each compile error by @maxeckel in https://github.com/marmeon/marmeon/pull/734
- Show a live island on the landing page by @maxeckel in https://github.com/marmeon/marmeon/pull/735
- Show each part of the framework with its code on the landing page by @maxeckel in https://github.com/marmeon/marmeon/pull/736
- Say what Marmeon is in the home page's title by @maxeckel in https://github.com/marmeon/marmeon/pull/745
- Say "Typed end to end. Batteries included." in the landing's headline by @maxeckel in https://github.com/marmeon/marmeon/pull/750
- Add an Agents section to the landing page by @maxeckel in https://github.com/marmeon/marmeon/pull/751
- Describe the website's pages to search engines with JSON-LD by @maxeckel in https://github.com/marmeon/marmeon/pull/753
- Tell agents to answer a lookup by address the same for known and unknown accounts by @maxeckel in https://github.com/marmeon/marmeon/pull/759

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v0.4.0...v1.0.0

## 1.0.0-rc.8

### Breaking changes

- Refuse an island request to a route that is no island before any middleware runs by @maxeckel in https://github.com/marmeon/marmeon/pull/754

### Features

- Write mails as React views with @marmeon/react/mail by @maxeckel in https://github.com/marmeon/marmeon/pull/742
- Let make:mail write a React view and its frame when the app has @marmeon/react by @maxeckel in https://github.com/marmeon/marmeon/pull/743
- Send the starter kit's auth mails from React views by @maxeckel in https://github.com/marmeon/marmeon/pull/744
- Accept a @graph block in &lt;Head jsonLd> by @maxeckel in https://github.com/marmeon/marmeon/pull/755
- Add LIVE_DRIVER=database for live updates without Redis by @maxeckel in https://github.com/marmeon/marmeon/pull/756
- Give every new app storage, live updates and notifications by @maxeckel in https://github.com/marmeon/marmeon/pull/752

### Fixes

- Pass an island's 304 on, so a revalidated island keeps its content by @maxeckel in https://github.com/marmeon/marmeon/pull/737
- Treat tests next to a page as no page by @maxeckel in https://github.com/marmeon/marmeon/pull/738
- Write the landing's NoteSharedMail as a React view, as make:mail now does by @maxeckel in https://github.com/marmeon/marmeon/pull/749
- Keep the site and docs headers on one line on a phone by @maxeckel in https://github.com/marmeon/marmeon/pull/748

### Documentation

- Give the website a white look with a petrol accent and rebuild the landing's hero by @maxeckel in https://github.com/marmeon/marmeon/pull/728
- Rebuild the devtools picture as a clickable copy with sample data by @maxeckel in https://github.com/marmeon/marmeon/pull/732
- Let readers click through the typo chain and see each compile error by @maxeckel in https://github.com/marmeon/marmeon/pull/734
- Show a live island on the landing page by @maxeckel in https://github.com/marmeon/marmeon/pull/735
- Show each part of the framework with its code on the landing page by @maxeckel in https://github.com/marmeon/marmeon/pull/736
- Say what Marmeon is in the home page's title by @maxeckel in https://github.com/marmeon/marmeon/pull/745
- Say "Typed end to end. Batteries included." in the landing's headline by @maxeckel in https://github.com/marmeon/marmeon/pull/750
- Add an Agents section to the landing page by @maxeckel in https://github.com/marmeon/marmeon/pull/751
- Describe the website's pages to search engines with JSON-LD by @maxeckel in https://github.com/marmeon/marmeon/pull/753

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v1.0.0-rc.7...v1.0.0-rc.8

## 1.0.0-rc.7

### Breaking changes

- Log only the recipients and subject of a mail outside development and tests by @maxeckel in https://github.com/marmeon/marmeon/pull/700

### Features

- Tell coding agents which skills and MCP tools the app has in AGENTS.md by @maxeckel in https://github.com/marmeon/marmeon/pull/698

### Fixes

- Resolve a link the way the system does before writing through it by @maxeckel in https://github.com/marmeon/marmeon/pull/701
- Derive a mail's text and find the URLs it loads in linear time by @maxeckel in https://github.com/marmeon/marmeon/pull/699
- Mask names added to the redactor in JSON and in quoted values by @maxeckel in https://github.com/marmeon/marmeon/pull/702
- Decode a Postgres json column loaded through a relation only once by @maxeckel in https://github.com/marmeon/marmeon/pull/703
- Write control characters out in everything the CLI prints by @maxeckel in https://github.com/marmeon/marmeon/pull/704
- Write control characters out in the names database commands print by @maxeckel in https://github.com/marmeon/marmeon/pull/705
- Keep the project's .npmrc out of the image make:docker writes by @maxeckel in https://github.com/marmeon/marmeon/pull/706
- Resolve real paths with the system's realpath in every containment check by @maxeckel in https://github.com/marmeon/marmeon/pull/707
- Trim an export's file name in linear time by @maxeckel in https://github.com/marmeon/marmeon/pull/708
- End a signed-out session's live stream that was still opening by @maxeckel in https://github.com/marmeon/marmeon/pull/709
- Mask and escape task errors and names in the output of the schedule commands by @maxeckel in https://github.com/marmeon/marmeon/pull/711
- Log auth errors as errors so the redactor masks their whole message by @maxeckel in https://github.com/marmeon/marmeon/pull/712
- Escape every key and value in pretty logs and keep child bindings off pino's fields by @maxeckel in https://github.com/marmeon/marmeon/pull/710
- Mask the errors the CLI prints for a failed command or boot by @maxeckel in https://github.com/marmeon/marmeon/pull/713
- Keep a log call from throwing on the data it logs by @maxeckel in https://github.com/marmeon/marmeon/pull/715
- Mask a string cause and string aggregate errors like an error's message by @maxeckel in https://github.com/marmeon/marmeon/pull/714
- Run the regular expressions that read request text in linear time by @maxeckel in https://github.com/marmeon/marmeon/pull/718
- Deny an app's private files on the dev server also when its path has a backslash or a glob character by @maxeckel in https://github.com/marmeon/marmeon/pull/723
- Write bootstrap/routes.ts and bootstrap/database.d.ts only through the project's link guard by @maxeckel in https://github.com/marmeon/marmeon/pull/725
- Turn a mail's HTML into text in linear time by @maxeckel in https://github.com/marmeon/marmeon/pull/726

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v1.0.0-rc.6...v1.0.0-rc.7

## 1.0.0-rc.6

### Breaking changes

- Leave the session's islands of a page without a session to the browser by @maxeckel in https://github.com/marmeon/marmeon/pull/686

### Features

- Ship skills for coding agents in the marmeon package by @maxeckel in https://github.com/marmeon/marmeon/pull/660
- Serve the app's routes and last error to coding agents with marmeon mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/661
- List the devtools' entries with devtools:list by @maxeckel in https://github.com/marmeon/marmeon/pull/662
- Search and read the installed documentation from marmeon mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/663
- Install the framework's skills and its MCP server into an app with agents:install by @maxeckel in https://github.com/marmeon/marmeon/pull/664
- Run the app's checks from marmeon mcp with the check tool by @maxeckel in https://github.com/marmeon/marmeon/pull/665
- Give coding agents the schema the migrations describe through marmeon mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/666
- Name agents:install in the agents block and check the installed skills by @maxeckel in https://github.com/marmeon/marmeon/pull/667
- Give coding agents the devtools' entries through marmeon mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/668
- Say which connection each migration runs on in migrate:status by @maxeckel in https://github.com/marmeon/marmeon/pull/687
- Give coding agents the migrations that ran and are pending through marmeon mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/690
- List the app's modules, events and packages with modules:list by @maxeckel in https://github.com/marmeon/marmeon/pull/688
- Ship a skill for writing tests in a Marmeon app by @maxeckel in https://github.com/marmeon/marmeon/pull/689
- Ship a skill for a page with an island and a form by @maxeckel in https://github.com/marmeon/marmeon/pull/691
- Give coding agents an overview of the app through marmeon mcp by @maxeckel in https://github.com/marmeon/marmeon/pull/692
- Ship a skill for debugging a Marmeon app by @maxeckel in https://github.com/marmeon/marmeon/pull/694
- Offer the coding-agent skills and the MCP server when create-marmeon creates an app by @maxeckel in https://github.com/marmeon/marmeon/pull/696

### Fixes

- Refuse to write into a .marmeon that leads out of the app by @maxeckel in https://github.com/marmeon/marmeon/pull/670
- Refuse to read through a .marmeon that leads out of the app by @maxeckel in https://github.com/marmeon/marmeon/pull/678
- Keep a layer's deep link from shared caches when its base belongs to a session by @maxeckel in https://github.com/marmeon/marmeon/pull/672
- Insert the page object at the template's own head end by @maxeckel in https://github.com/marmeon/marmeon/pull/673
- Trim cookie names in linear time by @maxeckel in https://github.com/marmeon/marmeon/pull/674
- Stop parsing a form field name at its depth limit by @maxeckel in https://github.com/marmeon/marmeon/pull/675
- Read code frames for the overlay only from the app and its dependencies by @maxeckel in https://github.com/marmeon/marmeon/pull/676
- Compare a reset token before deleting its expired row by @maxeckel in https://github.com/marmeon/marmeon/pull/677
- Refuse an interceptor's request that also asks for a live validation by @maxeckel in https://github.com/marmeon/marmeon/pull/679
- Read streamed data blocks and the app origin through getters markup cannot shadow by @maxeckel in https://github.com/marmeon/marmeon/pull/680
- Escape the entry id on the devtools' not-found page by @maxeckel in https://github.com/marmeon/marmeon/pull/681
- Watch an image only once it is a file the dev server may load by @maxeckel in https://github.com/marmeon/marmeon/pull/684
- Greet by name only in mail to an address the account has confirmed by @maxeckel in https://github.com/marmeon/marmeon/pull/685
- Revoke API tokens when a password reset proves an address the account has not confirmed by @maxeckel in https://github.com/marmeon/marmeon/pull/671
- Escape control characters in what queue:failed and queue:retry print by @maxeckel in https://github.com/marmeon/marmeon/pull/683
- Look up a file extension's MIME type among the table's own entries by @maxeckel in https://github.com/marmeon/marmeon/pull/682

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v1.0.0-rc.5...v1.0.0-rc.6

## 1.0.0-rc.5

### Breaking changes

- Link a page's chunks and stylesheets under Vite's base by @maxeckel in https://github.com/marmeon/marmeon/pull/620
- Resolve a token in a route's checks and hooks, and tell a hook whether the session may change by @maxeckel in https://github.com/marmeon/marmeon/pull/631
- Type a table's filters by name and its actions' answers by their handlers by @maxeckel in https://github.com/marmeon/marmeon/pull/633
- Embed an island the server chooses with &lt;Island href> by @maxeckel in https://github.com/marmeon/marmeon/pull/651
- Refuse a Redis queue name whose keys would collide with another queue's by @maxeckel in https://github.com/marmeon/marmeon/pull/653
- Give a JSON column the type of its value with JsonTypes by @maxeckel in https://github.com/marmeon/marmeon/pull/655

### Features

- Refuse a large body on one route with maxBodyBytes() by @maxeckel in https://github.com/marmeon/marmeon/pull/618
- Carry cookies from one test request to the next with keepingCookies() by @maxeckel in https://github.com/marmeon/marmeon/pull/624
- Generate a module without routes, a policy with one ability and a command with its own name by @maxeckel in https://github.com/marmeon/marmeon/pull/636
- Show an instant in the app's time zone with APP_TIMEZONE by @maxeckel in https://github.com/marmeon/marmeon/pull/639
- Name an export per request and list a table's exports without its rows by @maxeckel in https://github.com/marmeon/marmeon/pull/642
- Report a custom check's message at a path below its field by @maxeckel in https://github.com/marmeon/marmeon/pull/643
- Write a mail into the frame another module exports with make:mail --layout by @maxeckel in https://github.com/marmeon/marmeon/pull/644
- Insert only the missing rows with insertMissing() and return what insertMany() wrote by @maxeckel in https://github.com/marmeon/marmeon/pull/646
- Queue many jobs in a few statements with the driver's pushMany() by @maxeckel in https://github.com/marmeon/marmeon/pull/647
- Derive a factory's column from the row it makes by @maxeckel in https://github.com/marmeon/marmeon/pull/648
- Give each row of readCsv() the line it starts in by @maxeckel in https://github.com/marmeon/marmeon/pull/649
- Clean a string before its checks with normalize() by @maxeckel in https://github.com/marmeon/marmeon/pull/650
- Give a table's base query the request's resolver by @maxeckel in https://github.com/marmeon/marmeon/pull/652
- Let a seeder report what it made through output by @maxeckel in https://github.com/marmeon/marmeon/pull/654
- Choose an export's columns and keep a column for the file only by @maxeckel in https://github.com/marmeon/marmeon/pull/656
- Tie an existing column to another table in alter() with foreign() by @maxeckel in https://github.com/marmeon/marmeon/pull/657
- Change the list of an existing oneOf() column in alter() by @maxeckel in https://github.com/marmeon/marmeon/pull/658

### Fixes

- Refuse to seed the starter kit's test account outside development and tests by @maxeckel in https://github.com/marmeon/marmeon/pull/616
- Keep the type of a field an object spreads in only sometimes by @maxeckel in https://github.com/marmeon/marmeon/pull/619
- Name the derived table where a table or query refuses a computed value, and date an export by the app's clock by @maxeckel in https://github.com/marmeon/marmeon/pull/622
- Leave row-lock clauses out of SQLite queries by @maxeckel in https://github.com/marmeon/marmeon/pull/628
- Allow a table only when its authorize returns exactly true by @maxeckel in https://github.com/marmeon/marmeon/pull/630
- Let the queue fake drop a job dispatched through using(trx) when that transaction rolls back by @maxeckel in https://github.com/marmeon/marmeon/pull/637
- Mark the Settings link on every settings page of the kit and the web-app by @maxeckel in https://github.com/marmeon/marmeon/pull/640
- Build a request's error map and old input from own keys only by @maxeckel in https://github.com/marmeon/marmeon/pull/645

### Documentation

- Show invitations that keep the token out of the session, with and without an account by @maxeckel in https://github.com/marmeon/marmeon/pull/617
- Show how a lock test proves the lock and test lock order, refused statements and statement counts by @maxeckel in https://github.com/marmeon/marmeon/pull/621
- Show absolute public URLs, an upload that answers with its record, a pixel limit and throttled uploads by @maxeckel in https://github.com/marmeon/marmeon/pull/623
- Say what a hook after the checks may do, the locale of a missing route and how to test a development route by @maxeckel in https://github.com/marmeon/marmeon/pull/625
- Show optimistic locking, comment-only migration changes, mail previews and one mail frame by @maxeckel in https://github.com/marmeon/marmeon/pull/626
- Say what assertSee() searches and keep browser test output out of the dev server's folder by @maxeckel in https://github.com/marmeon/marmeon/pull/627
- Say what a table's query, key, pagination, tie-break, export, abilities and bulk actions do by @maxeckel in https://github.com/marmeon/marmeon/pull/629
- Say how a string is cleaned and checked, how a JSON column is written, where factories come from and how a oneOf list grows by @maxeckel in https://github.com/marmeon/marmeon/pull/632
- Show a keyed hash for a short code, markup built from an allowlist and rows the database makes up by @maxeckel in https://github.com/marmeon/marmeon/pull/634
- Say what a queued mail reports, what bulk() costs, what a recorded dispatch carries and that every process needs NODE_ENV by @maxeckel in https://github.com/marmeon/marmeon/pull/635
- Show where an app's shared pieces and the kit's switches live by @maxeckel in https://github.com/marmeon/marmeon/pull/638
- Say what the first day after a release installs by @maxeckel in https://github.com/marmeon/marmeon/pull/641

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v1.0.0-rc.4...v1.0.0-rc.5

## 1.0.0-rc.4

### Breaking changes

- Check a .when() against the fields of the .when()s before it by @maxeckel in https://github.com/marmeon/marmeon/pull/591
- Type a form's number fields as numbers and its defaulted fields as present by @maxeckel in https://github.com/marmeon/marmeon/pull/601
- Type a standalone describeAccess() check's context as HttpContext by @maxeckel in https://github.com/marmeon/marmeon/pull/614

### Features

- Export contentDisposition() to name a download your code makes by @maxeckel in https://github.com/marmeon/marmeon/pull/596
- Send the headers of a credential only when the query carries it with credentialPage({ query }) by @maxeckel in https://github.com/marmeon/marmeon/pull/593
- Write a CSV file of your own with writeCsv() by @maxeckel in https://github.com/marmeon/marmeon/pull/610

### Fixes

- Link the entry's stylesheets in the head of a development page by @maxeckel in https://github.com/marmeon/marmeon/pull/587
- Let a table's query entries spread into r.query() when it has filters or a cursor by @maxeckel in https://github.com/marmeon/marmeon/pull/589
- Read a table's sort in its query schema when no sortable column is everyone's by @maxeckel in https://github.com/marmeon/marmeon/pull/590
- Leave a development page's Content-Security-Policy to the app's middleware in devOnly() by @maxeckel in https://github.com/marmeon/marmeon/pull/592
- Find a list item, link, button or table content the browser would move in assertHydrates() by @maxeckel in https://github.com/marmeon/marmeon/pull/594
- Put the framework's styles in the cascade layer marmeon and give the confirm dialog its own frame by @maxeckel in https://github.com/marmeon/marmeon/pull/595
- Show a calendar day as that day in every time zone by @maxeckel in https://github.com/marmeon/marmeon/pull/598
- Send the value of set() with a submit() in the same handler by @maxeckel in https://github.com/marmeon/marmeon/pull/599
- Settle every lazy prop before a page fails and release a pinned test connection once by @maxeckel in https://github.com/marmeon/marmeon/pull/602
- Name the cause when a module entry reaches a component or exposes changed by @maxeckel in https://github.com/marmeon/marmeon/pull/603
- Keep the schedule:work loop from ticking the minute it started in by @maxeckel in https://github.com/marmeon/marmeon/pull/605
- Refuse a JSON array where r.object() expects an object by @maxeckel in https://github.com/marmeon/marmeon/pull/606
- Say what to do next when a view is not registered yet or a public parent binds a write by @maxeckel in https://github.com/marmeon/marmeon/pull/604
- Put the starter kit's styles in the cascade layer kit by @maxeckel in https://github.com/marmeon/marmeon/pull/597
- Type a form's error paths eight levels deep by @maxeckel in https://github.com/marmeon/marmeon/pull/600
- Link a page's stylesheets in the head of its first production document by @maxeckel in https://github.com/marmeon/marmeon/pull/609
- Limit each provider's shutdown() to APP_SHUTDOWN_TIMEOUT_SECONDS by @maxeckel in https://github.com/marmeon/marmeon/pull/611
- Save what a submit sent as the form's baseline, not what is rendered when it succeeds by @maxeckel in https://github.com/marmeon/marmeon/pull/612
- Restore a remembered form's nested fields that were not kept from its initial values by @maxeckel in https://github.com/marmeon/marmeon/pull/613

### Documentation

- Center the docs page and keep code clear of the copy button by @maxeckel in https://github.com/marmeon/marmeon/pull/584
- Say that a table's URL for a kind it does not have is a 404 by @maxeckel in https://github.com/marmeon/marmeon/pull/588

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v1.0.0-rc.3...v1.0.0-rc.4

## 1.0.0-rc.3

### Breaking changes

- Stop mails from loading web fonts nobody asked for by @maxeckel in https://github.com/marmeon/marmeon/pull/488
- Let * in a CSRF exclusion match within one path segment by @maxeckel in https://github.com/marmeon/marmeon/pull/490
- Type the query of unique() and exists() by their repository by @maxeckel in https://github.com/marmeon/marmeon/pull/496
- Join equal hints of one transaction into one by @maxeckel in https://github.com/marmeon/marmeon/pull/499
- Refuse MJML components that would load a third party's image by @maxeckel in https://github.com/marmeon/marmeon/pull/521
- Type a binder's context by the state of its route by @maxeckel in https://github.com/marmeon/marmeon/pull/550
- Type a boolean field of a form as boolean by @maxeckel in https://github.com/marmeon/marmeon/pull/559
- Attach a table's endpoints to its page with endpoints() by @maxeckel in https://github.com/marmeon/marmeon/pull/581

### Features

- Run a route's afterAuthorize hooks once every check has passed by @maxeckel in https://github.com/marmeon/marmeon/pull/483
- Let an app authorize a live channel at every connection by @maxeckel in https://github.com/marmeon/marmeon/pull/484
- Test locks on a real pool with database: 'isolated' by @maxeckel in https://github.com/marmeon/marmeon/pull/485
- Make and find link tokens with linkToken() and hashLinkToken() by @maxeckel in https://github.com/marmeon/marmeon/pull/487
- Check that every @marmeon package has the app's version by @maxeckel in https://github.com/marmeon/marmeon/pull/492
- Compare a hashed secret column in where() with secretEquals() by @maxeckel in https://github.com/marmeon/marmeon/pull/489
- Leave a validly signed route out of CSRF with signed({ withoutCsrf: true }) by @maxeckel in https://github.com/marmeon/marmeon/pull/491
- Send the headers of a page whose URL is a credential with credentialPage() by @maxeckel in https://github.com/marmeon/marmeon/pull/500
- Accept a text file of any type with upload({ text: true }) by @maxeckel in https://github.com/marmeon/marmeon/pull/501
- Build a request's schema from its context, also asynchronously by @maxeckel in https://github.com/marmeon/marmeon/pull/502
- Set a request's locale from a record with RequestLocale by @maxeckel in https://github.com/marmeon/marmeon/pull/503
- Let a table's query take its module's Database by @maxeckel in https://github.com/marmeon/marmeon/pull/507
- Report an object's rule at a field of its choice by @maxeckel in https://github.com/marmeon/marmeon/pull/515
- Give a test request a client address with withIp() by @maxeckel in https://github.com/marmeon/marmeon/pull/517
- Give the mail fake a message id and let it fail with failNext() by @maxeckel in https://github.com/marmeon/marmeon/pull/518
- Call a job's failed() when it fails for good by @maxeckel in https://github.com/marmeon/marmeon/pull/519
- Name the columns of a duplicate in tryInsert() and tryUpdate() by @maxeckel in https://github.com/marmeon/marmeon/pull/523
- Say that a table with two unique foreign keys is no pivot with table.notPivot() by @maxeckel in https://github.com/marmeon/marmeon/pull/532
- Validate a value outside a request with validate() by @maxeckel in https://github.com/marmeon/marmeon/pull/533
- Escape a leading quote in an export so a reader can undo it by @maxeckel in https://github.com/marmeon/marmeon/pull/535
- Read an uploaded image's width and height with dimensions() by @maxeckel in https://github.com/marmeon/marmeon/pull/514
- Read a CSV file with readCsv() by @maxeckel in https://github.com/marmeon/marmeon/pull/536
- Let ContextOf take the parameters a registrar binds by @maxeckel in https://github.com/marmeon/marmeon/pull/537
- Give row and bulk actions an input schema by @maxeckel in https://github.com/marmeon/marmeon/pull/538
- Validate a local date and time in a zone with r.localDateTime() by @maxeckel in https://github.com/marmeon/marmeon/pull/539
- Read a test response's bytes with bytes() by @maxeckel in https://github.com/marmeon/marmeon/pull/540
- Ask modules before an account is deleted with AccountDeleting by @maxeckel in https://github.com/marmeon/marmeon/pull/541
- Constrain a column to a list with oneOf() and add check constraints by @maxeckel in https://github.com/marmeon/marmeon/pull/542
- Add make:mail by @maxeckel in https://github.com/marmeon/marmeon/pull/543
- Read an upload's bytes without storing it by @maxeckel in https://github.com/marmeon/marmeon/pull/544
- Filter a table by a relation and by options per request by @maxeckel in https://github.com/marmeon/marmeon/pull/545
- Send the starter kit's sign-ins to one route by @maxeckel in https://github.com/marmeon/marmeon/pull/546
- Insert many rows in chunks with insertMany() by @maxeckel in https://github.com/marmeon/marmeon/pull/547
- Keep an upload for a later request with keep() and staged() by @maxeckel in https://github.com/marmeon/marmeon/pull/548
- Type a form component shared by two controllers with FormPart by @maxeckel in https://github.com/marmeon/marmeon/pull/549
- Register a table's endpoints under more than one page by @maxeckel in https://github.com/marmeon/marmeon/pull/555
- Record an export with exportCsv().onExport() by @maxeckel in https://github.com/marmeon/marmeon/pull/560
- Give a factory definition the app's time with now() by @maxeckel in https://github.com/marmeon/marmeon/pull/564
- Choose an export's delimiter and translate column labels per request by @maxeckel in https://github.com/marmeon/marmeon/pull/565
- Give a table's export, bulk and action endpoints middleware of their own by @maxeckel in https://github.com/marmeon/marmeon/pull/566
- Add make:repository, make:factory and make:table for an existing module by @maxeckel in https://github.com/marmeon/marmeon/pull/567
- Hang routes on a page route with attach() by @maxeckel in https://github.com/marmeon/marmeon/pull/580

### Fixes

- Tell a renamed environment variable apart from a missing one in the start's advice by @maxeckel in https://github.com/marmeon/marmeon/pull/482
- Name the app's version in the install commands of framework messages by @maxeckel in https://github.com/marmeon/marmeon/pull/494
- Stop taking text behind a byte order mark for MP3 by @maxeckel in https://github.com/marmeon/marmeon/pull/495
- Resolve useQueryState's route with the page's parameters and locale by @maxeckel in https://github.com/marmeon/marmeon/pull/486
- Keep keys of type never and stop at JSON values when a page prop is serialized by @maxeckel in https://github.com/marmeon/marmeon/pull/497
- Accept can() as a table's authorize by @maxeckel in https://github.com/marmeon/marmeon/pull/498
- Refuse a migration whose foreign key would shadow its relation, before it runs by @maxeckel in https://github.com/marmeon/marmeon/pull/504
- Name the class and parameter of a dependency that is undefined by @maxeckel in https://github.com/marmeon/marmeon/pull/505
- Read the app's Clock when the kit confirms an address by @maxeckel in https://github.com/marmeon/marmeon/pull/506
- Run after-commit work once the transaction has given up its turn by @maxeckel in https://github.com/marmeon/marmeon/pull/508
- Let the file session store collect only its own files by @maxeckel in https://github.com/marmeon/marmeon/pull/509
- Name a check of your own in the H3 message for an open binding by @maxeckel in https://github.com/marmeon/marmeon/pull/510
- Point a development CSRF refusal at the Origin header by @maxeckel in https://github.com/marmeon/marmeon/pull/511
- Name the app file where loading the application failed by @maxeckel in https://github.com/marmeon/marmeon/pull/512
- Create a test run's worker databases when the configured one is missing by @maxeckel in https://github.com/marmeon/marmeon/pull/516
- Keep images in proportion in the starter kit's stylesheet by @maxeckel in https://github.com/marmeon/marmeon/pull/520
- Write no listener when make:listener cannot find its event by @maxeckel in https://github.com/marmeon/marmeon/pull/526
- Refuse DB_DRIVER=pgsql with the SQLite database :memory: by @maxeckel in https://github.com/marmeon/marmeon/pull/531
- Accept Create and New controllers with a view in make:controller by @maxeckel in https://github.com/marmeon/marmeon/pull/534
- Generate the table types when make:module adds a module by @maxeckel in https://github.com/marmeon/marmeon/pull/513
- Let an app declare more than one flash key for useFlash() by @maxeckel in https://github.com/marmeon/marmeon/pull/552
- Resolve a factory's later dependencies without its build chain by @maxeckel in https://github.com/marmeon/marmeon/pull/553
- Refuse a column of another table in a relation's query by @maxeckel in https://github.com/marmeon/marmeon/pull/554
- Name the starter kit's token POST StoreAccessTokenController by @maxeckel in https://github.com/marmeon/marmeon/pull/556
- Stamp created_at and updated_at with the app's clock by @maxeckel in https://github.com/marmeon/marmeon/pull/557
- Escape a formula behind spaces, invisible characters and full-width signs in an export by @maxeckel in https://github.com/marmeon/marmeon/pull/562
- Name the line of a syntax error only V8 reports when the app fails to load by @maxeckel in https://github.com/marmeon/marmeon/pull/563
- Keep a oneOf() literal in a factory's attributes without as const by @maxeckel in https://github.com/marmeon/marmeon/pull/570
- Ask about each account after the earlier ones of a deletion are gone by @maxeckel in https://github.com/marmeon/marmeon/pull/571
- Take only a named time zone in r.timeZone() and spell it as IANA does by @maxeckel in https://github.com/marmeon/marmeon/pull/572
- Remove the files of an earlier kit that make:auth --force no longer writes by @maxeckel in https://github.com/marmeon/marmeon/pull/574
- Empty a table whose trigger refuses TRUNCATE in database: 'isolated' by @maxeckel in https://github.com/marmeon/marmeon/pull/575
- Export ProjectedCheck from @marmeon/database by @maxeckel in https://github.com/marmeon/marmeon/pull/577
- Drop the views, functions, types and sequences of the app's schemas in migrate:fresh by @maxeckel in https://github.com/marmeon/marmeon/pull/579
- Refuse two tables on one page that would share their keys in the URL by @maxeckel in https://github.com/marmeon/marmeon/pull/582

### Documentation

- Describe the starter kit's auth module as make:auth writes it by @maxeckel in https://github.com/marmeon/marmeon/pull/481
- Install framework packages in the app's version by @maxeckel in https://github.com/marmeon/marmeon/pull/493
- Show how an open page sends a guest to sign in and back by @maxeckel in https://github.com/marmeon/marmeon/pull/522
- Show replacing a stored file and a file private until its record is published by @maxeckel in https://github.com/marmeon/marmeon/pull/524
- Name the message a failing action passes to the page by @maxeckel in https://github.com/marmeon/marmeon/pull/525
- Show an audit trail that commits with its change, and one event per batch by @maxeckel in https://github.com/marmeon/marmeon/pull/527
- Say how mail templates join lists and how to preview a stored template by @maxeckel in https://github.com/marmeon/marmeon/pull/528
- Say that the browser logs the 409 of a sign-in that changed by @maxeckel in https://github.com/marmeon/marmeon/pull/529
- Show testing in a browser and the hydration mark to wait for by @maxeckel in https://github.com/marmeon/marmeon/pull/530
- Point the docs at notPivot(), the test database and nested field errors by @maxeckel in https://github.com/marmeon/marmeon/pull/551
- Say that a view's session data does not carry to its next request by @maxeckel in https://github.com/marmeon/marmeon/pull/561
- Show tenants with roles and a token in the path in authorization.md by @maxeckel in https://github.com/marmeon/marmeon/pull/569
- Say what hashLinkToken() hashes and how to move from a hash of your own by @maxeckel in https://github.com/marmeon/marmeon/pull/573

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v1.0.0-rc.1...v1.0.0-rc.3

## 1.0.0-rc.1

### Breaking changes

- Remove the pages and lang options of the Vite plugin by @maxeckel in https://github.com/marmeon/marmeon/pull/351
- Write every span of time as seconds or as a Duration object by @maxeckel in https://github.com/marmeon/marmeon/pull/337
- Declare primary keys in the generated table types by @maxeckel in https://github.com/marmeon/marmeon/pull/338
- Say the unit of every size in an environment variable's name by @maxeckel in https://github.com/marmeon/marmeon/pull/342
- Let packages bring mail transports and return the provider's message id by @maxeckel in https://github.com/marmeon/marmeon/pull/341
- Refuse a list of files or a file in an optional object when the routes load by @maxeckel in https://github.com/marmeon/marmeon/pull/346
- Make @marmeon/live stable by @maxeckel in https://github.com/marmeon/marmeon/pull/339
- Make @marmeon/devtools stable by @maxeckel in https://github.com/marmeon/marmeon/pull/340
- Give the message types of @marmeon/i18n names of their own by @maxeckel in https://github.com/marmeon/marmeon/pull/348
- Make the adapter interface of the client core stable by @maxeckel in https://github.com/marmeon/marmeon/pull/343
- Make the data tables stable by @maxeckel in https://github.com/marmeon/marmeon/pull/353
- Name the client's errors and the React router and action types apart by @maxeckel in https://github.com/marmeon/marmeon/pull/352
- Say the unit of retryAfter by @maxeckel in https://github.com/marmeon/marmeon/pull/354
- Rename the remaining names that two packages export by @maxeckel in https://github.com/marmeon/marmeon/pull/355
- Move the machinery of notifications, queue, database, auth, core and uploads to internal by @maxeckel in https://github.com/marmeon/marmeon/pull/356
- Keep the command classes internal and their names and flags public by @maxeckel in https://github.com/marmeon/marmeon/pull/359
- Name the unit of the client's spans of time by @maxeckel in https://github.com/marmeon/marmeon/pull/378
- Scope once props by the page's language, and drop the RegExp modifier by @maxeckel in https://github.com/marmeon/marmeon/pull/385
- Give a stopped job its attempt back, and keep queue.using(trx) inside its transaction by @maxeckel in https://github.com/marmeon/marmeon/pull/390
- Write the spans of time of core, router and the checks as Duration by @maxeckel in https://github.com/marmeon/marmeon/pull/391
- Refuse a /0 proxy range and show development details only to allowed hosts by @maxeckel in https://github.com/marmeon/marmeon/pull/392
- Connect to Postgres with a timeout and keep its session in UTC by @maxeckel in https://github.com/marmeon/marmeon/pull/393
- Make the context of every encryption explicit by @maxeckel in https://github.com/marmeon/marmeon/pull/397
- Give signed URLs one shape with a visible expiry by @maxeckel in https://github.com/marmeon/marmeon/pull/398
- Refuse an empty prefix on a named Redis connection by @maxeckel in https://github.com/marmeon/marmeon/pull/399
- Refuse a middleware list that would drop a layer by @maxeckel in https://github.com/marmeon/marmeon/pull/401
- Send a string as text and only Html as HTML by @maxeckel in https://github.com/marmeon/marmeon/pull/402
- Remove the remembered-field patterns deprecated for 0.5 by @maxeckel in https://github.com/marmeon/marmeon/pull/396
- Give twitter.image the shape of openGraph.image by @maxeckel in https://github.com/marmeon/marmeon/pull/403
- Let only a binder that scopes take scopedBy by @maxeckel in https://github.com/marmeon/marmeon/pull/387
- Reserve dev and start, and keep the launcher's entry out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/394
- Give access tokens, password changes and reset links safe defaults by @maxeckel in https://github.com/marmeon/marmeon/pull/400
- Read route patterns with one tokenizer everywhere by @maxeckel in https://github.com/marmeon/marmeon/pull/407
- Settle the scheduler's spans of time, time zone and task definition by @maxeckel in https://github.com/marmeon/marmeon/pull/408
- Write the spans of time of http and the server as Duration or with their unit by @maxeckel in https://github.com/marmeon/marmeon/pull/410
- Close the schema builder, transactions and migrator of @marmeon/database by @maxeckel in https://github.com/marmeon/marmeon/pull/411
- Refuse a signed link without an expiry unless the route allows it by @maxeckel in https://github.com/marmeon/marmeon/pull/409
- Never send a password or secret field with a live validation by @maxeckel in https://github.com/marmeon/marmeon/pull/405
- Move the machinery of @marmeon/http to internal by @maxeckel in https://github.com/marmeon/marmeon/pull/412
- Move the plumbing of server, storage, testing, table and devtools to internal by @maxeckel in https://github.com/marmeon/marmeon/pull/413
- Move the machinery of core, router and validation to internal by @maxeckel in https://github.com/marmeon/marmeon/pull/414
- Write the spans of time of queue, notifications and cache as Duration or with their unit by @maxeckel in https://github.com/marmeon/marmeon/pull/416
- Exit with 2 for every argument a command refuses by @maxeckel in https://github.com/marmeon/marmeon/pull/415
- Mark the live stream with its protocol version by @maxeckel in https://github.com/marmeon/marmeon/pull/418
- Name the units of the auth and session configs and take a Duration in their middleware by @maxeckel in https://github.com/marmeon/marmeon/pull/417
- Keep the constructors of the auth and session services out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/420
- Take the interval of usePoll and createPoll in their options by @maxeckel in https://github.com/marmeon/marmeon/pull/422
- Keep the constructors of the services the container builds out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/423
- Take a span or an options object where a parameter could be mistaken by @maxeckel in https://github.com/marmeon/marmeon/pull/425
- Move the names only the framework uses out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/426
- Keep a table's definition out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/429
- Take createPinoLogger's destination and app as options, and fix the locales once booted by @maxeckel in https://github.com/marmeon/marmeon/pull/430
- Keep the constructors and plumbing of core out of the API, and make Html only through html and raw() by @maxeckel in https://github.com/marmeon/marmeon/pull/431
- Keep the router's plumbing out of the API, and take block()'s spans by name by @maxeckel in https://github.com/marmeon/marmeon/pull/432
- List hidden commands apart from the API by @maxeckel in https://github.com/marmeon/marmeon/pull/441
- Cap temporary URLs at seven days on every disk, and keep the storage fake's plumbing internal by @maxeckel in https://github.com/marmeon/marmeon/pull/436
- Keep the request state and the page props' machinery out of @marmeon/http by @maxeckel in https://github.com/marmeon/marmeon/pull/433
- Keep the connections' plumbing internal, and name the Postgres options by @maxeckel in https://github.com/marmeon/marmeon/pull/434
- Keep the queue's and scheduler's plumbing internal, and name what sizes and due times mean by @maxeckel in https://github.com/marmeon/marmeon/pull/435
- Keep the auth stores, the session layout and the policy response out of the API, and require a name in abilities() by @maxeckel in https://github.com/marmeon/marmeon/pull/440
- Keep the session's lifecycle and the CSRF switch out of the API, and name flash data by @maxeckel in https://github.com/marmeon/marmeon/pull/437
- Name WhenVisible's reload, take resolveRoute options, and check an island's protocol by @maxeckel in https://github.com/marmeon/marmeon/pull/438
- Name the asset version and the live retry, and keep the mail fake and notification store internal by @maxeckel in https://github.com/marmeon/marmeon/pull/439
- Take a rate limit's numbers by name, and return a Result from a lock that waits by @maxeckel in https://github.com/marmeon/marmeon/pull/444
- Keep the members only the framework uses out of the API, and drop the pending list by @maxeckel in https://github.com/marmeon/marmeon/pull/445
- Keep the last types and members only the framework uses out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/448
- Keep the launcher's environment, the session id and the codec's encrypts out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/455
- Keep the framework's plumbing out of the API by @maxeckel in https://github.com/marmeon/marmeon/pull/456
- End a user's API tokens and reset links with their sessions by @maxeckel in https://github.com/marmeon/marmeon/pull/458
- Move the error pages and the layer backdrop into the system module by @maxeckel in https://github.com/marmeon/marmeon/pull/469

### Features

- Make @marmeon/otel stable by @maxeckel in https://github.com/marmeon/marmeon/pull/345
- Make marmeon tinker stable by @maxeckel in https://github.com/marmeon/marmeon/pull/349
- Run a command by its name in an app's tests by @maxeckel in https://github.com/marmeon/marmeon/pull/357
- Serve a group of routes under the locale in the URL by @maxeckel in https://github.com/marmeon/marmeon/pull/361
- Catch a page's error in its nearest layout, with a retry by @maxeckel in https://github.com/marmeon/marmeon/pull/362
- Preload the fonts an app names by @maxeckel in https://github.com/marmeon/marmeon/pull/365
- Render a page's placeholder in a test by @maxeckel in https://github.com/marmeon/marmeon/pull/372
- Warn in development about a slow visit without a placeholder by @maxeckel in https://github.com/marmeon/marmeon/pull/373
- Show errors/&lt;status> before errors/Error by @maxeckel in https://github.com/marmeon/marmeon/pull/368
- Give a named font a fallback with matching metrics by @maxeckel in https://github.com/marmeon/marmeon/pull/369
- Prefetch a link's page when it scrolls into view by @maxeckel in https://github.com/marmeon/marmeon/pull/364
- Give Head fields for search engines and link previews by @maxeckel in https://github.com/marmeon/marmeon/pull/363
- Serve a sitemap and robots.txt from the routes by @maxeckel in https://github.com/marmeon/marmeon/pull/370
- Put structured data into the document head by @maxeckel in https://github.com/marmeon/marmeon/pull/367
- Load a link's code ahead without asking the server by @maxeckel in https://github.com/marmeon/marmeon/pull/374
- Take the request's locale from the URL first by @maxeckel in https://github.com/marmeon/marmeon/pull/366
- Keep the page's locale in links and route() by @maxeckel in https://github.com/marmeon/marmeon/pull/371
- List every locale of a localized route in the sitemap by @maxeckel in https://github.com/marmeon/marmeon/pull/375
- Name every language of a localized page in its head by @maxeckel in https://github.com/marmeon/marmeon/pull/376
- Add Image with responsive sources by @maxeckel in https://github.com/marmeon/marmeon/pull/377
- Build responsive images from the app's files by @maxeckel in https://github.com/marmeon/marmeon/pull/379
- Verify the signature of an incoming webhook by @maxeckel in https://github.com/marmeon/marmeon/pull/384
- Take the table's query-builder needs from @marmeon/database by @maxeckel in https://github.com/marmeon/marmeon/pull/470
- Let an app add patterns the redactor masks, and give every redactor the app's additions by @maxeckel in https://github.com/marmeon/marmeon/pull/471
- Let an app reword and translate the framework's texts by @maxeckel in https://github.com/marmeon/marmeon/pull/473
- Leave the fields an app marks as secret out of flashed input by @maxeckel in https://github.com/marmeon/marmeon/pull/474
- Publish the framework's texts into an app with publish --only=lang by @maxeckel in https://github.com/marmeon/marmeon/pull/475

### Fixes

- List @marmeon/encryption among the packages a new app has by @maxeckel in https://github.com/marmeon/marmeon/pull/347
- Give each test process its own SQLite database file by @maxeckel in https://github.com/marmeon/marmeon/pull/381
- Keep the locale when closeLayer() redirects to a localized route by @maxeckel in https://github.com/marmeon/marmeon/pull/382
- Keep the scripts and styles of Head when the page hydrates by @maxeckel in https://github.com/marmeon/marmeon/pull/388
- Begin SQLite transactions at once, and count distinct pages right by @maxeckel in https://github.com/marmeon/marmeon/pull/389
- Keep the values of encrypted jobs out of failed_jobs and the log by @maxeckel in https://github.com/marmeon/marmeon/pull/406
- Pin an uploaded S3 object by its ETag and stream it into place by @maxeckel in https://github.com/marmeon/marmeon/pull/419
- Write the devtools' files for their owner only by @maxeckel in https://github.com/marmeon/marmeon/pull/442
- Keep a reset link when the password cannot be hashed, and refuse to write outside the project by @maxeckel in https://github.com/marmeon/marmeon/pull/443
- Name a test database by its process, so two test files never share one by @maxeckel in https://github.com/marmeon/marmeon/pull/449
- Let the newer visit win when an older one's view is still loading by @maxeckel in https://github.com/marmeon/marmeon/pull/450
- Roll back a Postgres transaction whose failed statement was caught inside it by @maxeckel in https://github.com/marmeon/marmeon/pull/451
- Keep answers of a session out of shared caches by @maxeckel in https://github.com/marmeon/marmeon/pull/453
- Keep the page and its input when a form gets an answer that is no page by @maxeckel in https://github.com/marmeon/marmeon/pull/454
- Hold a job this worker cannot decrypt, and say when an old key may go by @maxeckel in https://github.com/marmeon/marmeon/pull/457
- Keep a log call's context from overwriting the framework's fields by @maxeckel in https://github.com/marmeon/marmeon/pull/460
- Let uploads past the nginx template's body limit by @maxeckel in https://github.com/marmeon/marmeon/pull/461
- Cap the input and errors a failed form flashes into the session by @maxeckel in https://github.com/marmeon/marmeon/pull/464
- Keep negative decimals numbers in a CSV export, and freeze the export in a fixture by @maxeckel in https://github.com/marmeon/marmeon/pull/462
- Answer a new build's 409 with a local location that no cache keeps by @maxeckel in https://github.com/marmeon/marmeon/pull/463
- Stop listing API tokens with the new recovery codes by @maxeckel in https://github.com/marmeon/marmeon/pull/468

### Documentation

- Say which other surfaces are public API by @maxeckel in https://github.com/marmeon/marmeon/pull/395
- Show a webhook endpoint as a recipe by @maxeckel in https://github.com/marmeon/marmeon/pull/404
- Say which more surfaces are API, and fix the docs the audits found by @maxeckel in https://github.com/marmeon/marmeon/pull/446
- Say what every export is for by @maxeckel in https://github.com/marmeon/marmeon/pull/447
- Say which more promises 1.0 makes, and which interfaces an app is only given by @maxeckel in https://github.com/marmeon/marmeon/pull/465
- Fix the docs the third audit found wrong or missing by @maxeckel in https://github.com/marmeon/marmeon/pull/466
- Say which variables the tracing SDK leaves unread by @maxeckel in https://github.com/marmeon/marmeon/pull/478

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v0.4.0...v1.0.0-rc.1

## 0.4.0

### Breaking changes

- Return a curated PageInfo from usePage() instead of the page object by @maxeckel in https://github.com/marmeon/marmeon/pull/129
- Type the schemas of the framework's queued payloads as Standard Schema by @maxeckel in https://github.com/marmeon/marmeon/pull/131
- Keep Hono and Pino out of the public types by @maxeckel in https://github.com/marmeon/marmeon/pull/132
- Move the database's internals to @marmeon/database/internal by @maxeckel in https://github.com/marmeon/marmeon/pull/133
- Move the core's internals to @marmeon/core/internal and its test doubles to /testing by @maxeckel in https://github.com/marmeon/marmeon/pull/134
- Move the internals of the router and http's server entry to their internal subpaths by @maxeckel in https://github.com/marmeon/marmeon/pull/136
- Move the internals of queue, cache, storage, scheduler, session, redis, encryption and log, and their fakes to /testing by @maxeckel in https://github.com/marmeon/marmeon/pull/137
- Move the internals of server, vite, cli, devtools, live and otel to internal subpaths by @maxeckel in https://github.com/marmeon/marmeon/pull/138
- Move the internals of auth, mail, notifications, i18n, validation, table and testing, and their fakes to /testing by @maxeckel in https://github.com/marmeon/marmeon/pull/139
- Define the WebAuthn JSON types in @marmeon/auth by @maxeckel in https://github.com/marmeon/marmeon/pull/140
- Separate the app's definition from the options that boot it by @maxeckel in https://github.com/marmeon/marmeon/pull/141
- Give the page protocol its own entry @marmeon/http/protocol by @maxeckel in https://github.com/marmeon/marmeon/pull/145
- Name the query builder's types in @marmeon/database by @maxeckel in https://github.com/marmeon/marmeon/pull/147
- Keep the Vite plugin's entries object internal by @maxeckel in https://github.com/marmeon/marmeon/pull/157
- Mark devtools, live, otel, table and tinker as experimental by @maxeckel in https://github.com/marmeon/marmeon/pull/148
- Refuse builder methods and statements the database's guards do not know by @maxeckel in https://github.com/marmeon/marmeon/pull/152
- Split the cache's locks into LockStore and let packages and apps bring their own cache drivers by @maxeckel in https://github.com/marmeon/marmeon/pull/156
- Stop exporting the built-in disk drivers by @maxeckel in https://github.com/marmeon/marmeon/pull/161
- Move the client's adapter interface to @marmeon/http/client/adapter by @maxeckel in https://github.com/marmeon/marmeon/pull/155
- Export only the app's API from @marmeon/react; visit() and reload() return PageInfo by @maxeckel in https://github.com/marmeon/marmeon/pull/158
- Pass PageInfo, not the page object, to visit callbacks and events by @maxeckel in https://github.com/marmeon/marmeon/pull/160
- Trim the client entries of devtools and table, and move the test doubles of devtools and live to /testing by @maxeckel in https://github.com/marmeon/marmeon/pull/163
- Mark ResolvePage.features experimental by @maxeckel in https://github.com/marmeon/marmeon/pull/166
- Write the migrations an upgrade needs with make:upgrade-migrations, and check the framework's tables in readiness by @maxeckel in https://github.com/marmeon/marmeon/pull/170
- Prefix the session and remember-me cookies with __Host- when they are secure by @maxeckel in https://github.com/marmeon/marmeon/pull/172
- Mark the generated route and database types with their format by @maxeckel in https://github.com/marmeon/marmeon/pull/173
- Exit with 2 when a command is called wrongly by @maxeckel in https://github.com/marmeon/marmeon/pull/178
- Version the queue's job record and hold jobs a worker cannot read until one can by @maxeckel in https://github.com/marmeon/marmeon/pull/177
- Version the page protocol and answer other versions with 409 before any controller runs by @maxeckel in https://github.com/marmeon/marmeon/pull/181
- Mark the session payload with its format and leave sessions of an unknown format untouched by @maxeckel in https://github.com/marmeon/marmeon/pull/179
- Find queued listeners by a stable static listener name by @maxeckel in https://github.com/marmeon/marmeon/pull/180
- Move the migrator's bookkeeping to marmeon_ tables with a version and refuse queries on bookkeeping it cannot read by @maxeckel in https://github.com/marmeon/marmeon/pull/188
- Rename the queue's tables to marmeon_jobs and marmeon_failed_jobs by @maxeckel in https://github.com/marmeon/marmeon/pull/189
- Rename the tables of the cache and the sessions to marmeon_cache, marmeon_cache_locks and marmeon_sessions by @maxeckel in https://github.com/marmeon/marmeon/pull/191
- Rename the tables of temporary uploads and notifications to marmeon_temporary_uploads and marmeon_notifications by @maxeckel in https://github.com/marmeon/marmeon/pull/192
- Rename the starter kit's auth tables to marmeon_ by @maxeckel in https://github.com/marmeon/marmeon/pull/193
- Issue API tokens without their row id and find them by their hash by @maxeckel in https://github.com/marmeon/marmeon/pull/194
- Declare a migration as a plan that migrate runs, with data changes as steps of their own by @maxeckel in https://github.com/marmeon/marmeon/pull/202
- Compute the schema the migrations describe from their plans, without a database by @maxeckel in https://github.com/marmeon/marmeon/pull/204
- Generate the table types from the migrations without a database, and describe each table's keys and marks in them by @maxeckel in https://github.com/marmeon/marmeon/pull/206
- Read the schema from the projection of the migrations and refuse queries while migrations are pending by @maxeckel in https://github.com/marmeon/marmeon/pull/208
- Spell out selectAll and returningAll as the columns the migrations know, for every table by @maxeckel in https://github.com/marmeon/marmeon/pull/209
- Keep only migrations and migration_lock in the database, and check the database against the migrations after every migration by @maxeckel in https://github.com/marmeon/marmeon/pull/210
- Require the user provider methods that end sessions, and a password write that says whether it wrote by @maxeckel in https://github.com/marmeon/marmeon/pull/215
- Keep remember-me tokens on the sign-in rows by @maxeckel in https://github.com/marmeon/marmeon/pull/216
- Bind a session to the account's id and session key, so that a rehash keeps every sign-in by @maxeckel in https://github.com/marmeon/marmeon/pull/217
- Make the auth stores abstract classes that require every security-relevant method, typed by the app's user id by @maxeckel in https://github.com/marmeon/marmeon/pull/218
- Make SessionStore an abstract class that every session store extends by @maxeckel in https://github.com/marmeon/marmeon/pull/220
- Make sign-ins part of every app and drop the remember_tokens table by @maxeckel in https://github.com/marmeon/marmeon/pull/221
- Check a signed-in user's password only under its throttle by @maxeckel in https://github.com/marmeon/marmeon/pull/224
- Limit password sign-ins per client and per account inside Auth.attempt() by @maxeckel in https://github.com/marmeon/marmeon/pull/227
- Ship auth:end-sessions and auth:reset-two-factor with @marmeon/auth by @maxeckel in https://github.com/marmeon/marmeon/pull/230
- Move the starter kit's change of address onto EmailChange and its own table by @maxeckel in https://github.com/marmeon/marmeon/pull/232
- Refuse migrations that a module reads from node_modules by @maxeckel in https://github.com/marmeon/marmeon/pull/235
- Remove make:upgrade-migrations and the revisions of the framework's tables by @maxeckel in https://github.com/marmeon/marmeon/pull/245
- Let marmeon publish read the migrations of a package from its service provider by @maxeckel in https://github.com/marmeon/marmeon/pull/257
- Record a checksum of every migration that runs by @maxeckel in https://github.com/marmeon/marmeon/pull/258
- Allow the migrations of a module only from a real path in the app or its workspace by @maxeckel in https://github.com/marmeon/marmeon/pull/261
- Pass the status and headers of a page or JSON result as options by @maxeckel in https://github.com/marmeon/marmeon/pull/290
- Pass the route parameters of useForm as an option by @maxeckel in https://github.com/marmeon/marmeon/pull/295
- Refuse a middleware extension that would replace a key of the request context by @maxeckel in https://github.com/marmeon/marmeon/pull/294
- Rename the environment variables of the database, the queue and mail by @maxeckel in https://github.com/marmeon/marmeon/pull/292
- Name the units of the auth variables and read their switches as booleans by @maxeckel in https://github.com/marmeon/marmeon/pull/293
- Name the units of the session, upload and live variables by @maxeckel in https://github.com/marmeon/marmeon/pull/296
- Prefix the server's variables with SERVER_ and Marmeon's own OpenTelemetry variables with MARMEON_OTEL_ by @maxeckel in https://github.com/marmeon/marmeon/pull/299
- Report errors through error reporters that providers bring by @maxeckel in https://github.com/marmeon/marmeon/pull/303
- Document the package protocol and refuse unknown keys in the "marmeon" field by @maxeckel in https://github.com/marmeon/marmeon/pull/305
- Name the auth events after signing in by @maxeckel in https://github.com/marmeon/marmeon/pull/300
- Rename UserProvider.findForLogin() to findForSignIn() by @maxeckel in https://github.com/marmeon/marmeon/pull/318
- Require REDIS_PREFIX or APP_NAME instead of defaulting the Redis prefix to "marmeon" by @maxeckel in https://github.com/marmeon/marmeon/pull/319
- Require DB_DATABASE or a DB_URL with a database name instead of defaulting the Postgres database to "marmeon" by @maxeckel in https://github.com/marmeon/marmeon/pull/322
- Require the extension in next() when any member of a union adds keys by @maxeckel in https://github.com/marmeon/marmeon/pull/323

### Features

- Let a test file share one Vite server across its server-rendered test apps by @maxeckel in https://github.com/marmeon/marmeon/pull/111
- Add deprecated() to warn once when a deprecated API is used by @maxeckel in https://github.com/marmeon/marmeon/pull/121
- Forbid importing @marmeon/*/internal in the generated lint config by @maxeckel in https://github.com/marmeon/marmeon/pull/125
- Let packages and apps bring their own queue drivers and failed-job stores by @maxeckel in https://github.com/marmeon/marmeon/pull/144
- Mark whole entries, options and commands as experimental in the API snapshot by @maxeckel in https://github.com/marmeon/marmeon/pull/143
- Let packages and apps bring their own disk drivers by @maxeckel in https://github.com/marmeon/marmeon/pull/149
- Make the message types of the diagnostics channels stable by @maxeckel in https://github.com/marmeon/marmeon/pull/165
- Give server errors stable codes and show each code with its solution by @maxeckel in https://github.com/marmeon/marmeon/pull/175
- Print route:list and list as JSON with a format marker by @maxeckel in https://github.com/marmeon/marmeon/pull/176
- Let only one migration run at a time by @maxeckel in https://github.com/marmeon/marmeon/pull/174
- Give the route, request and command errors their codes by @maxeckel in https://github.com/marmeon/marmeon/pull/182
- Add marmeon check with the type check, the lint and a check for imports of framework internals by @maxeckel in https://github.com/marmeon/marmeon/pull/184
- Give the database's guard, connection, resolver and seeder errors their codes by @maxeckel in https://github.com/marmeon/marmeon/pull/185
- Give the setup errors of auth, sessions, queues and services their codes by @maxeckel in https://github.com/marmeon/marmeon/pull/186
- Print schedule:list and db:show as JSON by @maxeckel in https://github.com/marmeon/marmeon/pull/187
- Let packages add checks to marmeon check, and check route types, database types, modules, the boot and readiness by @maxeckel in https://github.com/marmeon/marmeon/pull/190
- Write the development server's last error to .marmeon/last-error.md by @maxeckel in https://github.com/marmeon/marmeon/pull/196
- Print migrate:status as JSON by @maxeckel in https://github.com/marmeon/marmeon/pull/198
- Give the errors of migrations and stored formats their codes, and check the upgrade migrations by @maxeckel in https://github.com/marmeon/marmeon/pull/199
- Let alter make a column NOT NULL or nullable on Postgres by @maxeckel in https://github.com/marmeon/marmeon/pull/203
- Keep the schema projection in .marmeon/schema.json, checked against every migration file by @maxeckel in https://github.com/marmeon/marmeon/pull/205
- Type tables Marmeon does not know on a module's database with withTables, for reading only by @maxeckel in https://github.com/marmeon/marmeon/pull/207
- Read the migration files again in the development server when one is added, changed or removed by @maxeckel in https://github.com/marmeon/marmeon/pull/211
- Take a column out of use with retire() one release before dropping it by @maxeckel in https://github.com/marmeon/marmeon/pull/213
- Add securityHeaders() to @marmeon/http and use it in new apps by @maxeckel in https://github.com/marmeon/marmeon/pull/214
- Write password hashes and session keys with the statements of @marmeon/auth by @maxeckel in https://github.com/marmeon/marmeon/pull/219
- Add EmailChangeStore, kept in an email_changes table by @maxeckel in https://github.com/marmeon/marmeon/pull/225
- Add EmailChange: a change of address with a fresh factor, a throttled password and a single-use link by @maxeckel in https://github.com/marmeon/marmeon/pull/226
- Define the rate limits of the auth routes in @marmeon/auth and limit every guest POST of the starter kit by @maxeckel in https://github.com/marmeon/marmeon/pull/229
- Ship the browser side of passkeys as @marmeon/auth/passkeys/browser by @maxeckel in https://github.com/marmeon/marmeon/pull/231
- Record the files make:auth copies, with their version and hash, in marmeon-stubs.json by @maxeckel in https://github.com/marmeon/marmeon/pull/234
- Record the template files of a new app in marmeon-stubs.json by @maxeckel in https://github.com/marmeon/marmeon/pull/236
- Add marmeon agents:sync, which keeps a block of AGENTS.md in step with the installed version by @maxeckel in https://github.com/marmeon/marmeon/pull/237
- Export SchemaRequirements from @marmeon/database by @maxeckel in https://github.com/marmeon/marmeon/pull/238
- Give every new app an AGENTS.md and a CLAUDE.md by @maxeckel in https://github.com/marmeon/marmeon/pull/239
- Declare the migrations a package ships in package.json under marmeon.migrations by @maxeckel in https://github.com/marmeon/marmeon/pull/240
- Warn in marmeon check when the block of AGENTS.md is out of date by @maxeckel in https://github.com/marmeon/marmeon/pull/241
- Add marmeon publish, which copies the migrations of a package into the app by @maxeckel in https://github.com/marmeon/marmeon/pull/242
- Let a console command ask on a terminal, and never without one by @maxeckel in https://github.com/marmeon/marmeon/pull/246
- Declare the migrations of a package as a directory in package.json by @maxeckel in https://github.com/marmeon/marmeon/pull/253
- Let marmeon publish offer what each package lacks, check it and refuse a gap by @maxeckel in https://github.com/marmeon/marmeon/pull/250
- Let the make:*-table commands write every migration of their package by @maxeckel in https://github.com/marmeon/marmeon/pull/251
- Let a service provider declare the migrations its package ships by @maxeckel in https://github.com/marmeon/marmeon/pull/256
- Warn in migrate and migrate:status when a migration changed after it ran by @maxeckel in https://github.com/marmeon/marmeon/pull/260
- Report sql.raw() and sql.lit() with a non-literal argument in marmeon check, silenced only by a comment with a reason by @maxeckel in https://github.com/marmeon/marmeon/pull/263
- Report HTML set from a non-literal value in marmeon check by @maxeckel in https://github.com/marmeon/marmeon/pull/268
- Report changing routes that everyone may call and nothing limits in marmeon check by @maxeckel in https://github.com/marmeon/marmeon/pull/272
- Show in route:list which routes make records public by @maxeckel in https://github.com/marmeon/marmeon/pull/273
- Ship the documentation of the installed version in the marmeon package by @maxeckel in https://github.com/marmeon/marmeon/pull/266
- Add marmeon docs to list and print the pages of the installed version by @maxeckel in https://github.com/marmeon/marmeon/pull/267
- Add make:policy, which writes a policy that allows the owner of a record only by @maxeckel in https://github.com/marmeon/marmeon/pull/262
- Add make:test, which writes a test of a module against the booted app by @maxeckel in https://github.com/marmeon/marmeon/pull/265
- Add make:resource, which writes a module with its table, policy, requests, controllers, pages and test by @maxeckel in https://github.com/marmeon/marmeon/pull/270
- Point the agents block at the documentation of the installed version by @maxeckel in https://github.com/marmeon/marmeon/pull/275
- Report a missing HSTS header in marmeon check when production runs on an https APP_URL by @maxeckel in https://github.com/marmeon/marmeon/pull/278
- Point the agents block at the recipes by @maxeckel in https://github.com/marmeon/marmeon/pull/288
- Stop the start when a renamed environment variable is set by @maxeckel in https://github.com/marmeon/marmeon/pull/291
- Warn when mail is sent from the default address outside development by @maxeckel in https://github.com/marmeon/marmeon/pull/301
- List every environment variable on one page and check the naming rules by @maxeckel in https://github.com/marmeon/marmeon/pull/302
- Report failed jobs, scheduled tasks and commands to the error reporters by @maxeckel in https://github.com/marmeon/marmeon/pull/306
- Report errors of deferred groups, after-response work and terminate hooks to the error reporters by @maxeckel in https://github.com/marmeon/marmeon/pull/321

### Fixes

- Check the statement that runs after a query's own plugins by @maxeckel in https://github.com/marmeon/marmeon/pull/153
- Keep TestApp's constructor out of the public API by @maxeckel in https://github.com/marmeon/marmeon/pull/164
- Order migrations by code point by @maxeckel in https://github.com/marmeon/marmeon/pull/171
- Send log lines to stderr while a command prints JSON by @maxeckel in https://github.com/marmeon/marmeon/pull/183
- Refuse to construct an abstract store when nothing is bound to it by @maxeckel in https://github.com/marmeon/marmeon/pull/223
- End the other sessions when a passkey is removed, and every session when one looks copied by @maxeckel in https://github.com/marmeon/marmeon/pull/228
- Keep the migrations an app has when make:auth --force writes the auth module again by @maxeckel in https://github.com/marmeon/marmeon/pull/259
- Mask sensitive route parameters on the development error page, in last-error.md and in the devtools by the route's pattern by @maxeckel in https://github.com/marmeon/marmeon/pull/264
- Write last-error.md only for requests to a host the development routes answer by @maxeckel in https://github.com/marmeon/marmeon/pull/269
- Mask route parameters in Location and Referer headers by the matched route's pattern by @maxeckel in https://github.com/marmeon/marmeon/pull/274
- Mask passwords that contain @ or / in URLs by @maxeckel in https://github.com/marmeon/marmeon/pull/271
- Answer every unmatched path under /_marmeon/ with 404 before the app's routes by @maxeckel in https://github.com/marmeon/marmeon/pull/276
- Let marmeon docs end quietly when the reader closes the pipe by @maxeckel in https://github.com/marmeon/marmeon/pull/277
- Show the app's node_modules path in marmeon docs from a subfolder by @maxeckel in https://github.com/marmeon/marmeon/pull/280
- Show the host of a redirect to another site in the devtools and error reports by @maxeckel in https://github.com/marmeon/marmeon/pull/282
- Match a route constraint with alternatives as a whole by @maxeckel in https://github.com/marmeon/marmeon/pull/285
- Mask bare tokens in text that names no key by @maxeckel in https://github.com/marmeon/marmeon/pull/304
- Keep a dependency's entry files inside its package by @maxeckel in https://github.com/marmeon/marmeon/pull/307
- Order live-stream sign-in checks and account ends on a monotonic clock by @maxeckel in https://github.com/marmeon/marmeon/pull/310
- Keep the type declarations of a dependency inside its package by @maxeckel in https://github.com/marmeon/marmeon/pull/316
- Close a test app that is ready only after its test ended by @maxeckel in https://github.com/marmeon/marmeon/pull/325
- Compare the work of a sign-up with a taken and a free address in the starter kit's test, not its time by @maxeckel in https://github.com/marmeon/marmeon/pull/326
- Keep the modules comment in bootstrap/app.ts true after make:auth by @maxeckel in https://github.com/marmeon/marmeon/pull/329
- Write the routes file of a new module without an unused parameter by @maxeckel in https://github.com/marmeon/marmeon/pull/330
- Prove equal work in the starter kit's email-change test instead of measuring it by @maxeckel in https://github.com/marmeon/marmeon/pull/313
- Let an untyped middleware pass where a pipeline takes any middleware by @maxeckel in https://github.com/marmeon/marmeon/pull/315

### Documentation

- Define what counts as public API and how unions grow and deprecations work by @maxeckel in https://github.com/marmeon/marmeon/pull/118
- State which versions get fixes and which platforms are supported by @maxeckel in https://github.com/marmeon/marmeon/pull/119
- Document the stored and wire formats, the upgrade that stops every process, and how a mixed fleet behaves by @maxeckel in https://github.com/marmeon/marmeon/pull/197
- Explain in one place how the app knows its schema, and how to deploy new migrations by @maxeckel in https://github.com/marmeon/marmeon/pull/212
- Document what an app implements for authentication by @maxeckel in https://github.com/marmeon/marmeon/pull/222
- Document what @marmeon/auth decides and what the starter kit wires by @maxeckel in https://github.com/marmeon/marmeon/pull/233
- Document the tables a package brings and what a new app gives coding agents by @maxeckel in https://github.com/marmeon/marmeon/pull/243
- Document that the migrations of a package are append-only by @maxeckel in https://github.com/marmeon/marmeon/pull/252
- Add a recipe for a resource with its policy, checked against a starter-kit app by @maxeckel in https://github.com/marmeon/marmeon/pull/279
- Add a recipe for a public page and a form that guests may send by @maxeckel in https://github.com/marmeon/marmeon/pull/283
- Serve the docs of each release line under /docs/&lt;line>/ with its own llms.txt by @maxeckel in https://github.com/marmeon/marmeon/pull/284
- Add a recipe for a background job that retries by @maxeckel in https://github.com/marmeon/marmeon/pull/287
- Build the notes app of Your First App with make:resource by @maxeckel in https://github.com/marmeon/marmeon/pull/289
- Document the filter, page and export kinds of tables as open by @maxeckel in https://github.com/marmeon/marmeon/pull/297
- Fix the helpers of the Controller base class by @maxeckel in https://github.com/marmeon/marmeon/pull/298
- Say what a release candidate promises on the release policy page by @maxeckel in https://github.com/marmeon/marmeon/pull/308
- List every authentication event and which ones can be queued by @maxeckel in https://github.com/marmeon/marmeon/pull/311
- Close the gaps an outside trial found in the routing, authorization, migration and deployment docs by @maxeckel in https://github.com/marmeon/marmeon/pull/331
- Add a recipe for bookings that never overlap by @maxeckel in https://github.com/marmeon/marmeon/pull/332

### New contributors

- @dependabot[bot] made their first contribution in https://github.com/marmeon/marmeon/pull/102

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v0.3.0...v0.4.0

## 0.3.0

### Breaking changes

- End every session of an account with AccountSessions by @maxeckel in https://github.com/marmeon/marmeon/pull/38
- Ask for a fresh second factor before changing an account's factors by @maxeckel in https://github.com/marmeon/marmeon/pull/42
- Bound how long a sign-in, a remember-me cookie and a second-factor proof last by @maxeckel in https://github.com/marmeon/marmeon/pull/41
- Remove the cookie session driver by @maxeckel in https://github.com/marmeon/marmeon/pull/44
- Send the session cookie without Max-Age, so it ends when the browser closes by @maxeckel in https://github.com/marmeon/marmeon/pull/45
- Refuse to store a second factor for a session that ended meanwhile by @maxeckel in https://github.com/marmeon/marmeon/pull/46
- Listen on 127.0.0.1 unless HOST says otherwise by @maxeckel in https://github.com/marmeon/marmeon/pull/61
- Let a passkey confirm sudo mode by @maxeckel in https://github.com/marmeon/marmeon/pull/59
- Stop Vite from loading .env files and VITE_ variables unless asked to by @maxeckel in https://github.com/marmeon/marmeon/pull/81
- Anchor a password sign-in and its remember-me token to the account state it verified by @maxeckel in https://github.com/marmeon/marmeon/pull/76
- Require a confirmed address before an account owns a second factor or passkey by @maxeckel in https://github.com/marmeon/marmeon/pull/91
- Refuse `marmeon start` in development unless the process environment asks for it by @maxeckel in https://github.com/marmeon/marmeon/pull/68
- Close live streams under every key of an `APP_KEY` rotation by @maxeckel in https://github.com/marmeon/marmeon/pull/75
- Cap outstanding uploads per session and in total, and prune expired ones by @maxeckel in https://github.com/marmeon/marmeon/pull/80

### Features

- List an account's sign-ins and let it end one by @maxeckel in https://github.com/marmeon/marmeon/pull/50
- Tell the owner when a copied remember-me cookie is used by @maxeckel in https://github.com/marmeon/marmeon/pull/54
- End every session of every account at once, for the moment after a leak by @maxeckel in https://github.com/marmeon/marmeon/pull/56
- Stop password sign-ins to an account after 100 failures a day by @maxeckel in https://github.com/marmeon/marmeon/pull/92

### Fixes

- Refuse a remember token whose creation time is not a valid date by @maxeckel in https://github.com/marmeon/marmeon/pull/37
- End the thief's session too when a remember-me token is reused by @maxeckel in https://github.com/marmeon/marmeon/pull/39
- End every session when an operator resets an account's second factor by @maxeckel in https://github.com/marmeon/marmeon/pull/40
- Shorten the remember-me grace to 10 seconds and log who reused a cookie by @maxeckel in https://github.com/marmeon/marmeon/pull/47
- Ask for a fresh second factor before changing an account's e-mail address by @maxeckel in https://github.com/marmeon/marmeon/pull/48
- Measure every sign-in window on the app's clock by @maxeckel in https://github.com/marmeon/marmeon/pull/53
- Grant sudo mode only to a password typed for this sign-in by @maxeckel in https://github.com/marmeon/marmeon/pull/52
- Parse repeated form fields and query keys in linear time by @maxeckel in https://github.com/marmeon/marmeon/pull/62
- Keep a file session whose record is read while it is being rewritten by @maxeckel in https://github.com/marmeon/marmeon/pull/57
- Close the live streams of a sign-in that ended elsewhere by @maxeckel in https://github.com/marmeon/marmeon/pull/58
- Fetch client visits and actions from the origin that was checked by @maxeckel in https://github.com/marmeon/marmeon/pull/74
- Collapse leading slashes in derived redirects and refuse dot segments in route parameters by @maxeckel in https://github.com/marmeon/marmeon/pull/93
- Keep secret fields out of remembered and flashed form input by @maxeckel in https://github.com/marmeon/marmeon/pull/97
- Refuse non-http(s) targets in client navigation by @maxeckel in https://github.com/marmeon/marmeon/pull/96
- Read streamed island and deferred data only from their own script blocks by @maxeckel in https://github.com/marmeon/marmeon/pull/67
- Turn a cross-origin redirect of a page request into a full load on the server by @maxeckel in https://github.com/marmeon/marmeon/pull/83
- Keep Vite from serving storage, databases and build output in development by @maxeckel in https://github.com/marmeon/marmeon/pull/77
- Drop `__proto__` keys from JSON bodies and refuse JSON nested deeper than 256 levels by @maxeckel in https://github.com/marmeon/marmeon/pull/78
- Key client rate limits by IPv6 /64 and limit sign-ins per client by @maxeckel in https://github.com/marmeon/marmeon/pull/88
- Revoke a copied remember-me cookie in one statement, so a failure cannot hide the theft by @maxeckel in https://github.com/marmeon/marmeon/pull/65
- Tell the owner of every copied remember-me cookie, however often it rotated since by @maxeckel in https://github.com/marmeon/marmeon/pull/70
- Rehash a password only over the hash that was verified by @maxeckel in https://github.com/marmeon/marmeon/pull/89
- Make every failed sign-in take as long as the slowest stored hash by @maxeckel in https://github.com/marmeon/marmeon/pull/95
- Revoke API and reset tokens by default when ending every session by @maxeckel in https://github.com/marmeon/marmeon/pull/66
- Report a failed passkey confirmation only for an answer that was given by @maxeckel in https://github.com/marmeon/marmeon/pull/69
- Allow a minute of clock skew between servers in sudo and second-factor windows by @maxeckel in https://github.com/marmeon/marmeon/pull/90
- Send at most one account-exists mail per address an hour by @maxeckel in https://github.com/marmeon/marmeon/pull/86
- Check a list's size before its items and bound concurrent item checks by @maxeckel in https://github.com/marmeon/marmeon/pull/71
- Ignore every .env file in new apps and create .env readable by its owner only by @maxeckel in https://github.com/marmeon/marmeon/pull/79
- Fold column and table names in the write and secret guards, and check SET values by @maxeckel in https://github.com/marmeon/marmeon/pull/84
- Redact more secrets in logs and connection descriptions, and escape line breaks by @maxeckel in https://github.com/marmeon/marmeon/pull/85

### Documentation

- List every lifetime of a sign-in in one place by @maxeckel in https://github.com/marmeon/marmeon/pull/43

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v0.2.0...v0.3.0

## 0.2.0

### Breaking changes

- Add two-factor authentication with TOTP and recovery codes by @maxeckel in https://github.com/marmeon/marmeon/pull/16
- Refuse to start when a route does not say who may call it by @maxeckel in https://github.com/marmeon/marmeon/pull/33

### Features

- Add UUIDv7 keys, as primary keys or as public lookup keys by @maxeckel in https://github.com/marmeon/marmeon/pull/14
- Give the starter kit a look of its own by @maxeckel in https://github.com/marmeon/marmeon/pull/15
- Add a middleware that requires two-factor authentication on routes by @maxeckel in https://github.com/marmeon/marmeon/pull/17
- Add passkeys as a second factor and for passwordless sign-in by @maxeckel in https://github.com/marmeon/marmeon/pull/20
- Prove the second factor again with a passkey by @maxeckel in https://github.com/marmeon/marmeon/pull/24
- Add two-factor authentication pages to the starter kit by @maxeckel in https://github.com/marmeon/marmeon/pull/26
- Add passkeys to the starter kit by @maxeckel in https://github.com/marmeon/marmeon/pull/27
- Let route groups authorize their routes, and mark open ones with `everyone` by @maxeckel in https://github.com/marmeon/marmeon/pull/29

### Fixes

- Give the starter kit's tests time on a busy machine by @maxeckel in https://github.com/marmeon/marmeon/pull/11
- Stop sharing the user's id with every page of the starter kit by @maxeckel in https://github.com/marmeon/marmeon/pull/12
- End new apps' page titles with the app's name by @maxeckel in https://github.com/marmeon/marmeon/pull/13
- Prune expired entries from the memory cache as it writes by @maxeckel in https://github.com/marmeon/marmeon/pull/21
- Expect the public profile id in the two-factor test by @maxeckel in https://github.com/marmeon/marmeon/pull/23
- Post the web app's two-factor forms even before hydration by @maxeckel in https://github.com/marmeon/marmeon/pull/25
- Send only the fields a profile page shows to other users by @maxeckel in https://github.com/marmeon/marmeon/pull/32
- Stop writing an `authorize` that always says yes to type a controller's context by @maxeckel in https://github.com/marmeon/marmeon/pull/31

### Documentation

- Add a guide that builds a small app step by step by @maxeckel in https://github.com/marmeon/marmeon/pull/19
- Say on the website whom Marmeon is for, and link the community by @maxeckel in https://github.com/marmeon/marmeon/pull/35

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v0.1.3...v0.2.0

## 0.1.3

### Fixes

- Ship the starter kit in German as well as English by @maxeckel in https://github.com/marmeon/marmeon/pull/4
- Sign out without making Chrome clear its whole disk cache by @maxeckel in https://github.com/marmeon/marmeon/pull/5
- Switch the language without clearing the browser's cache by @maxeckel in https://github.com/marmeon/marmeon/pull/6

### Documentation

- Link every package to its docs on marmeon.com and ship its changelog by @maxeckel in https://github.com/marmeon/marmeon/pull/3

### New contributors

- @maxeckel made their first contribution in https://github.com/marmeon/marmeon/pull/3

**Full Changelog**: https://github.com/marmeon/marmeon/compare/v0.1.2...v0.1.3

## 0.1.2

### Patch Changes

- Updated dependencies [40e296c]
  - @marmeon/encryption@0.1.2
  - @marmeon/auth@0.1.2
  - @marmeon/devtools@0.1.2
  - @marmeon/http@0.1.2
  - @marmeon/live@0.1.2
  - @marmeon/mail@0.1.2
  - @marmeon/notifications@0.1.2
  - @marmeon/queue@0.1.2
  - @marmeon/scheduler@0.1.2
  - @marmeon/server@0.1.2
  - @marmeon/session@0.1.2
  - @marmeon/storage@0.1.2
  - @marmeon/database@0.1.2
  - @marmeon/core@0.1.2

## 0.1.1

### Patch Changes

- f56608b: Publish every package through the release workflow, with npm provenance.
- Updated dependencies [f56608b]
  - @marmeon/auth@0.1.1
  - @marmeon/core@0.1.1
  - @marmeon/database@0.1.1
  - @marmeon/devtools@0.1.1
  - @marmeon/encryption@0.1.1
  - @marmeon/http@0.1.1
  - @marmeon/live@0.1.1
  - @marmeon/mail@0.1.1
  - @marmeon/notifications@0.1.1
  - @marmeon/queue@0.1.1
  - @marmeon/scheduler@0.1.1
  - @marmeon/server@0.1.1
  - @marmeon/session@0.1.1
  - @marmeon/storage@0.1.1

## 0.1.0

### Minor Changes

- The first release (0.1.0): every package of the framework — the application kernel with constructor injection, the router, the
  page protocol and the React adapter, sessions, auth, the data layer, mail, queues, the scheduler, storage, live props, i18n, the
  devtools and OpenTelemetry — together with `create-marmeon`, all at one version.

### Patch Changes

- Updated dependencies
  - @marmeon/auth@0.1.0
  - @marmeon/core@0.1.0
  - @marmeon/database@0.1.0
  - @marmeon/devtools@0.1.0
  - @marmeon/encryption@0.1.0
  - @marmeon/http@0.1.0
  - @marmeon/live@0.1.0
  - @marmeon/mail@0.1.0
  - @marmeon/notifications@0.1.0
  - @marmeon/queue@0.1.0
  - @marmeon/scheduler@0.1.0
  - @marmeon/server@0.1.0
  - @marmeon/session@0.1.0
  - @marmeon/storage@0.1.0
