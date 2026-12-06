// The rows of the differential table in github-run-fields.test.mjs: a workflow
// run and a configured repository each, built the same way for 0.1.1 and for
// the code under test. The expected 0.1.1 outcomes in that test were produced
// by running exactly these rows against the build of origin/main (0.1.1).
export const T0 = Date.parse("2026-11-01T12:00:00Z");
export const REPO = "example-org/example-repo";
export const REPO_ID = 1001;
export const FORK_ID = 2002;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A REST `workflow_run` of `repository`, whose head repository is whatever `headRepository` says. */
export function workflowRun({ repository = REPO, repositoryId = REPO_ID, headRepository = { full_name: repository, id: repositoryId }, id = 37423043587 } = {}) {
  return {
    id,
    run_attempt: 1,
    status: "completed",
    conclusion: "failure",
    event: "schedule",
    path: ".github/workflows/main-qualification.yml",
    head_branch: "main",
    head_sha: "0123456789abcdef0123456789abcdef01234567",
    head_repository: headRepository,
    repository: repositoryId === null ? { full_name: repository } : { full_name: repository, id: repositoryId },
    html_url: `https://github.com/${repository}/actions/runs/${id}`,
    updated_at: iso(T0 - 60_000),
  };
}

const kelvin = String.fromCodePoint(0x212a);
const bell = String.fromCharCode(7);
const head = (full_name, id = REPO_ID) => ({ headRepository: { full_name, id } });

/** [name, configured repository, the run]. */
export const rows = [
  ["same-repository run", REPO, workflowRun()],
  ["fork run with a valid name", REPO, workflowRun(head("fork-owner/example-repo", FORK_ID))],
  ["fork name with spaces", REPO, workflowRun(head("some user/a fork", FORK_ID))],
  ["fork name with a third path segment", REPO, workflowRun(head("owner/repo/extra", FORK_ID))],
  ["fork name with a control character", REPO, workflowRun(head(`owner/re${bell}po`, FORK_ID))],
  ["head_repository null", REPO, workflowRun({ headRepository: null })],
  ["head_repository an object with no full_name", REPO, workflowRun({ headRepository: { id: REPO_ID } })],
  ["head_repository.full_name null", REPO, workflowRun(head(null))],
  ["head_repository.full_name a number", REPO, workflowRun(head(5))],
  ["head_repository a string", REPO, workflowRun({ headRepository: "owner/repo" })],
  ["head_repository missing", REPO, (({ head_repository, ...rest }) => rest)(workflowRun())],
  ["no ids at all", REPO, workflowRun({ repositoryId: null, headRepository: { full_name: REPO } })],
  ["head id missing", REPO, workflowRun({ headRepository: { full_name: REPO } })],
  ["head id zero", REPO, workflowRun(head(REPO, 0))],
  ["head id negative", REPO, workflowRun(head(REPO, -1))],
  ["head id a float", REPO, workflowRun(head(REPO, 1.5))],
  ["head id a numeric string", REPO, workflowRun(head(REPO, "1001"))],
  ["head id above the safe range", REPO, workflowRun(head(REPO, 2 ** 60))],
  ["polled repository's id missing, head id given", REPO, workflowRun({ repositoryId: null, headRepository: { full_name: REPO, id: REPO_ID } })],
  ["equal ids, a different valid name", REPO, workflowRun(head("other-owner/other-repo", REPO_ID))],
  ["equal ids, the same name in another case", REPO, workflowRun(head(REPO.toUpperCase(), REPO_ID))],
  ["equal ids, full_name present as undefined", REPO, workflowRun(head(undefined, REPO_ID))],
  ["equal ids, full_name only inherited", REPO, workflowRun({ headRepository: Object.assign(Object.create({ full_name: "other-owner/other-repo" }), { id: REPO_ID }) })],
  ["owner with an underscore", REPO, workflowRun(head("octo_acme/example-repo", FORK_ID))],
  ["owner of 40 characters", REPO, workflowRun(head(`${"o".repeat(40)}/example-repo`, FORK_ID))],
  ["configured repository in another case", "Example-Org/Example-Repo", workflowRun()],
  ["configured repository another repository", "example-org/other-repo", workflowRun()],
  ["configured name differs by a character that folds to an ASCII letter", "example-org/kite", workflowRun({ repository: `example-org/${kelvin}ite`, repositoryId: REPO_ID })],
  ["configured name differs by a non-ASCII letter's case", "example-org/élan", workflowRun({ repository: "example-org/Élan" })],
];

/** What a row came to: refused or event, the reason, and the head fields. */
export function outcomeOf(normalize, [, configured, run]) {
  const n = normalize(run, { repository: configured, receivedAt: T0 });
  if (n.kind === "refused") return { kind: "refused", reason: n.reason };
  const f = n.fields;
  const said = {
    kind: "event",
    head_repository: f["run.head_repository"],
    head_repository_id: f["run.head_repository_id"],
    cross_repository: f["run.cross_repository"],
    head_branch: f["run.head_branch"],
    repository: f.repository,
  };
  return Object.fromEntries(Object.entries(said).filter(([, value]) => value !== undefined));
}
