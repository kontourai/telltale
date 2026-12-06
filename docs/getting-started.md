# Getting started

Telltale is published to npm as `@kontourai/telltale`. It is an ES module
package for Node.js 22 or newer with no runtime dependencies.

```sh
npm install @kontourai/telltale
```

## A host, a source, a subscriber

```js
import { TelltaleHost } from "@kontourai/telltale";

const host = new TelltaleHost();

// Adding does nothing yet. Options are checked now; a bad one throws.
host.add({
  id: "drop",
  type: "folder",
  options: { dir: "/srv/scans", mask: "*.pdf", every: "5s" },
});

// The first subscriber starts it. The first scan is the starting point:
// files already there are not reported.
const subscription = await host.subscribe("drop", (event) => {
  console.log(event.name, event.payload.file, event.trust); // "added", "a.pdf", "untrusted"
});

// The last subscriber leaving stops it: no timer, no scan.
await subscription.unsubscribe();
```

Every event has the same envelope: `id`, `ts`, `topic` (`drop/added`), `name`,
`source`, `payload`, `trust`, `dedupKey`, and `hops`, with `deliveryId`,
`occurredAt` and `cause` when they apply. See [design](design.md#the-event).

## Receive a webhook on your own server

Telltale never opens a port. Your server passes the raw request in and answers
with the status Telltale returns.

```js
import http from "node:http";
import { TelltaleHost } from "@kontourai/telltale";

const host = new TelltaleHost();
host.add({ id: "deploys", type: "webhook", options: { secret: process.env.DEPLOY_HOOK_SECRET } });
await host.subscribe("deploys", (event) => queue.push(event)); // your intake

http.createServer(async (req, res) => {
  const result = await host.receive("deploys", {
    headers: req.headers,
    body: () => readAtMost(req, 256 * 1024), // read only if the headers pass
  });
  res.writeHead(result.status, result.retryAfterSeconds ? { "Retry-After": result.retryAfterSeconds } : {});
  res.end(JSON.stringify(result.accepted ? { ok: true } : { code: result.reason }));
}).listen(8080);
```

The default scheme is `signed-timestamp`: the caller sends
`x-telltale-timestamp` (Unix seconds), `x-telltale-nonce` (16–128 URL-safe
characters) and `x-telltale-signature: sha256=<hex>` of
HMAC-SHA256(secret, `timestamp + "\n" + nonce + "\n" + body`). For GitHub, use
`scheme: "signed-body"`; for a device that can only send a token,
`scheme: "bearer"` (no integrity over the body; replay protection only with a
delivery header).

For several named credentials, bind a store instead of `secret`; it is read on
every request, so revoking a credential applies to the next one:

```js
host.add({
  id: "inbound",
  type: "webhook",
  bindings: { credentials: { lookup: (id) => ({ enabled: true, credential: myStore.get(id) }) } },
});
```

## Poll GitHub workflow runs

```js
host.add({
  id: "ci",
  type: "github-poll",
  options: {
    repository: "owner/repo",
    every: "5m",
    workflowFiles: ["main-qualification.yml"],
    token: process.env.GITHUB_TOKEN, // secret: redacted everywhere
  },
});
await host.subscribe("ci", {
  event: (e) => console.log(e.dedupKey, e.payload["run.conclusion"]),
  refusal: (r) => console.log("refused", r.reason, r.dedupKey),
});
```

The first look is the starting point. Pass `backfill: true` to have the first
look report runs completed inside the freshness window (72 hours by default).

## Poll GitHub for new issues and pull requests

The same source type reports each issue or pull request once, when it is
opened. One source reports one kind:

```js
host.add({ id: "issues", type: "github-poll", options: { repository: "owner/repo", reports: "issues" } });
host.add({ id: "pulls", type: "github-poll", options: { repository: "owner/repo", reports: "pull_requests" } });

await host.subscribe("issues", (e) => {
  // "issue.opened", "issue:3001:opened", "NONE"
  console.log(e.name, e.dedupKey, e.payload["issue.author_association"]);
});
await host.subscribe("pulls", (e) => {
  console.log(e.payload["pull_request.html_url"], e.payload["pull_request.draft"]); // "...", "false"
});
```

The first look is the starting point here too, with no `backfill`: what the
repository already holds is not reported, for every item the first look
reached. It reaches the newest page of the listing and up to 30 numbers
above it (2 without a token); only a long run of issues transferred in from
elsewhere, which GitHub does not list as newest, can lie beyond that, and
those are reported by the following looks. GitHub numbers issues and pull
requests in one sequence, and the source works through the numbers in order,
keeping the last one it has dealt with. No clock, yours or GitHub's, decides
what is new, and no number is skipped. The source also remembers GitHub's id
of the repository: if the name comes to stand for another repository, it
stops instead of counting on.

The event carries the id, number, URL, author association and creation time.
A pull request adds its draft flag, head SHA, whether it comes from another
repository (`pull_request.cross_repository`), that repository's numeric id,
and its base branch when the name is plain. It never carries the title, body,
labels, a `login`, the head branch name or a fork's name. It is `untrusted`:
read the item yourself, as outside content, if your consumer needs its text.

Delivery to subscribers is at least once. When one of two subscribers fails,
the look is retried from that item and the other gets it again, with the same
`dedupKey`: dedupe on it. An item that is not taken before it passes the
freshness bound (`maxEventAgeHours`, 72 by default) is refused as stale,
once, instead of being delivered late.

A token must be allowed to read issues for either kind, and pull requests as
well for `reports: "pull_requests"`: both find the numbers through the
issues endpoints. A public repository needs no token, but without one a look
makes only 2 calls beyond the newest page, where a token allows 30.

When many items are opened at once, the source reports the oldest first and
catches up over the following looks; `host.status(id).note` says how many
numbers it is behind. Nothing is dropped to keep up.

## Status

```js
host.status("ci");
// { state: "failing", failures: 2, failingSince: "...", error: "GitHub was unavailable", emitted: 4, refused: 0, ... }
```

Status lines never carry outside text, so they are safe to show to an agent.

## Troubleshooting

- **`not_listening` (404) from `receive`.** Nothing is subscribed to that
  source, so it is not running. Subscribe at startup.
- **`policy_unavailable` from a webhook.** The credential store or replay
  ledger threw, a credential's secret is under 32 characters (the log names
  it), or the replay ledger is full of live keys.
- **A polling source reports nothing on its first look.** That is the rule;
  use `backfill` for GitHub workflow runs if you want the window. Issues and
  pull requests have no `backfill`.
- **An issue or pull request source says "catching up: n numbers behind".**
  More was opened than one look reads beyond the newest page. A look may
  make 30 calls there with a token and 2 without; a number costs one call,
  and a pull request that is on neither newest page two. It reports the
  oldest first and catches up over the next looks; nothing is skipped. A
  token makes it fifteen times faster.
- **An issue or pull request source fails with "GitHub answered HTTP 403 for
  the issues listing"** (or 404). The token may not read issues. Both kinds
  need that, and `pull_requests` needs pull requests too. GitHub also uses
  403 and 429 for rate limits, and nothing in the response is trusted to
  tell the two apart, so the error names the request and the status and
  nothing else. Only a 401 is "GitHub did not accept the credential".
- **An issue or pull request source fails with "the repository is not the
  one this source started with".** The repository was deleted and created
  again under its name. Its numbers start over, so the source will not go
  on by itself; clear its state to take a new starting point there.
- **An issue or pull request source fails with "the stored cursor is not this
  source's".** Its stored state is not a cursor for this repository and
  stream. The source will not start over on its own, because that would skip
  whatever was opened meanwhile; clear its state to take a new starting
  point.
- **`rate_limited` for a valid request.** The unauthenticated budget tripped
  after many refused requests, or too many requests were still
  authenticating at once; it clears when the minute passes. Give the body
  reader you pass to `receive` a deadline, so a sender that never finishes its
  body cannot hold room in the budget.
- **`replay` for a request you never delivered.** A copy of it is being
  delivered right now, or a `signed-body` sender sent byte-identical bodies
  for two different happenings. A request whose delivery failed (`503
  delivery_failed`) is not a replay: send it again.
