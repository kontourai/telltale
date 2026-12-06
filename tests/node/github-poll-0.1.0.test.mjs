// What the workflow-run path accepted, refused and emitted in 0.1.0, for the
// repository names a later change is most likely to disturb. These answers
// were read off the 0.1.0 code by running this file against it; the path
// must keep giving them, except where a later release changed an answer on
// purpose. Those assertions say so: the repository name is compared without
// regard to ASCII case, and a head repository's name outside GitHub's grammar
// is left out of the event.
import { test } from "node:test";
import assert from "node:assert/strict";
import { githubPollStep, listGitHubWorkflowRuns, normalizeGitHubWorkflowRun } from "../../dist/index.js";
import { newHost } from "./helpers.mjs";

const T0 = Date.parse("2026-11-01T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A REST `workflow_run` whose repository, head repository and URL all use `payloadRepository`. */
function workflowRun(payloadRepository, { headRepository = payloadRepository } = {}) {
  return {
    id: 37423043587,
    run_attempt: 1,
    status: "completed",
    conclusion: "failure",
    event: "schedule",
    path: ".github/workflows/main-qualification.yml",
    head_branch: "main",
    head_sha: "0123456789abcdef0123456789abcdef01234567",
    head_repository: { full_name: headRepository },
    repository: { full_name: payloadRepository },
    html_url: `https://github.com/${payloadRepository}/actions/runs/37423043587`,
    updated_at: iso(T0 - 60_000),
  };
}

const normalize = (configured, payload, options) => normalizeGitHubWorkflowRun(workflowRun(payload, options), { repository: configured, receivedAt: T0 });
const emptyListing = async () => new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }));

test("0.1.0 run normalizer: the configured repository is matched by name (without regard to ASCII case after 0.1.1)", () => {
  // 0.1.0 refused this as wrong_repository. GitHub's spelling is the event's.
  const n = normalize("Example-Org/Example-Repo", "example-org/example-repo");
  assert.equal(n.kind, "event");
  assert.equal(n.fields.repository, "example-org/example-repo");
  assert.equal(normalize("Example-Org/Example-Repo", "example-org/other-repo").reason, "wrong_repository");
  const same = normalize("Example-Org/Example-Repo", "Example-Org/Example-Repo");
  assert.equal(same.kind, "event");
  assert.equal(same.fields.repository, "Example-Org/Example-Repo");
});

test("0.1.0 run normalizer: any bounded text GitHub and the caller agree on is a repository", () => {
  for (const repository of ["example-org/.github", "example-org/example-repo/extra", "example-org/example repo"]) {
    const n = normalize(repository, repository);
    assert.equal(n.kind, "event", repository);
    assert.equal(n.fields.repository, repository);
    assert.equal(n.fields["run.html_url"], `https://github.com/${repository}/actions/runs/37423043587`);
    // 0.1.0 carried the head repository's name whatever it was; after 0.1.1 only one that is an owner/repo.
    if (repository === "example-org/.github") assert.equal(n.fields["run.head_repository"], repository);
    else assert.ok(!("run.head_repository" in n.fields), repository);
  }
  assert.ok(!("run.head_repository" in normalize("example-org/example-repo", "example-org/example-repo", { headRepository: "some user/a fork" }).fields));
});

test("0.1.0 run step: it applies the normalizer's repository rule", () => {
  const step = (configured, payload) =>
    githubPollStep({ listings: [{ kind: "runs", runs: [workflowRun(payload)], partial: false }], cursor: undefined, repository: configured, observedAt: T0 });
  // 0.1.0: wrong_repository. After 0.1.1 the same repository in another case.
  assert.equal(step("Example-Org/Example-Repo", "example-org/example-repo").observations[0].kind, "event");
  assert.equal(step("Example-Org/Example-Repo", "example-org/other-repo").observations[0].reason, "wrong_repository");
  assert.equal(step("example-org/example-repo/extra", "example-org/example-repo/extra").observations[0].kind, "event");
  assert.equal(step("example-org/.github", "example-org/.github").observations[0].kind, "event");
});

test("0.1.0 run lister: a name must start and end with a letter or digit, in exactly two parts, in any casing", async () => {
  for (const repository of ["example-org/.github", "example-org/example-repo/extra", "example-org/repo-", "example-org"]) {
    let requested = 0;
    await assert.rejects(listGitHubWorkflowRuns({ repository, fetch: async () => (requested++, emptyListing()) }), /repository must be owner\/repo/, repository);
    assert.equal(requested, 0, repository);
  }
  const urls = [];
  const listing = await listGitHubWorkflowRuns({ repository: "Example-Org/Example-Repo", fetch: async (url) => (urls.push(url), emptyListing()) });
  assert.equal(listing.kind, "runs");
  assert.deepEqual(urls, ["https://api.github.com/repos/Example-Org/Example-Repo/actions/runs?status=completed&per_page=20"]);
});

test("0.1.0 run source: the plan refuses what the lister refuses, and keeps the configured casing", () => {
  const { host } = newHost({ start: T0 });
  for (const repository of ["example-org/.github", "example-org/example-repo/extra", "example-org/repo-"]) {
    assert.throws(() => host.plan("github-poll", { repository }), /"repository" must be owner\/repo/, repository);
  }
  assert.deepEqual(host.plan("github-poll", { repository: "Example-Org/Example-Repo" }).options, {
    repository: "Example-Org/Example-Repo",
    every: "5m",
    maxEventAgeHours: 72,
    backfill: false,
  });
});

test("0.1.0 run lister: a 403 is a limit only by its headers, whatever its body says, and an answer after an abort is taken", async () => {
  const secondary = JSON.stringify({ message: "You have exceeded a secondary rate limit.", documentation_url: "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api#about-secondary-rate-limits" });
  const of = (headers) => listGitHubWorkflowRuns({ repository: "example-org/example-repo", fetch: async () => new Response(secondary, { status: 403, headers }) });
  assert.deepEqual(await of({}), { kind: "failed", outcome: "unauthorized", detail: "GitHub did not accept the credential" });
  assert.deepEqual(await of({ "x-ratelimit-remaining": "0" }), { kind: "failed", outcome: "unavailable", detail: "GitHub rate limit" });
  assert.deepEqual(await of({ "retry-after": "60" }), { kind: "failed", outcome: "unavailable", detail: "GitHub rate limit" });
  // A transport that answers although the signal was aborted meanwhile is believed, as in 0.1.0.
  const stopping = new AbortController();
  const listing = await listGitHubWorkflowRuns({
    repository: "example-org/example-repo",
    signal: stopping.signal,
    fetch: async () => {
      const response = await emptyListing();
      stopping.abort();
      return response;
    },
  });
  assert.equal(listing.kind, "runs");
});
