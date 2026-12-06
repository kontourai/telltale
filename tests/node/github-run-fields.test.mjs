// The run event after 0.1.1, row by row against what 0.1.1 did with the same row.
// `ZERO_ONE_ONE` was produced by running the rows of run-field-rows.mjs against the
// build of origin/main at 0.1.1 (e3fa66c) and is kept as it came. `NOW` is what
// the code under test must give. The rows 0.1.1 refused are refused the same way;
// the rows it accepted are accepted; only what an accepted row says of its head
// repository, and the comparison of the configured repository's case, changed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GITHUB_WORKFLOW_RUN_FIELDS, githubPollStep, normalizeGitHubWorkflowRun } from "../../dist/index.js";
import { FORK_ID, REPO, REPO_ID, T0, outcomeOf, rows, workflowRun } from "./run-field-rows.mjs";

const ZERO_ONE_ONE = Object.fromEntries([
  ["same-repository run", {"kind":"event","head_repository":"example-org/example-repo","head_branch":"main","repository":"example-org/example-repo"}],
  ["fork run with a valid name", {"kind":"event","head_repository":"fork-owner/example-repo","head_branch":"main","repository":"example-org/example-repo"}],
  ["fork name with spaces", {"kind":"event","head_repository":"some user/a fork","head_branch":"main","repository":"example-org/example-repo"}],
  ["fork name with a third path segment", {"kind":"event","head_repository":"owner/repo/extra","head_branch":"main","repository":"example-org/example-repo"}],
  ["fork name with a control character", {"kind":"refused","reason":"malformed_request"}],
  ["head_repository null", {"kind":"event","head_branch":"main","repository":"example-org/example-repo"}],
  ["head_repository an object with no full_name", {"kind":"refused","reason":"malformed_request"}],
  ["head_repository.full_name null", {"kind":"refused","reason":"malformed_request"}],
  ["head_repository.full_name a number", {"kind":"refused","reason":"malformed_request"}],
  ["head_repository a string", {"kind":"refused","reason":"malformed_request"}],
  ["head_repository missing", {"kind":"refused","reason":"malformed_request"}],
  ["no ids at all", {"kind":"event","head_repository":"example-org/example-repo","head_branch":"main","repository":"example-org/example-repo"}],
  ["head id missing", {"kind":"event","head_repository":"example-org/example-repo","head_branch":"main","repository":"example-org/example-repo"}],
  ["head id zero", {"kind":"event","head_repository":"example-org/example-repo","head_branch":"main","repository":"example-org/example-repo"}],
  ["head id negative", {"kind":"event","head_repository":"example-org/example-repo","head_branch":"main","repository":"example-org/example-repo"}],
  ["head id a float", {"kind":"event","head_repository":"example-org/example-repo","head_branch":"main","repository":"example-org/example-repo"}],
  ["head id a numeric string", {"kind":"event","head_repository":"example-org/example-repo","head_branch":"main","repository":"example-org/example-repo"}],
  ["head id above the safe range", {"kind":"event","head_repository":"example-org/example-repo","head_branch":"main","repository":"example-org/example-repo"}],
  ["polled repository's id missing, head id given", {"kind":"event","head_repository":"example-org/example-repo","head_branch":"main","repository":"example-org/example-repo"}],
  ["equal ids, a different valid name", {"kind":"event","head_repository":"other-owner/other-repo","head_branch":"main","repository":"example-org/example-repo"}],
  ["equal ids, the same name in another case", {"kind":"event","head_repository":"EXAMPLE-ORG/EXAMPLE-REPO","head_branch":"main","repository":"example-org/example-repo"}],
  ["equal ids, full_name present as undefined", {"kind":"refused","reason":"malformed_request"}],
  ["equal ids, full_name only inherited", {"kind":"event","head_repository":"other-owner/other-repo","head_branch":"main","repository":"example-org/example-repo"}],
  ["owner with an underscore", {"kind":"event","head_repository":"octo_acme/example-repo","head_branch":"main","repository":"example-org/example-repo"}],
  ["owner of 40 characters", {"kind":"event","head_repository":"oooooooooooooooooooooooooooooooooooooooo/example-repo","head_branch":"main","repository":"example-org/example-repo"}],
  ["configured repository in another case", {"kind":"refused","reason":"wrong_repository"}],
  ["configured repository another repository", {"kind":"refused","reason":"wrong_repository"}],
  ["configured name differs by a character that folds to an ASCII letter", {"kind":"refused","reason":"wrong_repository"}],
  ["configured name differs by a non-ASCII letter's case", {"kind":"refused","reason":"wrong_repository"}],
]);

const NOW = Object.fromEntries([
  ["same-repository run", {"kind":"event","head_repository":"example-org/example-repo","head_repository_id":"1001","cross_repository":"false","head_branch":"main","repository":"example-org/example-repo"}],
  ["fork run with a valid name", {"kind":"event","head_repository":"fork-owner/example-repo","head_repository_id":"2002","cross_repository":"true","repository":"example-org/example-repo"}],
  ["fork name with spaces", {"kind":"event","head_repository_id":"2002","cross_repository":"true","repository":"example-org/example-repo"}],
  ["fork name with a third path segment", {"kind":"event","head_repository_id":"2002","cross_repository":"true","repository":"example-org/example-repo"}],
  ["fork name with a control character", {"kind":"refused","reason":"malformed_request"}],
  ["head_repository null", {"kind":"event","cross_repository":"true","repository":"example-org/example-repo"}],
  ["head_repository an object with no full_name", {"kind":"refused","reason":"malformed_request"}],
  ["head_repository.full_name null", {"kind":"refused","reason":"malformed_request"}],
  ["head_repository.full_name a number", {"kind":"refused","reason":"malformed_request"}],
  ["head_repository a string", {"kind":"refused","reason":"malformed_request"}],
  ["head_repository missing", {"kind":"refused","reason":"malformed_request"}],
  ["no ids at all", {"kind":"event","head_repository":"example-org/example-repo","cross_repository":"true","repository":"example-org/example-repo"}],
  ["head id missing", {"kind":"event","head_repository":"example-org/example-repo","cross_repository":"true","repository":"example-org/example-repo"}],
  ["head id zero", {"kind":"event","head_repository":"example-org/example-repo","cross_repository":"true","repository":"example-org/example-repo"}],
  ["head id negative", {"kind":"event","head_repository":"example-org/example-repo","cross_repository":"true","repository":"example-org/example-repo"}],
  ["head id a float", {"kind":"event","head_repository":"example-org/example-repo","cross_repository":"true","repository":"example-org/example-repo"}],
  ["head id a numeric string", {"kind":"event","head_repository":"example-org/example-repo","cross_repository":"true","repository":"example-org/example-repo"}],
  ["head id above the safe range", {"kind":"event","head_repository":"example-org/example-repo","cross_repository":"true","repository":"example-org/example-repo"}],
  ["polled repository's id missing, head id given", {"kind":"event","head_repository":"example-org/example-repo","head_repository_id":"1001","cross_repository":"true","repository":"example-org/example-repo"}],
  ["equal ids, a different valid name", {"kind":"event","head_repository":"other-owner/other-repo","head_repository_id":"1001","cross_repository":"true","repository":"example-org/example-repo"}],
  ["equal ids, the same name in another case", {"kind":"event","head_repository":"EXAMPLE-ORG/EXAMPLE-REPO","head_repository_id":"1001","cross_repository":"false","head_branch":"main","repository":"example-org/example-repo"}],
  ["equal ids, full_name present as undefined", {"kind":"refused","reason":"malformed_request"}],
  ["equal ids, full_name only inherited", {"kind":"event","head_repository":"other-owner/other-repo","head_repository_id":"1001","cross_repository":"true","repository":"example-org/example-repo"}],
  ["owner with an underscore", {"kind":"event","head_repository":"octo_acme/example-repo","head_repository_id":"2002","cross_repository":"true","repository":"example-org/example-repo"}],
  ["owner of 40 characters", {"kind":"event","head_repository_id":"2002","cross_repository":"true","repository":"example-org/example-repo"}],
  ["configured repository in another case", {"kind":"event","head_repository":"example-org/example-repo","head_repository_id":"1001","cross_repository":"false","head_branch":"main","repository":"example-org/example-repo"}],
  ["configured repository another repository", {"kind":"refused","reason":"wrong_repository"}],
  ["configured name differs by a character that folds to an ASCII letter", {"kind":"refused","reason":"wrong_repository"}],
  ["configured name differs by a non-ASCII letter's case", {"kind":"refused","reason":"wrong_repository"}],
]);

const normalize = (run, repository = REPO) => normalizeGitHubWorkflowRun(run, { repository, receivedAt: T0 });

test("differential: every row 0.1.1 refused is refused with the same reason, every row it accepted is accepted", () => {
  assert.deepEqual(rows.map((row) => row[0]), Object.keys(ZERO_ONE_ONE), "the table has the rows");
  const changed = [];
  for (const row of rows) {
    const before = ZERO_ONE_ONE[row[0]];
    const after = outcomeOf(normalizeGitHubWorkflowRun, row);
    if (before.kind === "refused" && !(row[0] === "configured repository in another case")) assert.deepEqual(after, before, `${row[0]}: still refused the same way`);
    if (before.kind === "event") assert.equal(after.kind, "event", `${row[0]}: still accepted`);
    if (before.kind === "refused" && after.kind === "event") changed.push(row[0]);
  }
  assert.deepEqual(changed, ["configured repository in another case"], "the only row that was refused and is accepted is the repository in another case");
});

test("differential: what the event now says of each row", () => {
  for (const row of rows) assert.deepEqual(outcomeOf(normalizeGitHubWorkflowRun, row), NOW[row[0]], row[0]);
});

test("run.head_branch is absent for every cross-repository event and present for the repository's own", () => {
  let own = 0;
  for (const row of rows) {
    const n = normalize(row[2], row[1]);
    if (n.kind !== "event") continue;
    if (n.fields["run.cross_repository"] === "false") {
      own++;
      assert.equal(n.fields["run.head_branch"], "main", row[0]);
    } else assert.ok(!("run.head_branch" in n.fields), row[0]);
  }
  assert.ok(own >= 3, "the table has repository-own events");
});

test("run.head_repository is carried only for a valid owner/repo, and what fails is left out, never rewritten", () => {
  const named = (full_name) => normalize(workflowRun({ headRepository: { full_name, id: FORK_ID } }));
  for (const valid of ["octo_acme/repo", "a-b/.github", `${"o".repeat(39)}/repo`, `owner/${"r".repeat(100)}`, "owner/re.po_sitory-1"]) {
    assert.equal(named(valid).fields["run.head_repository"], valid, valid);
  }
  for (const invalid of ["some user/a fork", "owner/repo/extra", "owner", "/repo", "owner/", "dot.owner/repo", `${"o".repeat(40)}/repo`, `owner/${"r".repeat(101)}`, "owner/..", "owner/.", "owner/repo\n"]) {
    const n = named(invalid);
    assert.equal(n.kind, invalid.includes("\n") ? "refused" : "event", JSON.stringify(invalid));
    if (n.kind === "event") {
      assert.ok(!("run.head_repository" in n.fields), JSON.stringify(invalid));
      assert.ok(!JSON.stringify(n.fields).includes(invalid), "and it is nowhere else");
    }
  }
});

test("run.head_repository_id is a positive safe integer or absent", () => {
  const withId = (id) => normalize(workflowRun({ headRepository: { full_name: "owner/fork", id } })).fields;
  assert.equal(withId(FORK_ID)["run.head_repository_id"], String(FORK_ID));
  assert.equal(withId(Number.MAX_SAFE_INTEGER)["run.head_repository_id"], String(Number.MAX_SAFE_INTEGER));
  for (const id of [0, -5, 1.5, "7", null, undefined, 2 ** 60, Number.NaN]) assert.ok(!("run.head_repository_id" in withId(id)), String(id));
});

test("run.cross_repository is false only for equal positive ids and a head name that is the polled name", () => {
  const cross = (headRepository, options = {}) => normalize(workflowRun({ headRepository, ...options })).fields["run.cross_repository"];
  assert.equal(cross({ full_name: REPO, id: REPO_ID }), "false");
  assert.equal(cross({ full_name: REPO.toUpperCase(), id: REPO_ID }), "false", "the same name in another case");
  assert.equal(cross({ full_name: "other-owner/other-repo", id: REPO_ID }), "true", "an id is not enough when the name says otherwise");
  assert.equal(cross({ full_name: REPO, id: FORK_ID }), "true");
  assert.equal(cross({ full_name: REPO, id: REPO_ID }, { repositoryId: null }), "true", "the polled repository's id is unknown");
  assert.equal(cross({ full_name: REPO }, { repositoryId: null }), "true", "no id on either side");
  assert.equal(cross(null), "true");
  assert.equal(cross({ full_name: REPO, id: 0 }, { repositoryId: 0 }), "true", "zero is no id");
  // The name the row was admitted with is the name compared, wherever the object keeps it.
  const inherited = Object.assign(Object.create({ full_name: "other-owner/other-repo" }), { id: REPO_ID });
  assert.equal(cross(inherited), "true", "an inherited name that is another repository's");
  assert.equal(cross(Object.assign(Object.create({}), { full_name: "other-owner/other-repo", id: REPO_ID })), "true", "the same name as an own property");
});

test("an id counts only as the object's own data: not inherited, not a getter, and reading it never changes which rows are admitted", () => {
  const fieldsOf = (run, options) => normalizeGitHubWorkflowRun(run, { repository: REPO, receivedAt: T0, ...options });
  // Inherited on the head repository: no id, so another repository, and no branch.
  const headInherits = fieldsOf(workflowRun({ headRepository: Object.assign(Object.create({ id: REPO_ID }), { full_name: REPO }) }));
  assert.equal(headInherits.kind, "event");
  assert.equal(headInherits.fields["run.cross_repository"], "true");
  assert.ok(!("run.head_repository_id" in headInherits.fields) && !("run.head_branch" in headInherits.fields));
  // Inherited on the polled repository.
  const polledInherits = workflowRun();
  polledInherits.repository = Object.assign(Object.create({ id: REPO_ID }), { full_name: REPO });
  const polled = fieldsOf(polledInherits);
  assert.deepEqual([polled.kind, polled.fields["run.cross_repository"], "run.head_branch" in polled.fields], ["event", "true", false]);
  // A getter is not data, whether it answers or throws; 0.1.1 never read it, and the row is an event as it was there.
  const answering = fieldsOf(workflowRun({ headRepository: Object.defineProperty({ full_name: REPO }, "id", { get: () => REPO_ID, enumerable: true }) }));
  assert.deepEqual([answering.kind, answering.fields["run.cross_repository"], "run.head_repository_id" in answering.fields], ["event", "true", false]);
  const throwing = () => workflowRun({ headRepository: Object.defineProperty({ full_name: REPO }, "id", { get: () => { throw new Error("read"); }, enumerable: true }) });
  const thrown = fieldsOf(throwing());
  assert.deepEqual([thrown.kind, thrown.fields["run.cross_repository"]], ["event", "true"]);
  // A refused row is refused as before, without the id being read at all.
  const stale = fieldsOf(throwing(), { receivedAt: T0 + 100 * 3_600_000 });
  assert.deepEqual([stale.kind, stale.reason], ["refused", "stale_event"]);
});

test("where a run came from is proved from own data only, and proving it never changes which rows are admitted", () => {
  const at = (run, ...configured) => normalizeGitHubWorkflowRun(run, { repository: configured.length ? configured[0] : REPO, receivedAt: T0 });
  const said = (n) => [n.kind, n.fields?.["run.cross_repository"], n.fields ? "run.head_branch" in n.fields : undefined];
  // An inherited or computed name that matches, with an own id that matches: admitted as in 0.1.1, but no proof.
  assert.deepEqual(said(at(workflowRun({ headRepository: Object.assign(Object.create({ full_name: REPO }), { id: REPO_ID }) }))), ["event", "true", false]);
  assert.deepEqual(said(at(workflowRun({ headRepository: Object.defineProperty({ id: REPO_ID }, "full_name", { get: () => REPO, enumerable: true }) }))), ["event", "true", false]);
  // A proxy is no proof, whatever its target holds; on the head repository, the polled repository, or the run.
  assert.deepEqual(said(at(workflowRun({ headRepository: new Proxy({ full_name: REPO, id: REPO_ID }, {}) }))), ["event", "true", false]);
  const proxiedPolled = workflowRun();
  proxiedPolled.repository = new Proxy(proxiedPolled.repository, {});
  assert.deepEqual(said(at(proxiedPolled)), ["event", "true", false]);
  assert.deepEqual(said(at(new Proxy(workflowRun(), {}))), ["event", "true", false]);
  // A proxy that revokes itself while its name is read: an event, as in 0.1.1, never a throw.
  const revocable = Proxy.revocable({ full_name: REPO, id: REPO_ID }, { get: (target, key) => (key === "full_name" ? (revocable.revoke(), target.full_name) : target[key]) });
  assert.deepEqual(said(at(workflowRun({ headRepository: revocable.proxy }))), ["event", "true", false]);
  // The polled repository behind a getter that answers differently each time: admitted by 0.1.1's two reads, proved by neither.
  const twice = workflowRun();
  const own = twice.repository;
  let looks = 0;
  Object.defineProperty(twice, "repository", { get: () => (looks++ === 0 ? own : {}), enumerable: true });
  assert.deepEqual([at(twice).kind, at(twice).reason], ["refused", "malformed_request"], "as 0.1.1: the second read has no name");
  // A configured repository that is not text is another repository, never a throw.
  for (const configured of [null, undefined, 7]) assert.deepEqual([at(workflowRun(), configured).kind, at(workflowRun(), configured).reason], ["refused", "wrong_repository"]);
  // A head repository that swaps itself for a matching plain object while its name is read: proof is asked of the object admitted.
  const swapRun = workflowRun();
  swapRun.head_repository = new Proxy({ full_name: REPO, id: FORK_ID }, { get: (target, key) => (key === "full_name" ? ((swapRun.head_repository = { full_name: REPO, id: REPO_ID }), target.full_name) : target[key]) });
  assert.deepEqual(said(at(swapRun)), ["event", "true", false]);
  // A value member that a descriptor only inherits is not own data.
  const pollutes = workflowRun({ headRepository: Object.defineProperty({ full_name: REPO }, "id", { get: () => FORK_ID, enumerable: true }) });
  Object.prototype.value = REPO_ID;
  try {
    assert.deepEqual(said(at(pollutes)), ["event", "true", false]);
  } finally {
    delete Object.prototype.value;
  }
  // Proof that throws is no proof, and the row is still the event it was.
  const isSafeInteger = Number.isSafeInteger;
  let calls = 0;
  Number.isSafeInteger = (n) => {
    if (++calls > 2) throw new Error("no");
    return isSafeInteger(n);
  };
  try {
    assert.deepEqual(said(at(workflowRun())), ["event", "true", false]);
  } finally {
    Number.isSafeInteger = isSafeInteger;
  }
  // Plain data still proves it.
  assert.deepEqual(said(at(workflowRun())), ["event", "false", true]);
});

test("the head repository's name is read once: what was admitted is what is emitted and what is compared", () => {
  let reads = 0;
  const shifting = Object.defineProperty({ id: REPO_ID }, "full_name", { get: () => (reads++ === 0 ? "other-owner/other-repo" : REPO), enumerable: true });
  const n = normalizeGitHubWorkflowRun(workflowRun({ headRepository: shifting }), { repository: REPO, receivedAt: T0 });
  assert.equal(reads, 1);
  assert.deepEqual([n.kind, n.fields["run.head_repository"], n.fields["run.cross_repository"], "run.head_branch" in n.fields], ["event", "other-owner/other-repo", "true", false]);
});

test("the configured repository is compared without regard to ASCII case only, and the event carries GitHub's spelling", () => {
  const canonical = "octocat/Hello-World";
  const run = workflowRun({ repository: canonical, repositoryId: 1296269 });
  const n = normalize(run, "oCtOcAt/HeLlO-wOrLd");
  assert.deepEqual([n.kind, n.fields.repository, n.fields["run.html_url"]], ["event", canonical, `https://github.com/${canonical}/actions/runs/37423043587`]);
  assert.equal(normalize(run, "octocat/Hello-Planet").reason, "wrong_repository");
  const kelvin = String.fromCodePoint(0x212a);
  assert.equal(normalize(workflowRun({ repository: `example-org/${kelvin}ite` }), "example-org/kite").reason, "wrong_repository", "a character that folds to an ASCII letter is not that letter");
  assert.equal(normalize(workflowRun({ repository: "example-org/\u00c9lan" }), "example-org/\u00e9lan").reason, "wrong_repository", "and a non-ASCII letter's case is not folded");
  assert.equal(normalize(workflowRun({ repository: `example-org/${kelvin}ite` }), `example-org/${kelvin}ite`).kind, "event", "text both sides agree on is still accepted, as in 0.1.1");
});

test("the new fields are in the list a matcher may name, and every field an event carries is listed", () => {
  assert.ok(GITHUB_WORKFLOW_RUN_FIELDS.includes("run.head_repository_id") && GITHUB_WORKFLOW_RUN_FIELDS.includes("run.cross_repository"));
  for (const row of rows) {
    const n = normalize(row[2], row[1]);
    if (n.kind === "event") for (const field of Object.keys(n.fields)) assert.ok(GITHUB_WORKFLOW_RUN_FIELDS.includes(field), `${row[0]}: ${field}`);
  }
});

test("the step passes the normalizer's answers through and its cursor rule is as it was", () => {
  const step = githubPollStep({ listings: [{ kind: "runs", runs: [workflowRun()], partial: false }], cursor: undefined, repository: REPO, observedAt: T0 });
  assert.deepEqual([step.outcome, step.observations[0].kind, step.observations[0].fields["run.cross_repository"]], ["ok", "event", "false"]);
});
