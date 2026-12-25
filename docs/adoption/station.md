# Adopting Telltale in Station

Station's Automations intake moves onto Telltale first: the inbound webhook,
then the GitHub poll. Station depends on a published, pinned
`@kontourai/telltale` and uses only its exported API. Station keeps its HTTP
routes, rules, grants, ledger, episodes, actions and receipts; Telltale
verifies and reports.

This guide maps each Station piece to its Telltale counterpart and lists what
changes in behavior. It describes the intended migration; none of it is
implemented in Station yet.

## What stays in Station

| Station piece | Why it stays |
| --- | --- |
| The Hono route and its response bodies | Telltale is transport-agnostic. |
| Managed-policy refusal (`webhookAutomationsAllowedByManagedPolicy`) | Product policy, checked before Telltale is called. |
| `forbidden_start` grant check, turn start, ephemeral session, `webhookTokenId` metadata | Authority and action. |
| The `accepted` audit entry with the conversation id | A receipt of what Station did. |
| `station.webhooks.inbound_requests` metrics | Station's observability, fed from `ReceiveResult.reason`. |
| Automation rules, matching, episodes, the SQLite ledger and its dedupe | Rules, authority and receipts. |

## Inbound webhook

### Setup

One host per Station process; one webhook source for `/inbound`:

```ts
import { TelltaleHost, FailureBudget } from "@kontourai/telltale";

const host = new TelltaleHost({ logger });
// Shared by Telltale (admission and its own refusals) and by the route (refusals after acceptance).
const budget = new FailureBudget(INBOUND_WEBHOOK_UNAUTHENTICATED_BUDGET_MAX_ATTEMPTS, 60_000);
host.add({
  id: "inbound",
  type: "webhook",
  options: {
    scheme: "signed-timestamp",
    // x-station-webhook-{token,timestamp,nonce,signature}, as today.
    headers: Object.fromEntries(
      ["token", "timestamp", "nonce", "signature"].map((role) => [role, `x-station-webhook-${role}`]),
    ),
  },
  // Untrusted: the body is written by an outside caller.
  bindings: {
    credentials: {
      // Re-read per request, as InboundWebhookConfigurationStore.read() is today.
      lookup(id) {
        const config = configurationStore.read(); // throws -> policy_unavailable
        if (config.enabled !== true) return { enabled: false };
        const token = config.tokens?.find((t) => t.id === id);
        return { enabled: true, credential: token && { id: token.id, secret: token.secret, revokedAt: token.revokedAt } };
      },
    },
    // InboundWebhookReplayStore grows a state and an owner token per entry,
    // each method one read-modify-write of the file under its lock:
    // - reserve: today's claim, writing { state: "reserved", token: randomUUID() }
    //   and returning { outcome: "reserved", token } (or { outcome: "replayed" });
    // - extend / commit / release: act only when the entry's token matches,
    //   and return whether they did (extend moves expiresAt later, commit sets
    //   "delivered", release deletes a "reserved" entry).
    // Its `expiresAt > now` liveness already matches the expiresAt Telltale
    // passes (the first instant the key is free again).
    replay: {
      reserve: (key, expiresAt, now) => replayStore.reserve(key, expiresAt, now),
      extend: (key, token, expiresAt, now) => replayStore.extend(key, token, expiresAt, now),
      commit: (key, token) => replayStore.commit(key, token),
      release: (key, token) => replayStore.release(key, token),
    },
    audit: { record: (e) => auditStore.record(e.reason, e.credentialId) /* or recordAggregatedNoise(e.count) */ },
    budget, // shared with a /api/webhooks/github/:sourceId `github-webhook` source
  },
});
// Subscribe once at startup: an unsubscribed source accepts nothing (404 not_listening).
await host.subscribe("inbound", () => {});
```

### The payload validator

Telltale hands over the body already decoded: strict UTF-8, then
`JSON.parse`. Station's `parsePayload(bytes)` decodes and checks the shape in
one function, so it cannot take `event.payload.body`. Split it; the route
uses the shape half:

```ts
// Unchanged callers that still hold bytes keep this.
function parsePayload(bytes: Uint8Array): WebhookPayload | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  return payloadFrom(value);
}

// The shape check, on a decoded value: what the Telltale route calls.
function payloadFrom(value: unknown): WebhookPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.agent !== "string" ||
    !candidate.agent.trim() ||
    typeof candidate.message !== "string" ||
    !candidate.message.trim() ||
    candidate.message.length > 200_000 ||
    (candidate.project !== undefined && (typeof candidate.project !== "string" || !candidate.project.trim()))
  ) {
    return null;
  }
  return {
    agent: candidate.agent.trim(),
    message: candidate.message,
    ...(typeof candidate.project === "string" ? { project: candidate.project.trim() } : {}),
  };
}
```

A body that is not JSON reaches Station as `{ text }` (or `{ bytes }` when it
is not UTF-8), which `payloadFrom` refuses like any other wrong shape.

### The route

Telltale charges the budget and writes the audit entry for every refusal it
makes. A refusal Station makes after Telltale accepted (a malformed payload,
an invalid target, a forbidden start) must do the same by hand, exactly as the
route does today, and `accepted` is recorded only once the turn started:

```ts
app.post("/inbound", async (c) => {
  if (!webhookAutomationsAllowedByManagedPolicy()) { /* unchanged */ }
  const result = await host.receive("inbound", {
    headers: c.req.raw.headers,
    body: () => readBoundedBody(c.req.raw), // called only after header checks pass
  });
  if (!result.accepted) {
    // Budget and audit were already charged by Telltale; only the metric is Station's.
    recordOutcome(result.reason);
    if (result.retryAfterSeconds) c.header("Retry-After", String(result.retryAfterSeconds));
    return c.json({ success: false, code: result.reason, retryable: result.retryable }, result.status);
  }
  const { credentialId, body } = result.event.payload;
  // A refusal after acceptance: the same budget, audit and outcome as today.
  const refuse = (reason: "malformed_request" | "forbidden_start", status: 400 | 403, tokenId?: string) => {
    budget.fail(Date.now());
    auditStore.record(reason, tokenId);
    recordOutcome(reason);
    options.logger.warn("Inbound webhook refused", { reason });
    return c.json({ success: false, code: reason, retryable: false }, status);
  };
  const payload = payloadFrom(body);
  // Today's authorization.recordFailure('malformed_request') records no token id; keep that.
  if (!payload) return refuse("malformed_request", 400);
  let target: ExecutionTarget;
  try {
    target = targetFor(payload);
  } catch {
    return refuse("malformed_request", 400);
  }
  if (!grantAllows(tokenGrants(credentialId), payload.agent, payload.project)) {
    return refuse("forbidden_start", 403, credentialId);
  }
  // ... startTurn, then recordSuccess(credentialId, conversationId) and
  // recordOutcome("accepted"), 202; the turn_start_failed and managed-ceiling
  // branches are unchanged.
});
```

`tokenGrants(credentialId)` reads the token's `starts` from the configuration
store, as the authorization service does today.

### Behavior changes to expect

- **A forbidden start consumes its nonce.** Telltale commits the nonce once
  the event is delivered, before Station's grant check. A caller retrying the
  same signed request after fixing the grant must re-sign. Stricter; no
  current Station test retries a forbidden nonce.
- **A turn that fails to start still consumes its nonce,** as today: the turn
  starts in the route, after Telltale delivered. To make `turn_start_failed`
  retryable with the same signed request, start the turn inside the
  subscriber and throw on failure; Telltale then releases the reservation
  and answers `503 delivery_failed`.
- **Malformed JSON with a bad signature is now `invalid_signature`.** Station
  parsed before verifying; Telltale verifies first. A malformed body with a
  valid signature is still Station's `malformed_request`, from `payloadFrom`.
- **A webhook secret quoted in a message is redacted.** The event payload is
  redacted, so a message that contains a token's secret reaches the turn as
  `[redacted]`.
- **The replay store should refuse when full.** `InboundWebhookReplayStore`
  keeps the newest 10,000 keys, dropping live ones. Make `reserve` throw at
  capacity (Telltale answers `policy_unavailable`) instead.
- **The replay store must be atomic per key.** Each method reads, decides and
  writes under one lock; a read, an `await` and a write would let two copies
  of a request both reserve. `extend`, `commit` and `release` compare the
  owner token in that same step, so a holder whose reservation lapsed cannot
  touch a newer one.
- **Every replay store call must settle.** A stop waits for a pending
  `commit` or `release`; give the adapter a timeout. A store shared by several
  Station processes would also need fencing, which Telltale does not provide;
  within one process Telltale never delivers two identical copies at once.
- **Bound the body read.** `readBoundedBody` should also stop after a
  deadline: a request holds room in the shared budget until it authenticates,
  so a sender that never finishes its body would otherwise hold it.
- **One boundary for freshness and replay.** Today a replay at exactly
  `timestamp + 5 min` is fresh while its key has expired. Through Telltale the
  key lives until the first stale instant.
- **Budget construction and admission.** Tests that inject a
  `RuntimeAuthFailureLimiter` into the route inject a Telltale `FailureBudget`
  (or an adapter with `admit(now)`, `release()` and `fail(now)`). Requests
  still authenticating count against the budget, so at most the budget's
  size can be in verification at once; the rest are refused `rate_limited`
  without a configuration read. The H1 pin test keeps asserting Station's
  constant.
- **Noise aggregation moves.** The post-trip `unauthenticated_flood` entry is
  written through the `audit` binding by Telltale's aggregator; Station's
  `InboundWebhookNoiseAggregator` can be removed or kept as the audit-side
  adapter.

### Fault injection to keep

The epic asks that reverting Telltale's signature check fails a Station
webhook test. `records an invalid signature and starts nothing` does that once
the route uses `host.receive`: with the check gone, the zero-filled signature
is accepted and `startSession` is called.

## GitHub poll

Two ways in. Take the first for the migration slice; it keeps every existing
`github-poll.test.ts` assertion.

### 1. The pure layer, under Station's scheduler tick (recommended first)

Station keeps `GitHubPollAutomationPoller`, its preview gating, its
mid-fetch "source changed / preview disabled / stopping" checks, its ledger
poll state and its summary counts. It replaces three internals:

| Station today | Telltale |
| --- | --- |
| `normalizeGitHubWorkflowRun` (`github-workflow-run.ts`) | `normalizeGitHubWorkflowRun(run, { repository, receivedAt, maxEventAgeMs })` |
| `listGitHubWorkflowRuns` (`external-monitor.ts`) | `listGitHubWorkflowRuns({ repository, workflowFile, token, signal, fetch })` |
| the cursor loop in `pollSource` | `githubPollStep({ listings, cursor, repository, observedAt })` |

Mapping a Telltale observation to Station's `AutomationEvent`:

```ts
{
  schemaVersion: 1,
  eventId: randomUUID(),
  sourceId: source.id,
  sourceKind: "github-poll",
  type: "github.workflow_run.completed",
  semanticKey: obs.semanticKey,      // unchanged format
  occurredAt: new Date(obs.updatedAtMs).toISOString(),
  receivedAt: new Date(observedAt).toISOString(),
  fields: obs.fields,                // the same allow-listed keys
}
```

`githubPollStep` returns every fresh, valid run on the page, every poll it is
there (the cursor never hides one: a run can appear late with a time before
the cursor), so Station's dedupe on `semanticKey` has to hold for as long as
it can, not only for the window. Store the cursor the step returns after `ok`
and after `partial`; it is always a number and never lower. `partial` means
this look may have missed runs beyond a full page, and the next complete look
is `ok`. `listGitHubWorkflowRuns` no longer reads `total_count` or `Link`; its
`partial` is `true` for a full page. The step does not apply the first-look rule; Station's
current first poll (process the window) is preserved. Station resolves its
credential binding and settles it around `listGitHubWorkflowRuns`, passing the
token string; Telltale never sees the binding.

### New issues and pull requests, through the same pure layer

Two more poll streams, "issue opened" and "pull request opened", use the same
shapes as the workflow-run loop.

| Station needs | Telltale |
| --- | --- |
| what GitHub says about the new numbers | `listGitHubIssues({ repository, token, cursor, signal, fetch })`, `listGitHubPullRequests(...)` |
| the cursor loop | `githubCreatedPollStep({ resource, listing, cursor, repository, observedAt, maxEventAgeMs })`, `resource` `"issue"` or `"pull_request"` |
| the cursor to store after one observation | `githubCreatedCursorAfter(cursor, observation)` |
| a single item checked | `normalizeGitHubIssue`, `normalizeGitHubPullRequest` |

```ts
const cursor = state?.createdCursor;          // what was last stored, or undefined
const listing = await listGitHubIssues({ repository: source.repository, token, cursor, signal });
const step = githubCreatedPollStep({
  resource: "issue",
  listing,
  cursor,
  repository: source.repository,
  observedAt,
  maxEventAgeMs: AUTOMATION_EXECUTION_LIMITS.maxEventAgeMs,
});
if (step.outcome === "invalid_cursor" || step.outcome === "repository_changed") {
  /* the stored cursor is not this stream's, or the name now stands for another repository:
     stop and surface it; do not clear the cursor automatically */
  return;
}
for (const obs of step.observations) {
  // One transaction per observation: the ledger row and the cursor after it, together.
  ledger.transaction(() => {
    if (obs.kind === "refused") {
      /* recordAutomationRefusal, as for a run */
    } else {
      recordAutomationEvent({
        event: {
          schemaVersion: 1,
          eventId: randomUUID(),
          sourceId: source.id,
          sourceKind: "github-poll",
          type: "github.issue.opened",           // Station's name for Telltale's `issue.opened`
          semanticKey: obs.semanticKey,          // issue:<id>:opened
          occurredAt: new Date(obs.createdAtMs).toISOString(),
          receivedAt: new Date(observedAt).toISOString(),
          fields: obs.fields,                    // GITHUB_ISSUE_FIELDS
        },
        transportId: obs.semanticKey,
        /* ledger, rules, source, now */
      });
    }
    ledger.storeCreatedCursor(source.id, githubCreatedCursorAfter(step.cursor, obs));
  });
}
// Everything was handled: the step's own cursor, which also covers trailing numbers that were not items.
ledger.recordPoll({ sourceId: source.id, polledAt: now, outcome: step.outcome, behind: step.behind, createdCursor: step.cursor });
```

#### What Station must persist

**One object per source and stream, whole, as returned.** It has four
members:

| Member | Is |
| --- | --- |
| `resource` | `"issue"` or `"pull_request"`: the stream it belongs to |
| `repository` | the configured `owner/repo`, lower-cased |
| `repositoryId` | GitHub's id of the repository the watermark was counted in |
| `watermark` | every number at or below it has been classified, and if it was an item of this stream it has been handed on |

- 0.1.0 had no cursor for these streams, so there is nothing to migrate.
  The workflow-run stream keeps its own `{ cursorMs }` unchanged; the two
  are different objects and are not interchangeable.
- Store all four members and only them. A JSON column, written and read
  back whole, is the simple way: every cursor the step returns is a plain
  record that survives `JSON.parse(JSON.stringify(cursor))` unchanged. The
  step checks every member and refuses anything else (a bare number, an
  extra or missing member, another stream's cursor) with `invalid_cursor`:
  no observations, the value handed back untouched. It never treats a value
  it cannot read as "no cursor".
- Do not build the object by hand. Take it from the step, or from
  `githubCreatedCursorAfter`.
- **Resetting is a decision.** Storing no cursor starts a new baseline: the
  next poll reports nothing and everything opened in between is skipped. Do
  it on purpose (a source re-created, an operator's action), not as a
  recovery from `invalid_cursor` or `repository_changed`.

#### When to store it

The cursor says every number up to its watermark is done. So:

- **After each observation is durably handled,** store
  `githubCreatedCursorAfter(step.cursor, observation)`, in the same
  transaction as the row that handles it. Observations come lowest number
  first, so the stored watermark is always the last number that is done.
- **If handling one fails, stop** and keep what is stored. The next poll
  starts again at exactly that observation, whatever has arrived since.
- **After the last one, store `step.cursor`.** It also covers the numbers
  after the last item that were not items. With no observations it is
  simply the cursor to keep.
- Storing `step.cursor` before the observations are handled would lose
  whichever of them then failed: nothing would ever look at those numbers
  again.

#### Delivery is at least once

A crash between handling an observation and storing its cursor hands the
same observation on again at the next poll, and Telltale's own source
delivers to several subscribers at least once each. Dedupe on the semantic
key (`obs.semanticKey`, which is the event's `dedupKey`): Station's ledger
already does. One happening has one key, however often it is delivered, and
no key occurs twice in one step.

#### An item not taken in time is refused as stale

**An item that is not taken before it passes the freshness bound is refused
as stale, once.** Telltale keeps no record of an observation that was
handed on and not handled. The next poll reads the number again and
classifies it against `observedAt` again. If handling keeps failing until
the item's `created_at` is older than `maxEventAgeMs` (72 hours by
default), what comes back for that number is a `stale_event` refusal, not
the event: record the refusal and store the cursor, and the number is done.
The bound is a promise to whoever acts on the event that it is fresh,
whichever side was slow. A consumer that would rather act late must keep
its own record of what it was handed.

#### The baseline

With no stored cursor the step hands on nothing and returns a cursor whose
watermark is the highest number GitHub was found to hold an item at: the
highest number on the newest page of the issues listing, or an item found
just above it (0 for a repository with no issues or pull requests). No
clock is consulted, on either side, so a host whose clock is off neither
fires for issues that already existed nor loses the ones opened next. A
baseline reads at most 30 numbers above the newest listed item (2 without
a token), so "what was already there is not reported" holds for the items
the baseline reached: a longer run of issues transferred in, which GitHub
does not list as newest, is reported by the following polls. A
failed listing takes no baseline: the first poll that works becomes the
baseline.

#### What the outcomes mean

`step.behind` is how many numbers, up to the newest item GitHub was found to
hold, are still to be classified. `0` means caught up.

| Outcome | Means | Do |
| --- | --- | --- |
| `ok` | every number up to the newest item was classified | handle the observations, store the cursor |
| `partial` | the allowance of calls for one poll ran out first; `behind` numbers remain | the same; the next poll goes on from there |
| `unauthorized`, `unavailable` | a request failed, and `step.detail` says which; `behind` numbers remain, or `behind` is absent when nothing of the poll could be believed | the same for what was read, and record the failure |
| `repository_changed` | the name now stands for another repository than the one the cursor was counted in (deleted and created again) | stop; nothing was done and the cursor is unchanged. Starting again in the new repository is an operator's decision: store no cursor |
| `invalid_cursor` | the stored cursor is not this stream's | stop; nothing was done |

On the first four the observations returned are real and the cursor
returned is the one to store once they are handled. Being behind is not
loss: **nothing is skipped.** A burst is caught up over the following polls,
oldest first, with an allowance of 30 calls a poll beyond what the newest
page serves (2 without a token). A number costs one call, and a pull
request that neither newest page holds costs two. `behind` counts up to the
highest number known to be an item, a pull request that was found and
could not be described yet included. So there is nothing to record as missing and nothing to
recover by other means.

One failure that is not an outage: `unavailable` with the `detail`
`GitHub answered HTTP 403 for the issues listing` (or 404), poll after poll.
The token may not read issues. See the permissions below.

**A newest item that is deleted, or transferred away, after it was handed
on is not a failure.** The listing then ends below the watermark; the step
answers `ok` with no observations and the cursor unchanged, as long as the
listing's `repositoryId` is the cursor's. The next item opened takes the
next number and is reported once. With another id the same listing is
`repository_changed`.

#### What the token must be allowed

| Stream | Needs to read |
| --- | --- |
| issues | issues |
| pull requests | issues **and** pull requests |

Both streams find the numbers through the issues endpoints, which serve
issues and pull requests alike; only the pull request stream goes on to the
pulls endpoints. Both read the repository itself, which every token granted
to a repository may. GitHub answers a missing permission with 403 or 404,
not 401, so it shows as `unavailable`; the `detail` names the request that
was refused (`the issues listing`, `the pulls listing`, `an issue`, `a pull
request`, `the repository`) and nothing the response said.

#### What a poll costs

| One poll | With a token | Without |
| --- | --- | --- |
| Nothing new | 11 requests | 2 |
| Nothing new, and the newest page ends below the watermark | 12 | 3 |
| New numbers, all on the newest page | 13 (14 for pull requests) | 4 (5 for pull requests) |
| Catching up beyond the page, the allowance used up | 33 | 5 |
| The most a poll can ask | 35 | 7 |

The most is the page, three reads to confirm its newest number (two that
were gone before they were read, and a third), the whole allowance and the
repository. At twelve polls an hour that is 420 requests with a token.
Without one it is past GitHub's 60 an hour: GitHub then answers 403, the
poll is `unavailable`, and nothing is lost.

Ten of the eleven are the look above the newest item (one of the two
without a token). The twelfth is the read of the repository, made on every
poll while the newest page ends below the watermark: until the next item is
opened after the newest one was deleted or transferred away, or after an
item that was transferred in became the watermark. An issue transferred in from another repository takes the
next number and keeps its old creation time, so the listing never shows it
as newest. It is found when it is within 10 numbers (1 without a token)
above the newest item the poll knows of, and otherwise as soon as anything
newer is opened. One that was already there at the baseline is part of the
baseline and is not reported, as long as the baseline's look reached it: it
reads at most 30 numbers above the newest listed item (2 without a token).

#### What else differs from the workflow-run loop

- **Pass the cursor to the lister,** and pass the listing to the step
  whole: the step needs its `repositoryId`. A lister of Station's own must
  keep the same rules: classify each number in ascending order; believe the
  newest number only after a read of it, and when none of the newest is
  confirmed, read upward from the watermark instead of failing; count a
  pull request it found and could not describe as the newest known; treat 404, 410 and 301 for one
  number as "not an item"; stop before a number on any other failure; pass
  no number above the highest item found; read the repository's id last
  whenever the cursor would move; never follow a redirect or a `Link`
  header; give up on a request when its signal aborts or its deadline
  passes, without waiting for the body.
- **A refusal is final.** A refused item's number is done like any other.
- **`observedAt` only classifies.** It decides `stale_event`, and
  `malformed_request` for a creation time more than a day ahead, and nothing
  else. `occurredAt` is `createdAtMs`, where a run has `updatedAtMs`.
- **Fields are new.** `GITHUB_ISSUE_FIELDS` and `GITHUB_PULL_REQUEST_FIELDS`
  list what a matcher may name. `author_association` is the field to match on
  when a rule should fire only for an owner, member or collaborator; it is
  GitHub's statement about the author, not the author's.
  `pull_request.cross_repository` says whether a pull request comes from a
  fork; `pull_request.head_repository_id` is that repository's numeric id.
  No name of the head repository or its owner is in the event.
  `pull_request.base_ref` and `pull_request.head_repository_id` may be
  absent: a matcher that names one does not match such an event. A workflow
  run says the same with `run.head_repository_id` and `run.cross_repository`.
  Match on one of those, never on a fork's name or branch:
  `run.head_repository` is carried only when it is a valid `owner/repo`, and
  `run.head_branch` only for a run from the repository itself
  (`run.cross_repository` is `"false"`).
- **`repository` is GitHub's spelling**, not the configured one, when they
  differ in case. A matcher on `repository` should use GitHub's. This holds
  for workflow runs as well after 0.1.1, compared without regard to ASCII
  case; before it the workflow-run normalizer matched the configured name
  exactly.
- **A 403 or 429 from the new listers is `unavailable`,** whatever the
  response says, and only a 401 is `unauthorized`. The run lister still
  classifies a 403 by its headers; it no longer reads `total_count` or the
  `Link` header.

#### The one known limit

A number GitHub answers 404, 410 or 301 for is taken as "not an item" and,
once an item above it has been found, is not looked at again. If GitHub
later serves an item under that number (replication delay, an account
hidden and later restored), it is not reported.

### 2. The `github-poll` source, later

When Station wants Telltale to own timing as well, add one source per
Automation source with `backfill: true` (Station's first-poll behavior), its
interval and pinned workflow files, and subscribe Station's intake. Then:

- refusals arrive at the subscriber's `refusal` handler with the same reasons
  and semantic keys;
- overlap re-reads are not re-delivered, so assertions on `duplicate` counts
  from re-polling change (the ledger's dedupe still holds for crash replays);
- the interval and backoff are Telltale's, so "not due" is no longer a
  Station outcome;
- Station's mid-fetch revocation check becomes `remove()` / unsubscribe, after
  which a late result is dropped.

## Trust

Both sources are added `untrusted`. Station's automation prompt already frames
event fields as quoted data; nothing changes. Trust remains a property of the
route a request entered by, never of its content.
