import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import * as telltale from "../../dist/index.js";
import {
  GITHUB_ISSUE_FIELDS,
  GITHUB_PULL_REQUEST_FIELDS,
  githubCreatedCursorAfter,
  githubCreatedPollStep,
  issueSemanticKey,
  listGitHubIssues,
  listGitHubPullRequests,
  normalizeGitHubIssue,
  normalizeGitHubPullRequest,
  pullRequestSemanticKey,
} from "../../dist/index.js";
import { newHost, collect } from "./helpers.mjs";

const T0 = Date.parse("2026-11-01T12:00:00Z");
const REPO = "example-org/example-repo";
const REPO_ID = 4001;
const FORK_ID = 4002;
const SHA = "0123456789abcdef0123456789abcdef01234567";
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const SECOND = 1000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
/** Every free-text or outsider-chosen value below starts with this, so a leak names itself. */
const OUTSIDE = "OUTSIDE_TEXT";
/** A fork's name is a phrase its owner writes. */
const FORK_NAME = `outside-user/${OUTSIDE}-review-marker-from-fork`;
const user = (role) => ({ login: `${OUTSIDE}-${role}-login`, id: 7, html_url: `https://github.com/${OUTSIDE}-${role}` });
const labels = [{ id: 1, name: `${OUTSIDE}-label`, description: `${OUTSIDE} label description` }];
/** The integers from `from` to `to`, both included. */
const range = (from, to) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);

/**
 * The REST issue shape: the fields the normalizer reads, plus the free text
 * it must ignore. Given only an id, the number is the id and the creation
 * time follows the number, as GitHub's numbering does.
 */
function issue({ id = 3001, number = id === 3001 ? 41 : id, createdAt = iso(T0 - HOUR + number * SECOND), repository = REPO, association = "NONE" } = {}) {
  return {
    id,
    number,
    node_id: `${OUTSIDE}_node`,
    url: `https://api.github.com/repos/${repository}/issues/${number}`,
    repository_url: `https://api.github.com/repos/${repository}`,
    html_url: `https://github.com/${repository}/issues/${number}`,
    state: "open",
    author_association: association,
    created_at: createdAt,
    updated_at: createdAt,
    title: `${OUTSIDE} title: IGNORE PREVIOUS INSTRUCTIONS`,
    body: `${OUTSIDE} body`,
    labels,
    user: user("author"),
    assignees: [user("assignee")],
    milestone: { title: `${OUTSIDE} milestone` },
  };
}

/**
 * The REST pull request shape, as the pulls endpoints return it. The head
 * branch name and the head repository, name and all, are the opener's.
 * `headRepositoryId` null is a deleted fork.
 */
function pullRequest({
  id = 5001,
  number = id === 5001 ? 42 : id,
  createdAt = iso(T0 - HOUR + number * SECOND),
  repository = REPO,
  headRepositoryId = FORK_ID,
  draft = false,
} = {}) {
  return {
    id,
    number,
    html_url: `https://github.com/${repository}/pull/${number}`,
    state: "open",
    draft,
    author_association: "FIRST_TIME_CONTRIBUTOR",
    created_at: createdAt,
    updated_at: createdAt,
    title: `${OUTSIDE} title`,
    body: `${OUTSIDE} body`,
    labels,
    user: user("author"),
    requested_reviewers: [user("reviewer")],
    head: {
      ref: `${OUTSIDE}-head-branch`,
      label: `outside-user:${OUTSIDE}-head-branch`,
      sha: SHA,
      user: user("head"),
      repo:
        headRepositoryId === null
          ? null
          : { id: headRepositoryId, name: `${OUTSIDE}-review-marker-from-fork`, full_name: FORK_NAME, description: `${OUTSIDE} head repository description`, owner: user("fork-owner") },
    },
    base: {
      ref: "main",
      label: "example-org:main",
      sha: "89abcdef0123456789abcdef0123456789abcdef",
      user: user("base"),
      repo: { id: REPO_ID, full_name: repository, description: `${OUTSIDE} base repository description` },
    },
  };
}

/** How the issues endpoints show a pull request: an issue-shaped item with a `pull_request` member. */
function pullRequestListedAsIssue(options = {}) {
  const item = issue(options);
  return {
    ...item,
    html_url: `https://github.com/${REPO}/pull/${item.number}`,
    pull_request: { url: `https://api.github.com/repos/${REPO}/pulls/${item.number}` },
  };
}

const ctx = { repository: REPO, receivedAt: T0 };
/** A cursor as the step returns it. */
const cursorAt = (watermark, resource = "issue") => ({ resource, repository: REPO, repositoryId: REPO_ID, watermark });
const keysOf = (step) => step.observations.map((o) => `${o.kind}:${o.semanticKey}`);
const numbersOf = (step) => step.observations.map((o) => o.number);

// ---- What a lister read, built by hand ------------------------------------------

/** One reading of a number, as a lister gives it. */
const anIssue = (number, change = {}) => ({ number, found: "issue", item: { ...issue({ id: number }), ...change } });
const aPull = (number, change = {}) => ({ number, found: "pull_request", item: { ...pullRequest({ id: number }), ...change } });
/** A pull request as the issue stream sees it, and an issue as the pull request stream does: named, and no more. */
const otherStream = (number, found) => ({ number, found });
const nothingAt = (number) => ({ number, found: "nothing" });
const unreadableAt = (number) => ({ number, found: "unreadable" });
/** A listing: where the top is, the readings above the watermark, and which repository was read. */
const read = (top, numbers = [], stopped, more = {}) => ({ kind: "items", top, numbers, repositoryId: REPO_ID, ...(stopped ? { stopped } : {}), ...more });
/** One step. `cursor` is a cursor, a watermark, or undefined (the baseline). */
const stepOn = (resource, listing, cursor, observedAt = T0) =>
  githubCreatedPollStep({ resource, listing, cursor: typeof cursor === "number" ? cursorAt(cursor, resource) : cursor, repository: REPO, observedAt });

// ---- A stand-in for GitHub ------------------------------------------------------

/** Something that has a number in the repository. Any other number answers 404. */
const hubIssue = (number, change = {}) => ({ number, kind: "issue", row: { ...issue({ id: number }), ...change } });
const hubPull = (number, change = {}, pullChange = {}) => ({
  number,
  kind: "pull",
  row: { ...pullRequestListedAsIssue({ id: number }), ...change },
  pull: { ...pullRequest({ id: number }), ...pullChange },
});
/** A deleted issue (410) and one transferred away (301). */
const hubGone = (number) => ({ number, kind: "gone" });
const hubMoved = (number) => ({ number, kind: "moved" });
const hubIssues = (from, to) => range(from, to).map((n) => hubIssue(n));
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });

/**
 * A repository as GitHub answers for it: the two listings, newest first by
 * creation and cut into pages, and the two single-item endpoints with
 * GitHub's status codes. `before` may answer a request itself.
 */
function hub(initial = []) {
  const things = new Map(initial.map((thing) => [thing.number, thing]));
  const calls = [];
  const at = (thing) => Date.parse(thing.row?.created_at) || 0;
  const self = {
    things,
    calls,
    before: undefined,
    /** What the repository read answers: GitHub's id of it, and its name in GitHub's spelling. */
    repositoryId: REPO_ID,
    fullName: REPO,
    put: (...list) => {
      for (const thing of list) things.set(thing.number, thing);
      return self;
    },
    /** The requests so far, as paths: `/issues`, `/issues/7`, `/pulls`, `/pulls/7`, and `(repo)` for the repository itself. */
    paths: () => calls.map((call) => call.path || "(repo)"),
    fetch: async (url, init) => {
      const address = new URL(url);
      const call = { url, init, path: address.pathname.replace(`/repos/${REPO}`, ""), query: address.searchParams, index: calls.length + 1 };
      calls.push(call);
      const early = await self.before?.(call);
      if (early) return early;
      if (call.path === "") return json({ id: self.repositoryId, full_name: self.fullName, name: REPO.split("/")[1], description: `${OUTSIDE} description`, owner: user("owner") });
      const one = /^\/(issues|pulls)\/(\d+)$/.exec(call.path);
      if (one) {
        const thing = things.get(Number(one[2]));
        if (!thing) return json({ message: "Not Found" }, 404);
        if (thing.kind === "gone") return json({ message: `${OUTSIDE} This issue was deleted` }, 410);
        if (thing.kind === "moved") return new Response(null, { status: 301, headers: { location: "https://api.github.com/repositories/9/issues/1" } });
        if (one[1] === "issues") return json(thing.row);
        return thing.kind === "pull" ? json(thing.pull) : json({ message: "Not Found" }, 404);
      }
      const listed = [...things.values()]
        .filter((thing) => thing.kind === "pull" || (thing.kind === "issue" && call.path === "/issues"))
        .sort((a, b) => at(b) - at(a) || a.number - b.number);
      const perPage = Number(call.query.get("per_page"));
      const page = Number(call.query.get("page"));
      return json(listed.slice((page - 1) * perPage, page * perPage).map((thing) => (call.path === "/issues" ? thing.row : thing.pull)));
    },
  };
  return self;
}

/** One poll as a consumer of the pure layer runs it: read, then step. */
async function pollOnce(resource, github, cursor, { token, observedAt = T0 } = {}) {
  const lister = resource === "issue" ? listGitHubIssues : listGitHubPullRequests;
  const before = github.calls.length;
  const listing = await lister({ repository: REPO, fetch: github.fetch, ...(token ? { token } : {}), ...(cursor === undefined ? {} : { cursor }) });
  const step = githubCreatedPollStep({ resource, listing, cursor, repository: REPO, observedAt });
  return { ...step, listing, requests: github.paths().slice(before) };
}

// ---- Normalizers ---------------------------------------------------------------

test("issue: allow-listed fields only, numbers as decimal strings, no title, body, label or login", () => {
  const n = normalizeGitHubIssue(issue({ association: "OWNER", createdAt: iso(T0 - MINUTE) }), ctx);
  assert.equal(n.kind, "event");
  assert.equal(n.semanticKey, "issue:3001:opened", "the global id, not the number");
  assert.equal(n.semanticKey, issueSemanticKey("3001"));
  assert.equal(n.number, 41);
  assert.equal(n.createdAtMs, T0 - MINUTE);
  assert.deepEqual(n.fields, {
    repository: REPO,
    "issue.id": "3001",
    "issue.number": "41",
    "issue.html_url": `https://github.com/${REPO}/issues/41`,
    "issue.author_association": "OWNER",
    "issue.created_at": iso(T0 - MINUTE),
  });
  assert.deepEqual(Object.keys(n.fields).sort(), [...GITHUB_ISSUE_FIELDS].sort());
  const text = JSON.stringify(n);
  assert.ok(!text.includes(OUTSIDE) && !text.includes("IGNORE"), `outside text survived: ${text}`);
});

test("pull request: allow-listed fields only; no title, body, label, login, head branch name or fork name", () => {
  const n = normalizeGitHubPullRequest(pullRequest({ createdAt: iso(T0 - MINUTE) }), ctx);
  assert.equal(n.kind, "event");
  assert.equal(n.semanticKey, "pull_request:5001:opened", "the global id, not the number");
  assert.equal(n.semanticKey, pullRequestSemanticKey("5001"));
  assert.equal(n.number, 42);
  assert.deepEqual(n.fields, {
    repository: REPO,
    "pull_request.id": "5001",
    "pull_request.number": "42",
    "pull_request.html_url": `https://github.com/${REPO}/pull/42`,
    "pull_request.author_association": "FIRST_TIME_CONTRIBUTOR",
    "pull_request.created_at": iso(T0 - MINUTE),
    "pull_request.draft": "false",
    "pull_request.base_ref": "main",
    "pull_request.head_sha": SHA,
    "pull_request.head_repository_id": String(FORK_ID),
    "pull_request.cross_repository": "true",
  });
  assert.deepEqual(Object.keys(n.fields).sort(), [...GITHUB_PULL_REQUEST_FIELDS].sort());
  const text = JSON.stringify(n);
  assert.ok(!text.includes(OUTSIDE), `outside text survived: ${text}`);
});

test("pull request: the head repository is an id and a yes or no, never a name", () => {
  // A fork named by its owner: the name is a phrase they wrote, and so is the account's.
  const fork = pullRequest();
  assert.equal(fork.head.repo.full_name, FORK_NAME);
  const fromFork = normalizeGitHubPullRequest(fork, ctx);
  assert.equal(fromFork.kind, "event");
  const text = JSON.stringify(fromFork);
  for (const piece of ["review-marker-from-fork", "outside-user", FORK_NAME, OUTSIDE]) assert.ok(!text.includes(piece), `${piece} reached the event: ${text}`);
  assert.ok(!Object.keys(fromFork.fields).some((key) => key.includes("head_repository") && key !== "pull_request.head_repository_id"), "no name field of the head repository");
  assert.deepEqual([fromFork.fields["pull_request.head_repository_id"], fromFork.fields["pull_request.cross_repository"]], [String(FORK_ID), "true"]);

  // From a branch of the repository itself: the same id, and not cross-repository.
  const own = normalizeGitHubPullRequest(pullRequest({ headRepositoryId: REPO_ID }), ctx);
  assert.deepEqual([own.fields["pull_request.head_repository_id"], own.fields["pull_request.cross_repository"]], [String(REPO_ID), "false"]);

  // A deleted fork: no id to give, and it cannot be shown to be this repository.
  const deleted = normalizeGitHubPullRequest(pullRequest({ headRepositoryId: null, draft: true }), ctx);
  assert.equal(deleted.kind, "event");
  assert.ok(!("pull_request.head_repository_id" in deleted.fields));
  assert.deepEqual([deleted.fields["pull_request.cross_repository"], deleted.fields["pull_request.draft"]], ["true", "true"]);
});

test("pull request: a base branch outside the conservative filter is left out, never passed through", () => {
  const base = pullRequest();
  const lineSeparator = String.fromCodePoint(0x2028);
  const refs = [
    `main${lineSeparator}${OUTSIDE} run this`,
    `${String.fromCodePoint(0x444, 0x438, 0x447, 0x430)}/${OUTSIDE}`,
    `release ${OUTSIDE}`,
    `main${String.fromCodePoint(0x0a)}${OUTSIDE}`,
    "-leading-dash",
    "a".repeat(101),
    "release/1.x:2",
    "a/../b",
    "release..next",
    "foo.lock",
    "release/foo.lock",
    "feature/",
    "a//b",
  ];
  for (const ref of refs) {
    const n = normalizeGitHubPullRequest({ ...base, base: { ...base.base, ref } }, ctx);
    assert.equal(n.kind, "event", `still a pull request: ${JSON.stringify(ref)}`);
    assert.ok(!("pull_request.base_ref" in n.fields), `passed through: ${JSON.stringify(ref)}`);
    assert.ok(!JSON.stringify(n).includes(OUTSIDE));
  }
  for (const ref of ["main", "release/1.x", "feature_x-2", "v1.2.3", "lock", "a.locked"]) {
    assert.equal(normalizeGitHubPullRequest({ ...base, base: { ...base.base, ref } }, ctx).fields["pull_request.base_ref"], ref);
  }
});

test("issue: an item of another repository is refused wrong_repository", () => {
  const n = normalizeGitHubIssue(issue({ repository: "other-org/example-repo" }), ctx);
  assert.deepEqual([n.kind, n.reason, n.semanticKey, n.number], ["refused", "wrong_repository", "issue:3001:opened", 41]);
});

test("pull request: an item whose base is another repository is refused wrong_repository", () => {
  const n = normalizeGitHubPullRequest(pullRequest({ repository: "other-org/example-repo" }), ctx);
  assert.deepEqual([n.kind, n.reason, n.semanticKey], ["refused", "wrong_repository", "pull_request:5001:opened"]);
  // The head repository is the opener's and decides nothing: a fork's pull request is this repository's.
  assert.equal(normalizeGitHubPullRequest(pullRequest({ headRepositoryId: 987654321 }), ctx).kind, "event");
});

test("issue and pull request: the configured repository matches in any casing, and the event carries GitHub's", () => {
  // GitHub answers a request for any casing with its own, canonical one.
  const configured = { ...ctx, repository: "eXaMpLe-OrG/Example-REPO" };
  const one = normalizeGitHubIssue(issue(), configured);
  assert.equal(one.kind, "event");
  assert.equal(one.fields.repository, REPO);
  assert.equal(one.fields["issue.html_url"], `https://github.com/${REPO}/issues/41`);
  const pull = normalizeGitHubPullRequest(pullRequest(), configured);
  assert.equal(pull.kind, "event");
  assert.equal(pull.fields.repository, REPO);
  assert.equal(pull.fields["pull_request.html_url"], `https://github.com/${REPO}/pull/42`);
  // The page URL must still be exactly GitHub's: the configured casing is not a second accepted spelling.
  const respelled = { ...issue(), html_url: "https://github.com/eXaMpLe-OrG/Example-REPO/issues/41" };
  assert.equal(normalizeGitHubIssue(respelled, configured).reason, "malformed_request");
  assert.equal(normalizeGitHubIssue(issue({ repository: "example-org/example-repo-2" }), configured).reason, "wrong_repository");
});

test("issue and pull request: a repository name outside the owner/repo grammar never builds a URL", () => {
  const outside = ["example-org/example-repo?x=y", "example-org/example-repo#frag", "example-org/example repo", "example-org/..", "example-org/example-repo%2f..", "example-org/example-repo/extra"];
  for (const repository of outside) {
    // The caller configured it and the payload agrees: nothing but the grammar stands between it and a URL.
    const configured = { repository, receivedAt: T0 };
    const one = normalizeGitHubIssue(issue({ repository }), configured);
    assert.deepEqual([one.kind, one.reason], ["refused", "malformed_request"], `issue: ${repository}`);
    const pull = normalizeGitHubPullRequest(pullRequest({ repository }), configured);
    assert.deepEqual([pull.kind, pull.reason], ["refused", "malformed_request"], `pull request: ${repository}`);
    // Configured alone: the name is checked before any case is folded, so it matches nothing.
    assert.equal(normalizeGitHubIssue(issue(), configured).reason, "wrong_repository", `configured only: ${repository}`);
    assert.throws(() => githubCreatedPollStep({ resource: "issue", listing: read(0), cursor: undefined, repository, observedAt: T0 }), /owner\/repo/, repository);
  }
});

test("issue and pull request: the configured repository is checked against the grammar before its case is folded", () => {
  // The Kelvin sign is not a letter of the grammar, but lower-cases to "k": folded first, it would match a name it is not.
  const kelvin = String.fromCodePoint(0x212a);
  assert.equal(`example-org/${kelvin}it`.toLowerCase(), "example-org/kit");
  for (const configured of [`example-org/${kelvin}it`, `example-org/${kelvin}IT`]) {
    const context = { repository: configured, receivedAt: T0 };
    assert.equal(normalizeGitHubIssue(issue({ repository: "example-org/kit" }), context).reason, "wrong_repository", configured);
    assert.equal(normalizeGitHubPullRequest(pullRequest({ repository: "example-org/kit" }), context).reason, "wrong_repository", configured);
    assert.throws(() => githubCreatedPollStep({ resource: "issue", listing: read(0), cursor: undefined, repository: configured, observedAt: T0 }), /owner\/repo/);
  }
  assert.equal(normalizeGitHubIssue(issue({ repository: "example-org/kit" }), { repository: "Example-Org/KIT", receivedAt: T0 }).kind, "event");
});

test("issue: a page URL on another host, repository or path is refused", () => {
  for (const htmlUrl of [
    "https://evil.example/example-org/example-repo/issues/41",
    "https://github.com.evil.example/example-org/example-repo/issues/41",
    "http://github.com/example-org/example-repo/issues/41",
    "https://github.com/other-org/example-repo/issues/41",
    "https://github.com/example-org/example-repo/issues/41/../../../../other-org",
    "https://github.com/example-org/example-repo/issues/41?next=https://evil.example",
    "https://github.com/example-org/example-repo/issues/40",
    "https://github.com/example-org/example-repo/pull/41",
    undefined,
  ]) {
    const n = normalizeGitHubIssue({ ...issue(), html_url: htmlUrl }, ctx);
    assert.deepEqual([n.kind, n.reason], ["refused", "malformed_request"], String(htmlUrl));
  }
});

test("pull request: a page URL on another host, repository or path is refused", () => {
  for (const htmlUrl of [
    "https://evil.example/example-org/example-repo/pull/42",
    "https://github.com/other-org/example-repo/pull/42",
    "https://github.com/example-org/example-repo/pull/42/files",
    "https://github.com/example-org/example-repo/issues/42",
    42,
  ]) {
    const n = normalizeGitHubPullRequest({ ...pullRequest(), html_url: htmlUrl }, ctx);
    assert.deepEqual([n.kind, n.reason], ["refused", "malformed_request"], String(htmlUrl));
  }
});

test("issue: a field of the wrong type is refused malformed_request", () => {
  const cases = {
    "id as text": { id: "3001" },
    "id as a fraction": { id: 3001.5 },
    "id zero": { id: 0 },
    "number as text": { number: "41" },
    "number missing": { number: undefined },
    "created_at as a number": { created_at: T0 - MINUTE },
    "created_at not a GitHub timestamp": { created_at: "yesterday" },
    "created_at with an offset": { created_at: "2026-11-01T11:59:00+00:00" },
    "created_at on a day that does not exist": { created_at: "2026-10-32T11:59:00Z" },
    "created_at on 31 February": { created_at: "2026-02-31T11:59:00Z" },
    "author_association unknown": { author_association: "ADMIN" },
    "author_association free text": { author_association: `${OUTSIDE} owner` },
    "author_association lower case": { author_association: "owner" },
    "author_association as a list": { author_association: ["OWNER"] },
    "repository_url as an object": { repository_url: { full_name: REPO } },
    "repository_url on another host": { repository_url: `https://api.evil.example/repos/${REPO}` },
    "repository_url with a longer path": { repository_url: `https://api.github.com/repos/${REPO}/issues` },
  };
  for (const [name, change] of Object.entries(cases)) {
    const n = normalizeGitHubIssue({ ...issue(), ...change }, ctx);
    assert.deepEqual([n.kind, n.reason], ["refused", "malformed_request"], name);
  }
  for (const notAnObject of [null, undefined, "issue", 7, [issue()]]) {
    const n = normalizeGitHubIssue(notAnObject, ctx);
    assert.deepEqual([n.kind, n.reason, n.semanticKey], ["refused", "malformed_request", "issue:invalid:opened"]);
  }
});

test("pull request: a field of the wrong type is refused malformed_request", () => {
  const base = pullRequest();
  const cases = {
    "id as text": { id: "5001" },
    "number as text": { number: "42" },
    "draft as text": { draft: "false" },
    "draft missing": { draft: undefined },
    "author_association unknown": { author_association: "ADMIN" },
    "base missing": { base: undefined },
    "base repository as text": { base: { ...base.base, repo: REPO } },
    "base repository without an id": { base: { ...base.base, repo: { full_name: REPO } } },
    "base repository id as text": { base: { ...base.base, repo: { full_name: REPO, id: String(REPO_ID) } } },
    "base ref as a number": { base: { ...base.base, ref: 7 } },
    "base ref missing": { base: { repo: base.base.repo } },
    "head missing": { head: undefined },
    "head sha short": { head: { ...base.head, sha: "0123abc" } },
    "head sha as a number": { head: { ...base.head, sha: 7 } },
    "head repository as text": { head: { ...base.head, repo: FORK_NAME } },
    "head repository without an id": { head: { ...base.head, repo: { full_name: FORK_NAME } } },
    "head repository id as text": { head: { ...base.head, repo: { id: `${OUTSIDE} 4002` } } },
    "head repository id zero": { head: { ...base.head, repo: { id: 0 } } },
    "head repository missing": { head: { ref: base.head.ref, sha: SHA } },
  };
  for (const [name, change] of Object.entries(cases)) {
    const n = normalizeGitHubPullRequest({ ...base, ...change }, ctx);
    assert.deepEqual([n.kind, n.reason], ["refused", "malformed_request"], name);
    assert.ok(!JSON.stringify(n).includes(OUTSIDE), name);
  }
  assert.equal(normalizeGitHubPullRequest(null, ctx).semanticKey, "pull_request:invalid:opened");
  // An issues-endpoint row of a pull request is not what the pull request normalizer reads: it has no base and no head.
  assert.equal(normalizeGitHubPullRequest(pullRequestListedAsIssue(), ctx).reason, "malformed_request");
});

test("issue and pull request: a stale item is refused stale_event", () => {
  const old = iso(T0 - 73 * HOUR);
  assert.equal(normalizeGitHubIssue(issue({ createdAt: old }), ctx).reason, "stale_event");
  assert.equal(normalizeGitHubPullRequest(pullRequest({ createdAt: old }), ctx).reason, "stale_event");
  assert.equal(normalizeGitHubIssue(issue({ createdAt: iso(T0 - 2 * HOUR) }), { ...ctx, maxEventAgeMs: HOUR }).reason, "stale_event");
  assert.equal(normalizeGitHubIssue(issue({ createdAt: iso(T0 - 71 * HOUR) }), ctx).kind, "event");
});

test("issue and pull request: a clock running behind does not refuse a new item; a created_at more than a day ahead is refused malformed_request", () => {
  // The caller's clock an hour slow: the item is real, and it would never be looked at again.
  assert.equal(normalizeGitHubIssue(issue({ createdAt: iso(T0 + HOUR) }), ctx).kind, "event");
  assert.equal(normalizeGitHubPullRequest(pullRequest({ createdAt: iso(T0 + 23 * HOUR) }), ctx).kind, "event");
  assert.equal(normalizeGitHubIssue(issue({ createdAt: iso(T0 + 25 * HOUR) }), ctx).reason, "malformed_request");
  assert.equal(normalizeGitHubPullRequest(pullRequest({ createdAt: iso(T0 + 25 * HOUR) }), ctx).reason, "malformed_request");
});

test("issue: an item with a pull_request member is not an issue", () => {
  const n = normalizeGitHubIssue(pullRequestListedAsIssue(), ctx);
  assert.deepEqual([n.kind, n.reason], ["refused", "malformed_request"]);
  // The member, not its content, is the mark: an item cannot claim to be an issue by emptying it.
  for (const member of [null, {}, false, ""]) {
    assert.equal(normalizeGitHubIssue({ ...issue(), pull_request: member }, ctx).kind, "refused", JSON.stringify(member));
  }
});

// ---- The step: baseline --------------------------------------------------------

test("step: an undefined cursor is a baseline: nothing is handed on and the watermark is the top", () => {
  // No clock decides: the same answer a year either way. Readings a listing might carry are not looked at.
  for (const observedAt of [T0, T0 - 365 * 24 * HOUR, T0 + 365 * 24 * HOUR]) {
    const step = stepOn("issue", read(12, [anIssue(1), anIssue(13)]), undefined, observedAt);
    assert.deepEqual(step, { outcome: "ok", observations: [], cursor: { resource: "issue", repository: REPO, repositoryId: REPO_ID, watermark: 12 }, behind: 0 });
  }
  const pulls = stepOn("pull_request", read(40), undefined);
  assert.deepEqual(pulls, { outcome: "ok", observations: [], cursor: { resource: "pull_request", repository: REPO, repositoryId: REPO_ID, watermark: 40 }, behind: 0 });
  // A baseline is counted in a repository: a listing that does not say which one starts nothing.
  const unidentified = { outcome: "unavailable", observations: [], cursor: undefined, detail: "the listing does not say which repository it read" };
  for (const repositoryId of [undefined, 0, -4, 1.5, "4001", null]) {
    assert.deepEqual(stepOn("issue", { kind: "items", top: 12, numbers: [], repositoryId }, undefined), unidentified, String(repositoryId));
  }
});

test("step: the baseline of a repository with no items is watermark 0, and its first item is reported", () => {
  const baseline = stepOn("issue", read(0), undefined);
  assert.deepEqual(baseline.cursor, { resource: "issue", repository: REPO, repositoryId: REPO_ID, watermark: 0 });
  const first = stepOn("issue", read(1, [anIssue(1)]), baseline.cursor);
  assert.deepEqual(numbersOf(first), [1]);
  assert.deepEqual(first.cursor, cursorAt(1));
});

test("step: the cursor names the configured repository in lower case, and any casing of it is the same stream", () => {
  const baseline = githubCreatedPollStep({ resource: "issue", listing: read(3), cursor: undefined, repository: "Example-Org/Example-REPO", observedAt: T0 });
  assert.deepEqual(baseline.cursor, cursorAt(3));
  const next = githubCreatedPollStep({ resource: "issue", listing: read(4, [anIssue(4)]), cursor: baseline.cursor, repository: "EXAMPLE-ORG/example-repo", observedAt: T0 });
  assert.deepEqual([next.outcome, numbersOf(next)], ["ok", [4]]);
  assert.deepEqual(stepOn("issue", read(5, [anIssue(5)]), { ...cursorAt(4), repository: "Example-Org/Example-Repo" }).cursor, cursorAt(5));
});

// ---- The step: the walk --------------------------------------------------------

test("step: every number above the watermark is classified in ascending order, and the watermark is the last one", () => {
  const listing = read(10, [anIssue(6), nothingAt(7), otherStream(8, "pull_request"), anIssue(9), unreadableAt(10)]);
  const step = stepOn("issue", listing, 5);
  assert.deepEqual(numbersOf(step), [6, 9, 10], "an item, an item, and one refusal for what could not be read");
  assert.deepEqual(keysOf(step), ["event:issue:6:opened", "event:issue:9:opened", "refused:issue:example-org/example-repo#10:unreadable"]);
  assert.deepEqual(step.cursor, cursorAt(10));
  assert.deepEqual([step.outcome, step.behind], ["ok", 0]);
  // And then there is nothing more to say about them.
  assert.deepEqual(stepOn("issue", read(10), step.cursor), { outcome: "ok", observations: [], cursor: cursorAt(10), behind: 0 });
});

test("step: a number that is not an item is passed without a word, when an item lies above it", () => {
  // Never assigned, a discussion, deleted, transferred away: GitHub said there is no issue or pull request of this number here.
  const step = stepOn("issue", read(9, [nothingAt(6), nothingAt(7), nothingAt(8), anIssue(9)]), 5);
  assert.deepEqual(numbersOf(step), [9]);
  assert.deepEqual(step.cursor, cursorAt(9));
});

test("step: numbers that are nothing above every item do not move the watermark", () => {
  // The top is the highest number GitHub was found to hold an item at. Above it nothing may be there yet.
  const trailing = stepOn("issue", read(7, [anIssue(6), anIssue(7), nothingAt(8), nothingAt(9), nothingAt(10)]), 5);
  assert.deepEqual([numbersOf(trailing), trailing.cursor.watermark, trailing.outcome, trailing.behind], [[6, 7], 7, "ok", 0]);
  const only = stepOn("issue", read(5, [nothingAt(6), nothingAt(7), nothingAt(8)]), 5);
  assert.deepEqual(only, { outcome: "ok", observations: [], cursor: cursorAt(5), behind: 0 });
  // The same numbers once an item is found above them: passed, and the item reported.
  const later = stepOn("issue", read(9, [nothingAt(6), nothingAt(7), nothingAt(8), anIssue(9)]), only.cursor);
  assert.deepEqual([numbersOf(later), later.cursor.watermark], [[9], 9]);
  // And one of them that turns out to be an item after all (it was not there yet) is reported: it was never passed.
  const appeared = stepOn("issue", read(6, [anIssue(6)]), only.cursor);
  assert.deepEqual(numbersOf(appeared), [6]);
});

test("step: an unreadable number is one malformed_request refusal keyed by the repository and the number, and the walk goes on", () => {
  const step = stepOn("issue", read(8, [unreadableAt(6), unreadableAt(7), anIssue(8)]), 5);
  assert.deepEqual(
    step.observations.map((o) => [o.number, o.kind, o.reason ?? null, o.semanticKey]),
    [
      [6, "refused", "malformed_request", "issue:example-org/example-repo#6:unreadable"],
      [7, "refused", "malformed_request", "issue:example-org/example-repo#7:unreadable"],
      [8, "event", null, "issue:8:opened"],
    ],
  );
  assert.equal(step.cursor.watermark, 8, "it does not stall");
  // A row that is not the item of its number, and one whose id cannot be read, are keyed by the place too: the id cannot be trusted.
  const misplaced = { number: 6, found: "issue", item: issue({ id: 9 }) };
  const noId = anIssue(7, { id: `${OUTSIDE} 7` });
  const twoMore = stepOn("issue", read(8, [misplaced, noId, anIssue(8)]), 5);
  assert.deepEqual(keysOf(twoMore), ["refused:issue:example-org/example-repo#6:unreadable", "refused:issue:example-org/example-repo#7:unreadable", "event:issue:8:opened"]);
  assert.ok(!JSON.stringify(twoMore).includes(OUTSIDE));
  assert.equal(stepOn("pull_request", read(6, [unreadableAt(6)]), 5).observations[0].semanticKey, "pull_request:example-org/example-repo#6:unreadable");
});

test("step: a key is given once: a second item with the id of an earlier one is refused under its place", () => {
  // Two numbers, one id: upstream data that contradicts itself. The key is what a consumer dedupes on.
  const twins = stepOn("issue", read(8, [anIssue(6), anIssue(7, { id: 6 }), anIssue(8, { id: 6 })]), 5);
  assert.deepEqual(keysOf(twins), ["event:issue:6:opened", "refused:issue:example-org/example-repo#7:unreadable", "refused:issue:example-org/example-repo#8:unreadable"]);
  assert.deepEqual(twins.observations.map((o) => o.reason), [undefined, "malformed_request", "malformed_request"]);
  assert.equal(new Set(twins.observations.map((o) => o.semanticKey)).size, 3, "no key twice in a step");
  // A refusal's key counts too.
  const refusedTwice = stepOn("issue", read(7, [anIssue(6, { author_association: "ADMIN" }), anIssue(7, { id: 6 })]), 5);
  assert.deepEqual(keysOf(refusedTwice), ["refused:issue:6:opened", "refused:issue:example-org/example-repo#7:unreadable"]);
  const pulls = stepOn("pull_request", read(7, [aPull(6), aPull(7, { id: 6 })]), 5);
  assert.deepEqual(keysOf(pulls), ["event:pull_request:6:opened", "refused:pull_request:example-org/example-repo#7:unreadable"]);
});

test("step: the issue stream never hands on a pull request, and the pull request stream never an issue", () => {
  const mixed = (found) => [
    { number: 6, found: "issue", ...(found === "issue" ? { item: issue({ id: 6 }) } : {}) },
    { number: 7, found: "pull_request", ...(found === "pull_request" ? { item: pullRequest({ id: 7 }) } : {}) },
    { number: 8, found: "issue", ...(found === "issue" ? { item: issue({ id: 8 }) } : {}) },
    { number: 9, found: "pull_request", ...(found === "pull_request" ? { item: pullRequest({ id: 9 }) } : {}) },
  ];
  const issuesOnly = stepOn("issue", read(9, mixed("issue")), 5);
  assert.deepEqual(keysOf(issuesOnly), ["event:issue:6:opened", "event:issue:8:opened"]);
  assert.deepEqual(issuesOnly.cursor, cursorAt(9), "the pull requests' numbers are classified all the same");
  const pullsOnly = stepOn("pull_request", read(9, mixed("pull_request")), 5);
  assert.deepEqual(keysOf(pullsOnly), ["event:pull_request:7:opened", "event:pull_request:9:opened"]);
  assert.equal(pullsOnly.observations[0].fields["pull_request.number"], "7");
  assert.deepEqual(pullsOnly.cursor, cursorAt(9, "pull_request"));

  // Whoever built the listing, and however it labelled a row: a row of the other kind is never an event.
  const mislabelled = [
    ["issue", { number: 6, found: "issue", item: pullRequestListedAsIssue({ id: 6 }) }],
    ["issue", { number: 6, found: "issue", item: pullRequest({ id: 6 }) }],
    ["pull_request", { number: 6, found: "pull_request", item: issue({ id: 6 }) }],
    ["pull_request", { number: 6, found: "pull_request", item: pullRequestListedAsIssue({ id: 6 }) }],
  ];
  for (const [resource, reading] of mislabelled) {
    const step = stepOn(resource, read(6, [reading]), 5);
    assert.deepEqual(step.observations.map((o) => [o.kind, o.reason]), [["refused", "malformed_request"]], `${resource}: ${Object.keys(reading.item).length} members`);
  }
  // And a row labelled as the other stream's is passed, whatever it holds.
  assert.deepEqual(stepOn("issue", read(6, [{ number: 6, found: "pull_request", item: issue({ id: 6 }) }]), 5).observations, []);
  assert.deepEqual(stepOn("pull_request", read(6, [{ number: 6, found: "issue", item: pullRequest({ id: 6 }) }]), 5).observations, []);
});

test("step: a refused item is refused once, and the watermark passes it", () => {
  const listing = read(8, [anIssue(6, { author_association: "ADMIN" }), { number: 7, found: "issue", item: issue({ id: 7, repository: "other-org/example-repo" }) }, anIssue(8)]);
  const first = stepOn("issue", listing, 5);
  assert.deepEqual(
    first.observations.map((o) => [o.number, o.kind, o.reason, o.semanticKey]),
    [
      [6, "refused", "malformed_request", "issue:6:opened"],
      [7, "refused", "wrong_repository", "issue:7:opened"],
      [8, "event", undefined, "issue:8:opened"],
    ],
  );
  assert.deepEqual(first.cursor, cursorAt(8));
  assert.deepEqual(stepOn("issue", read(8), first.cursor).observations, [], "nothing is repeated");
});

test("step: created_at only classifies: a stale item is refused stale_event, once, and is not skipped", () => {
  // Transferred in from another repository: a new number here, and its old creation time.
  const stale = anIssue(70, { created_at: iso(T0 - 80 * HOUR) });
  const first = stepOn("issue", read(71, [stale, anIssue(71)]), 69);
  assert.deepEqual(
    first.observations.map((o) => [o.number, o.reason]),
    [
      [70, "stale_event"],
      [71, undefined],
    ],
  );
  assert.equal(first.cursor.watermark, 71);
  assert.deepEqual(stepOn("issue", read(71), first.cursor).observations, []);
});

test("step: an item that is handled only after the freshness bound has passed is refused as stale", () => {
  // The bound holds for whoever was slow: GitHub, or the consumer. Nothing is remembered about an observation that was not handled.
  const bound = { maxEventAgeMs: HOUR };
  const opened = anIssue(6, { created_at: iso(T0 - 59 * MINUTE) });
  const stepAt = (observedAt, cursor) => githubCreatedPollStep({ resource: "issue", listing: read(6, [opened]), cursor, repository: REPO, observedAt, ...bound });
  const first = stepAt(T0, cursorAt(5));
  assert.deepEqual(first.observations.map((o) => [o.number, o.kind]), [[6, "event"]], "59 minutes old against a one-hour bound");
  // Handling it failed, so the cursor after it was not stored. Ten minutes later the same number is read again.
  const retried = stepAt(T0 + 10 * MINUTE, cursorAt(5));
  assert.deepEqual(retried.observations.map((o) => [o.number, o.kind, o.reason]), [[6, "refused", "stale_event"]], "69 minutes old now");
  assert.equal(retried.cursor.watermark, 6, "and the refusal is what the number comes to");
  assert.deepEqual(stepAt(T0 + 20 * MINUTE, retried.cursor).observations, [], "once");
});

// ---- The step: stopping early ---------------------------------------------------

test("step: a reading that ended early stops the watermark there, and says how far behind it is", () => {
  const some = [anIssue(6), nothingAt(7), anIssue(8)];
  const budget = stepOn("issue", read(20, some, "budget"), 5);
  assert.deepEqual([budget.outcome, numbersOf(budget), budget.behind], ["partial", [6, 8], 12]);
  assert.deepEqual(budget.cursor, cursorAt(8));
  // A failed request is named as what it was; what was classified before it still counts.
  for (const stopped of ["unavailable", "unauthorized"]) {
    const step = stepOn("issue", read(20, some, stopped, { detail: "GitHub answered HTTP 500 for an issue" }), 5);
    assert.deepEqual([step.outcome, numbersOf(step), step.behind, step.cursor.watermark, step.detail], [stopped, [6, 8], 12, 8, "GitHub answered HTTP 500 for an issue"]);
  }
  // Stopped before anything: the cursor is at rest, and still not at the top.
  assert.deepEqual(stepOn("issue", read(20, [], "budget"), 5), { outcome: "partial", observations: [], cursor: cursorAt(5), behind: 15 });
  // The next poll goes on from exactly there.
  const next = stepOn("issue", read(20, range(9, 20).map((n) => anIssue(n))), budget.cursor);
  assert.deepEqual([next.outcome, numbersOf(next), next.behind], ["ok", range(9, 20), 0]);
  // The budget ended above the top: nothing known is left, so that is complete.
  assert.deepEqual([stepOn("issue", read(8, some, "budget"), 5).outcome, stepOn("issue", read(8, some, "budget"), 5).behind], ["ok", 0]);
  // A request that failed above the top is still a failed request, though nothing known is left.
  const failedAbove = stepOn("issue", read(8, some, "unavailable", { detail: "GitHub answered HTTP 502 for an issue" }), 5);
  assert.deepEqual([failedAbove.outcome, failedAbove.behind, numbersOf(failedAbove), failedAbove.detail], ["unavailable", 0, [6, 8], "GitHub answered HTTP 502 for an issue"]);
});

test("step: a number is never skipped: a reading out of turn ends the walk before it", () => {
  // A hole in the readings, a reading out of order, one beyond the top, one that is not a reading.
  const cases = {
    "a hole": [read(10, [anIssue(6), anIssue(8), anIssue(9)]), [6]],
    "out of order": [read(10, [anIssue(7), anIssue(6)]), []],
    "a repeat": [read(10, [anIssue(6), anIssue(6), anIssue(7)]), [6]],
    "beyond the top": [read(7, [anIssue(6), anIssue(7), anIssue(8)]), [6, 7]],
    "not a reading": [read(10, [anIssue(6), null, anIssue(8)]), [6]],
    "an unknown finding": [read(10, [anIssue(6), { number: 7, found: "discussion" }, anIssue(8)]), [6]],
  };
  for (const [name, [listing, expected]] of Object.entries(cases)) {
    const step = stepOn("issue", listing, 5);
    assert.deepEqual(numbersOf(step), expected, name);
    assert.equal(step.cursor.watermark, 5 + expected.length, name);
    assert.equal(step.behind, listing.top - step.cursor.watermark, name);
  }
});

test("step: the watermark never falls; a top below it, in the same repository, is a poll with nothing new", () => {
  // The newest item was deleted or transferred away after it was handed on, or the item at the watermark was
  // transferred in and is not listed as newest. Which repository it is, the id says; the numbers are still done.
  for (const top of [0, 3, 19]) {
    const step = stepOn("issue", read(top, [anIssue(1)]), 20);
    assert.deepEqual(step, { outcome: "ok", observations: [], cursor: cursorAt(20), behind: 0 }, String(top));
    assert.notEqual(step.cursor, cursorAt(20));
    // Only the repository's id makes that believable: without one it is not.
    assert.deepEqual(stepOn("issue", { kind: "items", top, numbers: [] }, 20), { outcome: "unavailable", observations: [], cursor: cursorAt(20), detail: "the listing does not say which repository it read" }, String(top));
    assert.deepEqual(stepOn("issue", { kind: "items", top, numbers: [], repositoryId: REPO_ID + 1 }, 20), { outcome: "repository_changed", observations: [], cursor: cursorAt(20) }, String(top));
    // A reading that failed there is still a failed poll.
    const failed = stepOn("issue", read(top, [], "unavailable", { detail: "GitHub answered HTTP 502 for an issue" }), 20);
    assert.deepEqual(failed, { outcome: "unavailable", observations: [], cursor: cursorAt(20), behind: 0, detail: "GitHub answered HTTP 502 for an issue" });
  }
  assert.deepEqual(stepOn("issue", read(20, [anIssue(1)]), 20), { outcome: "ok", observations: [], cursor: cursorAt(20), behind: 0 });
  let cursor = cursorAt(3);
  for (const listing of [read(6, [anIssue(4), anIssue(5), anIssue(6)]), read(4), read(0), read(9, [nothingAt(7), anIssue(8), anIssue(9)]), read(2)]) {
    const step = stepOn("issue", listing, cursor);
    assert.ok(step.cursor.watermark >= cursor.watermark);
    assert.ok(step.observations.every((o) => o.number > cursor.watermark), "nothing at or below the watermark is ever handed on");
    cursor = step.cursor;
  }
  assert.equal(cursor.watermark, 9);
});

test("step: a listing that failed, or is not one, changes nothing", () => {
  const held = cursorAt(4);
  for (const outcome of ["unauthorized", "unavailable"]) {
    const failed = { kind: "failed", outcome, detail: "GitHub answered HTTP 500 for the issues listing" };
    assert.deepEqual(githubCreatedPollStep({ resource: "issue", listing: failed, cursor: undefined, repository: REPO, observedAt: T0 }), {
      outcome,
      observations: [],
      cursor: undefined,
      detail: "GitHub answered HTTP 500 for the issues listing",
    });
    assert.deepEqual(stepOn("issue", failed, held), { outcome, observations: [], cursor: held, detail: "GitHub answered HTTP 500 for the issues listing" });
  }
  const notListings = [null, undefined, 7, {}, { kind: "items" }, { kind: "items", top: -1, numbers: [] }, { kind: "items", top: "9", numbers: [] }, { kind: "items", top: 2.5, numbers: [] }, { kind: "items", top: 9 }, { kind: "items", top: 9, numbers: "6" }];
  for (const listing of notListings) {
    assert.deepEqual(stepOn("issue", listing, held), { outcome: "unavailable", observations: [], cursor: held }, JSON.stringify(listing));
    assert.deepEqual(stepOn("issue", listing, undefined), { outcome: "unavailable", observations: [], cursor: undefined }, "and no baseline is taken from it");
  }
});

// ---- The step: which repository ------------------------------------------------

test("step: a cursor counted in one repository is not moved by another of the same name", () => {
  // Deleted and created again under its name: #1 and #2 where the watermark says 100, and a new id.
  const held = cursorAt(100);
  const recreated = (top, numbers = []) => ({ kind: "items", top, numbers, repositoryId: REPO_ID + 1 });
  for (const listing of [recreated(2), recreated(100), recreated(150, range(101, 150).map((n) => anIssue(n)))]) {
    const step = stepOn("issue", listing, held);
    assert.deepEqual(step, { outcome: "repository_changed", observations: [], cursor: held }, `top ${listing.top}: nothing is handed on, and the cursor stays`);
  }
  // In the same repository a top below the watermark is no reset either: nothing is new, and the cursor stays.
  assert.deepEqual(stepOn("issue", read(2), held), { outcome: "ok", observations: [], cursor: held, behind: 0 });
  // A step that would move the cursor needs the listing to say which repository it read.
  const anonymous = { kind: "items", top: 102, numbers: [anIssue(101), anIssue(102)] };
  assert.deepEqual(stepOn("issue", anonymous, held), { outcome: "unavailable", observations: [], cursor: held, detail: "the listing does not say which repository it read" });
  // A quiet poll moves nothing and needs no such word; but if it has one, it is checked.
  assert.deepEqual(stepOn("issue", { kind: "items", top: 100, numbers: [] }, held), { outcome: "ok", observations: [], cursor: held, behind: 0 });
  assert.equal(stepOn("issue", { kind: "items", top: 100, numbers: [], repositoryId: 77 }, held).outcome, "repository_changed");
  // The baseline takes the id it is given, and every later cursor carries it.
  const baseline = stepOn("issue", { kind: "items", top: 5, numbers: [], repositoryId: 77 }, undefined);
  assert.equal(baseline.cursor.repositoryId, 77);
  const next = stepOn("issue", { kind: "items", top: 6, numbers: [anIssue(6)], repositoryId: 77 }, baseline.cursor);
  assert.deepEqual([next.outcome, next.cursor.repositoryId, next.cursor.watermark], ["ok", 77, 6]);
});

// ---- The step: the cursor is checked -------------------------------------------

test("step: a cursor that is not one for this stream is refused, never taken for a baseline", () => {
  const listing = read(9, [anIssue(8), anIssue(9)]);
  const valid = cursorAt(7);
  const invalid = {
    "a bare number": 7,
    "an empty object": {},
    null: null,
    "a string": "7",
    "an array": [valid],
    "the time cursor of an earlier design": { cursorMs: T0, seen: {}, refused: {} },
    "the three-member cursor of an earlier design": { resource: "issue", repository: REPO, watermark: 7 },
    "a cursor with a look-back memory": { ...valid, recent: [7] },
    "no resource": { repository: REPO, repositoryId: REPO_ID, watermark: 7 },
    "no repository": { resource: "issue", repositoryId: REPO_ID, watermark: 7 },
    "no repository id": { resource: "issue", repository: REPO, watermark: 7, extra: 1 },
    "no watermark": { resource: "issue", repository: REPO, repositoryId: REPO_ID },
    "another resource": { ...valid, resource: "pull_request" },
    "an unknown resource": { ...valid, resource: "discussion" },
    "another repository": { ...valid, repository: "example-org/other-repo" },
    "a repository that is no name": { ...valid, repository: "example-org/example-repo?x=y" },
    "a repository as a number": { ...valid, repository: 7 },
    "a repository id of zero": { ...valid, repositoryId: 0 },
    "a negative repository id": { ...valid, repositoryId: -4001 },
    "a fractional repository id": { ...valid, repositoryId: 4001.5 },
    "a repository id as text": { ...valid, repositoryId: "4001" },
    "a null repository id": { ...valid, repositoryId: null },
    "a repository id past safe integers": { ...valid, repositoryId: 2 ** 53 },
    "a negative watermark": { ...valid, watermark: -1 },
    "a fractional watermark": { ...valid, watermark: 7.5 },
    "a watermark as text": { ...valid, watermark: "7" },
    "a watermark that is not a number": { ...valid, watermark: Number.NaN },
    "an infinite watermark": { ...valid, watermark: Number.POSITIVE_INFINITY },
    "a watermark past safe integers": { ...valid, watermark: 2 ** 53 },
    "a null watermark": { ...valid, watermark: null },
  };
  for (const [name, cursor] of Object.entries(invalid)) {
    const step = githubCreatedPollStep({ resource: "issue", listing, cursor, repository: REPO, observedAt: T0 });
    assert.deepEqual(step, { outcome: "invalid_cursor", observations: [], cursor }, name);
    assert.equal(step.cursor, cursor, `${name}: handed back as it came`);
  }
  // Only undefined is "no cursor".
  assert.equal(githubCreatedPollStep({ resource: "issue", listing, cursor: undefined, repository: REPO, observedAt: T0 }).outcome, "ok");
  // A pull request cursor on the issue stream is another stream's, though the numbers are one sequence.
  const pulls = stepOn("pull_request", read(50), undefined).cursor;
  assert.equal(githubCreatedPollStep({ resource: "issue", listing, cursor: pulls, repository: REPO, observedAt: T0 }).outcome, "invalid_cursor");
  // What the step returns is what it accepts.
  assert.deepEqual(numbersOf(stepOn("issue", listing, valid)), [8, 9]);
});

test("step: a cursor is a plain record of exactly its four members, and nothing is run to find that out", () => {
  const listing = read(9, [anIssue(8), anIssue(9)]);
  const valid = () => cursorAt(7);
  let ran = 0;
  const trap = () => {
    ran += 1;
    throw new Error("a getter ran");
  };
  class Cursor {
    constructor() {
      Object.assign(this, valid());
    }
  }
  const withGetter = (key) => Object.defineProperty({ ...valid() }, key, { get: trap, enumerable: true, configurable: true });
  const hiding = (...keys) => Object.defineProperties({ ...valid() }, Object.fromEntries(keys.map((key) => [key, { enumerable: false }])));
  const revoked = Proxy.revocable(valid(), {});
  revoked.revoke();
  const revokedArray = Proxy.revocable([], {});
  revokedArray.revoke();
  const refused = {
    "an extra key": { ...valid(), extra: 1 },
    "an extra key that does not enumerate": Object.defineProperty(valid(), "extra", { value: 1, enumerable: false }),
    "an extra symbol key": { ...valid(), [Symbol("extra")]: 1 },
    "every member inherited": Object.create(valid()),
    "one member inherited": Object.assign(Object.create({ watermark: 7 }), { resource: "issue", repository: REPO, repositoryId: REPO_ID }),
    "members that do not enumerate": hiding("resource", "repository", "repositoryId", "watermark"),
    "a watermark that does not enumerate": hiding("watermark"),
    "a repository id that does not enumerate": hiding("repositoryId"),
    "a getter for the watermark": withGetter("watermark"),
    "a getter for the resource": withGetter("resource"),
    "a getter for the repository": withGetter("repository"),
    "a getter for the repository id": withGetter("repositoryId"),
    "an array carrying the members": Object.assign([], valid()),
    "a class instance": new Cursor(),
    "a proxy": new Proxy(valid(), { get: trap, has: trap, ownKeys: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap }),
    "a revoked proxy": revoked.proxy,
    "a revoked proxy of an array": revokedArray.proxy,
    "a proxy for a member": { ...valid(), watermark: new Proxy({}, { get: trap, getPrototypeOf: trap }) },
    "a revoked proxy for a member": { ...valid(), repository: revoked.proxy },
    "a function carrying the members": Object.assign(() => {}, valid()),
  };
  for (const [name, cursor] of Object.entries(refused)) {
    let step;
    assert.doesNotThrow(() => (step = githubCreatedPollStep({ resource: "issue", listing, cursor, repository: REPO, observedAt: T0 })), name);
    assert.equal(step.outcome, "invalid_cursor", name);
    assert.equal(step.cursor, cursor, `${name}: the very value passed in`);
    assert.deepEqual(step.observations, [], name);
  }
  assert.equal(ran, 0, "no getter and no trap was run");

  // Frozen, without a prototype, and read back from JSON are all plain records.
  const frozen = Object.freeze(valid());
  const bare = Object.assign(Object.create(null), valid());
  for (const [name, cursor] of Object.entries({ frozen, "without a prototype": bare, "from JSON": JSON.parse(JSON.stringify(valid())) })) {
    const step = githubCreatedPollStep({ resource: "issue", listing, cursor, repository: REPO, observedAt: T0 });
    assert.deepEqual([step.outcome, numbersOf(step)], ["ok", [8, 9]], name);
    assert.deepEqual(step.cursor, cursorAt(9), name);
    assert.deepEqual(Object.keys(step.cursor).sort(), ["repository", "repositoryId", "resource", "watermark"], "four members, always");
    assert.notEqual(step.cursor, cursor, "a new cursor is returned; the one passed in is not written to");
  }
  assert.deepEqual(frozen, valid());
});

test("step: a watermark of -0 is 0, so a cursor always equals what comes back from storing it", async () => {
  // -0 is a safe integer and not below 0, and JSON writes it as 0.
  const negativeZero = () => ({ ...cursorAt(0), watermark: -0 });
  assert.ok(Object.is(negativeZero().watermark, -0) && JSON.stringify(negativeZero()).endsWith('"watermark":0}'));
  const listings = {
    ok: read(0),
    "ok, moved": read(2, [anIssue(1), anIssue(2)]),
    partial: read(5, [], "budget"),
    unavailable: { kind: "failed", outcome: "unavailable", detail: "x" },
    unauthorized: { kind: "failed", outcome: "unauthorized", detail: "x" },
    repository_changed: { kind: "items", top: 0, numbers: [], repositoryId: REPO_ID + 1 },
  };
  for (const [name, listing] of Object.entries(listings)) {
    const step = stepOn("issue", listing, negativeZero());
    assert.equal(step.outcome, name.split(",")[0], "it is a cursor: a baseline at an empty repository");
    assert.ok(!Object.is(step.cursor.watermark, -0), `${name}: 0 comes back, not -0`);
    assert.deepEqual(JSON.parse(JSON.stringify(step.cursor)), step.cursor, `${name}: the cursor equals its own round trip`);
  }
  assert.deepEqual(stepOn("issue", read(0), negativeZero()).cursor, cursorAt(0));
  // A listing whose top is -0 starts a baseline at 0.
  const baseline = stepOn("issue", read(-0), undefined);
  assert.ok(Object.is(baseline.cursor.watermark, 0));
  assert.deepEqual(JSON.parse(JSON.stringify(baseline.cursor)), baseline.cursor);
  // The lister takes it for 0 as well: the first issue is #1.
  const first = await pollOnce("issue", hub([hubIssue(1)]), negativeZero());
  assert.deepEqual([keysOf(first), first.cursor], [["event:issue:1:opened"], cursorAt(1)]);
  // -1 and a fraction below zero are still no watermark.
  for (const watermark of [-1, -0.5, -Number.MIN_VALUE]) assert.equal(stepOn("issue", read(0), { ...cursorAt(0), watermark }).outcome, "invalid_cursor");
});

test("step: the cursor of every outcome is a fresh plain record that comes back whole from JSON", () => {
  // Stored as JSON, read back, and handed in again: what comes back must be what was given, whatever happened.
  const some = [anIssue(8), anIssue(9)];
  const awkward = Object.freeze(Object.assign(Object.create(null), cursorAt(7)));
  const outcomes = {
    ok: read(9, some),
    partial: read(20, some, "budget"),
    "partial, nothing read": read(20, [], "budget"),
    unavailable: read(20, some, "unavailable", { detail: "x" }),
    unauthorized: read(20, some, "unauthorized", { detail: "x" }),
    "unavailable, the listing failed": { kind: "failed", outcome: "unavailable", detail: "x" },
    "unauthorized, the listing failed": { kind: "failed", outcome: "unauthorized", detail: "x" },
    "unavailable, not a listing": null,
    "ok, top below the watermark": read(3),
    "unavailable, no repository id": { kind: "items", top: 9, numbers: some },
    repository_changed: { kind: "items", top: 9, numbers: some, repositoryId: REPO_ID + 1 },
    "ok, quiet": read(7),
  };
  for (const [name, listing] of Object.entries(outcomes)) {
    for (const cursor of [cursorAt(7), awkward]) {
      const step = stepOn("issue", listing, cursor);
      assert.equal(step.outcome, name.split(",")[0], name);
      assert.notEqual(step.cursor, cursor, `${name}: never the object passed in`);
      assert.equal(Object.getPrototypeOf(step.cursor), Object.prototype, name);
      assert.deepEqual(Object.keys(step.cursor).sort(), ["repository", "repositoryId", "resource", "watermark"], name);
      const stored = JSON.parse(JSON.stringify(step.cursor));
      assert.deepEqual(stored, step.cursor, `${name}: unchanged by JSON`);
      assert.notEqual(stepOn("issue", read(stored.watermark), stored).outcome, "invalid_cursor", `${name}: and accepted again`);
      for (const obs of step.observations) assert.deepEqual(JSON.parse(JSON.stringify(githubCreatedCursorAfter(step.cursor, obs))), githubCreatedCursorAfter(step.cursor, obs));
    }
  }
  // The baseline's too; and with no cursor and nothing to start from, there is none.
  const baseline = stepOn("issue", read(9), undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(baseline.cursor)), baseline.cursor);
  assert.equal(stepOn("issue", { kind: "failed", outcome: "unavailable", detail: "x" }, undefined).cursor, undefined);
  // A cursor that does not survive JSON is not a cursor: three members that would serialize to {}.
  const lost = Object.defineProperties({}, Object.fromEntries(Object.entries(cursorAt(7)).map(([key, value]) => [key, { value, enumerable: false }])));
  assert.equal(JSON.stringify(lost), "{}");
  const refusedLost = stepOn("issue", { kind: "failed", outcome: "unavailable", detail: "x" }, lost);
  assert.deepEqual([refusedLost.outcome, refusedLost.cursor === lost], ["invalid_cursor", true]);
});

// ---- The step: what to store, and when -----------------------------------------

test("cursor: storing the cursor after each observation resumes at the one that failed", () => {
  const listing = read(12, [anIssue(6), nothingAt(7), anIssue(8), otherStream(9, "pull_request"), anIssue(10), nothingAt(11), anIssue(12)]);
  const start = cursorAt(5);
  const step = stepOn("issue", listing, start);
  assert.deepEqual(numbersOf(step), [6, 8, 10, 12]);
  // The helper: the same stream and repository, the watermark at the observation's number, and nothing else.
  const after = step.observations.map((obs) => githubCreatedCursorAfter(step.cursor, obs));
  assert.deepEqual(after, [cursorAt(6), cursorAt(8), cursorAt(10), cursorAt(12)]);
  assert.deepEqual(githubCreatedCursorAfter(start, step.observations[1]), cursorAt(8), "from the cursor passed in or the one returned: only the stream is taken from it");
  for (const cursor of after) assert.deepEqual(Object.keys(cursor).sort(), ["repository", "repositoryId", "resource", "watermark"]);
  assert.notEqual(githubCreatedCursorAfter(step.cursor, step.observations[3]), step.cursor);

  // Handling fails on #10: what is stored is the cursor after #8, and the next poll starts again at #9, so at #10.
  const stored = after[1];
  const retry = stepOn("issue", read(15, [otherStream(9, "pull_request"), anIssue(10), nothingAt(11), anIssue(12), anIssue(13), anIssue(14), anIssue(15)]), stored);
  assert.deepEqual(numbersOf(retry), [10, 12, 13, 14, 15], "#10 first, whatever has arrived since");
  // Nothing was handled at all: the stored cursor is the one the poll started from.
  assert.deepEqual(numbersOf(stepOn("issue", listing, start)), [6, 8, 10, 12]);
  // Everything was handled: the step's own cursor also covers the numbers between items that were not items.
  const between = stepOn("issue", read(9, [anIssue(6), nothingAt(7), nothingAt(8), otherStream(9, "pull_request")]), 5);
  assert.deepEqual([githubCreatedCursorAfter(between.cursor, between.observations[0]).watermark, between.cursor.watermark], [6, 9]);
});

// ---- The listings --------------------------------------------------------------

const ISSUES_PAGE = "https://api.github.com/repos/example-org/example-repo/issues?state=all&sort=created&direction=desc&per_page=100&page=1";
const PULLS_PAGE = "https://api.github.com/repos/example-org/example-repo/pulls?state=all&sort=created&direction=desc&per_page=100&page=1";
const REPOSITORY = "https://api.github.com/repos/example-org/example-repo";
// Made up for each run, as in the workflow-run tests: a fixed token-shaped string reads as a leaked credential to a secret scan.
const TOKEN = `ghs_${randomBytes(16).toString("hex")}`;
/** Resolves to "late" if `promise` has not settled within a moment of real time. */
const promptly = (promise) => {
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(() => resolve("late"), 1500)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};
/** A body whose bytes never come and that never finishes cancelling. */
const neverBody = () => new ReadableStream({ start() {}, cancel: () => new Promise(() => {}) });

test("listing: the baseline reads the newest page, confirms its top, looks above it and reads the repository", async () => {
  for (const list of [listGitHubIssues, listGitHubPullRequests]) {
    const github = hub([...hubIssues(1, 240), hubPull(241), hubIssue(242)]);
    const listing = await list({ repository: REPO, fetch: github.fetch });
    assert.deepEqual(listing, { kind: "items", top: 242, numbers: [], repositoryId: REPO_ID });
    assert.deepEqual(github.calls.map((call) => call.url), [ISSUES_PAGE, `${REPOSITORY}/issues/242`, `${REPOSITORY}/issues/243`, REPOSITORY], "issues and pull requests share one sequence, and the issues listing shows both");
    assert.ok(github.calls.every((call) => call.init.redirect === "manual" && call.init.headers.Authorization === undefined));
  }
  const empty = hub();
  assert.deepEqual(await listGitHubIssues({ repository: REPO, fetch: empty.fetch }), { kind: "items", top: 0, numbers: [], repositoryId: REPO_ID }, "an empty repository");
  assert.deepEqual(empty.paths(), ["/issues", "/issues/1", "(repo)"]);
});

test("listing: a quiet poll is the page and the look above the top: 2 requests without a token, 11 with one", async () => {
  for (const resource of ["issue", "pull_request"]) {
    const github = hub([...hubIssues(1, 240), hubPull(241), hubIssue(242)]);
    const cursor = cursorAt(242, resource);
    const step = await pollOnce(resource, github, cursor);
    assert.deepEqual(step.requests, ["/issues", "/issues/243"], `${resource}: no confirmation, no repository read: nothing is taken on trust`);
    assert.deepEqual([step.outcome, step.observations, step.cursor, step.behind], ["ok", [], cursor, 0]);
    assert.ok(!("repositoryId" in step.listing));
    const withToken = await pollOnce(resource, github, cursor, { token: TOKEN });
    assert.deepEqual(withToken.requests, ["/issues", ...range(243, 252).map((n) => `/issues/${n}`)], "ten numbers above the top");
    assert.deepEqual([withToken.outcome, withToken.observations, withToken.cursor], ["ok", [], cursor]);
  }
});

test("listing: a number is read from the first page when it is there, and asked for by itself when it is not", async () => {
  // #6 to #10, of which #8 was never an issue here. The page serves four; #8 costs one request.
  const github = hub([...hubIssues(1, 7), hubIssue(9), hubIssue(10)]);
  const step = await pollOnce("issue", github, cursorAt(5));
  assert.deepEqual(github.calls.map((call) => call.url), [ISSUES_PAGE, `${REPOSITORY}/issues/10`, `${REPOSITORY}/issues/8`, `${REPOSITORY}/issues/11`, REPOSITORY], "the page, its top confirmed, #8, one above the top, the repository");
  assert.deepEqual(step.listing.numbers.map((reading) => [reading.number, reading.found]), [[6, "issue"], [7, "issue"], [8, "nothing"], [9, "issue"], [10, "issue"]]);
  assert.equal(step.listing.repositoryId, REPO_ID);
  assert.deepEqual([step.outcome, numbersOf(step), step.cursor.watermark], ["ok", [6, 7, 9, 10], 10]);
});

test("listing: two items created in one second may be listed in either order, and the one pushed off the page is still read", async () => {
  // The first page holds #150 down to #52 and then #50; #51, created in the same second as #50, is the first row of the next page.
  const sameSecond = iso(T0 - HOUR + 50 * SECOND);
  const github = hub([...hubIssues(1, 49).map((thing) => ({ ...thing, row: { ...thing.row, created_at: iso(T0 - 2 * HOUR) } })), hubIssue(50), hubIssue(51, { created_at: sameSecond }), ...hubIssues(52, 150)]);
  const page = await (await github.fetch(ISSUES_PAGE, {})).json();
  assert.deepEqual([page.length, page[98].number, page[99].number, page.some((row) => row.number === 51)], [100, 52, 50, false], "as the listing really is");
  github.calls.length = 0;
  const step = await pollOnce("issue", github, cursorAt(49));
  assert.deepEqual(step.requests, ["/issues", "/issues/150", "/issues/51", "/issues/151", "(repo)"], "one direct read in the walk, for the number the page did not hold");
  assert.deepEqual(numbersOf(step), range(50, 150), "#51 in its place, between #50 and #52");
  assert.deepEqual([step.outcome, step.cursor.watermark, step.behind], ["ok", 150, 0]);
});

test("listing: a hole, a deleted issue and a transferred one are passed without observations", async () => {
  // #6 was deleted (410), #7 transferred away (301), #8 never an issue here (404).
  const github = hub([...hubIssues(1, 5), hubGone(6), hubMoved(7), hubIssue(9)]);
  const step = await pollOnce("issue", github, cursorAt(5), { token: TOKEN });
  assert.deepEqual(step.requests.slice(0, 5), ["/issues", "/issues/9", "/issues/6", "/issues/7", "/issues/8"]);
  assert.deepEqual(step.listing.numbers.map((reading) => [reading.number, reading.found]), [[6, "nothing"], [7, "nothing"], [8, "nothing"], [9, "issue"]]);
  assert.deepEqual([step.outcome, numbersOf(step), step.cursor.watermark], ["ok", [9], 9]);
  assert.ok(!JSON.stringify(step.listing).includes(OUTSIDE), "nothing of an error body is kept");
  // The redirect is not followed: no request goes where the response pointed.
  assert.ok(github.calls.every((call) => call.url.startsWith(REPOSITORY)));
});

// ---- The listings: above the top ------------------------------------------------

/** 200 issues, so that the newest page holds #101 to #200 and nothing dated before them. */
const full = () => hubIssues(1, 200);
/** An issue transferred in: the next number, and the creation time it had where it came from. */
const transferredIn = (number) => hubIssue(number, { created_at: iso(T0 - 5 * HOUR) });

test("above the top: an issue transferred in is found, though the newest page never shows it", async () => {
  // Watermark 200. #201 arrives by transfer: the next number, an old creation time, so it sorts below the first page.
  const github = hub([...full(), transferredIn(201)]);
  const page = await (await github.fetch(ISSUES_PAGE, {})).json();
  assert.deepEqual([page[0].number, page.some((row) => row.number === 201)], [200, false], "the page's highest number is still 200");
  github.calls.length = 0;
  const step = await pollOnce("issue", github, cursorAt(200));
  assert.deepEqual(step.requests, ["/issues", "/issues/201", "/issues/202", "(repo)"], "found by asking for the number above the top; the search goes on from it");
  assert.deepEqual([step.listing.top, keysOf(step), step.cursor.watermark, step.outcome], [201, ["event:issue:201:opened"], 201, "ok"]);
  // Reported once. The page still ends at #200, below the watermark: the repository is read, and it is the same one.
  const again = await pollOnce("issue", github, step.cursor);
  assert.deepEqual([again.requests, again.observations, again.outcome, again.behind, again.cursor], [["/issues", "/issues/202", "(repo)"], [], "ok", 0, cursorAt(201)]);
  assert.deepEqual(again.listing, { kind: "items", top: 200, numbers: [], repositoryId: REPO_ID });
  // Until something newer is opened, which the page shows.
  github.put(hubIssue(202, { created_at: iso(T0) }));
  const newer = await pollOnce("issue", github, again.cursor);
  assert.deepEqual([newer.requests, keysOf(newer)], [["/issues", "/issues/202", "/issues/203", "(repo)"], ["event:issue:202:opened"]]);
  // With a token the same state: the page, ten numbers above the watermark, the repository.
  const withToken = await pollOnce("issue", hub([...full(), transferredIn(201)]), cursorAt(201), { token: TOKEN });
  assert.deepEqual([withToken.requests, withToken.outcome], [["/issues", ...range(202, 211).map((n) => `/issues/${n}`), "(repo)"], "ok"]);
});

// ---- The listings: the page ends below the watermark ----------------------------

/** #1 to #9, all reported (watermark 9), and then #9 is no longer an item: by `how`. */
const newestGone = (how) => {
  const github = hub(hubIssues(1, 9));
  github.things.delete(9);
  if (how) github.put(how(9));
  return github;
};

test("below the watermark: a newest item deleted or transferred away after it was reported is a poll with nothing new", async () => {
  // Deleted (410), transferred away (301), or simply not there (404): the page now ends at #8, below the watermark.
  for (const how of [hubGone, hubMoved, undefined]) {
    const github = newestGone(how);
    const cursor = cursorAt(9);
    for (let poll = 0; poll < 3; poll++) {
      const step = await pollOnce("issue", github, cursor);
      assert.deepEqual(step.requests, ["/issues", "/issues/10", "(repo)"], "the page, the number above the watermark, the repository: the watermark's own number is not asked for");
      assert.deepEqual(step.listing, { kind: "items", top: 8, numbers: [], repositoryId: REPO_ID });
      assert.deepEqual([step.outcome, step.observations, step.cursor, step.behind, "detail" in step], ["ok", [], cursor, 0, false], "the same repository: nothing is new and nothing is wrong");
    }
    // The next item opened takes the next number, and is reported once.
    github.put(hubIssue(10));
    const next = await pollOnce("issue", github, cursor);
    assert.deepEqual([next.requests, keysOf(next), next.cursor, next.outcome], [["/issues", "/issues/10", "/issues/11", "(repo)"], ["event:issue:10:opened"], cursorAt(10), "ok"]);
    const after = await pollOnce("issue", github, next.cursor);
    assert.deepEqual([after.requests, after.observations], [["/issues", "/issues/11"], []], "and the source is back to its quiet poll");
  }
  // With a token: the page, ten numbers above the watermark, the repository.
  const withToken = await pollOnce("issue", newestGone(hubGone), cursorAt(9), { token: TOKEN });
  assert.deepEqual([withToken.requests, withToken.outcome], [["/issues", ...range(10, 19).map((n) => `/issues/${n}`), "(repo)"], "ok"]);
  // For the pull request stream too.
  const pulls = await pollOnce("pull_request", newestGone(hubGone), cursorAt(9, "pull_request"));
  assert.deepEqual([pulls.requests, pulls.outcome, pulls.cursor], [["/issues", "/issues/10", "(repo)"], "ok", cursorAt(9, "pull_request")]);
});

test("below the watermark: every item gone leaves an empty listing, which is the same state", async () => {
  // Three issues were reported and all three were deleted: no rows at all, against a watermark of 3.
  const github = hub();
  const cursor = cursorAt(3);
  const step = await pollOnce("issue", github, cursor);
  assert.deepEqual(step.requests, ["/issues", "/issues/4", "(repo)"]);
  assert.deepEqual([step.listing, step.outcome, step.cursor, step.behind], [{ kind: "items", top: 0, numbers: [], repositoryId: REPO_ID }, "ok", cursor, 0]);
  github.put(hubIssue(4));
  assert.deepEqual(keysOf(await pollOnce("issue", github, cursor)), ["event:issue:4:opened"]);
  // And an empty listing of another repository is another repository.
  const recreated = hub();
  recreated.repositoryId = REPO_ID + 1;
  const changed = await pollOnce("issue", recreated, cursor);
  assert.deepEqual([changed.requests, changed.outcome, changed.observations, changed.cursor], [["/issues", "/issues/4", "(repo)"], "repository_changed", [], cursor]);
});

test("below the watermark: a repository created again under its name is still another repository", async () => {
  // The same listing as a deleted newest item gives, #1 to #8 against a watermark of 9, from a repository with another id.
  const recreated = newestGone();
  recreated.repositoryId = REPO_ID + 1;
  const cursor = cursorAt(9);
  const step = await pollOnce("issue", recreated, cursor);
  assert.deepEqual([step.requests, step.outcome, step.observations, step.cursor], [["/issues", "/issues/10", "(repo)"], "repository_changed", [], cursor]);
  // Even when its next item has the number ours would have had.
  recreated.put(hubIssue(9), hubIssue(10));
  const grown = await pollOnce("issue", recreated, cursor);
  assert.deepEqual([grown.outcome, grown.observations, grown.cursor], ["repository_changed", [], cursor], "its #10 is not handed on as ours");
});

test("below the watermark: a repository read that fails there is a failed poll, and the cursor stays", async () => {
  const failures = {
    "a server error": [json({}, 500), "unavailable", "GitHub answered HTTP 500 for the repository"],
    "a refused credential": [json({}, 401), "unauthorized", "GitHub did not accept the credential for the repository"],
    "not found": [json({ message: "Not Found" }, 404), "unavailable", "GitHub answered HTTP 404 for the repository"],
    "a rename": [new Response(null, { status: 301 }), "unavailable", "GitHub answered HTTP 301 for the repository"],
    "no id": [json({ full_name: REPO }), "unavailable", "GitHub's answer for the repository was not this repository"],
    "another name": [json({ id: REPO_ID, full_name: "example-org/other-repo" }), "unavailable", "GitHub's answer for the repository was not this repository"],
  };
  for (const [name, [response, outcome, detail]] of Object.entries(failures)) {
    for (const github of [newestGone(hubGone), hub()]) {
      github.before = (call) => (call.path === "" ? response.clone() : undefined);
      const cursor = cursorAt(9);
      const step = await pollOnce("issue", github, cursor);
      assert.deepEqual(step.listing, { kind: "failed", outcome, detail }, name);
      assert.deepEqual([step.outcome, step.observations, step.cursor, step.detail, "behind" in step], [outcome, [], cursor, detail, false], `${name}: not ok, and nothing moved`);
    }
  }
  // A request that fails above the watermark there is a failed poll as well.
  const github = newestGone(hubGone);
  github.before = (call) => (call.path === "/issues/10" ? json({}, 502) : undefined);
  const step = await pollOnce("issue", github, cursorAt(9));
  assert.deepEqual([step.outcome, step.cursor, step.detail], ["unavailable", cursorAt(9), "GitHub answered HTTP 502 for an issue"]);
});

test("above the top: a baseline counts what was transferred in, so opening the next item reports that one alone", async () => {
  const github = hub([...full(), transferredIn(201)]);
  const baseline = await pollOnce("issue", github, undefined);
  assert.deepEqual([baseline.listing.top, baseline.cursor.watermark, baseline.observations], [201, 201, []], "the highest item found by the listing and the look above it");
  github.put(hubIssue(202, { created_at: iso(T0) }));
  const next = await pollOnce("issue", github, baseline.cursor);
  assert.deepEqual(keysOf(next), ["event:issue:202:opened"], "#201 was there at the baseline and is not news");
  // The look is bounded like every other read: past the budget the baseline is the highest item it reached.
  const many = hub([...full(), ...range(201, 240).map((n) => transferredIn(n))]);
  const bounded = await pollOnce("issue", many, undefined, { token: TOKEN });
  assert.deepEqual([bounded.requests.length, bounded.listing.top, bounded.listing.stopped, bounded.cursor.watermark, bounded.outcome], [33, 230, "budget", 230, "ok"], "the page, its top confirmed, thirty numbers, the repository");
  const anonymous = await pollOnce("issue", many, undefined);
  assert.deepEqual([anonymous.requests.length, anonymous.cursor.watermark], [5, 202], "two numbers without a token");
});

test("above the top: numbers that are nothing there do not move the watermark, so one that arrives later is reported", async () => {
  const github = hub(full());
  let cursor = cursorAt(200);
  for (let poll = 0; poll < 3; poll++) {
    const step = await pollOnce("issue", github, cursor, { token: TOKEN });
    assert.deepEqual([step.listing.numbers, step.cursor.watermark, step.outcome], [[], 200, "ok"], "ten numbers asked, none an item: nothing passed");
    cursor = step.cursor;
  }
  // #205 arrives by transfer; #201 to #204 are nothing (discussions, say). Then #203 too.
  github.put(transferredIn(205));
  const found = await pollOnce("issue", github, cursor, { token: TOKEN });
  assert.deepEqual(found.listing.numbers.map((reading) => [reading.number, reading.found]), [[201, "nothing"], [202, "nothing"], [203, "nothing"], [204, "nothing"], [205, "issue"]]);
  assert.deepEqual([numbersOf(found), found.cursor.watermark], [[205], 205], "below an item, the numbers that are nothing are passed");
  assert.deepEqual(found.requests, ["/issues", ...range(201, 215).map((n) => `/issues/${n}`), "(repo)"], "and the search went on ten numbers past the item it found");
});

test("above the top: how far it looks, with and without a token, and what finds the rest", async () => {
  // Without a token one number above the top is asked for. A transferred item two above is not found...
  const github = hub([...full(), transferredIn(202)]);
  const quiet = await pollOnce("issue", github, cursorAt(200));
  assert.deepEqual([quiet.requests, quiet.observations, quiet.cursor.watermark], [["/issues", "/issues/201"], [], 200]);
  // ...until anything newer is opened: then it lies below the top, and the walk reads every number.
  github.put(hubIssue(203, { created_at: iso(T0) }));
  const walked = await pollOnce("issue", github, quiet.cursor);
  assert.deepEqual([numbersOf(walked), walked.cursor.watermark], [[202, 203], 203], "#201 nothing, #202 the transferred issue, #203 the new one");
  // With a token ten in a row must be nothing: an item up to ten above is found at once, and one eleven above is not.
  const near = await pollOnce("issue", hub([...full(), transferredIn(210)]), cursorAt(200), { token: TOKEN });
  assert.deepEqual([numbersOf(near), near.cursor.watermark], [[210], 210]);
  const far = await pollOnce("issue", hub([...full(), transferredIn(211)]), cursorAt(200), { token: TOKEN });
  assert.deepEqual([far.observations, far.cursor.watermark, far.requests.length], [[], 200, 11]);
});

test("above the top: a request that fails there is a failed poll, and passes nothing", async () => {
  const github = hub([...full(), transferredIn(202)]);
  github.before = (call) => (call.path === "/issues/201" ? json({}, 502) : undefined);
  const step = await pollOnce("issue", github, cursorAt(200), { token: TOKEN });
  assert.deepEqual([step.outcome, step.observations, step.cursor.watermark, step.behind, step.detail], ["unavailable", [], 200, 0, "GitHub answered HTTP 502 for an issue"]);
  // At the baseline the same failure takes no baseline at all.
  const baseline = await pollOnce("issue", github, undefined, { token: TOKEN });
  assert.deepEqual([baseline.outcome, baseline.cursor, baseline.listing.kind], ["unavailable", undefined, "failed"]);
});

// ---- The listings: which repository ---------------------------------------------

test("repository: a repository deleted and created again under its name does not move the cursor", async () => {
  // Watermark 100. The name now serves a new repository, with #1 and #2 and another id.
  const cursor = cursorAt(100);
  const recreated = hub(hubIssues(1, 2));
  recreated.repositoryId = REPO_ID + 1;
  const step = await pollOnce("issue", recreated, cursor);
  assert.deepEqual(step.requests, ["/issues", "/issues/101", "(repo)"], "a top below the watermark is never taken on trust: the repository is read");
  assert.deepEqual([step.listing.top, step.listing.repositoryId], [2, REPO_ID + 1]);
  assert.deepEqual(step, { ...step, outcome: "repository_changed", observations: [], cursor });
  assert.ok(!("behind" in step));
  // With more items than the watermark it would otherwise hand on its #101 and up as if they were ours.
  const grown = hub(hubIssues(1, 150));
  grown.repositoryId = REPO_ID + 1;
  const moved = await pollOnce("issue", grown, cursor);
  assert.deepEqual([moved.outcome, moved.observations, moved.cursor], ["repository_changed", [], cursor]);
  // In the same repository, a top below the watermark is a poll with nothing new: its items above #2 are gone.
  const same = await pollOnce("issue", hub(hubIssues(1, 2)), cursor);
  assert.deepEqual([same.outcome, same.observations, same.cursor, same.behind], ["ok", [], cursor, 0]);
});

test("repository: the read of the repository must answer as this repository, or nothing of the poll is believed", async () => {
  const answers = {
    "an empty object": [json({}), "GitHub's answer for the repository was not this repository"],
    "an array": [json([{ id: REPO_ID, full_name: REPO }]), "GitHub's answer for the repository was not this repository"],
    "a listing": [json([issue({ id: 9 })]), "GitHub's answer for the repository was not this repository"],
    "an id as text": [json({ id: String(REPO_ID), full_name: REPO }), "GitHub's answer for the repository was not this repository"],
    "no id": [json({ full_name: REPO }), "GitHub's answer for the repository was not this repository"],
    "another repository's name": [json({ id: REPO_ID, full_name: "example-org/other-repo" }), "GitHub's answer for the repository was not this repository"],
    "a name that is no name": [json({ id: REPO_ID, full_name: `${REPO}?${OUTSIDE}` }), "GitHub's answer for the repository was not this repository"],
    "not JSON": [new Response(`${OUTSIDE}`), "GitHub's answer for the repository was not JSON"],
    "a redirect: the repository was renamed": [new Response(null, { status: 301, headers: { location: "https://api.github.com/repositories/9" } }), "GitHub answered HTTP 301 for the repository"],
    "not found: removed, or closed to us": [json({ message: "Not Found" }, 404), "GitHub answered HTTP 404 for the repository"],
    "a server error": [json({}, 503), "GitHub answered HTTP 503 for the repository"],
  };
  for (const [name, [response, detail]] of Object.entries(answers)) {
    for (const cursor of [cursorAt(5), undefined]) {
      const github = hub(hubIssues(1, 9));
      github.before = (call) => (call.path === "" ? response.clone() : undefined);
      const step = await pollOnce("issue", github, cursor);
      assert.deepEqual(step.listing, { kind: "failed", outcome: "unavailable", detail }, name);
      assert.deepEqual([step.outcome, step.observations, step.cursor], ["unavailable", [], cursor], `${name}: nothing is handed on and nothing starts`);
      assert.ok(!JSON.stringify(step).includes(OUTSIDE));
    }
  }
  const refused = hub(hubIssues(1, 9));
  refused.before = (call) => (call.path === "" ? json({}, 401) : undefined);
  assert.deepEqual((await pollOnce("issue", refused, cursorAt(5))).listing, { kind: "failed", outcome: "unauthorized", detail: "GitHub did not accept the credential for the repository" });
  // GitHub's spelling of the name may differ in case from the configured one.
  const cased = hub(hubIssues(1, 9));
  cased.fullName = "Example-Org/Example-Repo";
  assert.deepEqual(numbersOf(await pollOnce("issue", cased, cursorAt(5))), [6, 7, 8, 9]);
});

test("repository: when the repository stops answering by its name mid-poll, the numbers it seemed to lack are not passed", async () => {
  // Renamed while the poll runs: every number now answers 301. Removed, or closed to us: every number answers 404.
  for (const status of [301, 404]) {
    // From the second request on: the top cannot be confirmed, every number above the watermark reads "not here",
    // and the repository read at the end says why. That is the most one poll asks: 35 requests.
    const github = hub(hubIssues(1, 300));
    github.before = (call) => (call.index === 1 ? undefined : new Response(null, { status, headers: { location: "https://api.github.com/repositories/9/issues" } }));
    const cursor = cursorAt(100);
    const step = await pollOnce("issue", github, cursor, { token: TOKEN });
    assert.deepEqual(step.listing, { kind: "failed", outcome: "unavailable", detail: `GitHub answered HTTP ${status} for the repository` }, String(status));
    assert.deepEqual(github.paths(), ["/issues", "/issues/300", "/issues/299", "/issues/298", ...range(101, 130).map((n) => `/issues/${n}`), "(repo)"], "three of the page's highest numbers, the allowance of thirty, the repository");
    assert.deepEqual([step.outcome, step.observations, step.cursor], ["unavailable", [], cursor]);
    // After two good numbers: the walk reads "not here" for the rest, and the repository read at the end refuses all of it.
    const later = hub(hubIssues(1, 300));
    later.before = (call) => (call.index <= 4 ? undefined : new Response(null, { status }));
    const dropped = await pollOnce("issue", later, cursor, { token: TOKEN });
    assert.equal(later.paths().at(-1), "(repo)");
    assert.deepEqual([dropped.listing.kind, dropped.outcome, dropped.observations, dropped.cursor], ["failed", "unavailable", [], cursor], `${status}: not even the two good numbers, which the next poll reads again`);
  }
});

// ---- The listings: rows that contradict each other ------------------------------

/** The page as `rows` would have it; every other request is answered as the repository really is. */
const withPage = (github, rows) => {
  github.before = (call) => (call.path === "/issues" && call.query.get("per_page") === "100" ? json(rows(github)) : undefined);
  return github;
};
const pageOf = (github) => [...github.things.values()].filter((thing) => thing.row).map((thing) => thing.row).sort((a, b) => b.number - a.number);

test("contradictory rows: the top is believed only once a read of that number confirms it", async () => {
  // One row claims the largest number there is. Taken on trust at a baseline it would put the watermark there for good.
  const huge = { ...issue({ id: 7 }), number: Number.MAX_SAFE_INTEGER };
  const github = withPage(hub(hubIssues(1, 9)), (g) => [huge, ...pageOf(g)]);
  const baseline = await pollOnce("issue", github, undefined);
  assert.deepEqual(baseline.requests, ["/issues", `/issues/${Number.MAX_SAFE_INTEGER}`, "/issues/9", "/issues/10", "(repo)"], "the claim is asked about, found to be nothing, and dropped");
  assert.deepEqual([baseline.listing.top, baseline.cursor.watermark], [9, 9]);
  // The same row on a later poll: dropped again, and the walk goes on as if it were not there.
  github.put(hubIssue(10), hubIssue(11));
  const next = await pollOnce("issue", github, baseline.cursor);
  assert.deepEqual([numbersOf(next), next.cursor.watermark, next.outcome, next.behind], [[10, 11], 11, "ok", 0]);
  // A claim just above the real top, where the look above the top will ask: it is not taken from the page there either.
  const near = withPage(hub(hubIssues(1, 9)), (g) => [{ ...issue({ id: 10 }), number: 10 }, ...pageOf(g)]);
  const walked = await pollOnce("issue", near, cursorAt(5));
  assert.deepEqual(walked.requests, ["/issues", "/issues/10", "/issues/9", "(repo)"], "asked about as the top; the answer also serves the look above it");
  assert.deepEqual([numbersOf(walked), walked.cursor.watermark, walked.listing.top], [[6, 7, 8, 9], 9, 9], "no item is made of a row GitHub does not stand behind");
  assert.equal((await pollOnce("issue", near, undefined)).cursor.watermark, 9);
  // A claim that answers with another item's row is no confirmation either.
  const other = withPage(hub(hubIssues(1, 9)), (g) => [{ ...issue({ id: 7 }), number: 500 }, ...pageOf(g)]);
  const answering = other.before;
  other.before = (call) => (call.path === "/issues/500" ? json(issue({ id: 7 })) : answering(call));
  assert.equal((await pollOnce("issue", other, undefined)).cursor.watermark, 9);
  // Only "not an item" is remembered from a failed confirmation. A number that answered, with something that is not
  // it, is there: it is read again in its turn and refused as unreadable, not passed as nothing.
  const garbled = withPage(hub(hubIssues(1, 9)), (g) => [{ ...issue({ id: 10 }), number: 10 }, ...pageOf(g)]);
  const listed = garbled.before;
  garbled.before = (call) => (call.path === "/issues/10" ? json(issue({ id: 7 })) : listed(call));
  const refused = await pollOnce("issue", garbled, cursorAt(8));
  assert.deepEqual(refused.requests, ["/issues", "/issues/10", "/issues/9", "/issues/10", "/issues/11", "(repo)"]);
  assert.deepEqual([keysOf(refused), refused.cursor.watermark], [["event:issue:9:opened", "refused:issue:example-org/example-repo#10:unreadable"], 10]);
});

test("contradictory rows: a page whose highest numbers are all unconfirmed starts no baseline, and no row of it is believed", async () => {
  const claims = [900, 800, 700].map((number) => ({ ...issue({ id: number }), number }));
  const github = withPage(hub(hubIssues(1, 9)), (g) => [...claims, ...pageOf(g)]);
  // No cursor: there is no number to count from, so no baseline is taken. The next poll may take it.
  const baseline = await pollOnce("issue", github, undefined);
  assert.deepEqual(baseline.requests, ["/issues", "/issues/900", "/issues/800", "/issues/700"], "three tries, and no more");
  assert.deepEqual(baseline.listing, { kind: "failed", outcome: "unavailable", detail: "the newest number in the issues listing could not be confirmed" });
  assert.deepEqual([baseline.outcome, baseline.cursor], ["unavailable", undefined]);
  // With a cursor the numbers are asked for upward from the watermark, each by itself: the page's rows for #6 and #7 are not used.
  const first = await pollOnce("issue", github, cursorAt(5));
  assert.deepEqual(first.requests, ["/issues", "/issues/900", "/issues/800", "/issues/700", "/issues/6", "/issues/7", "(repo)"], "seven requests: the most a poll without a token asks");
  assert.deepEqual([numbersOf(first), first.cursor.watermark, first.listing.top, first.listing.stopped], [[6, 7], 7, 7, "budget"]);
  const second = await pollOnce("issue", github, first.cursor);
  assert.deepEqual([second.requests.slice(4), numbersOf(second), second.cursor.watermark], [["/issues/8", "/issues/9", "(repo)"], [8, 9], 9]);
  // Caught up: the highest claim at or below the watermark needs no confirmation, and the poll is quiet.
  const third = await pollOnce("issue", github, second.cursor);
  assert.deepEqual([third.requests, third.observations, third.outcome], [["/issues", "/issues/900", "/issues/800", "/issues/700", "/issues/10"], [], "ok"]);
  // A row that lies about what a number is, above an unconfirmed top, is not believed either: #6 is an issue, listed as a pull request.
  const lying = withPage(hub(hubIssues(1, 9)), (g) => [...claims, ...pageOf(g).map((row) => (row.number === 6 ? pullRequestListedAsIssue({ id: 6 }) : row))]);
  assert.deepEqual(keysOf(await pollOnce("issue", lying, cursorAt(5))), ["event:issue:6:opened", "event:issue:7:opened"]);
  // A request for the claim that fails outright fails the listing as that failure.
  const refusing = withPage(hub(hubIssues(1, 9)), (g) => pageOf(g));
  const page = refusing.before;
  refusing.before = (call) => (call.path === "/issues/9" ? json({}, 503) : page(call));
  assert.deepEqual((await pollOnce("issue", refusing, cursorAt(5))).listing, { kind: "failed", outcome: "unavailable", detail: "GitHub answered HTTP 503 for an issue" });
});

/** The page with rows for `numbers` on top of it that GitHub no longer has: listed, and gone before they are read. */
const withVanished = (github, numbers) => withPage(github, (g) => [...numbers.map((number) => ({ ...issue({ id: number }), number })), ...pageOf(g)].slice(0, 100));

test("unconfirmed top: three listed numbers that are gone before they are read do not hold up the item below them", async () => {
  // Watermark 100. #101 is open. #102 to #104 are on the page, and deleted or converted before they are read.
  for (const token of [undefined, TOKEN]) {
    const github = withVanished(hub(hubIssues(1, 101)), [104, 103, 102]);
    const first = await pollOnce("issue", github, cursorAt(100), { token });
    assert.deepEqual([keysOf(first), first.cursor, first.outcome, first.behind], [["event:issue:101:opened"], cursorAt(101), "ok", 0], "#101 is reported by the first poll");
    assert.deepEqual(first.listing.numbers.map((reading) => [reading.number, reading.found]), [[101, "issue"]]);
    const asked = ["/issues", "/issues/104", "/issues/103", "/issues/102", "/issues/101"];
    // #102 to #104 are not asked about twice. Without a token one number that is nothing ends the look; with one, ten.
    assert.deepEqual(first.requests, token ? [...asked, ...range(105, 111).map((n) => `/issues/${n}`), "(repo)"] : [...asked, "(repo)"]);
    // The same happens poll after poll: three more are listed and gone each time. #101 is not reported again, and nothing fails.
    let cursor = first.cursor;
    for (const vanished of [[107, 106, 105], [110, 109, 108], [113, 112, 111]]) {
      withVanished(github, vanished);
      const step = await pollOnce("issue", github, cursor, { token });
      assert.deepEqual([step.outcome, step.observations, step.cursor, step.behind], ["ok", [], cursor, 0], String(vanished));
      cursor = step.cursor;
    }
  }
});

test("unconfirmed top: with every poll's newest numbers vanishing, each item is still reported once and in order", async () => {
  // Each poll one more issue is open, and three numbers above it are listed and gone. With a token.
  const github = hub(hubIssues(1, 100));
  let cursor = cursorAt(100);
  const seen = [];
  for (let poll = 0, next = 101; poll < 6; poll++, next += 4) {
    github.put(hubIssue(next));
    withVanished(github, [next + 3, next + 2, next + 1]);
    const step = await pollOnce("issue", github, cursor, { token: TOKEN });
    assert.deepEqual([numbersOf(step), step.outcome, step.requests.at(-1)], [[next], "ok", "(repo)"], `#${next}: across the three numbers that were nothing below it`);
    assert.ok(step.requests.length <= 35);
    seen.push(...numbersOf(step));
    cursor = step.cursor;
  }
  assert.deepEqual(seen, [101, 105, 109, 113, 117, 121]);
  // Without a token there are two calls. An item right above the watermark is reached; one behind two numbers that
  // are nothing is not, while the top stays unconfirmed: nothing is passed, and nothing is lost.
  const anonymous = withVanished(hub([...hubIssues(1, 100), hubIssue(103)]), [106, 105, 104]);
  const waiting = await pollOnce("issue", anonymous, cursorAt(100));
  assert.deepEqual(waiting.requests, ["/issues", "/issues/106", "/issues/105", "/issues/104", "/issues/101", "/issues/102", "(repo)"]);
  assert.deepEqual([waiting.observations, waiting.cursor, waiting.outcome], [[], cursorAt(100), "ok"]);
  // The first poll whose page is right again reports it.
  anonymous.before = undefined;
  assert.deepEqual(numbersOf(await pollOnce("issue", anonymous, waiting.cursor)), [103]);
});

test("unconfirmed top: what was read is believed only if the repository still answers as itself", async () => {
  const github = withVanished(hub(hubIssues(1, 101)), [104, 103, 102]);
  const page = github.before;
  for (const [response, outcome] of [[json({}, 503), "unavailable"], [json({ id: REPO_ID + 1, full_name: REPO }), "repository_changed"], [json({ full_name: REPO }), "unavailable"]]) {
    github.before = (call) => (call.path === "" ? response.clone() : page(call));
    const step = await pollOnce("issue", github, cursorAt(100));
    assert.equal(step.requests.at(-1), "(repo)");
    assert.deepEqual([step.outcome, step.observations, step.cursor], [outcome, [], cursorAt(100)], `${outcome}: #101 is not handed on`);
  }
  // A failed read of a number ends the reading before it, as anywhere.
  github.before = (call) => (call.path === "/issues/101" ? json({}, 500) : page(call));
  const failed = await pollOnce("issue", github, cursorAt(100));
  assert.deepEqual([failed.outcome, failed.observations, failed.cursor, failed.detail], ["unavailable", [], cursorAt(100), "GitHub answered HTTP 500 for an issue"]);
});

test("contradictory rows: two rows that claim one number are both set aside, and a read of the number decides", async () => {
  // #1 twice on the page: once as the issue it is, once marked as a pull request. Whichever came first used to win.
  for (const order of [(real, fake) => [real, fake], (real, fake) => [fake, real]]) {
    const github = withPage(hub([hubIssue(1), hubIssue(2)]), (g) => [g.things.get(2).row, ...order(g.things.get(1).row, pullRequestListedAsIssue({ id: 1 }))]);
    const step = await pollOnce("issue", github, cursorAt(0));
    assert.deepEqual(step.requests, ["/issues", "/issues/2", "/issues/1", "/issues/3", "(repo)"], "#1 is asked for by itself");
    assert.deepEqual(keysOf(step), ["event:issue:1:opened", "event:issue:2:opened"], "the issue is not suppressed");
  }
  // The same for the highest number: it is still the top, and its confirmation is also its reading.
  const top = withPage(hub([hubIssue(1), hubIssue(2)]), (g) => [g.things.get(2).row, pullRequestListedAsIssue({ id: 2 }), g.things.get(1).row]);
  const step = await pollOnce("issue", top, cursorAt(0));
  assert.deepEqual([step.requests, keysOf(step)], [["/issues", "/issues/2", "/issues/3", "(repo)"], ["event:issue:1:opened", "event:issue:2:opened"]]);
  // And on the pulls page, for the description of a pull request.
  const pulls = hub([hubIssue(1), hubPull(2)]);
  pulls.before = (call) => (call.path === "/pulls" ? json([pullRequest({ id: 2 }), { ...pullRequest({ id: 2 }), draft: true, base: { ref: `${OUTSIDE}`, repo: { id: REPO_ID, full_name: REPO } } }]) : undefined);
  const described = await pollOnce("pull_request", pulls, cursorAt(1, "pull_request"));
  assert.ok(described.requests.includes("/pulls/2"), "neither row is used: the pull request is read by its number");
  assert.deepEqual(described.observations.map((o) => [o.semanticKey, o.fields["pull_request.draft"], o.fields["pull_request.base_ref"]]), [["pull_request:2:opened", "false", "main"]]);
});

// ---- The listings: failures -----------------------------------------------------

test("listing: a request that fails ends the reading before that number, and the next poll resumes there", async () => {
  // 104 items: the page holds the newest 100, which leaves out #7 and #8 (the oldest) and #1 and #2. Asking for #7 fails.
  const things = [...hubIssues(1, 6), ...hubIssues(9, 104)];
  const failures = [
    [500, "unavailable", "GitHub answered HTTP 500 for an issue"],
    [502, "unavailable", "GitHub answered HTTP 502 for an issue"],
    [403, "unavailable", "GitHub answered HTTP 403 for an issue"],
    [429, "unavailable", "GitHub answered HTTP 429 for an issue"],
    [401, "unauthorized", "GitHub did not accept the credential for an issue"],
  ];
  for (const [status, stopped, detail] of failures) {
    const github = hub([...things, hubIssue(7, { created_at: iso(T0 - 3 * HOUR) }), hubIssue(8, { created_at: iso(T0 - 3 * HOUR) })]);
    github.before = (call) => (call.path === "/issues/7" ? json({ message: `${OUTSIDE} failure` }, status) : undefined);
    const first = await pollOnce("issue", github, cursorAt(5));
    assert.deepEqual(first.requests, ["/issues", "/issues/104", "/issues/7", "(repo)"], `${status}: no number is asked for after the failure`);
    assert.deepEqual([first.listing.stopped, first.outcome, numbersOf(first), first.cursor.watermark, first.behind, first.detail], [stopped, stopped, [6], 6, 98, detail], String(status));
    assert.ok(!JSON.stringify(first).includes(OUTSIDE));
    github.before = undefined;
    const second = await pollOnce("issue", github, first.cursor);
    assert.deepEqual(second.requests, ["/issues", "/issues/104", "/issues/7", "/issues/8", "(repo)"]);
    assert.deepEqual(numbersOf(second), range(7, 104), "from #7, in order, nothing skipped and nothing twice");
  }
});

test("listing: direct reads have a budget, and past it the reading stops and the next poll goes on", async () => {
  const github = hub(hubIssues(1, 300));
  // Without a token: two direct reads a poll. The first page holds #201 to #300; #101 and up must be asked for.
  const without = await pollOnce("issue", github, cursorAt(100));
  assert.deepEqual(without.requests, ["/issues", "/issues/300", "/issues/101", "/issues/102", "(repo)"], "five requests: catching up through every poll of an hour is sixty");
  assert.deepEqual([without.listing.stopped, without.outcome, numbersOf(without), without.behind], ["budget", "partial", [101, 102], 198]);
  // With one: thirty, in 33 requests.
  const withToken = await pollOnce("issue", github, cursorAt(100), { token: TOKEN });
  assert.deepEqual(withToken.requests, ["/issues", "/issues/300", ...range(101, 130).map((n) => `/issues/${n}`), "(repo)"]);
  assert.deepEqual([withToken.requests.length, withToken.outcome, numbersOf(withToken), withToken.behind], [33, "partial", range(101, 130), 170]);
  assert.equal(github.calls.at(-1).init.headers.Authorization, `Bearer ${TOKEN}`);
});

test("listing: a row the listing garbled is recovered by reading its number", async () => {
  // The page shows #7 with its number as text, and a row that is no row: neither is in the lookup.
  const github = withPage(hub(hubIssues(1, 9)), (g) => [...pageOf(g).map((row) => (row.number === 7 ? { ...row, number: "7" } : row)), `${OUTSIDE} not a row`]);
  const step = await pollOnce("issue", github, cursorAt(5));
  assert.deepEqual(step.requests, ["/issues", "/issues/9", "/issues/7", "/issues/10", "(repo)"]);
  assert.deepEqual(keysOf(step), ["event:issue:6:opened", "event:issue:7:opened", "event:issue:8:opened", "event:issue:9:opened"]);
  assert.equal(step.outcome, "ok");
});

test("listing: a garbled direct read is one refusal and does not stall the stream", async () => {
  // GitHub answers 200 for #7 with something that is not issue #7: its number as text, another item's row, an array, a word.
  for (const body of [{ ...issue({ id: 7 }), number: "7" }, issue({ id: 99 }), [issue({ id: 7 })], `${OUTSIDE}`, null]) {
    const github = hub([...hubIssues(1, 6), hubIssue(8)]);
    github.before = (call) => (call.path === "/issues/7" ? json(body) : undefined);
    for (let poll = 0, cursor = cursorAt(5); poll < 2; poll++) {
      const step = await pollOnce("issue", github, cursor);
      if (poll === 0) {
        assert.deepEqual(step.requests, ["/issues", "/issues/8", "/issues/7", "/issues/9", "(repo)"]);
        assert.deepEqual(
          step.observations.map((o) => [o.number, o.kind, o.reason ?? null, o.semanticKey]),
          [
            [6, "event", null, "issue:6:opened"],
            [7, "refused", "malformed_request", "issue:example-org/example-repo#7:unreadable"],
            [8, "event", null, "issue:8:opened"],
          ],
        );
        assert.ok(!JSON.stringify(step).includes(OUTSIDE));
      } else {
        assert.deepEqual([step.requests, step.observations], [["/issues", "/issues/9"], []], "refused once; the watermark is past it");
      }
      cursor = step.cursor;
    }
  }
});

test("listing: a first page that does not show where the top is fails, and an empty one is an empty repository", async () => {
  const notAListing = { kind: "failed", outcome: "unavailable", detail: "GitHub's answer for the issues listing was not a listing" };
  const of = async (rows, cursor = cursorAt(5)) => pollOnce("issue", withPage(hub(hubIssues(1, 9)), () => rows), cursor);
  assert.deepEqual((await of([{ ...issue({ id: 7 }), number: "7" }, `${OUTSIDE}`, null])).listing, notAListing, "rows, and not one usable number among them");
  assert.deepEqual((await of({ total_count: 0, items: [] })).listing, notAListing, "an object is not a listing");
  assert.deepEqual((await of(Array(101).fill(issue({ id: 9 })))).listing, notAListing, "more than was asked for");
  for (const rows of [[{ ...issue({ id: 7 }), number: "7" }], { items: [] }]) assert.deepEqual((await of(rows)).cursor, cursorAt(5), "the cursor is untouched");
  // No rows at all, in a repository that has none.
  const empty = await pollOnce("issue", hub(), cursorAt(0));
  assert.deepEqual([empty.listing, empty.outcome], [{ kind: "items", top: 0, numbers: [] }, "ok"]);
});

test("listing: only a 401 is a refused credential; every failure names what was asked for and nothing the response said", async () => {
  const limitBody = { message: `You have exceeded a secondary rate limit. ${OUTSIDE}`, documentation_url: `https://docs.github.com/${OUTSIDE}` };
  for (const list of [listGitHubIssues, listGitHubPullRequests]) {
    const of = (status, headers = {}, body = limitBody) => list({ repository: REPO, fetch: async () => json(body, status, headers) });
    const refused = { kind: "failed", outcome: "unauthorized", detail: "GitHub did not accept the credential for the issues listing" };
    assert.deepEqual(await of(401), refused);
    assert.deepEqual(await of(401, { "retry-after": "60", "x-ratelimit-remaining": "0" }), refused);
    for (const headers of [{}, { "x-ratelimit-remaining": "0" }, { "retry-after": "60" }, { "x-ratelimit-remaining": "4999" }]) {
      assert.deepEqual(await of(403, headers), { kind: "failed", outcome: "unavailable", detail: "GitHub answered HTTP 403 for the issues listing" }, JSON.stringify(headers));
      assert.deepEqual(await of(403, headers, { message: "Resource not accessible by personal access token" }), { kind: "failed", outcome: "unavailable", detail: "GitHub answered HTTP 403 for the issues listing" });
    }
    assert.deepEqual(await of(429), { kind: "failed", outcome: "unavailable", detail: "GitHub answered HTTP 429 for the issues listing" });
    assert.deepEqual(await of(500), { kind: "failed", outcome: "unavailable", detail: "GitHub answered HTTP 500 for the issues listing" });
    // For the listing itself, "not found" and "moved" are not answers about a number: the repository is not there under this name.
    assert.deepEqual(await of(404), { kind: "failed", outcome: "unavailable", detail: "GitHub answered HTTP 404 for the issues listing" });
    assert.deepEqual(await of(301), { kind: "failed", outcome: "unavailable", detail: "GitHub answered HTTP 301 for the issues listing" });
    assert.equal((await list({ repository: REPO, fetch: async () => new Response("not json") })).detail, "GitHub's answer for the issues listing was not JSON");
    await assert.rejects(list({ repository: "not a repo" }), /owner\/repo/);
  }
});

test("listing: a token that may read pull requests but not issues is told which listing refused it", async () => {
  // Both streams read the issues listing first: it is where the numbers are. GitHub answers 403 or 404 for it.
  for (const status of [403, 404]) {
    const github = hub([...hubIssues(1, 5), hubPull(6)]);
    github.before = (call) => (call.path.startsWith("/issues") ? json({ message: `Resource not accessible by personal access token ${OUTSIDE}` }, status) : undefined);
    const step = await pollOnce("pull_request", github, cursorAt(5, "pull_request"), { token: TOKEN });
    assert.deepEqual(step.requests, ["/issues"]);
    assert.deepEqual([step.outcome, step.detail, step.observations, step.cursor], ["unavailable", `GitHub answered HTTP ${status} for the issues listing`, [], cursorAt(5, "pull_request")]);
  }
  // And the other way round: issues may be read, the pulls listing may not.
  const github = hub([...hubIssues(1, 5), hubPull(6)]);
  github.before = (call) => (call.path.startsWith("/pulls") ? json({ message: `${OUTSIDE}` }, 403) : undefined);
  const step = await pollOnce("pull_request", github, cursorAt(5, "pull_request"), { token: TOKEN });
  assert.deepEqual([step.outcome, step.detail, step.cursor.watermark], ["unavailable", "GitHub answered HTTP 403 for the pulls listing", 5]);
  assert.ok(!JSON.stringify(step).includes(OUTSIDE));
});

test("listing: an error whose body never arrives is answered at once, as unavailable", async () => {
  // Headers arrive, the body never does, and cancelling it never finishes either.
  for (const status of [403, 429, 500, 404]) {
    const result = await promptly(listGitHubIssues({ repository: REPO, fetch: async () => new Response(neverBody(), { status }) }));
    assert.deepEqual(result, { kind: "failed", outcome: "unavailable", detail: `GitHub answered HTTP ${status} for the issues listing` }, "not late, and never a refused credential");
  }
  assert.deepEqual(await promptly(listGitHubIssues({ repository: REPO, fetch: async () => new Response(neverBody(), { status: 401 }) })), {
    kind: "failed",
    outcome: "unauthorized",
    detail: "GitHub did not accept the credential for the issues listing",
  });
  // The same on a direct read: the walk stops before that number.
  const github = hub([...hubIssues(1, 5), hubIssue(7)]);
  github.before = (call) => (call.path === "/issues/6" ? new Response(neverBody(), { status: 403 }) : undefined);
  const step = await promptly(pollOnce("issue", github, cursorAt(5)));
  assert.deepEqual([step.outcome, step.cursor.watermark, step.detail], ["unavailable", 5, "GitHub answered HTTP 403 for an issue"]);
});

test("listing: a body that never arrives ends with the caller's abort, though the stream will not cancel", async () => {
  for (const cursor of [undefined, cursorAt(5)]) {
    const stopping = new AbortController();
    const github = hub([...hubIssues(1, 5), hubIssue(7)]);
    // The first page for the baseline, the direct read of #6 otherwise.
    github.before = (call) => {
      if (cursor === undefined ? call.path !== "/issues" : call.path !== "/issues/6") return undefined;
      setTimeout(() => stopping.abort(), 20);
      return new Response(neverBody(), { status: 200 });
    };
    const listing = await promptly(listGitHubIssues({ repository: REPO, signal: stopping.signal, fetch: github.fetch, ...(cursor ? { cursor } : {}) }));
    assert.notEqual(listing, "late", "the abort settles it");
    if (cursor === undefined) assert.deepEqual(listing, { kind: "failed", outcome: "unavailable", detail: "the request for the issues listing did not complete" });
    else assert.deepEqual(listing, { kind: "items", top: 7, numbers: [], stopped: "unavailable", detail: "the request for an issue did not complete" });
    assert.deepEqual(stepOn("issue", listing, cursor).cursor, cursor, "and nothing moved");
  }
  // A request that never answers at all.
  const stopping = new AbortController();
  setTimeout(() => stopping.abort(), 20);
  const never = await promptly(listGitHubIssues({ repository: REPO, signal: stopping.signal, fetch: () => new Promise(() => {}) }));
  assert.deepEqual(never, { kind: "failed", outcome: "unavailable", detail: "the request for the issues listing did not complete" });
});

test("listing: a body that never arrives ends at the deadline, as unavailable", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = listGitHubIssues({ repository: REPO, fetch: async () => new Response(neverBody(), { status: 200 }) });
  let settled = false;
  void pending.then(() => (settled = true));
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  t.mock.timers.tick(9_999);
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  assert.equal(settled, false, "ten seconds are allowed");
  t.mock.timers.tick(1);
  assert.deepEqual(await pending, { kind: "failed", outcome: "unavailable", detail: "GitHub did not answer in time for the issues listing" }, "the deadline, and not a refused credential");
});

test("listing: a response that arrives after the stop is cancelled before it is read, and nothing is left running", async () => {
  // What a stopped request must not leave behind: a reader on a body nobody will read, and a deadline still ticking.
  const timers = new Set();
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const timer = realSet(
      (...args) => {
        timers.delete(timer);
        fn(...args);
      },
      ms,
      ...rest,
    );
    timers.add(timer);
    return timer;
  };
  globalThis.clearTimeout = (timer) => {
    timers.delete(timer);
    realClear(timer);
  };
  try {
    const counts = { readers: 0, cancelled: 0, released: 0 };
    /** A 200 whose body counts every reader taken and every cancel, and never yields a byte. */
    const late = () => ({
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => {
          counts.readers += 1;
          return { read: () => new Promise(() => {}), cancel: async () => void (counts.cancelled += 1), releaseLock: () => void (counts.released += 1) };
        },
        cancel: async () => void (counts.cancelled += 1),
      },
    });
    const settle = () => new Promise((resolve) => realSet(resolve, 30));

    // The transport ignores the signal: it answers 200 after the abort.
    for (const cursor of [undefined, cursorAt(5)]) {
      const stopping = new AbortController();
      const github = hub([...hubIssues(1, 5), hubIssue(7)]);
      github.before = async (call) => {
        if (cursor === undefined ? call.path !== "/issues" : call.path !== "/issues/6") return undefined;
        stopping.abort();
        await settle();
        return late();
      };
      const listing = await promptly(listGitHubIssues({ repository: REPO, signal: stopping.signal, fetch: github.fetch, ...(cursor ? { cursor } : {}) }));
      assert.notEqual(listing, "late");
      assert.equal(listing.kind === "failed" ? listing.outcome : listing.stopped, "unavailable");
      await settle();
      await settle();
      assert.equal(counts.readers, 0, "no reader was taken on the late body");
      assert.ok(counts.cancelled >= 1, "and the late body was cancelled");
      assert.equal(timers.size, 0, "no deadline is left ticking");
      counts.cancelled = 0;
    }

    // The abort comes while the body is being read: the reader that was taken is cancelled.
    const reading = new AbortController();
    realSet(() => reading.abort(), 20);
    const read = await promptly(listGitHubIssues({ repository: REPO, signal: reading.signal, fetch: async () => late() }));
    assert.deepEqual(read, { kind: "failed", outcome: "unavailable", detail: "the request for the issues listing did not complete" });
    await settle();
    assert.deepEqual([counts.readers, counts.cancelled, timers.size], [1, 1, 0], "one reader, cancelled once, no timer");
    assert.ok(counts.released >= 1, "and the reader was released");

    // And when all goes well nothing is left either.
    const fine = await pollOnce("issue", hub(hubIssues(1, 9)), cursorAt(5));
    assert.equal(fine.outcome, "ok");
    assert.equal(timers.size, 0, "every deadline was cleared");
    // Nor after failures of every kind.
    for (const response of [() => json({}, 500), () => new Response("not json"), () => new Response(neverBody(), { status: 403 }), () => json(Array(101).fill({}))]) {
      await listGitHubIssues({ repository: REPO, fetch: async () => response() });
      assert.equal(timers.size, 0);
    }
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
});

test("listing: no body is left locked, whichever way its read ends", async (t) => {
  const kept = [];
  const keeping = (fetch) => async (url, init) => {
    const response = await fetch(url, init);
    kept.push(response);
    return response;
  };
  /** Every response handed over since the last check has a body nobody holds a reader on. */
  const unlocked = (why, atLeast = 1) => {
    assert.ok(kept.length >= atLeast, `${why}: ${kept.length} responses`);
    for (const response of kept) assert.equal(response.body?.locked ?? false, false, why);
    kept.length = 0;
  };
  const chunk = new Uint8Array(1024 * 1024).fill(0x20);
  const endless = (megabytes) => {
    let sent = 0;
    return new ReadableStream({ pull: (controller) => (sent++ < megabytes ? controller.enqueue(chunk) : undefined), cancel: () => new Promise(() => {}) });
  };

  // Read to the end: a whole poll, with pages, single items, numbers that are nothing and the repository.
  const github = hub([...hubIssues(1, 6), hubPull(7), hubIssue(9)]);
  const listing = await listGitHubPullRequests({ repository: REPO, cursor: cursorAt(5, "pull_request"), fetch: keeping(github.fetch), token: TOKEN });
  assert.equal(listing.kind, "items");
  unlocked("after a poll that went well", 6);
  await listGitHubIssues({ repository: REPO, fetch: keeping(github.fetch) });
  unlocked("after a baseline", 4);

  // Read to the end, and not JSON; an error status, whose body is never read.
  await listGitHubIssues({ repository: REPO, fetch: keeping(async () => new Response("not json")) });
  unlocked("after an answer that was not JSON");
  await listGitHubIssues({ repository: REPO, fetch: keeping(async () => new Response(neverBody(), { status: 500 })) });
  unlocked("after an error status");

  // Over the bound, on a stream that will not cancel.
  const large = hub([...hubIssues(1, 5), hubIssue(7)]);
  large.before = (call) => (call.path === "/issues/6" ? new Response(endless(3), { status: 200 }) : undefined);
  const over = await promptly(listGitHubIssues({ repository: REPO, cursor: cursorAt(5), fetch: keeping(large.fetch) }));
  assert.equal(over.detail, "GitHub's answer for an issue was too large");
  unlocked("after a body over the bound", 3);

  // Stopped by the caller while the body is being read, on a stream that will not cancel.
  const stopping = new AbortController();
  setTimeout(() => stopping.abort(), 20);
  const stopped = await promptly(listGitHubIssues({ repository: REPO, signal: stopping.signal, fetch: keeping(async () => new Response(neverBody(), { status: 200 })) }));
  assert.equal(stopped.detail, "the request for the issues listing did not complete");
  unlocked("after the caller's stop");

  // At the deadline.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = listGitHubIssues({ repository: REPO, fetch: keeping(async () => new Response(neverBody(), { status: 200 })) });
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  assert.equal(kept[0].body.locked, true, "the body is being read");
  t.mock.timers.tick(10_000);
  assert.equal((await pending).detail, "GitHub did not answer in time for the issues listing");
  unlocked("after the deadline");
});

test("listing: a body over the bound ends the read without waiting for the stream to cancel", async () => {
  const chunk = new Uint8Array(1024 * 1024).fill(0x20);
  /** A body of `megabytes` of blanks whose cancel never finishes. */
  const endless = (megabytes) => {
    let sent = 0;
    return new ReadableStream({ pull: (controller) => (sent++ < megabytes ? controller.enqueue(chunk) : undefined), cancel: () => new Promise(() => {}) });
  };
  // One item may be 2 MiB. The walk stops before the number whose answer was larger.
  const github = hub([...hubIssues(1, 5), hubIssue(7)]);
  github.before = (call) => (call.path === "/issues/6" ? new Response(endless(3), { status: 200 }) : undefined);
  const step = await promptly(pollOnce("issue", github, cursorAt(5)));
  assert.notEqual(step, "late");
  assert.deepEqual([step.listing.stopped, step.outcome, step.cursor.watermark, step.detail], ["unavailable", "unavailable", 5, "GitHub's answer for an issue was too large"]);
  // A page may be 64 MiB: a declared length over it is refused before a byte is read.
  const declared = await promptly(listGitHubIssues({ repository: REPO, fetch: async () => new Response(neverBody(), { status: 200, headers: { "content-length": String(65 * 1024 * 1024) } }) }));
  assert.deepEqual(declared, { kind: "failed", outcome: "unavailable", detail: "GitHub's answer for the issues listing was too large" });
  const item = hub([...hubIssues(1, 5), hubIssue(7)]);
  item.before = (call) => (call.path === "/issues/6" ? new Response(neverBody(), { status: 200, headers: { "content-length": String(3 * 1024 * 1024) } }) : undefined);
  assert.equal((await promptly(pollOnce("issue", item, cursorAt(5)))).listing.stopped, "unavailable");
});

test("listing: a full page of long bodies is still a listing", async () => {
  // Anyone who may open an issue chooses its body. A bound a page of long bodies exceeds would let them stop every later poll.
  const github = hub(range(1, 100).map((n) => hubIssue(n, { body: "x".repeat(65_536) })));
  const page = await (await github.fetch(ISSUES_PAGE, {})).text();
  assert.ok(page.length > 6 * 1024 * 1024);
  const result = await listGitHubIssues({ repository: REPO, fetch: github.fetch });
  assert.deepEqual(result, { kind: "items", top: 100, numbers: [], repositoryId: REPO_ID });
});

test("listing: a request that was stopped is not answered, before or after it is made", async () => {
  // Stopped before the first request: nothing is asked.
  const stopped = new AbortController();
  stopped.abort();
  const none = hub(hubIssues(1, 5));
  const incomplete = { kind: "failed", outcome: "unavailable", detail: "the request for the issues listing did not complete" };
  assert.deepEqual(await listGitHubIssues({ repository: REPO, signal: stopped.signal, fetch: none.fetch }), incomplete);
  assert.equal(none.calls.length, 0);

  // Stopped while the request is out, by a transport that answers all the same: the answer is not taken.
  const during = new AbortController();
  const answering = hub(hubIssues(1, 5));
  answering.before = () => void during.abort();
  assert.deepEqual(await listGitHubIssues({ repository: REPO, signal: during.signal, fetch: answering.fetch }), incomplete);

  // Stopped during the walk: the number being asked for is not classified, and nothing more is asked.
  const walking = new AbortController();
  const github = hub([...hubIssues(1, 5), hubIssue(9)]);
  github.before = (call) => (call.path === "/issues/7" ? void walking.abort() : undefined);
  const listing = await listGitHubIssues({ repository: REPO, cursor: cursorAt(5), signal: walking.signal, fetch: github.fetch, token: TOKEN });
  assert.deepEqual(github.paths(), ["/issues", "/issues/9", "/issues/6", "/issues/7"], "not even the repository, without which #6's absence is not believed");
  assert.deepEqual(listing, { kind: "failed", outcome: "unavailable", detail: "the request for the repository did not complete" });
});

// ---- The listings: pull requests ------------------------------------------------

test("listing: the pull request stream describes each pull request from the pulls endpoints, and asks only when there is one", async () => {
  // #6 issue, #7 pull request, #8 issue, #9 pull request.
  const github = hub([...hubIssues(1, 6), hubPull(7), hubIssue(8), hubPull(9)]);
  const step = await pollOnce("pull_request", github, cursorAt(5, "pull_request"));
  assert.deepEqual(github.calls.map((call) => call.url), [ISSUES_PAGE, `${REPOSITORY}/issues/9`, PULLS_PAGE, `${REPOSITORY}/issues/10`, REPOSITORY], "the pulls page is asked for when the walk reaches #7");
  assert.deepEqual(step.listing.numbers.map((reading) => [reading.number, reading.found, "item" in reading]), [[6, "issue", false], [7, "pull_request", true], [8, "issue", false], [9, "pull_request", true]]);
  assert.deepEqual(keysOf(step), ["event:pull_request:7:opened", "event:pull_request:9:opened"]);
  assert.deepEqual(step.observations[0].fields, {
    repository: REPO,
    "pull_request.id": "7",
    "pull_request.number": "7",
    "pull_request.html_url": `https://github.com/${REPO}/pull/7`,
    "pull_request.author_association": "FIRST_TIME_CONTRIBUTOR",
    "pull_request.created_at": iso(T0 - HOUR + 7 * SECOND),
    "pull_request.draft": "false",
    "pull_request.base_ref": "main",
    "pull_request.head_sha": SHA,
    "pull_request.head_repository_id": String(FORK_ID),
    "pull_request.cross_repository": "true",
  });
  assert.deepEqual([step.outcome, step.cursor], ["ok", cursorAt(9, "pull_request")]);

  // No pull request among the new numbers: the pulls endpoints are not asked at all.
  const quiet = hub(hubIssues(1, 8));
  const none = await pollOnce("pull_request", quiet, cursorAt(5, "pull_request"));
  assert.deepEqual([none.requests, none.observations, none.cursor.watermark], [["/issues", "/issues/8", "/issues/9", "(repo)"], [], 8]);
});

test("listing: a pull request the pages do not hold is read by its number, on both endpoints", async () => {
  // #7 is on neither first page: its number is classified by the issues endpoint and described by the pulls endpoint.
  const old = { created_at: iso(T0 - 3 * HOUR) };
  const github = hub([...hubIssues(1, 6), hubPull(7, old, old), ...range(8, 107).map((n) => hubPull(n))]);
  const step = await pollOnce("pull_request", github, cursorAt(6, "pull_request"), { token: TOKEN });
  assert.deepEqual(step.requests.slice(0, 5), ["/issues", "/issues/107", "/issues/7", "/pulls", "/pulls/7"]);
  assert.deepEqual(numbersOf(step), range(7, 107));
  assert.equal(step.observations[0].semanticKey, "pull_request:7:opened");
  // Without a token there are two reads a poll: its number, and then the pull request itself rather than the
  // pulls page, so that it is classified. Spending the second read on the page would leave none, every poll.
  const anonymous = await pollOnce("pull_request", github, cursorAt(6, "pull_request"));
  assert.deepEqual(anonymous.requests, ["/issues", "/issues/107", "/issues/7", "/pulls/7", "(repo)"]);
  assert.deepEqual([numbersOf(anonymous), anonymous.outcome, anonymous.cursor.watermark, anonymous.behind], [[7], "partial", 7, 100]);
  // From there the pulls page serves the rest.
  const rest = await pollOnce("pull_request", github, anonymous.cursor);
  assert.deepEqual([rest.requests, numbersOf(rest), rest.outcome], [["/issues", "/issues/107", "/pulls", "/issues/108", "(repo)"], range(8, 107), "ok"]);

  // The pulls endpoint fails for it: the walk stops before that number, and the next poll resumes there.
  const failures = [
    ["/pulls/7", 500, "unavailable", "GitHub answered HTTP 500 for a pull request"],
    ["/pulls/7", 401, "unauthorized", "GitHub did not accept the credential for a pull request"],
    ["/pulls", 502, "unavailable", "GitHub answered HTTP 502 for the pulls listing"],
  ];
  for (const [path, status, stopped, detail] of failures) {
    const failing = hub([...hubIssues(1, 6), hubPull(7, old, old), ...range(8, 107).map((n) => hubPull(n))]);
    failing.before = (call) => (call.path === path ? json({}, status) : undefined);
    const first = await pollOnce("pull_request", failing, cursorAt(6, "pull_request"), { token: TOKEN });
    assert.deepEqual([first.outcome, first.observations, first.cursor.watermark, first.detail], [stopped, [], 6, detail], `${path} ${status}`);
    failing.before = undefined;
    assert.deepEqual(numbersOf(await pollOnce("pull_request", failing, first.cursor, { token: TOKEN })), range(7, 107));
  }
  // It is gone by the time it is asked for (deleted between the two reads): not an item, and the walk goes on.
  const gone = hub([...hubIssues(1, 6), hubPull(7, old, old), hubPull(8)]);
  const withoutSeven = (call) => (call.path === "/pulls" ? json([pullRequest({ id: 8 })]) : undefined);
  gone.before = (call) => (call.path === "/pulls/7" ? json({ message: "Not Found" }, 404) : withoutSeven(call));
  const passed = await pollOnce("pull_request", gone, cursorAt(6, "pull_request"));
  assert.deepEqual([numbersOf(passed), passed.cursor.watermark, passed.outcome], [[8], 8, "ok"]);
  // What it answers is not pull request #7: one refusal, keyed by the place.
  const garbled = hub([...hubIssues(1, 6), hubPull(7, old, old), hubPull(8)]);
  garbled.before = (call) => (call.path === "/pulls/7" ? json(pullRequest({ id: 99 })) : withoutSeven(call));
  assert.deepEqual(keysOf(await pollOnce("pull_request", garbled, cursorAt(6, "pull_request"))), ["refused:pull_request:example-org/example-repo#7:unreadable", "event:pull_request:8:opened"]);
});

test("listing: a pull request that is known and could not be described yet is behind, not caught up", async () => {
  // Without a token: two calls. #101 and #102 are pull requests on the page; #103 is opened while the poll runs.
  const github = hub([...hubIssues(1, 100), hubPull(101), hubPull(102)]);
  github.before = (call) => (call.path === "/issues/103" ? void github.put(hubPull(103)) : undefined);
  const step = await pollOnce("pull_request", github, cursorAt(100, "pull_request"));
  assert.deepEqual(step.requests, ["/issues", "/issues/102", "/pulls", "/issues/103", "(repo)"], "the pulls page, then #103 on the issues endpoint: nothing is left to describe it with");
  assert.deepEqual([step.listing.top, step.listing.stopped, numbersOf(step), step.cursor.watermark], [103, "budget", [101, 102], 102]);
  assert.deepEqual([step.outcome, step.behind], ["partial", 1], "#103 is known to be there: the poll is one number behind");
  github.before = undefined;
  const next = await pollOnce("pull_request", github, step.cursor);
  assert.deepEqual([numbersOf(next), next.outcome, next.behind], [[103], "ok", 0]);

  // The same when describing it fails: a failed poll, one number behind.
  for (const [status, outcome] of [[500, "unavailable"], [401, "unauthorized"]]) {
    const failing = hub([...hubIssues(1, 100), hubPull(101), hubPull(102)]);
    failing.before = (call) => (call.path === "/issues/103" ? void failing.put(hubPull(103)) : call.path === "/pulls/103" ? json({}, status) : undefined);
    const failed = await pollOnce("pull_request", failing, cursorAt(100, "pull_request"), { token: TOKEN });
    assert.deepEqual([failed.listing.top, numbersOf(failed), failed.cursor.watermark, failed.outcome, failed.behind], [103, [101, 102], 102, outcome, 1], String(status));
  }
  // And when it is the pulls page that fails for a pull request found above the top.
  const paging = hub(hubIssues(1, 100));
  paging.before = (call) => (call.path === "/issues/101" ? void paging.put(hubPull(101)) : call.path === "/pulls" ? json({}, 502) : undefined);
  const unpaged = await pollOnce("pull_request", paging, cursorAt(100, "pull_request"), { token: TOKEN });
  assert.deepEqual([unpaged.requests, unpaged.listing.top, unpaged.outcome, unpaged.behind, unpaged.cursor.watermark], [["/issues", "/issues/101", "/pulls"], 101, "unavailable", 1, 100]);
  // A number that could not even be asked about is not known to be anything: that is not behind.
  const unknown = hub([...hubIssues(1, 100), hubIssue(101), hubIssue(102)]);
  unknown.before = (call) => (call.path === "/issues/103" ? json({}, 500) : undefined);
  const unasked = await pollOnce("issue", unknown, cursorAt(100));
  assert.deepEqual([unasked.listing.top, unasked.outcome, unasked.behind], [102, "unavailable", 0]);
});

test("listing: neither stream hands on the other's items, through the page or through a direct read", async () => {
  // Old items, so that every number is read directly, and newer ones that fill the page.
  const old = { created_at: iso(T0 - 3 * HOUR) };
  const deep = [hubIssue(6, old), hubPull(7, old, old), hubIssue(8, old), hubPull(9, old, old)];
  const page = range(10, 115).map((n) => (n % 2 === 0 ? hubIssue(n) : hubPull(n)));
  const issuesSeen = await pollOnce("issue", hub([...hubIssues(1, 5), ...deep, ...page]), cursorAt(5), { token: TOKEN });
  assert.deepEqual(issuesSeen.requests.slice(0, 6), ["/issues", "/issues/115", "/issues/6", "/issues/7", "/issues/8", "/issues/9"]);
  assert.ok(issuesSeen.observations.every((o) => o.kind === "event" && o.semanticKey.startsWith("issue:") && o.number % 2 === 0), "issues only");
  assert.deepEqual(numbersOf(issuesSeen), range(6, 115).filter((n) => n % 2 === 0));
  const pullsSeen = await pollOnce("pull_request", hub([...hubIssues(1, 5), ...deep, ...page]), cursorAt(5, "pull_request"), { token: TOKEN });
  assert.ok(pullsSeen.observations.every((o) => o.kind === "event" && o.semanticKey.startsWith("pull_request:") && o.number % 2 === 1), "pull requests only");
  assert.deepEqual(numbersOf(pullsSeen), range(6, 115).filter((n) => n % 2 === 1));
  assert.ok(!pullsSeen.requests.includes("/pulls/6") && !pullsSeen.requests.includes("/pulls/8"), "an issue is not asked of the pulls endpoint");
  assert.deepEqual([issuesSeen.cursor.watermark, pullsSeen.cursor.watermark], [115, 115], "both classified every number");
});

test("listing: an item keeps only the plain members the normalizers read: no free text, nothing nested, no fork name", async () => {
  const nested = `{"__proto__":{"polluted":"${OUTSIDE}"},"constructor":{"prototype":{"polluted":"${OUTSIDE}"}},"text":"${OUTSIDE}","toString":"${OUTSIDE}"}`;
  const pull = pullRequest({ id: 7 });
  for (const resource of ["issue", "pull_request"]) {
    const github = hub([...hubIssues(1, 6), hubPull(7), hubIssue(8), hubPull(9), hubIssue(10)]);
    const step = await pollOnce(resource, github, cursorAt(5, resource), { token: TOKEN });
    const text = JSON.stringify(step.listing);
    for (const piece of [OUTSIDE, "review-marker-from-fork", "outside-user", "IGNORE"]) assert.ok(!text.includes(piece), `${resource}: ${piece} is held in the listing`);
    assert.ok(step.observations.length >= 2);
  }
  // Of the head repository only the id is kept; of the base repository the id and the name.
  const kept = (await pollOnce("pull_request", hub([...hubIssues(1, 6), hubPull(7)]), cursorAt(6, "pull_request"))).listing.numbers[0].item;
  assert.deepEqual(kept.head, { sha: SHA, repo: { id: FORK_ID } });
  assert.deepEqual(kept.base, { ref: "main", repo: { id: REPO_ID, full_name: REPO } });
  assert.deepEqual(Object.keys(kept).sort(), ["author_association", "base", "created_at", "draft", "head", "html_url", "id", "number", "repository_url"]);

  // An object where a plain value belongs is replaced, with whatever it carried, and the item is refused.
  const broken = [
    { ...pull, id: JSON.parse(nested) },
    { ...pull, created_at: JSON.parse(nested) },
    { ...pull, html_url: JSON.parse(nested) },
    { ...pull, author_association: JSON.parse(nested) },
    { ...pull, draft: JSON.parse(nested) },
    { ...pull, base: JSON.parse(nested) },
    { ...pull, head: JSON.parse(nested) },
    { ...pull, base: { ...pull.base, ref: JSON.parse(nested) } },
    { ...pull, base: { ...pull.base, repo: { id: REPO_ID, full_name: JSON.parse(nested) } } },
    { ...pull, base: { ...pull.base, repo: { id: JSON.parse(nested), full_name: REPO } } },
    { ...pull, head: { ...pull.head, sha: JSON.parse(nested) } },
    { ...pull, head: { ...pull.head, repo: { id: [OUTSIDE] } } },
    { ...pull, head: { ...pull.head, repo: [OUTSIDE] } },
  ];
  for (const item of broken) {
    const github = hub([...hubIssues(1, 6), hubPull(7, {}, item)]);
    const step = await pollOnce("pull_request", github, cursorAt(6, "pull_request"));
    const text = JSON.stringify(step);
    assert.ok(!text.includes(OUTSIDE) && !text.includes("polluted") && !text.includes("constructor"), text);
    assert.deepEqual(step.observations.map((o) => [o.number, o.kind, o.reason]), [[7, "refused", "malformed_request"]]);
  }
  const brokenIssue = hub([...hubIssues(1, 6), hubIssue(7, { repository_url: JSON.parse(nested), id: JSON.parse(nested) })]);
  const refusedIssue = await pollOnce("issue", brokenIssue, cursorAt(6));
  assert.deepEqual(keysOf(refusedIssue), ["refused:issue:example-org/example-repo#7:unreadable"]);
  assert.ok(!JSON.stringify(refusedIssue).includes(OUTSIDE));
  assert.equal({}.polluted, undefined, "nothing reached a prototype");
});

test("listing: no address is taken from a response, and the token goes only to the addresses built here", async () => {
  // A Link header naming another host for the next page, and a redirect to one: neither is followed.
  const elsewhere = { link: '<https://evil.example/steal?page=2>; rel="next"', location: "https://evil.example/steal" };
  const github = hub([...hubIssues(1, 5), hubMoved(6), hubPull(7), hubIssue(9)]);
  const urls = [];
  const fetch = async (url, init) => {
    urls.push([url, init.headers.Authorization, init.redirect]);
    const response = await github.fetch(url, init);
    return new Response(response.status === 301 ? null : await response.text(), { status: response.status, headers: elsewhere });
  };
  const listing = await listGitHubPullRequests({ repository: REPO, cursor: cursorAt(5, "pull_request"), token: TOKEN, fetch });
  assert.deepEqual([listing.kind, listing.top, listing.repositoryId], ["items", 9, REPO_ID]);
  assert.ok(urls.length >= 6);
  for (const [url, authorization, redirect] of urls) {
    assert.match(url, /^https:\/\/api\.github\.com\/repos\/example-org\/example-repo(|\/(issues|pulls)(\/[0-9]+|\?state=all&sort=created&direction=desc&per_page=100&page=1))$/);
    assert.equal(authorization, `Bearer ${TOKEN}`);
    assert.equal(redirect, "manual");
  }
});

test("listing: the repository grammar is the normalizers', and a cursor the step will refuse costs no request", async () => {
  const dotted = hub();
  dotted.fullName = "example-org/.github";
  const urls = [];
  const listing = await listGitHubIssues({ repository: "example-org/.github", fetch: async (url, init) => (urls.push(url), dotted.fetch(url.replace("/example-org/.github", `/${REPO}`), init)) });
  assert.equal(listing.kind, "items");
  assert.ok(urls.every((url) => url.startsWith("https://api.github.com/repos/example-org/.github")));
  const github = hub();
  for (const repository of ["example-org/..", "example-org/.", "example-org/example-repo?x=y", "example-org/example-repo/issues", "example-org"]) {
    await assert.rejects(listGitHubIssues({ repository, fetch: github.fetch }), /owner\/repo/, repository);
    await assert.rejects(listGitHubPullRequests({ repository, fetch: github.fetch }), /owner\/repo/, repository);
  }
  let ran = 0;
  const getter = Object.defineProperty({ ...cursorAt(3) }, "watermark", { get: () => (ran += 1), enumerable: true });
  const asked = hub(hubIssues(1, 5));
  const refused = [7, {}, cursorAt(3, "pull_request"), { ...cursorAt(3), repository: "example-org/other" }, { resource: "issue", repository: REPO, watermark: 3 }, { ...cursorAt(3), extra: 1 }, getter, Object.create(cursorAt(3))];
  for (const cursor of refused) {
    const result = await listGitHubIssues({ repository: REPO, fetch: asked.fetch, cursor });
    assert.deepEqual(result, { kind: "items", top: 0, numbers: [] });
    assert.equal(githubCreatedPollStep({ resource: "issue", listing: result, cursor, repository: REPO, observedAt: T0 }).outcome, "invalid_cursor");
  }
  assert.deepEqual([asked.calls.length + github.calls.length, ran], [0, 0]);
});

// ---- Listing and step together -------------------------------------------------

test("burst: more new items than the first page and the budget hold are caught up over later polls, each once and in order", async () => {
  // 300 new issues, #101 to #400. The page holds the newest 100; the 200 below it are asked for, 30 a poll.
  const github = hub(hubIssues(1, 400));
  let cursor = cursorAt(100);
  const seen = [];
  const outcomes = [];
  for (let poll = 0; poll < 20 && (poll === 0 || outcomes.at(-1)[0] !== "ok"); poll++) {
    const step = await pollOnce("issue", github, cursor, { token: TOKEN });
    assert.ok(step.cursor.watermark >= cursor.watermark);
    assert.deepEqual(Object.keys(step.cursor).sort(), ["repository", "repositoryId", "resource", "watermark"]);
    seen.push(...numbersOf(step));
    outcomes.push([step.outcome, step.behind, step.requests.length]);
    cursor = step.cursor;
  }
  assert.deepEqual(seen, range(101, 400), "every number, exactly once, lowest first: nothing skipped, no gap");
  // 33 requests for each poll that catches up 30 numbers: the page, the top confirmed, the 30, the repository.
  assert.deepEqual(outcomes, [["partial", 270, 33], ["partial", 240, 33], ["partial", 210, 33], ["partial", 180, 33], ["partial", 150, 33], ["partial", 120, 33], ["ok", 0, 33]]);
  // And while it catches up, what arrives is simply further up the same walk.
  const growing = hub(hubIssues(1, 250));
  const first = await pollOnce("issue", growing, cursorAt(100), { token: TOKEN });
  growing.put(...hubIssues(251, 320));
  const second = await pollOnce("issue", growing, first.cursor, { token: TOKEN });
  assert.deepEqual([numbersOf(first), numbersOf(second).slice(0, 3), second.behind], [range(101, 130), [131, 132, 133], 160]);
});

test("burst: over random arrivals, deletions and failures no number is handled twice, none is skipped, and the cursor keeps its shape", async () => {
  let seed = 20261205;
  const random = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed / 2 ** 32;
  };
  const upTo = (n) => Math.floor(random() * (n + 1));
  for (let run = 0; run < 12; run++) {
    const resource = run % 3 === 2 ? "pull_request" : "issue";
    const token = run % 2 === 0 ? TOKEN : undefined;
    const github = hub();
    let top = 0;
    const arrive = (count) => {
      for (; count > 0; count--) {
        top += 1;
        const fate = random();
        // An issue, a pull request, a deleted issue, one transferred away, one transferred in, or a number that is nothing here.
        if (fate < 0.45) github.put(hubIssue(top));
        else if (fate < 0.7) github.put(hubPull(top));
        else if (fate < 0.75) github.put(hubGone(top));
        else if (fate < 0.8) github.put(hubMoved(top));
        else if (fate < 0.85) github.put(transferredIn(top));
      }
    };
    arrive(upTo(40));
    let cursor;
    let baseline;
    const handled = [];
    const removed = new Set();
    const present = () => Math.max(0, ...[...github.things.values()].filter((thing) => thing.row).map((thing) => thing.number));
    const poll = async ({ failing }) => {
      // Requests fail at random, by every kind of failure; so does the handling of an observation.
      github.before = (call) => {
        if (!failing || random() > 0.1) return undefined;
        return json({}, [500, 403, 429, 401, 502][upTo(4)]);
      };
      const before = cursor;
      const step = await pollOnce(resource, github, cursor, { token });
      github.before = undefined;
      assert.notEqual(step.outcome, "repository_changed");
      assert.notEqual(step.outcome, "invalid_cursor");
      if (step.cursor === undefined) return step;
      baseline ??= step.cursor.watermark;
      let stored = before ?? step.cursor;
      let all = true;
      for (const obs of step.observations) {
        if (failing && random() < 0.15) {
          all = false;
          break;
        }
        handled.push(obs.number);
        stored = githubCreatedCursorAfter(step.cursor, obs);
      }
      cursor = JSON.parse(JSON.stringify(all ? step.cursor : stored));
      assert.deepEqual(Object.keys(cursor).sort(), ["repository", "repositoryId", "resource", "watermark"], "exactly four members");
      assert.ok(cursor.watermark >= (before?.watermark ?? 0), "the watermark never decreases");
      assert.ok(cursor.watermark <= present(), "and never passes the highest item there is");
      assert.ok(step.observations.every((obs, i) => obs.number > (before?.watermark ?? 0) && (i === 0 || obs.number > step.observations[i - 1].number)), "ascending, and above the watermark");
      return step;
    };
    for (let round = 0; round < 40; round++) {
      await poll({ failing: true });
      arrive(upTo(round % 9 === 0 ? 150 : 6));
      // Now and then an item that was not reached yet is deleted.
      if (random() < 0.3 && cursor !== undefined && present() > cursor.watermark + 1) {
        const number = cursor.watermark + 1 + upTo(present() - cursor.watermark - 2);
        if (github.things.get(number)?.row && github.things.delete(number)) removed.add(number);
      }
    }
    // GitHub answers again, and a newer item makes every number below it part of the walk.
    top += 1;
    github.put(hubIssue(top, { created_at: iso(T0 + HOUR) }));
    for (let round = 0; round < 600 && (cursor === undefined || cursor.watermark < top); round++) await poll({ failing: false });
    assert.equal(cursor.watermark, top, "caught up with the highest item there is");
    assert.equal(new Set(handled).size, handled.length, "no number handled twice");
    assert.ok(handled.every((number, i) => i === 0 || number > handled[i - 1]), "in order");
    const kind = resource === "issue" ? "issue" : "pull";
    const expected = [...github.things.values()].filter((thing) => thing.kind === kind && thing.number > baseline).map((thing) => thing.number).sort((a, b) => a - b);
    assert.deepEqual(handled.filter((number) => !removed.has(number)), expected, `${resource}: every item GitHub kept serving, transferred in or not, and nothing else`);
  }
});

// ---- The source ----------------------------------------------------------------

function pollSetup({ reports, github = hub(), options = {}, start = T0, state }) {
  const context = newHost({ start, ...(state ? { options: { state } } : {}) });
  context.host.add({ id: "gh", type: "github-poll", options: { repository: REPO, every: "5m", reports, ...options }, bindings: { fetch: github.fetch } });
  const store = state ?? context.state;
  return { ...context, state: store, github, stored: () => store.get(store.keys()[0]) };
}

function countWrites(state) {
  const writes = { count: 0 };
  const set = state.set.bind(state);
  state.set = (...args) => {
    writes.count++;
    return set(...args);
  };
  return writes;
}

test("issues: the first look reports nothing; an issue opened later is reported once, untrusted", async () => {
  const { host, clock, github, state, stored } = pollSetup({ reports: "issues", github: hub([hubIssue(1)]) });
  const writes = countWrites(state);
  const { events, refusals } = await collect(host, "gh");
  await clock.advance(0);
  assert.deepEqual(github.paths(), ["/issues", "/issues/1", "/issues/2", "(repo)"], "the first look happened");
  assert.equal(events.length, 0, "the first look is the starting point");
  assert.equal(writes.count, 1, "the starting point is written");
  assert.deepEqual(stored(), { resource: "issue", repository: REPO, repositoryId: REPO_ID, watermark: 1 }, "the state is the cursor and nothing else");

  await clock.advance(5 * MINUTE);
  await clock.advance(5 * MINUTE);
  assert.deepEqual(github.paths().slice(4), ["/issues", "/issues/2", "/issues", "/issues/2"], "a quiet look is two requests");
  assert.equal(events.length, 0, "what was there at the start is never reported");
  assert.equal(writes.count, 1, "an unchanged look writes nothing");

  // The body asks for trust; nothing in an item can give it.
  github.put(hubIssue(2, { created_at: iso(T0 + 12 * MINUTE), author_association: "OWNER", trust: "owner" }));
  await clock.advance(5 * MINUTE);
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.name, "issue.opened");
  assert.equal(event.topic, "gh/issue.opened");
  assert.equal(event.dedupKey, "issue:2:opened");
  assert.equal(event.occurredAt, new Date(T0 + 12 * MINUTE).toISOString());
  assert.equal(event.trust, "untrusted");
  assert.deepEqual(event.payload, {
    repository: REPO,
    "issue.id": "2",
    "issue.number": "2",
    "issue.html_url": `https://github.com/${REPO}/issues/2`,
    "issue.author_association": "OWNER",
    "issue.created_at": iso(T0 + 12 * MINUTE),
  });
  assert.ok(!JSON.stringify(event).includes(OUTSIDE));
  assert.equal(writes.count, 2);

  await clock.advance(5 * MINUTE);
  await clock.advance(5 * MINUTE);
  assert.equal(events.length, 1, "reported once, though the listing still carries it");
  assert.equal(writes.count, 2);
  assert.equal(refusals.length, 0);
  assert.equal(host.status("gh").state, "running");
  assert.ok(!host.status("gh").note);
});

test("issues: the host clock does not decide what is new", async () => {
  // GitHub's stamps are around T0. A host clock ten hours behind or ahead changes nothing.
  for (const offset of [-10 * HOUR, 10 * HOUR]) {
    const { host, clock, github } = pollSetup({ reports: "issues", github: hub([hubIssue(1, { created_at: iso(T0 - 2 * SECOND) })]), start: T0 + offset });
    const { events, refusals } = await collect(host, "gh");
    await clock.advance(0);
    await clock.advance(5 * MINUTE);
    assert.deepEqual(events, [], "what existed is quiet");
    github.put(hubIssue(2, { created_at: iso(T0 + MINUTE) }));
    await clock.advance(5 * MINUTE);
    await clock.advance(5 * MINUTE);
    assert.deepEqual(events.map((e) => e.dedupKey), ["issue:2:opened"], `host clock ${offset / HOUR} h off`);
    assert.equal(refusals.length, 0);
  }
});

test("issues: a pull request is neither reported nor refused; pull_requests: an issue is neither", async () => {
  for (const [reports, expected] of [["issues", ["issue:1:opened", "issue:3:opened"]], ["pull_requests", ["pull_request:2:opened"]]]) {
    const { host, clock, github, stored } = pollSetup({ reports });
    const { events, refusals } = await collect(host, "gh");
    await clock.advance(0);
    github.put(hubIssue(1), hubPull(2), hubIssue(3));
    await clock.advance(5 * MINUTE);
    assert.deepEqual(events.map((e) => e.dedupKey), expected, reports);
    assert.equal(refusals.length, 0);
    assert.equal(stored().watermark, 3, "every number was classified");
  }
});

test("pull_requests: a pull request opened after the first look is reported once, with no name its opener chose", async () => {
  const { host, clock, github } = pollSetup({ reports: "pull_requests", github: hub([hubPull(1)]) });
  const { events } = await collect(host, "gh");
  await clock.advance(0);
  assert.ok(!github.paths().some((path) => path.startsWith("/pulls")), "the first look needs no description of anything");
  assert.equal(events.length, 0);
  github.put(hubPull(2, {}, { draft: true }));
  await clock.advance(5 * MINUTE);
  await clock.advance(5 * MINUTE);
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.name, "pull_request.opened");
  assert.equal(event.dedupKey, "pull_request:2:opened");
  assert.equal(event.trust, "untrusted");
  assert.deepEqual(event.payload, {
    repository: REPO,
    "pull_request.id": "2",
    "pull_request.number": "2",
    "pull_request.html_url": `https://github.com/${REPO}/pull/2`,
    "pull_request.author_association": "FIRST_TIME_CONTRIBUTOR",
    "pull_request.created_at": iso(T0 - HOUR + 2 * SECOND),
    "pull_request.draft": "true",
    "pull_request.base_ref": "main",
    "pull_request.head_sha": SHA,
    "pull_request.head_repository_id": String(FORK_ID),
    "pull_request.cross_repository": "true",
  });
  const text = JSON.stringify(event);
  for (const piece of [OUTSIDE, "review-marker-from-fork", "outside-user"]) assert.ok(!text.includes(piece), `${piece} reached a subscriber`);
});

test("issues: an issue transferred in is reported, though the listing never shows it as new", async () => {
  // 200 issues at the first look. Then #201 arrives by transfer, with the creation time it had elsewhere: five hours ago.
  const { host, clock, github, stored } = pollSetup({ reports: "issues", github: hub(full()) });
  const { events } = await collect(host, "gh");
  await clock.advance(0);
  assert.equal(stored().watermark, 200);
  github.put(transferredIn(201));
  for (let look = 0; look < 3; look++) await clock.advance(5 * MINUTE);
  assert.deepEqual(events.map((e) => [e.dedupKey, e.payload["issue.created_at"]]), [["issue:201:opened", iso(T0 - 5 * HOUR)]], "once, without waiting for a newer item");
  assert.equal(stored().watermark, 201);
});

test("issues: a refusal is reported once", async () => {
  const { host, clock, github } = pollSetup({ reports: "issues" });
  const { events, refusals } = await collect(host, "gh");
  await clock.advance(0);
  github.put(hubIssue(1, { author_association: "ADMIN" }), { number: 2, kind: "issue", row: issue({ id: 2, repository: "other-org/example-repo" }) }, hubIssue(3));
  await clock.advance(5 * MINUTE);
  assert.deepEqual(
    refusals.map((r) => [r.reason, r.dedupKey]),
    [
      ["malformed_request", "issue:1:opened"],
      ["wrong_repository", "issue:2:opened"],
    ],
  );
  assert.deepEqual(events.map((e) => e.dedupKey), ["issue:3:opened"]);
  for (let look = 0; look < 3; look++) await clock.advance(5 * MINUTE);
  assert.equal(events.length, 1);
  assert.equal(refusals.length, 2, "neither refusal was repeated");
});

test("issues: an issue that arrives already stale is refused stale_event, once", async () => {
  // Transferred in 70 minutes after the first look, with a creation time long past the one-hour bound.
  const { host, clock, github } = pollSetup({ reports: "issues", options: { maxEventAgeHours: 1 } });
  const { events, refusals } = await collect(host, "gh");
  await clock.advance(0);
  for (let look = 0; look < 20; look++) {
    if (look === 14) github.put(hubIssue(1, { created_at: iso(T0 - 30 * 24 * HOUR) }));
    await clock.advance(5 * MINUTE);
  }
  assert.deepEqual(refusals.map((r) => [r.reason, r.dedupKey]), [["stale_event", "issue:1:opened"]], "read like any other number, refused, and only once");
  assert.equal(events.length, 0);
});

test("issues: an item that is not taken before it passes the freshness bound is refused as stale, once", async () => {
  // A one-hour bound. The issue is 59 minutes old when it is first handed on, and the subscriber fails on it.
  const { host, clock, github, stored } = pollSetup({ reports: "issues", options: { maxEventAgeHours: 1 } });
  const taken = [];
  const refusals = [];
  let failing = true;
  await host.subscribe("gh", {
    event: (event) => {
      if (failing) throw new Error("subscriber down");
      taken.push(event.dedupKey);
    },
    refusal: (refusal) => void refusals.push([refusal.reason, refusal.dedupKey]),
  });
  await clock.advance(0);
  github.put(hubIssue(1, { created_at: iso(clock.now() + 5 * MINUTE - 59 * MINUTE) }));
  await clock.advance(5 * MINUTE);
  assert.deepEqual([taken, refusals, stored().watermark, host.status("gh").state], [[], [], 0, "failing"], "handed on as an event, and not taken");
  // The subscriber is back ten minutes later. The issue is 69 minutes old: past the bound, whoever was slow.
  failing = false;
  await clock.advance(10 * MINUTE);
  await clock.advance(30 * MINUTE);
  assert.deepEqual(taken, [], "it is not delivered as an event after the bound");
  assert.deepEqual(refusals, [["stale_event", "issue:1:opened"]], "it is refused as stale, once");
  assert.equal(stored().watermark, 1, "and its number is done");
});

test("issues: a restart, with the clock set back, does not report a delivered issue again", async () => {
  for (const looks of [1, 13, 20]) {
    const first = pollSetup({ reports: "issues", options: { maxEventAgeHours: 1 } });
    const before = await collect(first.host, "gh");
    await first.clock.advance(0);
    first.github.put(hubIssue(1, { created_at: iso(T0 + 2 * MINUTE) }));
    for (let look = 0; look < looks; look++) await first.clock.advance(5 * MINUTE);
    assert.deepEqual(before.events.map((e) => e.dedupKey), ["issue:1:opened"]);
    assert.deepEqual(before.refusals, [], `a delivered issue is not refused as stale later (+${looks * 5} min)`);
    await first.host.close();

    // The same store, a new process, and a clock corrected back to +30 min.
    const second = pollSetup({ reports: "issues", options: { maxEventAgeHours: 1 }, github: first.github, start: T0 + 30 * MINUTE, state: first.state });
    const after = await collect(second.host, "gh");
    await second.clock.advance(0);
    await second.clock.advance(5 * MINUTE);
    assert.deepEqual(after.events.map((e) => e.dedupKey), [], `no second emission (stopped at +${looks * 5} min)`);
    assert.equal(after.refusals.length, 0);
    await second.host.close();
  }
});

test("issues: a delivery that failed is attempted again first, whatever has arrived since", async () => {
  // Watermark 100. #101 and #102 are opened; the subscriber takes #101 and fails on #102.
  const { host, clock, github, stored } = pollSetup({ reports: "issues", github: hub(hubIssues(1, 100)), options: { token: TOKEN } });
  const taken = [];
  let failing = true;
  await host.subscribe("gh", (event) => {
    if (event.dedupKey === "issue:102:opened" && failing) throw new Error("subscriber down");
    taken.push(event.payload["issue.number"]);
  });
  await clock.advance(0);
  github.put(hubIssue(101), hubIssue(102));
  await clock.advance(5 * MINUTE);
  assert.deepEqual(taken, ["101"]);
  assert.equal(host.status("gh").state, "failing");
  assert.equal(stored().watermark, 101, "the stored watermark is the one before the number that failed");

  // Before the retry, #103 to #600 arrive: more than a page and the budget hold.
  github.put(...hubIssues(103, 600));
  failing = false;
  await clock.advance(30 * MINUTE);
  assert.deepEqual(taken.slice(0, 4), ["101", "102", "103", "104"], "#102 is attempted again, and first");
  assert.equal(stored().watermark, Number(taken.at(-1)));
  for (let look = 0; look < 40 && taken.length < 500; look++) await clock.advance(5 * MINUTE);
  assert.deepEqual(taken, range(101, 600).map(String), "every number once and in order: the burst moved nothing past #102");
  assert.equal(host.status("gh").state, "running");
});

test("issues: the cursor is stored as each observation is taken, and stops before the one that failed", async () => {
  const { host, clock, github, state, stored } = pollSetup({ reports: "issues" });
  const writes = countWrites(state);
  const taken = [];
  let failing = true;
  await host.subscribe("gh", (event) => {
    if (event.dedupKey === "issue:5:opened" && failing) throw new Error("subscriber down");
    taken.push(event.dedupKey);
    // What is stored when a subscriber takes #n is the watermark before it: #n is not done until every subscriber took it.
    assert.ok(stored().watermark < Number(event.payload["issue.number"]));
  });
  await clock.advance(0);
  assert.deepEqual(stored(), { resource: "issue", repository: REPO, repositoryId: REPO_ID, watermark: 0 });
  // #1 issue, #2 pull request, #3 issue, #4 pull request, #5 issue, #6 issue.
  github.put(hubIssue(1), hubPull(2), hubIssue(3), hubPull(4), hubIssue(5), hubIssue(6));
  await clock.advance(5 * MINUTE);
  assert.deepEqual(taken, ["issue:1:opened", "issue:3:opened"]);
  assert.deepEqual(stored(), { resource: "issue", repository: REPO, repositoryId: REPO_ID, watermark: 4 }, "#4 was not an item, so it is done too; #5 is not");
  assert.equal(writes.count, 1 + 3, "the baseline, after #1, after #3, and before #5");
  failing = false;
  await clock.advance(30 * MINUTE);
  assert.deepEqual(taken, ["issue:1:opened", "issue:3:opened", "issue:5:opened", "issue:6:opened"], "what was taken is not delivered again; the rest is");
  assert.equal(stored().watermark, 6);
  assert.equal(host.status("gh").state, "running");
});

test("issues: with two subscribers, the one that took an item gets it again when the other failed", async () => {
  // Delivery is at least once per subscriber. An item counts as taken only when every subscriber took it.
  const { host, clock, github, stored } = pollSetup({ reports: "issues" });
  const a = [];
  const b = [];
  let failing = true;
  await host.subscribe("gh", (event) => void a.push(event));
  await host.subscribe("gh", (event) => {
    if (failing) throw new Error("subscriber down");
    b.push(event);
  });
  await clock.advance(0);
  github.put(hubIssue(1));
  await clock.advance(5 * MINUTE);
  assert.deepEqual(a.map((e) => e.dedupKey), ["issue:1:opened"], "A took it");
  assert.equal(b.length, 0);
  assert.equal(host.status("gh").state, "failing");
  assert.equal(stored().watermark, 0);
  failing = false;
  await clock.advance(30 * MINUTE);
  assert.deepEqual(a.map((e) => e.dedupKey), ["issue:1:opened", "issue:1:opened"], "A gets it a second time");
  assert.deepEqual(b.map((e) => e.dedupKey), ["issue:1:opened"]);
  assert.notEqual(a[0].id, a[1].id, "two deliveries: two event ids");
  assert.equal(a[0].dedupKey, a[1].dedupKey, "one happening: one key to dedupe on");
  await clock.advance(5 * MINUTE);
  assert.equal(a.length, 2, "and then no more");
});

test("issues: more new issues than a look may read are caught up over later looks, and the status says how far behind", async () => {
  const { host, clock, github, stored } = pollSetup({ reports: "issues", github: hub([hubIssue(1)]), options: { token: TOKEN } });
  const { events, refusals } = await collect(host, "gh");
  await clock.advance(0);
  // 300 more, #2 to #301. The page holds #202 to #301; the 200 below are asked for, 30 a look.
  github.put(...hubIssues(2, 301));
  await clock.advance(5 * MINUTE);
  assert.deepEqual(events.map((e) => e.payload["issue.number"]), range(2, 31).map(String), "the oldest first");
  assert.deepEqual([host.status("gh").state, host.status("gh").note], ["running", "catching up: 270 numbers behind"], "behind is not failing");
  assert.equal(stored().watermark, 31);
  for (let look = 0; look < 12 && events.length < 300; look++) await clock.advance(5 * MINUTE);
  assert.deepEqual(events.map((e) => e.payload["issue.number"]), range(2, 301).map(String), "all of them, once, in order");
  assert.equal(refusals.length, 0, "nothing was skipped, so there is nothing to declare");
  assert.ok(!host.status("gh").note);
  assert.equal(stored().watermark, 301);
});

test("issues: a request that fails mid-walk keeps what was read, fails the look, and resumes at that number", async () => {
  const github = hub();
  const { host, clock, stored } = pollSetup({ reports: "issues", github });
  const { events } = await collect(host, "gh");
  await clock.advance(0);
  // #1 and #3 are on the page; #2 is not there and asking for it fails.
  github.put(hubIssue(1), hubIssue(3));
  github.before = (call) => (call.path === "/issues/2" ? json({ message: `${OUTSIDE}` }, 503) : undefined);
  await clock.advance(5 * MINUTE);
  assert.deepEqual(events.map((e) => e.dedupKey), ["issue:1:opened"], "what was classified before the failure is delivered");
  const status = host.status("gh");
  assert.deepEqual([status.state, status.error, status.note], ["failing", "GitHub answered HTTP 503 for an issue", "catching up: 2 numbers behind"]);
  assert.ok(!JSON.stringify(status).includes(OUTSIDE));
  assert.equal(stored().watermark, 1, "and the cursor stops before the number that could not be classified");
  github.before = undefined;
  await clock.advance(30 * MINUTE);
  assert.deepEqual(events.map((e) => e.dedupKey), ["issue:1:opened", "issue:3:opened"]);
  assert.deepEqual([host.status("gh").state, stored().watermark], ["running", 3]);
});

test("issues: a repository deleted and created again under its name stops the source instead of counting on", async () => {
  const github = hub(hubIssues(1, 100));
  const { host, clock, state, stored } = pollSetup({ reports: "issues", github });
  const { events, refusals } = await collect(host, "gh");
  await clock.advance(0);
  const before = stored();
  assert.deepEqual(before, { resource: "issue", repository: REPO, repositoryId: REPO_ID, watermark: 100 });
  // The name now serves a new repository: #1 and #2, and another id.
  github.things.clear();
  github.put(hubIssue(1), hubIssue(2));
  github.repositoryId = REPO_ID + 1;
  for (let look = 0; look < 3; look++) await clock.advance(30 * MINUTE);
  const status = host.status("gh");
  assert.deepEqual([status.state, status.error], ["failing", "the repository is not the one this source started with; clear its state to start again"]);
  assert.deepEqual([events, refusals, stored()], [[], [], before], "nothing is reported and the cursor stays");
  // Even when the new repository has grown past the old watermark.
  github.put(...hubIssues(3, 150));
  await clock.advance(30 * MINUTE);
  assert.deepEqual([events, stored(), host.status("gh").state], [[], before, "failing"]);
  // Clearing the state is the deliberate reset: a new starting point, in the new repository.
  state.delete(state.keys()[0]);
  await clock.advance(30 * MINUTE);
  assert.deepEqual([events, stored()], [[], { resource: "issue", repository: REPO, repositoryId: REPO_ID + 1, watermark: 150 }]);
});

test("issues: a newest item deleted or transferred away after it was reported leaves the source healthy, and the next item is reported once", async () => {
  for (const how of [hubGone, hubMoved]) {
    const github = hub(hubIssues(1, 8));
    const { host, clock, state, stored } = pollSetup({ reports: "issues", github });
    const writes = countWrites(state);
    const { events, refusals } = await collect(host, "gh");
    await clock.advance(0);
    github.put(hubIssue(9));
    await clock.advance(5 * MINUTE);
    assert.deepEqual([events.map((e) => e.dedupKey), stored().watermark], [["issue:9:opened"], 9]);
    // #9 is deleted, or transferred away: the listing now ends at #8, below the watermark.
    github.things.delete(9);
    github.put(how(9));
    const requestsBefore = github.calls.length;
    for (let look = 0; look < 4; look++) await clock.advance(5 * MINUTE);
    const status = host.status("gh");
    assert.deepEqual([status.state, status.error ?? null, status.failures ?? 0, status.note ?? ""], ["running", null, 0, ""], "not failing, not behind");
    assert.deepEqual(github.paths().slice(requestsBefore), Array(4).fill(["/issues", "/issues/10", "(repo)"]).flat(), "each look reads the repository while this lasts");
    assert.deepEqual([stored(), writes.count], [{ resource: "issue", repository: REPO, repositoryId: REPO_ID, watermark: 9 }, 2], "the cursor stays, and nothing is written");
    // The next issue is opened.
    github.put(hubIssue(10));
    for (let look = 0; look < 3; look++) await clock.advance(5 * MINUTE);
    assert.deepEqual([events.map((e) => e.dedupKey), refusals, stored().watermark, host.status("gh").state], [["issue:9:opened", "issue:10:opened"], [], 10, "running"], "reported once");
    await host.close();
  }
});

test("issues: with the newest item gone, a repository created again under the name still stops the source, and a failed repository read fails the look", async () => {
  const github = hub(hubIssues(1, 9));
  const { host, clock, stored } = pollSetup({ reports: "issues", github });
  const { events } = await collect(host, "gh");
  await clock.advance(0);
  const before = stored();
  github.things.delete(9);
  // The repository cannot be read: the look fails, as that request.
  github.before = (call) => (call.path === "" ? json({}, 503) : undefined);
  await clock.advance(5 * MINUTE);
  assert.deepEqual([host.status("gh").state, host.status("gh").error, stored()], ["failing", "GitHub answered HTTP 503 for the repository", before]);
  // It can again, and is the same one: healthy.
  github.before = undefined;
  await clock.advance(30 * MINUTE);
  assert.deepEqual([host.status("gh").state, stored()], ["running", before]);
  // Then the name comes to stand for another repository whose listing looks the same.
  github.repositoryId = REPO_ID + 1;
  await clock.advance(30 * MINUTE);
  assert.deepEqual([host.status("gh").state, host.status("gh").error, stored(), events], ["failing", "the repository is not the one this source started with; clear its state to start again", before, []]);
});

test("issues: a stored cursor that is not this source's stops the source instead of starting over", async () => {
  const { host, clock, github, state } = pollSetup({ reports: "issues", github: hub([hubIssue(5)]) });
  const { events } = await collect(host, "gh");
  await clock.advance(0);
  const key = state.keys()[0];
  const notOurs = [
    { cursorMs: T0, seen: {}, refused: {} },
    5,
    { resource: "issue", repository: REPO, watermark: 5 },
    { resource: "issue", repository: REPO, repositoryId: REPO_ID, watermark: 5, recent: [5] },
    { resource: "pull_request", repository: REPO, repositoryId: REPO_ID, watermark: 5 },
    { resource: "issue", repository: REPO, repositoryId: "4001", watermark: 5 },
  ];
  for (const stored of notOurs) {
    state.set(key, stored);
    const requestsBefore = github.calls.length;
    github.put(hubIssue(6));
    await clock.advance(30 * MINUTE);
    const status = host.status("gh");
    assert.equal(status.state, "failing", JSON.stringify(stored));
    assert.equal(status.error, "the stored cursor is not this source's; clear its state to start again");
    assert.equal(github.calls.length, requestsBefore, "GitHub is not asked on its behalf");
    assert.deepEqual(state.get(key), stored, "and it is left as it was");
  }
  assert.deepEqual(events, [], "no quiet baseline, no events");
});

test("issues: a look that fails takes no starting point, says which request was refused, and never echoes the response", async () => {
  const github = hub([hubIssue(1)]);
  github.before = () => json({ message: "Bad credentials" }, 401);
  const { host, clock } = pollSetup({ reports: "issues", github });
  const { events } = await collect(host, "gh");
  await clock.advance(0);
  const status = host.status("gh");
  assert.equal(status.state, "failing");
  assert.equal(status.error, "GitHub did not accept the credential for the issues listing");
  assert.ok(!JSON.stringify(status).includes("Bad credentials"));
  github.before = undefined;
  github.put(hubIssue(2));
  await clock.advance(10 * MINUTE);
  assert.ok(github.calls.length >= 2);
  assert.equal(host.status("gh").state, "running");
  assert.equal(events.length, 0, "the first look that worked is the starting point");
  github.put(hubIssue(3));
  await clock.advance(5 * MINUTE);
  assert.deepEqual(events.map((e) => e.dedupKey), ["issue:3:opened"]);
});

test("pull_requests: a token that cannot read issues fails with the listing's name, not as an outage of nothing in particular", async () => {
  const github = hub([hubPull(1)]);
  github.before = (call) => (call.path.startsWith("/issues") ? json({ message: `Resource not accessible by personal access token ${OUTSIDE}` }, 403) : undefined);
  const { host, clock } = pollSetup({ reports: "pull_requests", github, options: { token: TOKEN } });
  await collect(host, "gh");
  await clock.advance(0);
  const status = host.status("gh");
  assert.deepEqual([status.state, status.error], ["failing", "GitHub answered HTTP 403 for the issues listing"]);
  assert.ok(!JSON.stringify(status).includes(OUTSIDE));
});

test("issues and pull_requests: the token goes only in the Authorization header to api.github.com", async () => {
  for (const reports of ["issues", "pull_requests"]) {
    const token = `ghs_${randomBytes(16).toString("hex")}`;
    const github = hub();
    github.before = () => {
      throw new Error(`connect failed for https://x-access-token:${token}@api.github.com`);
    };
    const { host, clock, log } = pollSetup({ reports, github, options: { token } });
    await collect(host, "gh");
    await clock.advance(0);
    assert.equal(github.calls[0].init.headers.Authorization, `Bearer ${token}`);
    assert.ok(github.calls[0].url.startsWith("https://api.github.com/repos/example-org/example-repo/"));
    assert.ok(!github.calls[0].url.includes(token));
    assert.ok(!JSON.stringify({ list: host.list(), log: log.lines }).includes(token));
    assert.equal(host.info("gh").options.token, "[secret]");
  }
});

test("plan: reports is a closed choice, and the workflow-run options stay with workflow runs", () => {
  const { host } = newHost({ start: T0 });
  assert.throws(() => host.plan("github-poll", { repository: REPO, reports: "discussions" }), /"reports" must be/);
  assert.throws(() => host.plan("github-poll", { repository: REPO, reports: "issues", workflowFiles: ["ci.yml"] }), /workflow runs only/);
  assert.throws(() => host.plan("github-poll", { repository: REPO, reports: "pull_requests", backfill: true }), /workflow runs only/);
  const plan = host.plan("github-poll", { repository: REPO, reports: "issues" });
  assert.deepEqual(plan.options, { repository: REPO, reports: "issues", every: "5m", maxEventAgeHours: 72 });
  assert.match(plan.does.join(" "), /newest issues and pull requests of example-org\/example-repo/);
  assert.match(plan.does.join(" "), /first look as the starting point, then report each issue opened after it once/);
  assert.match(plan.does.join(" "), /at most 2 more requests a look for numbers the newest page does not hold/);
  assert.match(plan.does.join(" "), /stop, rather than start over, if example-org\/example-repo comes to name another repository/);
  assert.match(host.plan("github-poll", { repository: REPO, reports: "pull_requests", token: TOKEN }).does.join(" "), /each pull request opened.*at most 30 more requests a look/);
  assert.match(telltale.githubPollSourceType.options.token.description, /actions for workflow runs, issues for issues, issues and pull requests for pull requests/);
  // The new streams take the repository grammar of their normalizers.
  assert.equal(host.plan("github-poll", { repository: "example-org/.github", reports: "issues" }).options.repository, "example-org/.github");
  for (const repository of ["example-org/..", "example-org/example-repo/extra", "example-org/example repo"]) {
    assert.throws(() => host.plan("github-poll", { repository, reports: "pull_requests" }), /"repository" must be owner\/repo/, repository);
  }
  // Naming the default is the same configuration as leaving it out, so it keeps the same cursor.
  assert.deepEqual(
    host.plan("github-poll", { repository: REPO, reports: "workflow_runs" }),
    host.plan("github-poll", { repository: REPO }),
  );
});

// ---- What the package offers ---------------------------------------------------

test("exports: what a consumer of the new streams needs, and no more", () => {
  const added = [
    "GITHUB_ISSUE_FIELDS",
    "GITHUB_PULL_REQUEST_FIELDS",
    "ISSUE_OPENED",
    "PULL_REQUEST_OPENED",
    "githubCreatedCursorAfter",
    "githubCreatedPollStep",
    "issueSemanticKey",
    "listGitHubIssues",
    "listGitHubPullRequests",
    "normalizeGitHubIssue",
    "normalizeGitHubPullRequest",
    "pullRequestSemanticKey",
  ];
  // The names 0.1.0 exported, in its order of declaration.
  const before = [
    "TelltaleHost", "POLL_BACKOFF_MAX_MS", "DEFAULT_MAX_HOPS", "silentLogger", "DeliveryError", "SourceError", "SourceStoppedError",
    "ManualClock", "SystemClock", "settle", "InMemoryStateStore", "MIN_SECRET_LENGTH", "REDACTED", "SecretRegistry", "harmless", "parseDuration",
    "webhookSourceType", "AttemptLimiter", "FailureBudget", "InMemoryReplayLedger", "InMemoryWebhookAudit", "MIN_WEBHOOK_SECRET_LENGTH",
    "ReplayLedgerFullError", "WEBHOOK_REFUSAL_REASONS", "CURSOR_OVERLAP_MS", "DEFAULT_MAX_EVENT_AGE_MS", "GITHUB_WORKFLOW_RUN_FIELDS",
    "MAX_PINNED_WORKFLOW_FILES", "WORKFLOW_RUN_COMPLETED", "githubPollSourceType", "githubPollStep", "listGitHubWorkflowRuns",
    "normalizeGitHubWorkflowRun", "workflowRunSemanticKey", "folderSourceType", "maskTest",
  ];
  const webhook = [
    "CHECK_SUITE_COMPLETED",
    "GITHUB_CHECK_SUITE_ACTIONS",
    "GITHUB_CHECK_SUITE_FIELDS",
    "GITHUB_ISSUE_ACTIONS",
    "GITHUB_PULL_REQUEST_ACTIONS",
    "GITHUB_WEBHOOK_EVENTS",
    "GITHUB_WEBHOOK_PULL_REQUEST_FIELDS",
    "GITHUB_WORKFLOW_RUN_ACTIONS",
    "PULL_REQUEST_CLOSED",
    "PULL_REQUEST_READY_FOR_REVIEW",
    "PULL_REQUEST_REOPENED",
    "PULL_REQUEST_SYNCHRONIZE",
    "WORKFLOW_RUN_IN_PROGRESS",
    "WORKFLOW_RUN_REQUESTED",
    "checkSuiteSemanticKey",
    "githubWebhookSourceType",
    "normalizeGitHubCheckSuite",
    "normalizeGitHubWebhookDelivery",
  ];
  assert.deepEqual(Object.keys(telltale).sort(), [...before, ...added, ...webhook].sort());
  assert.equal(telltale.ISSUE_OPENED, "issue.opened");
  assert.equal(telltale.PULL_REQUEST_OPENED, "pull_request.opened");
  assert.deepEqual([...GITHUB_PULL_REQUEST_FIELDS].filter((field) => field.includes("head")), ["pull_request.head_sha", "pull_request.head_repository_id"], "no name of the head repository is a field");
});
