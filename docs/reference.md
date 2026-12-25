# Reference

Everything below is exported from `@kontourai/telltale` (`src/index.ts`).

## TelltaleHost

`new TelltaleHost({ clock?, state?, logger?, types?, random?, maxHops? })`

| Option | Default | Meaning |
| --- | --- | --- |
| `clock` | `SystemClock` | Time and timers. Tests use `ManualClock`. |
| `state` | `InMemoryStateStore` | Source bookkeeping (cursors, last-seen values). |
| `logger` | silent | `{ info, warn }`; every line is redacted first. |
| `types` | none | Extra source types by name, beside `webhook`, `github-poll`, `github-webhook`, `folder`. |
| `random` | `Math.random` | Poll jitter source. |
| `maxHops` | 8 | Reaction depth past which an emit is dropped. |

| Method | Does |
| --- | --- |
| `registerType(name, type)` | Adds a source type. A taken name is refused. |
| `types()` | Registered type names. |
| `plan(type, options)` | What adding would do, without adding. Secret options masked, and a copy of a secret anywhere else in the plan redacted. Throws for what cannot work. |
| `add({ id, type, options?, trust?, bindings? })` | Registers a source. `trust` defaults to `untrusted`. Does not start it. |
| `subscribe(id, subscriber)` | Starts the source on the first subscriber. Resolves to `{ unsubscribe() }`. Rejects, subscribing nothing, if it cannot start, or if `close()` or `remove()` ran while it was starting. `unsubscribe()` called from inside a subscriber of the same source resolves once the stop has begun; the current look finishes after the subscriber returns. |
| `receive(id, request)` | Hands a request to a receiving source. Resolves to a `ReceiveResult`. |
| `remove(id)` | Stops and unregisters. State stays, keyed by configuration. |
| `info(id)`, `list()` | `SourceInfo`: id, type, trust, options (secret options masked, other copies of secrets redacted), subscriber count, status. |
| `status(id)` | `SourceStatus` (below). |
| `close()` | Stops every source, including one still starting (its `api.signal` is aborted; a start that finishes afterwards never runs) and one already stopping. Resolves once every source drained: current looks and requests finished, stop functions ran. Refuses requests while it runs. |
| `secrets` | The `SecretRegistry`. `secrets.add(value)` redacts a value of your own. |

A subscriber is a function `(event) => void | Promise<void>` or an object
`{ event(e), refusal?(r) }`.

### SourceStatus

`{ state: "stopped" | "starting" | "running" | "failing", startedAt?, lastLookAt?, lastOkAt?, failingSince?, failures, error?, note?, emitted, refused }`

`error` is a source-authored `SourceError` message or `"unexpected failure"`.

### ReceiveResult

`{ accepted: true, status: 202, event }` or
`{ accepted: false, status, reason, retryable, retryAfterSeconds? }`.

## TelltaleEvent and Refusal

See [design: the event](design.md#the-event). A `Refusal` is
`{ sourceId, reason, dedupKey?, at }`.

## Writing a source type

```ts
const type: SourceType = {
  summary: "one line",
  options: { token: { type: "string", secret: true, description: "..." } },
  plan(o) { return { options: o, does: ["..."], opens: true }; },
  start(api) {
    api.poll("1m", async (signal) => {
      const value = await look(signal);
      const was = await api.changed(value);
      if (was) await api.emit("changed", { value }, { dedupKey: `v:${value}` });
    });
  },
};
host.registerType("my-type", type);
```

`SourceApi`: `id`, `type`, `options`, `bindings`, `clock`, `log`, `signal`,
`state.{get,set,delete}`, `emit(name, payload, { dedupKey, deliveryId?, occurredAt?, cause? })`,
`refuse(reason, { dedupKey? })`, `poll(every, look)`, `changed(value, slot?)`,
`keep(name, create)`, `secret(value)`, `status(note)`, `onReceive(handler)`, `onStop(fn)`.

`changed()` inside a look remembers the new value only when the look succeeds,
so a change whose delivery failed is seen again at the next look. `keep()`
returns an object that lives as long as the registration, across
unsubscribe and resubscribe: the place for guards whose memory must outlast a
subscription.

Errors: `SourceError` (fixed text that may reach a status line),
`SourceStoppedError` (emit after stop), `DeliveryError` (a subscriber threw).

Option kinds: `string`, `number`, `boolean`, `string[]`, `object`. Unknown
options are refused; `secret` options must be strings of at least 8
characters.

## webhook

Options: `scheme` (`signed-timestamp` | `signed-body` | `bearer`), `secret`
(at least 32 characters, or bind `credentials`), `headers` (`token`,
`timestamp`, `nonce`, `signature`, `delivery`), `windowSeconds` (300),
`retentionHours` (168), `maxBodyBytes` (262144), `keepHeaders`,
`perCredentialPerMinute` (60), `unauthenticatedPerMinute` (300).

Bindings: `credentials: WebhookCredentials`, `replay: ReplayLedger`,
`audit: WebhookAudit`, `budget: UnauthenticatedBudget`.

Default headers: `signed-timestamp` uses `x-telltale-timestamp`,
`x-telltale-nonce`, `x-telltale-signature`, and `x-telltale-token` for the
credential id when `credentials` is bound; `signed-body` uses
`x-hub-signature-256` and `x-github-delivery`; `bearer` uses `authorization`.
Without a token header the credential id is the source id.

Event `received`: `{ credentialId, body, headers }`. `body` is the parsed JSON
(strict UTF-8), else `{ text }`, else `{ bytes: <length> }`. `deliveryId` is the
delivery header when one is configured: transport metadata, never identity.

Replay identity comes only from what the credential authenticated:

| Scheme | Replay key | Kept | `dedupKey` |
| --- | --- | --- | --- |
| `signed-timestamp` | (credential, timestamp, nonce) | until the request is stale | `request:<digest>` |
| `signed-body` | (credential, digest of the signed body) | `retentionHours` | `request:<digest>` |
| `bearer` | (credential, delivery id) when a delivery header is configured: folds duplicates, no replay protection | `retentionHours` | `delivery:<digest>`, else a random `request:<digest>` |

Reasons (`WEBHOOK_REFUSAL_REASONS`): `disabled` 403, `unknown_token` 401,
`revoked_token` 403, `malformed_request` 400, `stale_timestamp` 403,
`invalid_signature` 403, `replay` 403, `rate_limited` 429,
`policy_unavailable` 403, `delivery_failed` 503; plus host-level
`not_listening` and `unknown_source` 404.

Guards: `InMemoryReplayLedger(maxEntries = 10000)` (throws
`ReplayLedgerFullError` when full of live keys), `InMemoryWebhookAudit(maxEntries = 256)`,
`FailureBudget(maxFailures, windowMs)`, `AttemptLimiter(maxAttempts, windowMs, maxTracked)`,
`MIN_WEBHOOK_SECRET_LENGTH` (32). Unbound, the replay ledger, audit, limiter
and budget are kept with the registration (`api.keep`), so an unsubscribe
resets none of them; `remove()` drops them.

`ReplayLedger`: `reserve(key, expiresAt, now)` → `{ outcome: "reserved", token }`
or `{ outcome: "replayed" }`, atomic per key; `extend(key, token, expiresAt, now)`
while delivery runs; `commit(key, token, now)` once every subscriber took the
event; `release(key, token, now)` when delivery failed, so the same request
can be sent again. `extend`, `commit` and `release` act only when the token
still owns the key, atomically with that check, and return whether they did.
A reserved or delivered key refuses another `reserve`. `expiresAt` is the
first instant the key is free again: keep it while `now < expiresAt`. Throw
when you cannot decide (the request is refused `policy_unavailable`).
Every operation must settle; bound them in your adapter, since a stop waits
for a pending `commit` or `release`. `ReplayReservation` is the type `reserve`
returns. Within one host a second identical request is refused `replay` while
the first is being delivered, whatever the ledger says; hosts sharing a
ledger need one that fences.

`UnauthenticatedBudget`: `admit(now)` before any work on a request (false:
refuse it, no lookup), `release()` once that request authenticated or ended,
`fail(now)` per refusal. Requests in flight count against the budget, until
they authenticate or the source stops; give your body reader a deadline. A
consumer that refuses a request Telltale accepted calls `fail` too.
`FailureBudget` adds `failures(now)`, `inflight` and `tripped(now)`.

## github-poll

Options: `repository` (required, `owner/repo`), `every` (`"1m"`–`"24h"`,
default `"5m"`), `reports` (`"workflow_runs"`, the default, `"issues"` or
`"pull_requests"`), `workflowFiles` (at most 4), `token` (secret), `backfill`
(false), `maxEventAgeHours` (72). `workflowFiles` and `backfill` apply to
workflow runs only and are refused with another `reports`. Binding: `fetch`.
One source reports one kind; add a source per kind.

| `reports` | Event | `dedupKey` | `occurredAt` | Payload |
| --- | --- | --- | --- | --- |
| `workflow_runs` | `workflow_run.completed` | `workflow_run:<id>:<attempt>:completed` | the run's `updated_at` | the `GITHUB_WORKFLOW_RUN_FIELDS` present on the run: `repository`, `workflow.path`, `run.id`, `.run_attempt`, `.event`, `.conclusion`, `.head_sha`, `.html_url`, `.cross_repository`, and when present `.head_repository`, `.head_repository_id` and (only when `.cross_repository` is `"false"`) `.head_branch` |
| `issues` | `issue.opened` | `issue:<id>:opened` | the issue's `created_at` | `GITHUB_ISSUE_FIELDS`: `repository`, `issue.id`, `issue.number`, `issue.html_url`, `issue.author_association`, `issue.created_at` |
| `pull_requests` | `pull_request.opened` | `pull_request:<id>:opened` | the pull request's `created_at` | `GITHUB_PULL_REQUEST_FIELDS`: `repository`, `pull_request.id`, `.number`, `.html_url`, `.author_association`, `.created_at`, `.draft`, `.head_sha`, `.cross_repository`, and when present `.base_ref` and `.head_repository_id` |

Every payload value is a string (`draft` and the `cross_repository` of each
are `"true"` or `"false"`). `<id>` is GitHub's global id, not the number in the
repository, so a webhook delivery of the same happening has the same key.

For workflow runs:

- **Which runs are accepted is as in 0.1.0 and 0.1.1**, with one exception:
  the configured `repository` is compared with GitHub's without regard to
  ASCII case, and the event's `repository` and page URL are GitHub's spelling.
  Only ASCII letters are folded: a character that merely lower-cases to one is
  not that letter. The source and `listGitHubWorkflowRuns` accept a name whose
  two parts start and end with a letter or digit. A `head_repository` that is
  not `null` and has no bounded-text `full_name` is refused as
  `malformed_request`, as before.
- **The head repository** is said three ways. Match on the first two; the
  third is a name the fork's owner chose:
  `run.head_repository_id`, its numeric id as a decimal string, absent unless
  it is a positive safe integer; `run.cross_repository`, `"false"` only when
  that id and the polled repository's own (`repository.id` of the run) are both
  positive safe integers and equal, and the head repository's `full_name` is
  this repository's name without regard to case, and `"true"` in every other
  case (a deleted fork, another name, and a missing id on either side: a run
  from the repository itself whose payload lacks an id is reported as
  `"true"` and carries no branch). This is proved from own data only: each of
  the run's two repository objects must give its name and id as plain own
  members, as parsed JSON does; a name or id behind a getter, an inherited
  member or a proxy is no proof and gives `"true"`; and `run.head_repository`, the name, only when it is an `owner/repo`:
  an owner of letters, digits, `_` and `-` (at most 39), a repository of
  letters, digits, `.`, `_` and `-` (at most 100, not `.` or `..`). A name that
  fails is left out, never rewritten, and the run is still reported.
- **`run.head_branch`** is present only when `run.cross_repository` is
  `"false"`: a fork's owner writes its branch name, and a fork may name its
  branch `main`. A fork's run carried it in 0.1.0 and 0.1.1.
- **For a consumer:** match on `run.cross_repository` or
  `run.head_repository_id`, never on a fork's name or branch. `run.head_branch`
  is there only for runs from the repository itself.
- **The trust model.** GitHub's API is trusted for what it reports. The
  untrusted party is a fork's owner or an outside contributor, who choose
  strings GitHub passes through (names, branches). Input is parsed JSON. What
  the source stores is written by this library into the consumer's own store:
  a damaged record stops the source rather than cause a repeat, but a caller
  that hands in getters or proxies in process is not an attacker.
- **What the listing and the step do.** `listGitHubWorkflowRuns` does not read
  `total_count` (it counts every run of the repository, not the page) or the
  `Link` header: a listing is `partial` when its page is full, as many runs as
  were asked for. `githubPollStep` returns every valid fresh run on the page
  every look, and never leaves one out because of the cursor: the page is the
  newest-created runs and the cursor a time on `updated_at`, so a fresh run can
  show up late with a time before the cursor. The cursor leaves out only
  refused rows (stale, malformed, another repository) older than the cursor
  less the overlap. After every look that did not fail, `partial` or not, the
  cursor is the newest of the previous cursor, the newest accepted run and
  `observedAt − maxEventAgeMs`: a number, never lower, and a refused run never
  moves it. (The source stores it only when none is stored or an accepted run
  moved it, and gives the step the newer of that and the bound at every look.) A look is `partial` when some page is full and its oldest run is
  newer than both the previous cursor and the freshness bound: fresh runs not
  yet seen may lie beyond the page. That describes this look only. **A
  consumer that calls the step itself** must dedupe on the semantic key for as
  long as it can, and store the cursor after `ok` and after `partial`.
- **What the source remembers: each delivered run, for good.** One state key
  per run id, `run:<id>`, whose value is the ascending array of the attempts
  delivered. Before an event for `(id, attempt)` is emitted the source reads the
  record and emits nothing if the attempt is in it; after a successful emit
  (every subscriber took it) it writes the array with the attempt added.
  Records are never deleted and never rewritten except to add an attempt:
  there is no `seen` map, no forgetting by time and no limit on how many are
  kept. **An attempt whose record is stored is never emitted again**, whatever the clock does, however the page changes, across restarts. The record is stored after the emit, so delivery is at least once: an attempt whose record's write fails after every subscriber took it has no record and is emitted again. A record is also written without an emit at the baseline and on the upgrade look, below; across an upgrade from 0.1.0, 0.1.1 or 0.1.2 the promise is the narrower one under "An older store". A fresh valid run on the page with no record is emitted, except on those two looks. Within one look a key is
  handled once: when two listings hold the run, or one run with two times,
  the valid copy with the newest `updated_at` is the one.
- **The `poll` record** is `{ v: 3, cursor, refused }`. `cursor`
  is the step's: written when none is stored yet or when an attempt newly
  recorded in this look (emitted, or recorded silently at the baseline or the
  upgrade look) is newer than the stored cursor and the bound. A known attempt
  that comes back with a newer `updated_at` changes nothing and writes
  nothing. It is not rewritten for the sake of the freshness bound, which moves with
  the clock and is applied at every look (the step gets the newer of the stored
  cursor and the bound, as in 0.1.1). `refused` holds the
  refusals already reported (same reason and run time: once), each kept only
  while its key is on a listing of this look; one on no listing is dropped, and
  no time is involved. `refused` is changed, added to and dropped from, only by
  a look in which every emit succeeded: a failed look writes no refusal (the refusals it reported are reported again at the next look) and leaves the stored `poll` record as it was, except that an upgrade look's commit, once written, stays. The memory the source holds between looks is bounded by one page.
- **The first look** with no `poll` record, without `backfill`, is the baseline:
  every valid run on the page is recorded as delivered without being emitted.
  A baseline look that fails before its `poll` record is written is followed by another baseline look, on the page it then sees; the records the failed one wrote stay, so a run it recorded is not emitted when it comes back.
  With `backfill`, fresh runs are emitted and recorded.
- **A subscriber that rejects an event** leaves that run without a record, so it is emitted again on a later look where it is on the page, valid and still fresh (at least once). The records of runs
  delivered earlier in the same look are written before the failure goes on.
- **An older store.** A `poll` record with no `v` was written by 0.1.0, 0.1.1
  or 0.1.2, which forgot delivered keys below their cursor less the overlap
  while those runs could still be fresh and on the page. The first look that
  finds one is the upgrade look, and it does these in this order: (1) validate
  everything (the old record, and the record of every run id on the raw pages
  and of every old key): nothing is written before this passes; (2) carry every
  attempt in the old `seen` into its `run:<id>` record (facts; a failure here
  leaves the old `poll` record in place, and the next look starts again from
  1); (3) write the `poll` record as `v: 3`, with the cursor the step computed
  for this look: **this is the commit**, and from here on the old store is not
  consulted again, in this look or any later one; (4) write the silent
  records: each valid run with no record whose newest valid copy has an
  `updated_at` older than `max(old cursor, observedAt − maxEventAgeMs) −
  CURSOR_OVERLAP_MS` is recorded as delivered without being emitted (an old
  record whose cursor has no number leaves nothing out); (5) deliver the rest as
  in any look. On the looks after the one that commits, nothing is recorded silently and there is no upgrade look to repeat. If the committing look fails part-way, what it had written stays: the commit, and any silent record already written (which leaves that run out for good, as intended). A run left without a record (a rejected event, or a silent record whose write failed) is emitted on any later look where it is on the page, valid and still fresh, by the ordinary rule. Before the commit (a failed carry, or a failed commit write) the next look is a full upgrade look on the page it then sees: what is left out is decided by the look that commits, so a run that arrived in between and is older than the old cursor less the overlap is left out, as the old version would have left it out on that look. **An attempt the old store still remembers is never delivered again. On an upgrade look that completes, for runs that both versions admit, the source emits exactly the runs the old version would have emitted on that look.** Limits: (a) a run the old version delivered and had already forgotten, and that gets no record on the upgrade look (it is absent from the page, invalid or stale then), is emitted once more if it later appears on the page valid and fresh; nothing of the old store is kept to tell it from a run never seen. (b) A run the old version would have delivered again on that look (its `updated_at` changed, or the clock was set back) is delivered again. (c) 0.1.0 and 0.1.1 refused a repository whose configured name differs from GitHub's only by case; from 0.1.2 on such runs are admitted, so the comparison with those two versions holds for rows both admit.
- **Damaged state stops the look**, with "the stored poll state is damaged",
  before anything is delivered: a `poll` record that is not a plain object
  with own data members of the shapes above (`v` absent, for an old record,
  or 3, and then with a cursor that has a finite `cursorMs`; finite numbers where numbers are expected, negative and pre-epoch
  times included; refusals that are `{ as: string, at: number }` under keys
  under keys whose run id and attempt are each a canonical positive safe
  integer or the `invalid` of a row without one; no `legacyBefore`, which no
  release wrote), or a `run:<id>` that is not a plain, non-empty array of
  positive safe integers in ascending order with no repeat. A map is read over its own keys, so an own key named `__proto__` is
  seen and refused, and the old `seen` must hold only keys of the form
  `workflow_run:<id>:<attempt>:completed`, with a canonical positive safe
  integer for each. Before anything is delivered or written the `run:<id>`
  record of every run id on the raw pages of the look (stale and refused rows
  included) and of every key the old record held is read and checked.
- **Limits.** Runs that never appear on page one are never seen, as before. An
  old record whose cursor has no number leaves nothing out at the upgrade look:
  runs its version forgot are delivered once if they are fresh and on the page.
  Delivery is at least once on a subscriber or store failure. Storage grows
  by one small record per delivered run and is not pruned; a host that wants
  to bound it chooses what to delete knowing that a deleted record lets that
  run be delivered again while it is fresh and on the page.
- **For a host:** expect one `run:<id>` key per run with an attempt recorded,
  a few bytes each (the attempts), under the source's state prefix, plus one
  `poll` key. A record is written for every attempt recorded, including those
  recorded silently at the baseline (every valid run on the first page) and at
  the upgrade look, not only for emitted ones. The `poll` record is written
  when the cursor is first stored, when a newly recorded attempt moves it, when
  a refusal is reported or dropped by a successful look, and on upgrade. A look
  that delivers nothing, records nothing and changes no refusal writes nothing
  at all, as in 0.1.1, on an empty page as well as on a page of known runs.
- The note after a `partial` look is "the last look may have missed runs beyond
  the page"; the next complete look clears it.

For issues and pull requests:

- **Repository grammar.** `owner/repo`, each part letters, digits, `.`, `_`
  and `-`, at most 100 characters, neither `.` nor `..`. It applies to the
  configured repository and to the name GitHub returns of it. The configured
  name is matched without regard to case, and the event's `repository` is
  GitHub's spelling.
- **Never carried:** the title, body, labels, a `login`, the head branch
  name, the head repository's name or its owner's.
- **The head repository** is `pull_request.head_repository_id`, GitHub's
  numeric id as a decimal string, left out when the fork was deleted; and
  `pull_request.cross_repository`, `"true"` when that id is not the base
  repository's or the head repository is gone.
- **`pull_request.base_ref`** is carried when it is letters, digits, `.`,
  `_`, `-`, `/`; starts with a letter or digit; is at most 100 characters;
  has no `..` or `//`; and does not end in `/` or `.lock`. Otherwise it is
  left out. A conservative filter, not Git's rule for a ref.
- **Refusals:** `malformed_request`, `wrong_repository`, `stale_event`, each
  reported once per item. A `created_at` more than a day ahead of the clock
  is `malformed_request`. A number whose answer was not that item, and an
  item whose key was already given in the same look, is one
  `malformed_request` refusal with `dedupKey`
  `issue:<owner/repo>#<number>:unreadable` (or `pull_request:…`).
- **The first look is the starting point** and reports nothing. What the
  repository already holds is not reported later either, for every item the
  first look reached: the newest page, and up to 30 numbers above it (2
  without a token), where issues transferred in can lie unlisted. No clock decides what is new: the source keeps
  one number, below which everything is done.
- **Every number is classified, in ascending order.** Nothing is skipped: a
  burst is caught up over later looks, oldest first, and the status note
  says `catching up: <n> numbers behind` meanwhile. The `issues` source
  passes pull requests and the `pull_requests` source passes issues without
  a word.
- **An issue transferred in** from another repository takes the next number
  and keeps its old creation time, so GitHub never lists it as newest. Each
  look therefore also asks for the numbers above the newest item, until 10
  in a row are not items (1 without a token). A transferred item is found
  when it is within that many numbers above the newest item, or as soon as
  anything newer is opened.
- **Delivery to subscribers is at least once.** An item counts as taken only
  when every subscriber took it; when one fails, the look is retried from
  that item and a subscriber that had taken it gets it again, with the same
  `dedupKey`. Dedupe on `dedupKey`.
- **An item that is not taken before it passes the freshness bound is
  refused as stale, once.** Nothing is remembered about an observation that
  was not taken: its number is read again and classified against the clock
  again. `maxEventAgeHours` (72 by default) is therefore also how long a
  subscriber may be failing before what it missed arrives as `stale_event`
  refusals instead of events.
- **The token** must be allowed to read issues, for either stream, and pull
  requests as well for `pull_requests`: both streams find the numbers
  through the issues endpoints. Omit it for a public repository.
- **A look costs** 11 requests when nothing is new, 2 without a token. With
  new numbers it adds one to confirm the newest number and one to read the
  repository, and calls for the numbers the newest page does not hold and
  for describing pull requests, out of an allowance of 30 calls a look with
  a token and 2 without: 33 and 5 requests when the allowance is used up,
  and never more than 35 and 7. The allowance counts calls, not numbers: a
  number on the page costs none, a pull request on neither page two.
- **A look fails,** with its own fixed `error` in the status:
  - a failed request, named by what was asked for and nothing the response
    said: `GitHub did not accept the credential for the issues listing` (a
    401), `GitHub answered HTTP 403 for the issues listing`, `GitHub did not
    answer in time for an issue`, and the like, for `the issues listing`,
    `the pulls listing`, `an issue`, `a pull request` or `the repository`.
    A 403 and a 429 are failures like any other, not refused credentials.
    What was read before it has been delivered and kept.
  - `the repository is not the one this source started with; clear its state
    to start again`: the name now stands for another repository (deleted and
    created again). Nothing is reported and the stored cursor is kept.
  - `the stored cursor is not this source's; clear its state to start again`.

Functions, workflow runs: `normalizeGitHubWorkflowRun(run, { repository, receivedAt, maxEventAgeMs? })`,
`listGitHubWorkflowRuns({ repository, workflowFile?, token?, perPage?, signal?, fetch? })`,
`githubPollStep({ listings, cursor, repository, observedAt, maxEventAgeMs? })`,
`workflowRunSemanticKey(id, attempt)`.

Functions, issues and pull requests:

- `normalizeGitHubIssue(issue, { repository, receivedAt, maxEventAgeMs? })` and
  `normalizeGitHubPullRequest(pullRequest, { ...same })` return
  `{ kind: "event", semanticKey, number, fields, createdAtMs }` or
  `{ kind: "refused", reason, semanticKey, number?, createdAtMs? }`
  (`GitHubItemNormalization`). The pull request is the object the pulls
  endpoints return. `receivedAt` only classifies: `created_at` older than
  `maxEventAgeMs` is `stale_event`, more than a day ahead is
  `malformed_request`.
- `listGitHubIssues({ repository, token?, cursor?, signal?, fetch? })` and
  `listGitHubPullRequests({ ...same })` return `GitHubItemListing`:
  - `{ kind: "items", top, numbers, repositoryId?, stopped?, detail? }`.
    - `top`: the highest number found to be an item, by the newest page of
      the issues listing (confirmed by a read of that number) and by the
      look above it; 0 for none. A pull request that was found and could
      not be described yet counts: the reading stopped before it, and the
      step is behind by it.
    - `numbers`: one reading (`GitHubNumberReading`) for each number from
      the cursor's watermark up to `top`, in order and without a hole, as
      far as the reading got; empty without a cursor.
    - `repositoryId`: GitHub's id of the repository, read by name as the
      last request. Present at a baseline, whenever `numbers` is not empty,
      and when `top` is below the watermark.
    - `stopped`: `budget`, `unauthorized` or `unavailable`, when the reading
      ended early; `detail` says which request failed.
  - A reading is `{ number, found, item? }`. `found` is `issue` or
    `pull_request` (with `item`, the row cut down to the plain members the
    normalizers read, when it is of the stream asked for); `nothing` (GitHub
    answered 404, 410 or 301 for the number); or `unreadable` (it answered
    200 with something that is not that item).
  - `{ kind: "failed", outcome, detail }` when nothing can be believed: the
    newest page could not be read, a baseline's newest number could not be
    confirmed or it could not look above the top, or the repository did not
    answer as this repository. `unauthorized` for a 401, `unavailable`
    otherwise. `detail` is fixed text naming the request, such as `GitHub
    answered HTTP <status> for the issues listing`, never the response's
    words.
  - Requests, in order:
    1. the newest page of the issues listing;
    2. one read of its highest number, when that is above the watermark (a
       number that does not answer as itself is dropped and the next
       tried, three at most). When none is confirmed, the numbers are asked
       for upward from the watermark instead (step 4), no row of the page
       is believed, and step 5 is always made;
    3. one for each number up to `top` that the page does not hold; for
       pull requests one page of the pulls listing and one request for each
       pull request it does not hold;
    4. the numbers above `top`, until 10 in a row are not items (1 without
       a token);
    5. the repository, when there is a `repositoryId` to return.

    Steps 3 and 4 share an allowance of 30 calls with a token and 2
    without. It counts calls, not numbers: a number the page holds costs
    none, and a pull request neither page holds costs two.

    | One poll | With a token | Without |
    | --- | --- | --- |
    | Nothing new (steps 1 and 4) | 11 requests | 2 |
    | Nothing new, and the newest page ends below the watermark (steps 1, 4 and 5) | 12 | 3 |
    | New numbers, all on the newest page | 13 (14 for pull requests) | 4 (5 for pull requests) |
    | The allowance used up | 33 | 5 |
    | The most a poll can ask (three reads in step 2, the allowance, step 5) | 35 | 7 |

  - Each request has a ten-second deadline and gives way to `signal`; a
    body that never arrives ends there, as `unavailable`, and a response
    that arrives after `signal` fired is cancelled unread. No body is left
    locked. A `fetch` that ignores its signal may keep its own request
    open after the lister has answered. A page may be
    64 MiB, a single item 2 MiB.
  - The token needs read access to issues; `listGitHubPullRequests` also
    needs read access to pull requests.
  - A repository outside the grammar throws; a cursor the step would refuse
    returns an empty listing without a request.
- `githubCreatedPollStep({ resource, listing, cursor, repository, observedAt, maxEventAgeMs? })`,
  `resource` `"issue"` or `"pull_request"` (`GitHubCreatedResource`), returns
  `{ outcome, observations, cursor, behind?, detail? }` (`GitHubCreatedPollStep`).
  - `cursor` (`GitHubCreatedPollCursor`) is
    `{ resource, repository, repositoryId, watermark }`: the stream; the
    configured repository in lower case; GitHub's id of that repository, a
    positive safe integer; and a non-negative safe integer (`-0` is taken
    for `0`). In that
    repository every number at or below the watermark has been classified,
    and if it was an item of the stream it has been handed on.
  - A cursor is accepted only as a plain record (prototype
    `Object.prototype` or none) with exactly those four own members, all
    plain data and all enumerable. No getter or proxy trap is run to find
    out.
  - `outcome`:
    - `ok`: every number up to `top` was classified. That includes a
      `top` below the watermark, in the same repository: the newest item
      was deleted or transferred away after it was handed on, nothing is
      new, and the cursor is unchanged;
    - `partial`: the lister's allowance of calls ran out first;
    - `unauthorized` or `unavailable`: a request failed, or the listing
      does not say which repository it read where that is needed (readings,
      or a `top` below the watermark, without a `repositoryId`). `detail`
      says which;
    - `repository_changed`: the listing's `repositoryId` is not the
      cursor's. Nothing was done and the cursor is unchanged;
    - `invalid_cursor`: the cursor is not one for this resource and
      repository. Nothing was done, and `cursor` is the very value passed
      in.

    On the first four the observations are real and the returned cursor is
    the one to store once they are handled. On every outcome but
    `invalid_cursor` the returned cursor is a new plain record that is
    unchanged by `JSON.parse(JSON.stringify(cursor))`.
  - With an `undefined` cursor the step is the baseline: no observations, a
    watermark of `top` and the listing's `repositoryId`.
  - `observations` (`GitHubItemObservation`, a normalization that always has
    its `number`): lowest number first, one for each item of the stream and
    one refusal for each unreadable number. No `semanticKey` occurs twice: an
    item that would repeat one is a `malformed_request` refusal under
    `issue:<owner/repo>#<number>:unreadable`.
  - The watermark returned is the number of the last reading taken, never
    above `top`: numbers that were not items above the highest item are not
    passed.
  - `observedAt` only classifies, and is asked again each time a number is
    read: an observation that was not handled before its item passed
    `maxEventAgeMs` comes back as a `stale_event` refusal.
  - `behind`: how many numbers up to `top`, the highest number known to be
    an item, are still to be classified; 0 when caught up; absent when nothing of the listing was taken.
  - A `repository` outside the grammar throws.
- `githubCreatedCursorAfter(cursor, observation)` returns the cursor to store
  once `observation` has been durably handled: the same stream and
  repository, with the watermark at the observation's number. Store it after
  each observation; store the step's own cursor after the last.
- `issueSemanticKey(id)`, `pullRequestSemanticKey(id)`.

Constants: `CURSOR_OVERLAP_MS`, `DEFAULT_MAX_EVENT_AGE_MS`,
`MAX_PINNED_WORKFLOW_FILES`, `WORKFLOW_RUN_COMPLETED`, `ISSUE_OPENED`,
`PULL_REQUEST_OPENED`, `GITHUB_WORKFLOW_RUN_FIELDS`, `GITHUB_ISSUE_FIELDS`,
`GITHUB_PULL_REQUEST_FIELDS`.

## github-webhook

First-class GitHub push webhook source (`githubWebhookSourceType`). Verifies
GitHub `X-Hub-Signature-256` (`sha256=<hex>`) over the raw body bytes in
constant time, checks `X-GitHub-Event` and `X-GitHub-Delivery` (carried as
`deliveryId`, never as replay identity), integrates the `webhook-guards`
collaborators (replay ledger keyed on `(credentialId, "signed-body",
sha256(body))`, refusal audit, per-credential attempt limiter, global
unauthenticated flood budget), and shares normalizers with `github-poll` so
both transports emit identical allow-listed fields and `dedupKey`s.

Options: `secret` (at least 32 characters, or bind `credentials`, not both),
`repository` (optional `owner/repo` allowlist; deliveries for another
repository are refused `wrong_repository`), `events` (optional non-empty
allowlist from `GITHUB_WEBHOOK_EVENTS`: `"workflow_run"`, `"check_suite"`,
`"pull_request"`, `"issues"`; default all four), `maxEventAgeHours` (default
72, 1–720), `retentionHours` (default 168, 1–720), `maxBodyBytes` (default
262144, up to 10485760), `perCredentialPerMinute` (default 60),
`unauthenticatedPerMinute` (default 300).

Bindings (`GitHubWebhookBindings`, identical to `WebhookBindings`):
`credentials`, `replay`, `audit`, `budget`.

| `X-GitHub-Event` | Supported `action` | Event `name` | `dedupKey` | `occurredAt` | Payload fields |
| --- | --- | --- | --- | --- | --- |
| `workflow_run` | `completed`, `requested`, `in_progress` | `workflow_run.<action>` | `workflow_run:<id>:<attempt>:<action>` | `workflow_run.updated_at` | `GITHUB_WORKFLOW_RUN_FIELDS` (`run.conclusion` omitted when `null` on `requested`/`in_progress`) |
| `check_suite` | `completed` | `check_suite.completed` | `check_suite:<id>:completed` | `check_suite.updated_at` | `GITHUB_CHECK_SUITE_FIELDS` (`check_suite.head_branch` filtered through conservative branch grammar; `app_id`/`app_slug` when valid) |
| `pull_request` | `opened`, `synchronize`, `closed`, `reopened`, `ready_for_review` | `pull_request.<action>` | `pull_request:<id>:<action>` | `created_at` (`opened`), `updated_at` (others) | `GITHUB_WEBHOOK_PULL_REQUEST_FIELDS` (`GITHUB_PULL_REQUEST_FIELDS` plus `pull_request.merged` when boolean; required on `closed`) |
| `issues` | `opened` | `issue.opened` | `issue:<id>:opened` | `issue.created_at` | `GITHUB_ISSUE_FIELDS` |

Refusals: all `WEBHOOK_REFUSAL_REASONS` (transport/guard checks) plus
post-signature normalization refusals (`malformed_request` 400,
`unsupported_event` 400, `wrong_repository` 403, `stale_event` 403), which
are reported to refusal subscribers via `api.refuse()`. Authenticated
`unsupported_event`, `wrong_repository`, and `stale_event` deliveries do not
consume replay keys or trip the unauthenticated flood budget.

Functions: `normalizeGitHubWebhookDelivery(eventType, payload, { repository?, events?, receivedAt, maxEventAgeMs? })`,
`normalizeGitHubCheckSuite(checkSuite, repositoryObject, { repository?, receivedAt, maxEventAgeMs? })`,
`checkSuiteSemanticKey(id)`, `workflowRunSemanticKey(id, attempt, action?)`,
`pullRequestSemanticKey(id, action?)`.

Constants: `GITHUB_WEBHOOK_EVENTS`, `GITHUB_WORKFLOW_RUN_ACTIONS`,
`GITHUB_CHECK_SUITE_ACTIONS`, `GITHUB_PULL_REQUEST_ACTIONS`,
`GITHUB_ISSUE_ACTIONS`, `GITHUB_CHECK_SUITE_FIELDS`,
`GITHUB_WEBHOOK_PULL_REQUEST_FIELDS`, `WORKFLOW_RUN_REQUESTED`,
`WORKFLOW_RUN_IN_PROGRESS`, `CHECK_SUITE_COMPLETED`,
`PULL_REQUEST_SYNCHRONIZE`, `PULL_REQUEST_CLOSED`, `PULL_REQUEST_REOPENED`,
`PULL_REQUEST_READY_FOR_REVIEW`.

## folder

Options: `dir` (required, absolute), `mask`, `pattern`, `ignore`,
`recursive` (true), `every` (at least `"1s"`, default `"5s"`), `maxFiles`
(10000), `maxDirectories` (1000), `maxDepth` (32), `maxEntries` (100000,
every directory entry read, ignored ones included). A scan over any bound
fails; it never truncates. The folder's device and inode are pinned at
start, and a scan that finds it, or a folder inside it, replaced fails.
Events `added` and `changed`, payload `{ file, size }`, `file` relative to
`dir` with `/` separators. `maskTest(mask)` is exported.

## Clocks, state, helpers

`Clock` (`now`, `setTimer`, `clearTimer`), `SystemClock`, `ManualClock`
(`advance(ms)`, `set(ms)`, both async; `pendingTimers()`), `settle()`.
`StateStore`, `InMemoryStateStore`. `SecretRegistry`, `REDACTED`,
`MIN_SECRET_LENGTH`. `harmless(value)`, `parseDuration(value)`,
`POLL_BACKOFF_MAX_MS`, `DEFAULT_MAX_HOPS`, `silentLogger`.
