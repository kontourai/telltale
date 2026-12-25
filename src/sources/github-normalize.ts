import { types } from "node:util";
import { isRecord } from "../util.js";

/**
 * Shared GitHub event normalizers, field allowlists, semantic keys and
 * validation helpers used by both `github-poll` and `github-webhook`.
 *
 * Every normalizer reads only allow-listed structural fields and never reads
 * free text written by whoever triggered a run or opened an item (titles,
 * bodies, labels, commit messages, actor logins, a fork's name or head branch).
 */

export const WORKFLOW_RUN_COMPLETED = "workflow_run.completed";
export const WORKFLOW_RUN_REQUESTED = "workflow_run.requested";
export const WORKFLOW_RUN_IN_PROGRESS = "workflow_run.in_progress";
export const CHECK_SUITE_COMPLETED = "check_suite.completed";
export const ISSUE_OPENED = "issue.opened";
export const PULL_REQUEST_OPENED = "pull_request.opened";
export const PULL_REQUEST_SYNCHRONIZE = "pull_request.synchronize";
export const PULL_REQUEST_CLOSED = "pull_request.closed";
export const PULL_REQUEST_REOPENED = "pull_request.reopened";
export const PULL_REQUEST_READY_FOR_REVIEW = "pull_request.ready_for_review";

export const GITHUB_WEBHOOK_EVENTS = ["workflow_run", "check_suite", "pull_request", "issues"] as const;
export type GitHubWebhookEventType = (typeof GITHUB_WEBHOOK_EVENTS)[number];

export const GITHUB_WORKFLOW_RUN_ACTIONS = ["completed", "requested", "in_progress"] as const;
export type GitHubWorkflowRunAction = (typeof GITHUB_WORKFLOW_RUN_ACTIONS)[number];

export const GITHUB_CHECK_SUITE_ACTIONS = ["completed"] as const;
export type GitHubCheckSuiteAction = (typeof GITHUB_CHECK_SUITE_ACTIONS)[number];

export const GITHUB_PULL_REQUEST_ACTIONS = ["opened", "synchronize", "closed", "reopened", "ready_for_review"] as const;
export type GitHubPullRequestAction = (typeof GITHUB_PULL_REQUEST_ACTIONS)[number];

export const GITHUB_ISSUE_ACTIONS = ["opened"] as const;
export type GitHubIssueAction = (typeof GITHUB_ISSUE_ACTIONS)[number];

/** Fields a normalized workflow run may carry. Matchers and episode keys can name only these. */
export const GITHUB_WORKFLOW_RUN_FIELDS = [
  "repository",
  "workflow.path",
  "run.id",
  "run.run_attempt",
  "run.event",
  "run.conclusion",
  "run.head_branch",
  "run.head_repository",
  "run.head_repository_id",
  "run.cross_repository",
  "run.head_sha",
  "run.html_url",
] as const;

/** Fields a normalized check suite may carry. Matchers can name only these. */
export const GITHUB_CHECK_SUITE_FIELDS = [
  "repository",
  "check_suite.id",
  "check_suite.status",
  "check_suite.conclusion",
  "check_suite.head_sha",
  "check_suite.head_branch",
  "check_suite.app_id",
  "check_suite.app_slug",
  "check_suite.updated_at",
] as const;

/** Fields a normalized issue may carry. Matchers can name only these. */
export const GITHUB_ISSUE_FIELDS = [
  "repository",
  "issue.id",
  "issue.number",
  "issue.html_url",
  "issue.author_association",
  "issue.created_at",
] as const;

/** Fields a normalized polled pull request may carry. Matchers can name only these. */
export const GITHUB_PULL_REQUEST_FIELDS = [
  "repository",
  "pull_request.id",
  "pull_request.number",
  "pull_request.html_url",
  "pull_request.author_association",
  "pull_request.created_at",
  "pull_request.draft",
  "pull_request.base_ref",
  "pull_request.head_sha",
  "pull_request.head_repository_id",
  "pull_request.cross_repository",
] as const;

/** Fields a normalized webhook pull request may carry (`GITHUB_PULL_REQUEST_FIELDS` plus `pull_request.merged`). */
export const GITHUB_WEBHOOK_PULL_REQUEST_FIELDS = [...GITHUB_PULL_REQUEST_FIELDS, "pull_request.merged"] as const;

export type GitHubRunRefusalReason = "malformed_request" | "wrong_repository" | "stale_event";
export type GitHubItemRefusalReason = GitHubRunRefusalReason;
export type GitHubWebhookRefusalReason = GitHubRunRefusalReason | "unsupported_event";

/** The resources reported when they are opened. */
export type GitHubCreatedResource = "issue" | "pull_request";

/** Runs or items older than this are refused as `stale_event`. */
export const DEFAULT_MAX_EVENT_AGE_MS = 72 * 60 * 60 * 1000;

/**
 * How far ahead of the caller's clock a creation or update time may lie for
 * items and check suites. Further is not a clock running slow but a value that
 * cannot be right.
 */
export const FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;

const MAX_FIELD_LENGTH = 256;
export const HEAD_SHA = /^[0-9a-f]{40}$/;
const POSITIVE_INTEGER = /^[1-9][0-9]{0,15}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the class names the refused characters.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** GitHub REST timestamps: second-precision UTC. */
const GITHUB_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const REPOSITORY_PART = /^[A-Za-z0-9_.-]{1,100}$/;
const HEAD_REPOSITORY_OWNER = /^[A-Za-z0-9_-]{1,39}$/;
const BASE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const APP_SLUG = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?$/;
/** GitHub's closed set: how the author relates to the repository. Anything else is refused. */
const AUTHOR_ASSOCIATIONS = ["COLLABORATOR", "CONTRIBUTOR", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "MANNEQUIN", "MEMBER", "NONE", "OWNER"];
const API_REPOSITORY_URL = "https://api.github.com/repos/";
const REQUESTED_RUN_STATUSES = ["queued", "requested", "waiting", "pending", "in_progress"];

export type GitHubRunNormalization =
  | Readonly<{ kind: "event"; semanticKey: string; fields: Readonly<Record<string, string>>; updatedAtMs: number }>
  | Readonly<{ kind: "refused"; reason: GitHubRunRefusalReason; semanticKey: string; updatedAtMs?: number }>;

export type GitHubCheckSuiteNormalization =
  | Readonly<{ kind: "event"; semanticKey: string; fields: Readonly<Record<string, string>>; updatedAtMs: number }>
  | Readonly<{ kind: "refused"; reason: GitHubRunRefusalReason; semanticKey: string; updatedAtMs?: number }>;

export type GitHubItemNormalization =
  | Readonly<{
      kind: "event";
      semanticKey: string;
      /** The item's number in the repository: what a poll's cursor counts in. */
      number: number;
      fields: Readonly<Record<string, string>>;
      createdAtMs: number;
    }>
  | Readonly<{ kind: "refused"; reason: GitHubItemRefusalReason; semanticKey: string; number?: number; createdAtMs?: number }>;

export type GitHubWebhookNormalization =
  | Readonly<{
      kind: "event";
      name: string;
      semanticKey: string;
      fields: Readonly<Record<string, string>>;
      occurredAtMs: number;
    }>
  | Readonly<{
      kind: "refused";
      reason: GitHubWebhookRefusalReason;
      semanticKey?: string;
    }>;

export const boundedText = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_FIELD_LENGTH && !CONTROL.test(value) ? value : undefined;

export const decimalId = (value: unknown): string | undefined => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return undefined;
  const text = String(value);
  return POSITIVE_INTEGER.test(text) ? text : undefined;
};

export const parseTimestamp = (value: unknown): number | undefined => {
  if (typeof value !== "string" || !GITHUB_TIMESTAMP.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
};

/** A GitHub timestamp that names a real instant: `Date.parse` alone rolls 31 February over into March. */
export function parseCreatedAt(value: unknown): number | undefined {
  const ms = parseTimestamp(value);
  return ms !== undefined && new Date(ms).toISOString().slice(0, 19) === (value as string).slice(0, 19) ? ms : undefined;
}

/**
 * A GitHub `owner/repo`: two parts of letters, digits, `.`, `_` and `-`, at
 * most 100 each, neither of them `.` or `..`. For the repository a caller
 * configures for issues, pull requests and webhooks, and for the name GitHub
 * returns of it: anything else is not a repository name, so no URL is built
 * from it and it never reaches an event.
 */
export function repositoryName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const [owner, repo, extra] = value.split("/");
  if (owner === undefined || repo === undefined || extra !== undefined) return undefined;
  for (const part of [owner, repo]) if (!REPOSITORY_PART.test(part) || part === "." || part === "..") return undefined;
  return value;
}

/**
 * A run's head repository name as an event may carry it: `owner/repo`, the
 * owner of letters, digits, `_` and `-` (at most 39; a managed-user account
 * carries an underscore), the repository as in {@link repositoryName}.
 */
function headRepositoryName(value: unknown): string | undefined {
  const name = repositoryName(value);
  return name !== undefined && HEAD_REPOSITORY_OWNER.test(name.split("/")[0] as string) ? name : undefined;
}

/**
 * A member of an object as proof of where a run came from: its value only
 * when the object is not a proxy and the member is its own data property. A
 * getter, an inherited member, a proxy, or anything that throws is no proof.
 * Parsed JSON, which is what GitHub answers with, is always own data.
 */
function ownData(object: unknown, key: string): unknown {
  try {
    if (typeof object !== "object" || object === null || types.isProxy(object)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

const asciiLower = (value: string) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/**
 * The run's repository against the configured one: the same text, or the same
 * without regard to ASCII case (GitHub answers with its own spelling). Only
 * ASCII letters are folded: a character that merely lower-cases to one is not
 * that letter. Text outside the `owner/repo` grammar that both sides agree on
 * is still accepted, as in 0.1.1.
 */
const sameRunRepository = (canonical: string, configured: string) =>
  canonical === configured || (typeof configured === "string" && asciiLower(canonical) === asciiLower(configured));

/**
 * GitHub names are case-insensitive and it answers with its own casing
 * whatever was asked. Both names passed the grammar first, so only ASCII
 * letters are ever folded.
 */
export const sameRepository = (canonical: string, configured: string | undefined) =>
  configured !== undefined && canonical.toLowerCase() === configured.toLowerCase();

/** An item's number in the repository, when it can serve as one. */
export const itemNumber = (item: unknown): number | undefined =>
  isRecord(item) && typeof item.number === "number" && Number.isSafeInteger(item.number) && item.number >= 1 ? item.number : undefined;

/**
 * The issues endpoints return pull requests too, marked by a `pull_request`
 * member. Such an item is not an issue.
 */
export const listedAsPullRequest = (item: unknown): boolean => isRecord(item) && Object.hasOwn(item, "pull_request");

/**
 * A base branch name as an event may carry it: letters, digits, `.`, `_`,
 * `-` and `/`, starting with a letter or digit, at most 100 characters,
 * with no `..` or `//` and no `.lock` or `/` at the end. A conservative
 * filter, not Git's rule for a ref: Git allows far more, and whoever may
 * create a branch chooses its name, so a name outside the filter is left
 * out rather than passed on.
 */
const baseRef = (value: string): string | undefined =>
  BASE_REF.test(value) && !value.includes("..") && !value.includes("//") && !value.endsWith(".lock") && !value.endsWith("/") ? value : undefined;

/** Source-independent identity: a run seen by poll or by push is one key. */
export const workflowRunSemanticKey = (id: string, attempt: string, action: GitHubWorkflowRunAction = "completed") =>
  `workflow_run:${id}:${attempt}:${action}`;

/** Source-independent identity for a completed check suite. */
export const checkSuiteSemanticKey = (id: string) => `check_suite:${id}:completed`;

/**
 * Source-independent identity, built from GitHub's global id (not the
 * per-repository number): a webhook `issues` delivery with action `opened`
 * carries the same `issue.id`, so poll and push give one key.
 */
export const issueSemanticKey = (id: string) => `issue:${id}:opened`;

/** As {@link issueSemanticKey}, from the `pull_request.id` a `pull_request` delivery carries. */
export const pullRequestSemanticKey = (id: string, action: GitHubPullRequestAction = "opened") => `pull_request:${id}:${action}`;

interface WorkflowRunNormalizeOptions {
  repository?: string;
  /** True only when a webhook source has no configured repository allowlist. */
  allowAnyRepository?: boolean;
  receivedAt: number;
  maxEventAgeMs?: number;
  action?: GitHubWorkflowRunAction;
  /** Webhook fallback when `workflow_run.repository` is omitted on the nested object. */
  envelopeRepository?: unknown;
  /** Webhook fallback when `workflow_run.path` is omitted on the nested object. */
  envelopeWorkflowPath?: unknown;
  /** When true (webhook delivery), require `repository` to pass `repositoryName`. */
  strictRepositoryGrammar?: boolean;
}

function normalizeWorkflowRunInternal(run: unknown, context: WorkflowRunNormalizeOptions): GitHubRunNormalization {
  const action = context.action ?? "completed";
  const value = isRecord(run) ? run : undefined;
  const id = decimalId(value?.id);
  const attempt = decimalId(value?.run_attempt);
  const semanticKey = workflowRunSemanticKey(id ?? "invalid", attempt ?? "invalid", action);
  const updatedAtMs = parseTimestamp(value?.updated_at);
  const refuse = (reason: GitHubRunRefusalReason): GitHubRunNormalization => ({
    kind: "refused",
    reason,
    semanticKey,
    ...(updatedAtMs === undefined ? {} : { updatedAtMs }),
  });
  if (!value || !id || !attempt || updatedAtMs === undefined) return refuse("malformed_request");
  if (action === "completed") {
    if (value.status !== "completed") return refuse("malformed_request");
  } else if (action === "in_progress") {
    if (value.status !== "in_progress") return refuse("malformed_request");
  } else {
    if (typeof value.status !== "string" || !REQUESTED_RUN_STATUSES.includes(value.status)) return refuse("malformed_request");
  }
  // Read as 0.1.1 reads it. The object the name came from is kept: it is the one proof is asked of.
  let polled: unknown;
  // biome-ignore lint/suspicious/noAssignInExpressions: the second read is the one whose name is used.
  const nestedRepository = isRecord(value.repository) ? (polled = value.repository).full_name : undefined;
  const repository = boundedText(
    nestedRepository !== undefined
      ? nestedRepository
      : context.envelopeRepository !== undefined && value.repository === undefined && isRecord(context.envelopeRepository)
        ? (polled = context.envelopeRepository).full_name
        : undefined,
  );
  if (!repository) return refuse("malformed_request");
  if (context.envelopeRepository !== undefined && nestedRepository !== undefined) {
    const envelopeName = boundedText(isRecord(context.envelopeRepository) ? context.envelopeRepository.full_name : undefined);
    if (!envelopeName || !sameRunRepository(repository, envelopeName)) return refuse("malformed_request");
  }
  if (context.strictRepositoryGrammar && repositoryName(repository) === undefined) return refuse("malformed_request");
  if (!context.allowAnyRepository && !sameRunRepository(repository, context.repository as string)) return refuse("wrong_repository");
  const conclusion = action === "completed" ? boundedText(value.conclusion) : value.conclusion === null || value.conclusion === undefined ? undefined : boundedText(value.conclusion);
  if (action === "completed" && !conclusion) return refuse("malformed_request");
  if (action !== "completed" && value.conclusion !== null && value.conclusion !== undefined && !conclusion) return refuse("malformed_request");
  const event = boundedText(value.event);
  const workflowPath = boundedText(value.path !== undefined ? value.path : context.envelopeWorkflowPath);
  const headSha = typeof value.head_sha === "string" && HEAD_SHA.test(value.head_sha) ? value.head_sha : undefined;
  // Exact, never a prefix or a parse: a consumer may hand this URL on, so it
  // must point at this run in this repository and nowhere else.
  const htmlUrl = value.html_url === `https://github.com/${repository}/actions/runs/${id}` ? value.html_url : undefined;
  if (!event || !workflowPath || !headSha || !htmlUrl) return refuse("malformed_request");
  // A branch-less run or a deleted fork carries null: absent is honest.
  const headBranch = value.head_branch === null ? undefined : boundedText(value.head_branch);
  if (value.head_branch !== null && headBranch === undefined) return refuse("malformed_request");
  // Which rows are admitted is 0.1.1's: a deleted fork carries null, anything else must be an
  // object with bounded text for a name. What the event says of the head repository is not.
  const headRepositoryValue = value.head_repository;
  const headFullName =
    headRepositoryValue === null ? undefined : boundedText(isRecord(headRepositoryValue) ? headRepositoryValue.full_name : undefined);
  if (headRepositoryValue !== null && headFullName === undefined) return refuse("malformed_request");
  // A fork's name is text its owner writes: carried only when it is an `owner/repo`, otherwise left out.
  const headRepository = headFullName === undefined ? undefined : headRepositoryName(headFullName);
  const maxAge = context.maxEventAgeMs ?? DEFAULT_MAX_EVENT_AGE_MS;
  if (updatedAtMs < context.receivedAt - maxAge) return refuse("stale_event");
  if (updatedAtMs > context.receivedAt) return refuse("malformed_request");
  // Every 0.1.1 check is done, read exactly as 0.1.1 reads: the row is admitted. What follows
  // cannot change that, and cannot throw. Where the run came from is proved from own data only,
  // asked of the very objects whose names were admitted above: each one's name and id.
  let headRepositoryId: string | undefined;
  let crossRepository: "true" | "false" = "true";
  try {
    headRepositoryId = decimalId(ownData(headRepositoryValue, "id"));
    const repositoryId = decimalId(ownData(polled, "id"));
    const headName = ownData(headRepositoryValue, "full_name");
    // From the repository itself only when the names admitted are those objects' own data, the
    // head repository's name is this repository's, and the ids are both known and equal. Every
    // other case, a deleted fork included, is another repository.
    if (
      !types.isProxy(value) &&
      ownData(polled, "full_name") === repository &&
      typeof headName === "string" &&
      headName === headFullName &&
      sameRunRepository(headName, repository) &&
      headRepositoryId !== undefined &&
      headRepositoryId === repositoryId
    ) {
      crossRepository = "false";
    }
  } catch {
    headRepositoryId = undefined;
    crossRepository = "true";
  }
  const fields: Record<string, string> = {
    repository,
    "workflow.path": workflowPath,
    "run.id": id,
    "run.run_attempt": attempt,
    "run.event": event,
    ...(conclusion !== undefined ? { "run.conclusion": conclusion } : {}),
    "run.head_sha": headSha,
    "run.html_url": htmlUrl,
  };
  // A fork's branch name is text its owner writes, and a fork may name its branch `main`.
  if (headBranch !== undefined && crossRepository === "false") fields["run.head_branch"] = headBranch;
  if (headRepository !== undefined) fields["run.head_repository"] = headRepository;
  if (headRepositoryId !== undefined) fields["run.head_repository_id"] = headRepositoryId;
  fields["run.cross_repository"] = crossRepository;
  return { kind: "event", semanticKey, fields, updatedAtMs };
}

/**
 * One REST `workflow_run` to allow-listed fields, or a refusal. Refusals:
 * `malformed_request` for a missing or invalid id, attempt, status,
 * conclusion, path, event, SHA, URL, branch or timestamp, or a timestamp in
 * the future; `wrong_repository` when `repository.full_name` is not
 * `repository` (compared without regard to ASCII case; the event carries
 * GitHub's spelling); `stale_event` when `updated_at` is older than
 * `maxEventAgeMs`. Numbers are carried as canonical decimal strings.
 *
 * Of the head repository the event says what is not text a fork's owner
 * writes: `run.head_repository_id`, its numeric id when it is a positive safe
 * integer; `run.cross_repository`, `"false"` only when that id is the polled
 * repository's own and the head repository's name is this repository's, each
 * proved from own data (never a getter, an inherited member or a proxy); `run.head_repository`, its name, only when it is a valid
 * `owner/repo`; and `run.head_branch` only when `run.cross_repository` is
 * `"false"`. Which rows are admitted is not changed by any of this.
 */
export function normalizeGitHubWorkflowRun(
  run: unknown,
  context: { repository: string; receivedAt: number; maxEventAgeMs?: number },
): GitHubRunNormalization {
  return normalizeWorkflowRunInternal(run, context);
}

/**
 * One completed GitHub `check_suite` (plus its `repository` object) to
 * allow-listed fields, or a refusal. Never reads commit messages, actor logins,
 * app descriptions, or pull request free text. `check_suite.head_branch` is
 * carried only when it passes the conservative branch filter.
 */
export function normalizeGitHubCheckSuite(
  checkSuite: unknown,
  repositoryObject: unknown,
  context: { repository?: string; receivedAt: number; maxEventAgeMs?: number },
): GitHubCheckSuiteNormalization {
  const value = isRecord(checkSuite) ? checkSuite : undefined;
  const id = decimalId(value?.id);
  const semanticKey = checkSuiteSemanticKey(id ?? "invalid");
  const updatedAtMs = parseCreatedAt(value?.updated_at);
  const refuse = (reason: GitHubRunRefusalReason): GitHubCheckSuiteNormalization => ({
    kind: "refused",
    reason,
    semanticKey,
    ...(updatedAtMs === undefined ? {} : { updatedAtMs }),
  });
  if (!value || !id || updatedAtMs === undefined) return refuse("malformed_request");
  if (value.status !== "completed") return refuse("malformed_request");
  const repository = repositoryName(isRecord(repositoryObject) ? repositoryObject.full_name : undefined);
  if (!repository) return refuse("malformed_request");
  if (context.repository !== undefined && !sameRepository(repository, repositoryName(context.repository))) return refuse("wrong_repository");
  const conclusion = boundedText(value.conclusion);
  const headSha = typeof value.head_sha === "string" && HEAD_SHA.test(value.head_sha) ? value.head_sha : undefined;
  if (!conclusion || !headSha) return refuse("malformed_request");
  if (value.head_branch !== null && value.head_branch !== undefined && boundedText(value.head_branch) === undefined) return refuse("malformed_request");
  const branch = typeof value.head_branch === "string" ? baseRef(value.head_branch) : undefined;
  const maxAge = context.maxEventAgeMs ?? DEFAULT_MAX_EVENT_AGE_MS;
  if (updatedAtMs < context.receivedAt - maxAge) return refuse("stale_event");
  if (updatedAtMs > context.receivedAt + FUTURE_TOLERANCE_MS) return refuse("malformed_request");
  const app = isRecord(value.app) ? value.app : undefined;
  const appId = decimalId(app?.id);
  const appSlug = typeof app?.slug === "string" && APP_SLUG.test(app.slug) ? app.slug : undefined;
  const fields: Record<string, string> = {
    repository,
    "check_suite.id": id,
    "check_suite.status": "completed",
    "check_suite.conclusion": conclusion,
    "check_suite.head_sha": headSha,
    "check_suite.updated_at": value.updated_at as string,
    ...(branch !== undefined ? { "check_suite.head_branch": branch } : {}),
    ...(appId !== undefined ? { "check_suite.app_id": appId } : {}),
    ...(appSlug !== undefined ? { "check_suite.app_slug": appSlug } : {}),
  };
  return { kind: "event", semanticKey, fields, updatedAtMs };
}

/** An issue names its repository only as an API URL; the pull request as `base.repo.full_name`. */
function itemRepository(resource: GitHubCreatedResource, value: Record<string, unknown>): string | undefined {
  if (resource === "pull_request") return repositoryName(isRecord(value.base) && isRecord(value.base.repo) ? value.base.repo.full_name : undefined);
  const url = boundedText(value.repository_url);
  return url?.startsWith(API_REPOSITORY_URL) ? repositoryName(url.slice(API_REPOSITORY_URL.length)) : undefined;
}

interface CreatedNormalizeOptions {
  repository?: string;
  /** True only when a webhook source has no configured repository allowlist. */
  allowAnyRepository?: boolean;
  receivedAt: number;
  maxEventAgeMs?: number;
  pullRequestAction?: GitHubPullRequestAction;
  /** Carry `pull_request.merged` when present as a boolean (and require it on `closed`). */
  includeMerged?: boolean;
  /** Optional webhook top-level `repository` object to cross-check against the item's repository. */
  envelopeRepository?: unknown;
}

export function normalizeCreated(
  resource: GitHubCreatedResource,
  item: unknown,
  context: CreatedNormalizeOptions,
): GitHubItemNormalization & { readonly occurredAtMs?: number } {
  const prAction = context.pullRequestAction ?? "opened";
  const value = isRecord(item) ? item : undefined;
  const id = decimalId(value?.id);
  const semanticKey = resource === "issue" ? issueSemanticKey(id ?? "invalid") : pullRequestSemanticKey(id ?? "invalid", prAction);
  const createdAtMs = parseCreatedAt(value?.created_at);
  const placed = itemNumber(value);
  const refuse = (reason: GitHubItemRefusalReason): GitHubItemNormalization => ({
    kind: "refused",
    reason,
    semanticKey,
    ...(placed === undefined ? {} : { number: placed }),
    ...(createdAtMs === undefined ? {} : { createdAtMs }),
  });
  const number = decimalId(value?.number);
  if (!value || !id || !number || placed === undefined || createdAtMs === undefined) return refuse("malformed_request");
  if (resource === "issue" && listedAsPullRequest(value)) return refuse("malformed_request");
  const repository = itemRepository(resource, value);
  if (!repository) return refuse("malformed_request");
  if (context.envelopeRepository !== undefined) {
    const envelopeName = repositoryName(isRecord(context.envelopeRepository) ? context.envelopeRepository.full_name : undefined);
    if (!envelopeName || !sameRepository(repository, envelopeName)) return refuse("malformed_request");
  }
  // The configured name is checked against the grammar before any case is folded.
  if (!context.allowAnyRepository && !sameRepository(repository, repositoryName(context.repository))) return refuse("wrong_repository");
  // Exact, never a prefix or a parse: a consumer may hand this URL on, so it
  // must point at this item in this repository and nowhere else. It is built
  // from GitHub's spelling of the name, which passed the grammar above.
  const htmlUrl = value.html_url === `https://github.com/${repository}/${resource === "issue" ? "issues" : "pull"}/${number}` ? value.html_url : undefined;
  const association = AUTHOR_ASSOCIATIONS.find((known) => known === value.author_association);
  if (!htmlUrl || !association) return refuse("malformed_request");
  const fields: Record<string, string> = {
    repository,
    [`${resource}.id`]: id,
    [`${resource}.number`]: number,
    [`${resource}.html_url`]: htmlUrl,
    [`${resource}.author_association`]: association,
    [`${resource}.created_at`]: value.created_at as string,
  };
  let occurredAtMs = createdAtMs;
  if (resource === "pull_request") {
    const base = isRecord(value.base) ? value.base : undefined;
    const head = isRecord(value.head) ? value.head : undefined;
    const headSha = typeof head?.sha === "string" && HEAD_SHA.test(head.sha) ? head.sha : undefined;
    const baseRepositoryId = decimalId(isRecord(base?.repo) ? base.repo.id : undefined);
    if (typeof value.draft !== "boolean" || typeof base?.ref !== "string" || !baseRepositoryId || !head || !headSha) return refuse("malformed_request");
    // A deleted fork carries null: absent is honest. Of the head repository only its id is read.
    // Its name is a phrase its owner wrote, and the owner is whoever opened the pull request.
    const headRepositoryId = head.repo === null ? undefined : decimalId(isRecord(head.repo) ? head.repo.id : undefined);
    if (head.repo !== null && headRepositoryId === undefined) return refuse("malformed_request");
    if (context.includeMerged) {
      if (value.merged !== undefined && typeof value.merged !== "boolean") return refuse("malformed_request");
      if (prAction === "closed" && typeof value.merged !== "boolean") return refuse("malformed_request");
      if (typeof value.merged === "boolean") fields["pull_request.merged"] = String(value.merged);
    }
    fields["pull_request.draft"] = String(value.draft);
    fields["pull_request.head_sha"] = headSha;
    if (headRepositoryId !== undefined) fields["pull_request.head_repository_id"] = headRepositoryId;
    // From another repository, or from one that is gone and cannot be shown to be this one.
    fields["pull_request.cross_repository"] = String(headRepositoryId !== baseRepositoryId);
    // The branch name is chosen by whoever may create a branch. Outside its
    // filter it is left out: the pull request is still real, and the event
    // says less rather than carrying text.
    const ref = baseRef(base.ref);
    if (ref !== undefined) fields["pull_request.base_ref"] = ref;
    if (prAction !== "opened") {
      const updatedAtMs = parseCreatedAt(value.updated_at);
      if (updatedAtMs === undefined) return refuse("malformed_request");
      occurredAtMs = updatedAtMs;
    }
  }
  const maxAge = context.maxEventAgeMs ?? DEFAULT_MAX_EVENT_AGE_MS;
  if (occurredAtMs < context.receivedAt - maxAge) return refuse("stale_event");
  if (occurredAtMs > context.receivedAt + FUTURE_TOLERANCE_MS) return refuse("malformed_request");
  return { kind: "event", semanticKey, number: placed, fields, createdAtMs, occurredAtMs };
}

/**
 * One REST issue to allow-listed fields, or a refusal. The title, body,
 * labels and every login are never read. Refusals: `malformed_request` for a
 * missing or invalid id, number, repository URL (one that does not name an
 * `owner/repo` included), page URL, author association or timestamp (one
 * that is no real date, or more than a day ahead of `receivedAt`, included),
 * or an item that is a pull request (it has a `pull_request` member);
 * `wrong_repository` when `repository_url` names another repository than
 * `repository`, compared without regard to case, or when `repository` is not
 * an `owner/repo` itself; `stale_event` when `created_at` is older than
 * `maxEventAgeMs`. Numbers are carried as canonical decimal strings, and
 * `repository` and the page URL in GitHub's spelling.
 */
export function normalizeGitHubIssue(
  issue: unknown,
  context: { repository: string; receivedAt: number; maxEventAgeMs?: number },
): GitHubItemNormalization {
  const n = normalizeCreated("issue", issue, context);
  if (n.kind === "refused") return n;
  return { kind: "event", semanticKey: n.semanticKey, number: n.number, fields: n.fields, createdAtMs: n.createdAtMs };
}

/**
 * One REST pull request (as the pulls endpoints return it) to allow-listed
 * fields, or a refusal. The title, body, labels, every `login`, the head
 * branch name and the head repository's name are never read: the person
 * opening it chooses them. Refusals: `malformed_request` for a missing or
 * invalid id, number, base repository name or id, page URL, author
 * association, draft flag, head SHA, head repository id or timestamp, or a
 * base branch of the wrong type; `wrong_repository` when
 * `base.repo.full_name` names another repository than `repository`,
 * compared without regard to case, or when `repository` is not an
 * `owner/repo` itself; `stale_event` when `created_at` is older than
 * `maxEventAgeMs`. `draft` is carried as `"true"` or `"false"`.
 *
 * Of the head repository the event says two things, neither of them text:
 * `pull_request.head_repository_id`, GitHub's number for it, left out when
 * the fork was deleted; and `pull_request.cross_repository`, `"true"` when
 * that id is not the base repository's or the head repository is gone.
 * `pull_request.base_ref` is left out when the branch name does not pass a
 * conservative filter (letters, digits, `.`, `_`, `-` and `/`; at most 100
 * characters; no `..`, `//`, trailing `/` or `.lock`).
 */
export function normalizeGitHubPullRequest(
  pullRequest: unknown,
  context: { repository: string; receivedAt: number; maxEventAgeMs?: number },
): GitHubItemNormalization {
  const n = normalizeCreated("pull_request", pullRequest, context);
  if (n.kind === "refused") return n;
  return { kind: "event", semanticKey: n.semanticKey, number: n.number, fields: n.fields, createdAtMs: n.createdAtMs };
}

/**
 * Normalize one authenticated GitHub webhook delivery (`X-GitHub-Event` plus
 * parsed JSON body) into the same event name, semantic `dedupKey`, and
 * allow-listed fields as `github-poll`, or a closed refusal.
 */
export function normalizeGitHubWebhookDelivery(
  eventType: string,
  payload: unknown,
  context: {
    repository?: string;
    events?: readonly GitHubWebhookEventType[];
    receivedAt: number;
    maxEventAgeMs?: number;
  },
): GitHubWebhookNormalization {
  const allowedEvents = context.events ?? GITHUB_WEBHOOK_EVENTS;
  if (!(GITHUB_WEBHOOK_EVENTS as readonly string[]).includes(eventType) || !(allowedEvents as readonly string[]).includes(eventType)) {
    return { kind: "refused", reason: "unsupported_event" };
  }
  if (!isRecord(payload)) return { kind: "refused", reason: "malformed_request" };
  const action = payload.action;
  if (typeof action !== "string") return { kind: "refused", reason: "malformed_request" };
  const baseContext = {
    ...(context.repository !== undefined ? { repository: context.repository } : { allowAnyRepository: true }),
    receivedAt: context.receivedAt,
    ...(context.maxEventAgeMs !== undefined ? { maxEventAgeMs: context.maxEventAgeMs } : {}),
  };

  if (eventType === "workflow_run") {
    if (!(GITHUB_WORKFLOW_RUN_ACTIONS as readonly string[]).includes(action)) {
      return { kind: "refused", reason: "unsupported_event" };
    }
    const runAction = action as GitHubWorkflowRunAction;
    const n = normalizeWorkflowRunInternal(payload.workflow_run, {
      ...baseContext,
      action: runAction,
      envelopeRepository: payload.repository,
      envelopeWorkflowPath: isRecord(payload.workflow) ? payload.workflow.path : undefined,
      strictRepositoryGrammar: true,
    });
    if (n.kind === "refused") return { kind: "refused", reason: n.reason, semanticKey: n.semanticKey };
    return { kind: "event", name: `workflow_run.${runAction}`, semanticKey: n.semanticKey, fields: n.fields, occurredAtMs: n.updatedAtMs };
  }

  if (eventType === "check_suite") {
    if (!(GITHUB_CHECK_SUITE_ACTIONS as readonly string[]).includes(action)) {
      return { kind: "refused", reason: "unsupported_event" };
    }
    const n = normalizeGitHubCheckSuite(payload.check_suite, payload.repository, baseContext);
    if (n.kind === "refused") return { kind: "refused", reason: n.reason, semanticKey: n.semanticKey };
    return { kind: "event", name: CHECK_SUITE_COMPLETED, semanticKey: n.semanticKey, fields: n.fields, occurredAtMs: n.updatedAtMs };
  }

  if (eventType === "pull_request") {
    if (!(GITHUB_PULL_REQUEST_ACTIONS as readonly string[]).includes(action)) {
      return { kind: "refused", reason: "unsupported_event" };
    }
    const prAction = action as GitHubPullRequestAction;
    if (payload.number !== undefined && (!isRecord(payload.pull_request) || payload.number !== payload.pull_request.number)) {
      return { kind: "refused", reason: "malformed_request" };
    }
    const n = normalizeCreated("pull_request", payload.pull_request, {
      ...baseContext,
      pullRequestAction: prAction,
      includeMerged: true,
      ...(payload.repository !== undefined ? { envelopeRepository: payload.repository } : {}),
    });
    if (n.kind === "refused") return { kind: "refused", reason: n.reason, semanticKey: n.semanticKey };
    return {
      kind: "event",
      name: `pull_request.${prAction}`,
      semanticKey: n.semanticKey,
      fields: n.fields,
      occurredAtMs: n.occurredAtMs ?? n.createdAtMs,
    };
  }

  // eventType === "issues"
  if (!(GITHUB_ISSUE_ACTIONS as readonly string[]).includes(action)) {
    return { kind: "refused", reason: "unsupported_event" };
  }
  const n = normalizeCreated("issue", payload.issue, {
    ...baseContext,
    ...(payload.repository !== undefined ? { envelopeRepository: payload.repository } : {}),
  });
  if (n.kind === "refused") return { kind: "refused", reason: n.reason, semanticKey: n.semanticKey };
  return { kind: "event", name: ISSUE_OPENED, semanticKey: n.semanticKey, fields: n.fields, occurredAtMs: n.createdAtMs };
}
