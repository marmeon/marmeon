# @marmeon/chat-notifications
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
