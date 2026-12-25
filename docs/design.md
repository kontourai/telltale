# Design

Telltale is the suite's event actor: typed sources report what happens
elsewhere, each event is stamped with the trust of the place it entered, and a
consumer decides what, if anything, to do. This document is the contract, the
semantics, where each came from, and where Telltale deliberately diverges.

## Where it sits

| Actor | Turns ... into a trigger | Owns | Never |
| --- | --- | --- | --- |
| Ephemeris | time | deadlines, recurring-schedule evaluation | authors trust state |
| Telltale | outside happenings | sources, verification, the event envelope | starts work, grants authority |

Lookout compares snapshots for drift and Forage acquires sources safely; both
are about content. Telltale is about *something happened*: it carries the
smallest normalized fact a consumer can act on and leaves interpretation to
the consumer. A future HTTP-poll source should compose Forage's pinned
acquisition rather than fetch on its own.

## The contract

### The event

```ts
interface TelltaleEvent<P = unknown> {
  schemaVersion: 1;
  id: string;          // random UUID, unique per emission
  ts: string;          // ISO-8601, host clock, when Telltale received or observed it
  topic: string;       // `${source.id}/${name}`
  name: string;        // "received", "workflow_run.completed", "issue.opened", "added", ...
  source: { id: string; type: string };
  payload: P;          // redacted; outside content unless trust is "owner"
  trust: "owner" | "untrusted";
  dedupKey: string;    // semantic identity, same across transports
  deliveryId?: string; // transport identity, when there is one
  occurredAt?: string; // when the happening occurred, if known
  cause?: string;      // id of the event this one reacts to
  hops: number;        // 0 for an outside trigger
}
```

The host builds the envelope field by field. A source supplies only `name`,
`payload` and `{ dedupKey, deliveryId?, occurredAt?, cause? }`; nothing else it
passes reaches the envelope. The event is deep-frozen before any subscriber
sees it.

**Why `dedupKey` is required and Telltale does not dedupe on it.** A consumer
that acts exactly once must record "seen" atomically with its own effect (a
ledger row and an episode change in one transaction). If Telltale dropped
duplicates itself, a crash between Telltale's "seen" and the consumer's commit
would lose the event. So Telltale delivers at least once and gives each event
the key; transport-level repetition (a webhook redelivery, a poll re-reading
its overlap) is suppressed only where that is safe: replay refusal for
webhooks, and a "seen" set for polls that is written only after delivery
succeeded.

### Trust

Set by the consumer at `host.add({ trust })`, `untrusted` by default, stamped
by the host. Pine's rule, unchanged: *trust comes from where an event entered,
never from what it says*. A signed webhook is still `untrusted` when its body
carries text other people wrote; a signature proves who sent the request, not
who wrote what is in it. This slice has no source type that vouches for its
sender (pine's `owner` in a plan); that arrives with chat sources, where a
paired account can be the owner.

### Source types

```ts
interface SourceType<Bindings> {
  summary: string;
  options: Record<string, OptionSpec>;   // { type, description, required?, secret? }
  plan?(options): SourcePlan;            // { options, does: string[], opens: boolean, tell? }
  start(api: SourceApi<Bindings>): void | Promise<void>;
}
```

This is pine's `SourceType` (summary, option schema, `plan()`), with two
changes: the option schema is a small `OptionSpec` map instead of a TypeBox
schema, so Telltale has no runtime dependency; and the start function is a
member, not a module default export, because Telltale is a library and types
are registered in code (`host.registerType`). Pine's `read` (sandbox folder
grants) and `talks` / `sends` are not in this slice: nothing here computes
them. A plan rejects anything that cannot work, including bounds: more than
four pinned workflow files is refused, not silently widened.

**Bindings** carry what cannot be configuration: a credential store, a replay
ledger, an audit sink, a `fetch`. Options stay JSON.

### The source API

`emit`, `refuse`, `poll`, `changed`, `state`, `keep`, `secret`, `status`,
`onReceive`, `onStop`, plus `clock`, `log` (redacting) and `signal` (aborted
on stop).

- `emit` resolves after every subscriber took the event and rejects with
  `DeliveryError` if one threw, so a polling source fails the look and retries.
  After stop it rejects with `SourceStoppedError`: a late result is dropped.
- `refuse(reason, { dedupKey })` reports an observation the source would not
  turn into an event, with a closed snake_case reason and no outside text.
  Subscribers with a `refusal` handler receive it.
- `poll(every, look)` and `changed(value, slot)` are pine's, below.
- `keep(name, create)` returns an object that lives as long as the
  registration rather than the start. A guard whose memory must outlast a
  subscription lives there: a webhook's default replay ledger, audit,
  attempt limiter and budget. Otherwise an unsubscribe followed by a new
  subscriber would hand a replayed request a fresh ledger. `remove()` drops
  them; bind durable guards when protection must outlast a registration or a
  process.

### The host

`add`, `plan`, `subscribe`, `receive`, `remove`, `list`, `info`, `status`,
`close`, `registerType`. A source starts on its first subscriber and stops on
its last; `receive` on a source with no subscriber is `404 not_listening`, so
an unsubscribed webhook accepts nothing.

A start in progress is covered too. When `close()`, `remove()` or the last
unsubscribe happens while a source is starting, its `api.signal` is aborted
first (a start waiting on it ends now), and the start tears itself down when
it finishes, publishes no running instance and leaves no timer; the
`subscribe()` that was waiting rejects.

Stopping is split into beginning (abort, cancel the next look) and draining
(wait for the current look and every request a receiving source is still
handling, then run the stop functions). A run stays tracked from the moment
its stop began until it drained. `close()`, `remove()` and an unsubscribe
resolve only once every drain of that source finished, including one a
subscriber began earlier (a repeated `unsubscribe()` joins it too); `close()`
refuses new requests while it runs. The one exception is a call made from
inside the source's own work (its start, a look, its request handler, a
delivery, a stop function): it begins the stop and returns, because the drain
includes the work it is made from. A webhook's own waits on things outside Telltale (the credential
store, the body, the ledger) end when the source stops, so a stop never
waits on a body that never arrives; subscribers are waited for, since a
delivery in progress is work to finish, not to drop.

Errors thrown by `plan()`, `add()` and `subscribe()` carry their message, name
and stack with every secret redacted, the request's own secret options
included, and nothing else attached. Every check `add()` makes is inside that
boundary.

State is namespaced by source id plus a fingerprint of the type and its
non-secret options: re-adding the same configuration resumes its cursor; a
changed configuration starts fresh.

## Semantics carried over from pine

From `pmndrs/pine` `src/sources.ts`, `src/watching.ts`, `docs/references/sources.md`
and `security.md` §5–§10, AGENTS.md invariants 3, 6 and 7:

- **Start on first subscriber, cost nothing unsubscribed.**
- **`poll`:** the first look runs at once; later looks every interval with ±10%
  jitter, never two at once; a failed look doubles the wait
  (`min(every·2^min(fails,12), max(every, 15m))`) and is logged once, not per
  round; the first good look restores the interval. Stopping aborts the look's
  signal and waits for it.
- **`changed`:** the first value is the starting point and returns nothing; an
  unchanged value returns nothing and writes nothing; a change returns the
  previous value. Inside a look the new value is staged and written only when
  the whole look, delivery included, succeeded, so a change whose delivery
  failed is seen, and delivered, at the next look.
- **Status lines never echo outside text.** Pine relies on `harmless()` and
  discipline. Telltale enforces the failure path: a poll error reaches the
  status only if it is a `SourceError` (fixed text the source wrote); any
  other error reads "unexpected failure". `harmless()` is exported for notes.
- **Secrets:** options marked `secret` are registered at `add()`, values are
  redacted (`[redacted]`) from events (values and keys), refusals, status lines
  and logs, and masked as `[secret]` in `list()` and `plan()`. A copy of a
  secret elsewhere in a plan or listing (another option, a `does` line) is
  redacted too; `plan()` redacts with the request's own secrets without
  registering them with the host. Redaction defines keys rather than assigning
  them, so a `"__proto__"` key from parsed JSON stays an own data property,
  and the event is frozen through every own property. A secret
  shorter than 8 characters is refused, as pine ignores them, because
  redacting a short string mangles ordinary text.
- **A source only emits; a source that sends decides where to.** No source in
  this slice sends.
- **`cause` and `hops`:** a source reacting to another event passes it as
  `cause`; past `maxHops` (default 8) the emit is dropped as a probable loop.

## The webhook, ported from Station's inbound intake

Station's inbound webhook (route, authorization service and store) is the
reference. Telltale keeps every one of its security properties and moves them
behind a transport-agnostic `receive()`: the consumer owns the HTTP server.

Order of checks (each refusal is audited by reason, without body, headers,
nonce or secret; an unknown credential id is not recorded because the caller
chose it):

1. Global unauthenticated budget (default 300 refusals/min, bindable and
   shareable), with admission: `admit` reserves room for the request until it
   authenticates or ends, and requests in flight count against the budget,
   so a concurrent burst with rotating credential ids cannot start more
   lookups than the budget allows. Once spent: no credential lookup, no
   per-request audit; refusals are aggregated into one `unauthenticated_flood`
   entry per minute. A valid signed request is refused too: the disclosed
   availability trade. A request holds its admission until it authenticates
   or the source stops. **Give the body reader a deadline:** a sender that
   never finishes its body holds an admission for as long as the consumer's
   transport keeps reading, and enough of them refuse everyone else
   `rate_limited`.
2. Per-credential attempts (default 60/min, keyed by a digest of the presented
   id, at most 1,024 tracked), with `retryAfterSeconds`.
3. Credential lookup on every request (revocation and the off switch apply to
   the next request): `policy_unavailable` when the store throws (logged as
   the fixed code `credential_lookup_failed`, never the exception text),
   `disabled`, `unknown_token` (401), `revoked_token`, and
   `policy_unavailable` for a secret under 32 characters (logged with the
   credential id, never the secret). The credential's fields are read once,
   before anything else is awaited; that snapshot's secret is registered for
   redaction and is the only one verified with, so a rotation during the body
   read cannot slip a new, unregistered secret into the check.
4. Header-only checks: timestamp `^\d{10}$`, nonce `^[A-Za-z0-9_-]{16,128}$`,
   freshness `|now − ts| ≤ window`; a bearer token comparison. A header given
   twice (two spellings of one name, or an array) reads as absent.
5. The body, read only now (a lazy reader is never called on a header
   refusal), bounded (default 256 KiB). Freshness is checked again once it has
   arrived.
6. HMAC-SHA256 over the raw received bytes (`ts\nnonce\nbody` for
   `signed-timestamp`, the body for `signed-body`), `sha256=<hex>`, length
   check then `timingSafeEqual`.
7. Replay reservation, only after a valid signature, so an unauthenticated
   caller cannot burn a key. The key is built only from what the credential
   authenticated (below). The ledger reserves it atomically and returns an
   ownership token; while delivery runs the reservation is extended (at half
   its remaining life, by at least a minute), so a subscriber slower than the
   key's lifetime never lets an identical request reserve it. It is committed
   once every subscriber took the event and released when delivery failed, so
   the identical request sent again is delivered, while a copy arriving during
   delivery is refused `replay`. Extend, commit and release act only for the
   owning token: if a reservation did lapse (the ledger could not extend
   it), its first holder cannot commit or release the newer holder's, and the
   mismatch is logged (`replay_commit_not_owned`, `replay_release_not_owned`).
   A ledger that throws, answers in another shape, or is full of live keys,
   refuses `policy_unavailable`.

**One host never delivers two identical copies at once.** Besides the ledger,
each registration keeps an in-process set of keys it is handling, checked and
taken before the reservation and held until the delivery settled. A second
identical request is refused `replay` while the first is with a subscriber,
however the lease was lost: an `extend` that answered false, threw or never
answered, a `reserve` answer that arrived after its expiry, or a step of the
clock. Several hosts sharing one ledger get no such exclusion: they need a
ledger that fences (keeps a lapsed holder's delivery from overlapping a newer
one), which Telltale does not provide.

**What a pluggable ledger must guarantee.** `reserve` checks and takes the key
in one atomic step (a transaction, a compare-and-set, a unique insert); a read,
an await and a write lets two concurrent copies both reserve and both be
delivered. `extend`, `commit` and `release` compare
the token and change the entry in the same atomic step. A holder that stopped
(a crash) keeps its reservation until its last `expiresAt`. Every ledger
operation must settle: a stop waits for a pending `commit` or `release`, so
bound them (a timeout in the adapter) rather than let one hang.
8. Emit `received` `{ credentialId, body, headers }`. The body is parsed as
   JSON (strict UTF-8) or carried as `{ text }`. Only allow-listed headers are
   kept; credential-bearing headers cannot be added to that list.

**Replay identity, per scheme.** A key made from an unsigned header would let
anyone holding one captured request replay it under a new header value.

- `signed-timestamp`: (credential, timestamp, nonce), all signed. Kept until
  `signedAt + window + 1 ms`, the first instant freshness (`|now − signedAt|
  ≤ window`, inclusive) refuses the request. Freshness and replay share one
  boundary, and a future-skewed request cannot be replayed into an
  early-eviction gap.
- `signed-body`: (credential, SHA-256 of the signed body), kept for the
  retention period. `X-GitHub-Delivery` is carried as `deliveryId` and never
  used as identity. **What a consumer should expect from GitHub:** a
  redelivery resends the same bytes (and the same delivery GUID), so it has
  the same key and the same `dedupKey`. If the first copy was delivered, the
  redelivery is refused `replay` (403); if the first copy failed
  (`503 delivery_failed`), its key was released and the redelivery is
  delivered. Two different happenings with byte-identical bodies count as
  one; a sender that can produce them should use `signed-timestamp`.
- `bearer`: nothing is signed, and a captured request carries the
  credential, so there is no replay protection to give. With a delivery
  header configured, (credential, delivery id) folds duplicate deliveries;
  the plan says "NO replay protection".

Refusal statuses match Station's: 400 malformed, 401 unknown, 403 for the
rest, 429 rate limited, plus 404 `not_listening` and 503 `delivery_failed`.

**Divergences from Station's route, on purpose:**

- *Authority stays with the consumer.* Station's `forbidden_start` grant check
  is authority, so it is not in Telltale. It now runs after the nonce is
  committed: a request that is authentic but asks for a forbidden start
  consumes its nonce. That is stricter, not weaker; no Station test pins the
  old order.
- *A failed delivery frees its nonce.* Station claims the nonce before it
  starts the turn, so a `503` retry of the same request is a `replay`.
  Telltale releases the reservation when a subscriber throws, so the
  retryable answer is honest.
- *One boundary for freshness and replay.* Station's ledger keeps a key while
  `expiresAt > now`, with `expiresAt = max(now, signedAt) + window`, and its
  freshness check is inclusive, so a replay at exactly `signedAt + window` is
  fresh and no longer remembered. Telltale passes the first stale instant as
  `expiresAt`.
- *Parse after verify.* Station's inbound route parses the JSON before the
  HMAC; Telltale parses only after the signature holds (as Station's own
  GitHub-push design requires).
- *A full replay ledger refuses.* Station's file ledger keeps the newest
  10,000 keys and drops older live ones; dropping a live key reopens replay.
  Telltale's in-memory ledger refuses at capacity, and the interface tells
  implementers to do the same.

## The GitHub poll, ported from Station's `github-poll`

Three layers so Station can adopt the part it needs:

- `normalizeGitHubWorkflowRun`: allow-listed string fields only (never
  titles, commit messages or actor names), exact `html_url`, strict SHA and
  timestamps, no control characters, closed refusals (`malformed_request`,
  `wrong_repository`, `stale_event`). Semantic key
  `workflow_run:<id>:<attempt>:completed`, identical for poll and push.
- `listGitHubWorkflowRuns`: one page, never paginated, 1 MiB and 10 s bounds,
  redirects refused, 401 / non-rate-limit 403 as `unauthorized`, everything
  else `unavailable`; `partial` when the page is full (as many runs as were
  asked for). `total_count` counts every run of the repository, not the page,
  and is not read, nor is the `Link` header: deciding on `total_count` made
  every poll of an established repository partial and the cursor never moved.
- `githubPollStep`: pure cursor arithmetic. A page is the newest-created runs
  and the cursor a time on `updated_at`, so a fresh run can show up late with
  a time before the cursor, and the cursor never hides one: every valid run on
  the page inside the freshness bound is returned every look, and the
  consumer's key says which is new. Only a refused row older than
  `cursor − 10 min` is left out. After every look that did not fail the
  cursor is `max(previous cursor, newest accepted, observedAt − maxAge)`, a
  number that never moves back; a refused run never moves it. `partial` is a
  property of one look: a full page whose oldest run is newer than both the
  previous cursor and `observedAt − maxAge`. The cursor moves on anyway;
  holding it only repeated `partial`.

The `github-poll` source runs those on the host's poll and applies the
delivery rules: **the first look is the starting point** (unless
`backfill: true`), a run already delivered is not delivered again when the
overlap re-reads it, and a failed listing is a failed look (backoff, status).
A refusal is remembered apart from delivered runs, by reason and run time: it
is reported once, and it never stops a later valid observation of the same
run (a future-dated run is delivered once time catches up). The freshness
floor is applied at each look rather than stored: the step gets the newer of the stored cursor and the bound, so a cursor that is only the moving bound is
not written (the stored cursor plus the bound is the cursor of a model that stores the step's cursor at every look when the clock does not go back and each accepted run is recorded at its first look; after a backward clock a look may report `partial` where that model would report `ok`, and delivery is unaffected, because delivery is decided by the records), and a look that delivers nothing, records nothing and changes no
refusal writes nothing, as in 0.1.1. The cursor is written when none is stored yet or when an
accepted run moved it.

**Nothing is forgotten.** Three earlier designs forgot delivered keys by time,
or by page and time, and each had a sequence of clocks, pages or restarts that
replayed a run or lost one. This one has no forgetting for those sequences to
act on. Each delivered run is recorded under its own state key, `run:<id>`, as
the ascending attempts delivered, before and after every emit: the source
reads the record, emits only an attempt that is not in it, and adds the
attempt after every subscriber took the event. The records are never deleted;
the `poll` record, `{ v: 3, cursor, refused }`, holds only
what one page bounds. One key per run, not one map, because a map grows with
every run and has to be read and written whole at every look, while a record
is read for the runs on the page and written once, when its run is delivered.
The cost is storage: one small record per run with an attempt recorded (delivered, or recorded without an emit at the baseline or on the upgrade look), not pruned. Delivery is at least once: the record is written after the emit, so a rejected event or a failed record write leaves no record and the run is emitted again on a later look where it is on the page, valid and still fresh.

An older `poll` record (no `v`) forgot keys by time. Nothing can tell, after
the fact, a run it delivered and forgot from one it never saw, so no time is
kept for good: a time kept for good replayed the first when the clock was set
back and swallowed the second when it showed up later. The upgrade look
validates everything, carries the attempts the old record still remembers into
records, **commits** the `v: 3` record, writes the silent records (what the old
version would have left out at that look), and only then delivers: committing
before anything is emitted means a look that fails afterwards is never repeated
as an upgrade look on a different page, where a rejected attempt or an orphaned
silent record could suppress a run for good. On the looks after the one that commits, nothing is recorded silently and there is no upgrade look to repeat. If the committing look fails part-way, what it had written stays: the commit, and any silent record already written (which leaves that run out for good, as intended). A run left without a record (a rejected event, or a silent record whose write failed) is emitted on any later look where it is on the page, valid and still fresh, by the ordinary rule. Before the commit (a failed carry, or a failed commit write) the next look is a full upgrade look on the page it then sees: what is left out is decided by the look that commits, so a run that arrived in between and is older than the old cursor less the overlap is left out, as the old version would have left it out on that look. **An attempt the old store still remembers is never delivered again. On an upgrade look that completes, for runs that both versions admit, the source emits exactly the runs the old version would have emitted on that look.** Limits: (a) a run the old version delivered and had already forgotten, and that gets no record on the upgrade look (it is absent from the page, invalid or stale then), is emitted once more if it later appears on the page valid and fresh; nothing of the old store is kept to tell it from a run never seen. (b) A run the old version would have delivered again on that look (its `updated_at` changed, or the clock was set back) is delivered again. (c) 0.1.0 and 0.1.1 refused a repository whose configured name differs from GitHub's only by case; from 0.1.2 on such runs are admitted, so the comparison with those two versions holds for rows both admit. The trust model, the damaged-state rule
and the limits are in the reference.

**Divergence, on purpose:** Station's poller processes the first page inside
the 72-hour freshness window. Pine's rule is that setting a source up reports
nothing, so a new source cannot wake work for runs that finished before
anyone asked. Telltale defaults to pine's rule; `backfill: true` is Station's
behavior, named and opt-in.

### New issues and pull requests

The same three layers report an issue or a pull request once, when it is
opened. A consumer turns them on to start work for what arrives, so three
things matter: nothing an outsider wrote reaches the event, turning it on
reports nothing that was already there, and nothing that arrives is skipped.

**The cursor is a number, and it means one thing.** GitHub numbers a
repository's issues and pull requests in one sequence (discussions take
numbers from it too, so not every number is an issue or a pull request). The
cursor is `{ resource, repository, repositoryId, watermark }`, and its
meaning is:

> in the repository GitHub knows by `repositoryId`, every number at or below
> the watermark has been classified, and if it was an item of this stream it
> has been handed on.

Nothing else is inferred. A poll classifies the numbers above the watermark
one by one, in ascending order, and never passes a number it could not
classify. So no clock decides what is new, the order of a listing decides
nothing, and a burst is caught up over later polls instead of being skipped.
The id is there because a name is not a repository: one deleted and created
again under its name starts its numbers at 1, and a watermark counted in the
old one says nothing about the new. The workflow-run step keeps its time
cursor: a run is reported when it *completes*, which no number orders.

**Normalizers.** `normalizeGitHubIssue` and `normalizeGitHubPullRequest`
carry the repository, GitHub's global `id`, the `number`, the exact
`html_url`, `author_association` (GitHub's closed set, nothing else) and
`created_at`. A pull request adds `draft`, the head SHA, the base branch,
and two facts about the head repository. **Never** the title, body, labels,
a `login`, the head branch name or the head repository's name: whoever opens
the item writes them.

- The repository is read from where GitHub states it (`repository_url` on an
  issue, `base.repo.full_name` on a pull request) and must pass the
  `owner/repo` grammar before anything is built from it: two parts of
  letters, digits, `.`, `_` and `-`, neither `.` nor `..`. The configured
  repository is checked against the same grammar first, and only then
  compared, without regard to case: GitHub answers a request for
  `oCtOcAt/HeLlO-wOrLd` with `octocat/Hello-World`. GitHub's spelling is the
  one the page URL is checked against (exactly
  `https://github.com/<repository>/issues/<number>` or `.../pull/<number>`)
  and the one the event carries.
- **The head repository is an id and a yes or no.** A fork's name is a
  phrase its owner writes, and so is the account name in front of it, so
  neither is read. `pull_request.head_repository_id` is GitHub's numeric id
  of the head repository, left out when the fork was deleted.
  `pull_request.cross_repository` is `"true"` when that id is not the base
  repository's, and when the head repository is gone. (The workflow-run
  event says the same with `run.head_repository_id` and `run.cross_repository`,
  which is `"false"` only for equal ids and, when the head repository names
  itself, this repository's name. Its `run.head_repository` is carried only
  when it is an `owner/repo` (owner of letters, digits, `_` and `-`, at most
  39), and `run.head_branch` only when `run.cross_repository` is `"false"`: a
  fork's owner writes both. Which runs are admitted is as in 0.1.1, apart from
  the configured repository being compared without regard to ASCII case.)
- `pull_request.base_ref` is chosen by whoever may create a branch. It is
  carried only when it passes a conservative filter: letters, digits, `.`,
  `_`, `-` and `/`, at most 100 characters, no `..`, no `//`, no `/` or
  `.lock` at the end. That is deliberately not Git's rule for a ref, which
  allows far more. Outside the filter it is **left out**, not passed on and
  not a refusal: the pull request is still real.
- `created_at` must be a real instant (31 February is refused, not rolled
  into March). It only classifies: older than the freshness bound is
  `stale_event`, and more than a day after the caller's clock is
  `malformed_request`. A day, because a caller's clock that runs behind must
  not refuse a new item: a refused item is not looked at again.
- Refusals are the workflow run's (`malformed_request`, `wrong_repository`,
  `stale_event`). The semantic key is `issue:<id>:opened` or
  `pull_request:<id>:opened`, from the global id a webhook delivery of the
  same happening carries, so poll and push give one key. An item with a
  `pull_request` member is refused by the issue normalizer: it is not an
  issue.

**Listers.** `listGitHubIssues` and `listGitHubPullRequests` ask GitHub about
the numbers above a watermark.

- *The top.* Each call reads the newest page of the repository's issues
  listing (open and closed, 100 rows), for either stream: that listing shows
  issues and pull requests alike. The highest number on it is the first
  candidate for `top`, the highest number known to be an item. This is the
  only thing taken from the order of a listing, and two items created in one
  second, in whichever order GitHub lists them, cannot move the highest
  number off a 100-row page. An empty page is `top` 0. A page with rows and
  no usable number among them is a failed listing.
- *A row is a claim.* A row that claims a number above the watermark is
  believed, as the top, only once a direct read of that number answers 200
  with that same number. A claim that is not confirmed is dropped and the
  next highest tried, three at most. One row claiming the largest number
  there is can therefore not put a watermark out of reach. Two rows of a page that claim one number are both set aside, and
  a read of the number says what it is: which row came first decides
  nothing.
- *When no claim is confirmed.* Three listed numbers that are gone before
  they are read (deleted, or converted, in between) must not hold up the
  items below them. With a cursor the reading then starts from the
  watermark instead: the numbers above it are asked for one by one, like the
  look above the top below, within the allowance, and on past numbers that
  are not items for as far as the page claimed there was something. No row
  of the page is believed there: a number above the highest confirmed one
  is classified only by a read of that number. The repository is read last,
  as on every path, before anything of it counts. Without a token this
  reaches an item directly above the watermark; one that lies behind two
  numbers that are not items waits for a poll whose top is confirmed.
  Without a cursor no baseline is taken from such a page; the next poll
  takes it.
- *The walk.* For every number from the watermark up to `top`, lowest first:
  the page's row if the page holds that number; otherwise one direct read of
  that number. GitHub's answer classifies it:

  | Answer | Means |
  | --- | --- |
  | 200, the row of that number | an issue, or a pull request if it has a `pull_request` member |
  | 200, anything else | `unreadable`: one `malformed_request` refusal, and the walk goes on |
  | 404, 410, 301 | not an item here: never assigned, a discussion, deleted, transferred away. The walk goes on |
  | 401, 403, 429, 5xx, a timeout, an abort, a body over the bound | the walk **stops before this number** |

  A row of the page that has no usable number is simply not in the lookup,
  so its number gets a direct read: a row the listing garbled is recovered.
- *Above the top.* An issue transferred in from another repository takes
  the next number here and keeps the creation time it had there, so a
  listing sorted by creation time never shows it as newest. After the walk,
  the numbers above the top are therefore asked for one by one until 10 in a
  row are not items (1 without a token). Each item found is classified like
  any other, becomes the top, and the count starts again from it. So a
  transferred item is found at once when it lies within 10 numbers (1
  without a token) above the newest item the poll knows of, and otherwise as
  soon as anything newer is opened: that item is on the page, and the walk
  reads every number below it.
- *Numbers that are not items above the top are not passed.* Nothing may be
  there yet. The readings end at the highest item found, the watermark does
  not go beyond it, and the same numbers are asked for again by the next
  poll.
- *The page can end below the watermark.* The newest item was deleted or
  transferred away after it was handed on, or the item at the watermark was
  itself transferred in and is not listed as newest; a page with no rows at
  all, against a watermark above 0, is the same state. Nothing is asked
  about the watermark's own number, whose answer would decide nothing. What
  matters is that it is still the same repository, so the repository is
  read (below), on every poll while this lasts. The look above the top
  starts above the watermark.
- *The baseline* (no cursor) is the page, the confirmation of its highest
  number, the look above the top and the read of the repository. Its `top`
  is the highest item found by the listing and the look above it, and no
  reading is returned. The look is within the allowance below like every
  other read. So "what was already there is not reported" holds for the
  items the baseline reached: when more than 30 items in a row (2 without a
  token) lie above the newest listed item, all transferred in, the baseline
  is the highest one reached and the rest are reported by the following
  polls.
- *Pull requests* are described by the pulls endpoints, since the issues
  endpoints do not carry a draft flag, a base or a head. The newest page of
  the pulls listing serves most of them in one request, made only when the
  walk reaches a pull request; one it does not hold is read by its number.
  If the description cannot be read, the walk stops before that number;
  the number is known to be an item, so it counts as `top` and the poll is
  behind by it, not caught up.
- *The allowance.* The calls made for single numbers (an issue, a pull
  request) and for the pulls page are counted together: 30 a poll with a
  token and 2 without. It is an allowance of calls, not a count of numbers:
  a number the page holds costs none, and a pull request that neither page
  holds costs two. Past it the reading stops before the next number. The
  page, the reads that confirm the top and the read of the repository are
  not counted. GitHub allows 5,000 requests an hour with a token and 60
  without, and a source polls twelve times an hour by default:

  | One poll | With a token | Without |
  | --- | --- | --- |
  | Nothing new: the page and the look above the top | 11 requests | 2 |
  | Nothing new, and the newest page ends below the watermark: the same, and the repository | 12 | 3 |
  | New numbers, all on the newest page: the page, the top confirmed, the look above, the repository | 13 (14 for pull requests: the pulls page) | 4 (5 for pull requests) |
  | Catching up beyond the page: the page, the top confirmed, the whole allowance, the repository | 33 | 5 |
  | The most a poll can ask: the page, three reads for the top, the whole allowance, the repository | 35 | 7 |

  So a quiet source spends 132 requests an hour of a token's 5,000, a
  catching-up one 396 and none more than 420. An anonymous one spends 24 an
  hour when quiet and its 60 while catching up; the two extra reads of the
  worst case would take it past 60, where GitHub answers 403, the look
  fails as `unavailable` and backs off, and nothing is lost. With one call
  left and a pull request to describe, the pull request is asked for by its
  number rather than the pulls page, so that every poll classifies at least
  one number.
- *Which repository.* A name can come to stand for another repository, and a
  repository that is renamed, removed or closed to the caller while a poll
  runs answers 301 or 404 for every number, which would read as "none of
  these is an item". So whenever a poll returns readings that would move a
  cursor, at every baseline, and whenever `top` is below the watermark, the
  last request reads the repository by its name. It must answer 200 with a
  positive integer `id` and a `full_name` that is the configured name
  (without regard to case). If it does not, the whole listing fails and
  nothing that was read is believed. If it does, the id is returned with the
  readings as `repositoryId`. A poll that found nothing new does not make
  this request: it moves nothing, and the first poll that would move the
  cursor is checked.
- *Requests.* Every request and every read of a body races the caller's
  signal and a ten-second deadline. When either fires, the body is
  cancelled without waiting for the cancel to finish and the answer is
  `unavailable`, so a response whose body never arrives cannot hold a poll.
  A response that arrives after the signal fired is cancelled before a
  reader is taken on its body. A reader that was taken is released on every
  path (after a completed read; after the cancel, which is not waited for,
  on a stop, at the deadline and over the bound), so no body is left locked,
  and the deadline's timer is cleared on every path. That is all of the
  lister's own: a transport that ignores the signal can still keep its own
  request, and the promise for it, open after the lister has answered. Only
  a 200's body is read.
  A 401 is `unauthorized`; a 403 and a 429 are `unavailable`. A failure is
  named by its status code and by which request it was (`the issues
  listing`, `the pulls listing`, `an issue`, `a pull request`, `the
  repository`), and by nothing the response said. Redirects are not followed
  and no address is taken from a response, so the token goes nowhere a
  response names. A page may be 64 MiB and a single item 2 MiB: items arrive
  with their bodies, GitHub cannot be asked to leave them out, and a bound
  that a few long issues exceed would let anyone who may open one stop the
  poll.
- *Projection.* As each answer arrives, an item is cut down to the members
  the normalizers read, each copied by name and only when it is a string, a
  number or a boolean. A member of any other shape becomes one fixed marker
  that every normalizer refuses. Of the head repository only the id is kept.
  What a lister returns therefore holds no free text and nothing nested.
- *What the token must be allowed.* Both streams read the issues listing and
  single issues, so both need read access to issues; the pull request stream
  also reads the pulls endpoints and needs read access to pull requests.
  Both read the repository itself (metadata, which every token for a
  repository has). GitHub answers a missing permission with 403 or 404,
  which is `unavailable`; the failure says which request it was.

**The step.** `githubCreatedPollStep` is pure: given what a lister read and
the stored cursor, it returns what to hand on and the next cursor.

- **An undefined cursor is a baseline.** Nothing is handed on, the
  watermark is `top` and the cursor takes the listing's `repositoryId`. A
  listing without one starts nothing. The step, not only the source, holds
  the baseline rule, because a consumer taking the pure layer would
  otherwise start work for every item a repository has.
- **A cursor is moved only in its own repository.** A listing whose
  `repositoryId` is not the cursor's gives the outcome `repository_changed`:
  no observations, the cursor unchanged. A listing that would move the
  cursor and names no repository is `unavailable`.
- **A `top` below the watermark is a poll with nothing new,** in the same
  repository: `ok`, nothing behind, the cursor unchanged. The numbers up to
  the watermark are done whether or not their items still exist. It needs
  the listing's `repositoryId`, like a step that moves the cursor: with
  another id it is `repository_changed`, and without one `unavailable`.
- Otherwise it takes the readings in turn. Each must be the next number; one
  that is out of turn ends the walk, so a number is never skipped whoever
  built the listing. An item of this stream is normalized into an event or
  a refusal. An item of the other stream, and a number that is not an item,
  are passed without a word. An unreadable number is one
  `malformed_request` refusal keyed by the repository and the number, since
  an id from such an answer cannot be trusted.
- **A key is given once in a step.** A second item that would carry a key
  already given (two numbers answering with one id) is refused as
  `malformed_request` under the key of its place, like an unreadable
  number. A consumer dedupes on the key, so a repeat would be dropped
  silently.
- The watermark is the last number classified and never falls. Readings
  above `top` are not taken, so numbers that were not items above the
  highest item do not move it. When the walk ended before `top`, the outcome
  says why (`partial` for the budget, `unauthorized` or `unavailable` for a
  failed request) and `behind` says how many numbers are still to come.
  Observations made before the stop still count. A failed request is a
  failed poll even when it failed above the top, with nothing known left.
- **The cursor is checked, in full.** It must be a plain record (its
  prototype `Object.prototype` or none) whose own members are exactly the
  four, all plain data and all enumerable (a watermark of `-0` is taken for
  `0`, which is what JSON would make of it): a member that does not enumerate
  would be lost when the cursor is stored as JSON. A proxy is refused before
  anything else touches it, and the members are read from property
  descriptors, so no getter and no trap is ever run. Anything else (a bare
  number, an extra key, an inherited member, a class instance, a cursor of
  the other stream) gives the outcome `invalid_cursor`: no observations, and
  the very value passed in handed back. It is never taken for "no cursor",
  which would start a quiet baseline and drop whatever was opened meanwhile.
  Only `undefined` is a baseline; a consumer resets deliberately, by storing
  none.
- **Every cursor returned is a new plain record** of the four members, on
  every outcome but `invalid_cursor`, changed or not. Written as JSON and
  read back it is the same cursor.

**What to store, and when.** The step's cursor says every number up to its
watermark is done, so it may be stored only once every observation of the
step has been durably handled. A consumer that handles them one at a time
stores, after each, the cursor `githubCreatedCursorAfter(cursor, observation)`
returns: the same stream with the watermark at that observation's number.
If handling one fails, the stored watermark is below it and the next poll
starts again there, whatever has arrived since. After the last observation
the step's own cursor is stored; it also covers the numbers after the last
item that were not items.

The `github-poll` source does exactly that for `reports: "issues"` and
`"pull_requests"`: it delivers lowest number first and stores the cursor
after each observation every subscriber took. If a subscriber fails on a
number, the stored watermark is the one before it. Delivery is therefore
**at least once**: an item counts as taken only when every subscriber took
it, so a subscriber that had already taken the item another one failed on
gets it again, with the same `dedupKey`. Consumers dedupe on `dedupKey`.
While the source is behind, its status note says by how many numbers. A
request that failed mid-walk fails the look after what was read has been
delivered and kept, and the status error says which request it was. A
stored cursor that fails the check, and a repository that is no longer the
one the cursor was counted in, each fail the look with a fixed error instead
of starting over. There is no `backfill` for these: the first look is always
the starting point.

**An item not taken in time is refused as stale.** Nothing is remembered
about an observation that was handed on and not taken. The next poll reads
its number again and classifies it against the clock again. So an item that
is not taken before it passes the freshness bound (72 hours by default) is
refused as `stale_event`, once, instead of being delivered late: the bound
holds whoever was slow.

**What is and is not covered.**

- *An issue transferred in from another repository* is found by the look
  above the top, or by the walk once anything newer is opened. It keeps its
  original creation time, so it is refused `stale_event` when that is past
  the freshness bound: reported as a refusal, not lost. One that was already
  there at the baseline is part of the baseline when the baseline's look
  reached it.
- *The newest item is deleted, or transferred away, after it was handed on.*
  The listing then ends below the watermark. Each poll reads the repository,
  finds it the same, and reports nothing; the next item opened takes the
  next number and is reported once. A repository created again under the
  name gives the same listing and another id, and stops the source.
- *A number that is not an item is not looked at again* once an item above
  it has been found. If GitHub later serves an item under that number
  (replication delay, an account hidden and later restored), it is not
  reported.

## The GitHub webhook (`github-webhook`)

`github-webhook` combines the `signed-body` webhook guards with the shared
GitHub normalizers (`src/sources/github-normalize.ts`) so push deliveries and
polls produce identical allow-listed fields, refusal reasons and
transport-agnostic `dedupKey`s.

Order of checks (refuse at the first failure):

1. Global unauthenticated budget (`budget.admit`), with in-flight admission
   and post-trip noise aggregation.
2. Per-credential attempt limit (`limiter`).
3. Credential lookup (re-read per request, either static `secret` or bound
   `credentials`, 32-character secret floor, immediate registration for
   redaction).
4. Header-only checks before reading the body: `X-GitHub-Delivery` shape,
   `X-GitHub-Event` shape, and `X-Hub-Signature-256` `sha256=<64 hex>` shape.
   Repeated headers in two spellings or arrays read as absent.
5. Bounded body read (default 256 KiB).
6. Constant-time HMAC-SHA256 verification over the raw received bytes. Once
   verified, the unauthenticated admission is released.
7. Strict UTF-8 JSON object parse and allow-listed normalization for the four
   supported GitHub event types (`workflow_run`, `check_suite`,
   `pull_request`, `issues`), checked against optional `repository` and
   `events` allowlists and `maxEventAgeHours` freshness. Running
   normalization after HMAC ensures unauthenticated callers cannot probe
   configuration or trigger JSON parsing; running it before replay
   reservation prevents unsupported or filtered GitHub events (such as
   `ping`, `push` or `pull_request.labeled`) from filling the replay ledger
   or tripping the unauthenticated flood budget. Normalization refusals
   (`malformed_request`, `unsupported_event`, `wrong_repository`,
   `stale_event`) are reported via `api.refuse()`.
8. Atomic replay reservation keyed only on `(credentialId, "signed-body",
   sha256(body))` — never on unsigned headers (`X-GitHub-Delivery` or
   `X-GitHub-Event`) — with in-process exclusion, lease extension during slow
   deliveries, commit on success, and release on `DeliveryError` (`503
   delivery_failed`).
9. Emit the normalized event with `deliveryId` set from `X-GitHub-Delivery`,
   `occurredAt` from the event's timestamp, and transport-agnostic
   `dedupKey`:

   - `workflow_run` (`completed`, `requested`, `in_progress`) →
     `workflow_run.<action>`, `workflow_run:<id>:<attempt>:<action>`.
     `completed` shares the exact fields and validation of `github-poll`;
     `requested` and `in_progress` allow `conclusion: null`.
   - `check_suite` (`completed`) → `check_suite.completed`,
     `check_suite:<id>:completed`. Carries only `GITHUB_CHECK_SUITE_FIELDS`;
     `check_suite.head_branch` is filtered through the conservative branch
     filter and omitted when outside it.
   - `pull_request` (`opened`, `synchronize`, `closed`, `reopened`,
     `ready_for_review`) → `pull_request.<action>`,
     `pull_request:<id>:<action>`. Carries `GITHUB_PULL_REQUEST_FIELDS` plus
     `pull_request.merged` when boolean (required on `closed`), and checks
     freshness against `updated_at` for non-`opened` actions so older pull
     requests updated or merged later are not refused as stale.
   - `issues` (`opened`) → `issue.opened`, `issue:<id>:opened`, identical to
     `github-poll`.

## The folder, and Ephemeris's directory watcher

Ephemeris's `DirectoryWatcherSource` scans existing files at start and then
uses `fs.watch`; that suits it, because arming a deadline is idempotent and an
existing bundle must be armed. Telltale's folder reports *happenings*, so it
takes the existing files as the starting point. It also scans on the host's
poll instead of `fs.watch` (pine's choice): scanning makes the first-look,
unchanged-look and backoff rules apply unchanged, behaves the same on network
shares and every platform, and is deterministic under test. A file counts once
two scans see the same size and modification time; empty files wait; links
are never followed. A watch-triggered early scan can come later without
changing the contract.

**Where it reads is pinned.** The folder's device and inode are taken when the
source starts. Every folder entered is checked with `lstat` (a folder, not a
link, the same device and inode) and `realpath` (at the path it was found
by, so no link anywhere above it) before it is read and again after; a
mismatch fails the scan rather than reporting anything from it. **Residual
race:** a folder swapped for another and swapped back between two checks is
not seen. Node has no `openat` or `fdopendir`, so a directory cannot be read
through a pinned handle; closing that gap needs a native helper.

**Every scan is bounded:** `maxFiles` (10,000), `maxDirectories` (1,000),
`maxDepth` (32) and `maxEntries` (100,000 directory entries read, ignored ones
included). Over any bound the scan fails; it never truncates. Directories are
streamed a batch at a time (`opendir`), never read whole, and the scan yields
every 256 entries so a stop lands mid-scan.

## Storage

`StateStore` (source bookkeeping), `ReplayLedger`, `WebhookAudit`,
`WebhookCredentials` and `UnauthenticatedBudget` are interfaces with in-memory
defaults. Methods may be synchronous or return promises. There is no SQLite
dependency: Station already has its own stores and implements the interfaces
over them; a standalone deployment that needs durability can implement them
over a file or database.

## Next slices

- Sources: MQTT, chat bots (with `owner` vouching and sending that decides
  where), FTP, HTTP poll (over Forage's pinned acquisition), command (in the
  consumer's sandbox).
- Ephemeris-backed scheduled events through the same intake.
- A durable file `StateStore` and replay ledger for standalone use.
