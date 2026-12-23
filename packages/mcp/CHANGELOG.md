# @marmeon/mcp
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
