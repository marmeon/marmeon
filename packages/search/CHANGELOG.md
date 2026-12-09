# @marmeon/search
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
