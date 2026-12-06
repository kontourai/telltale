import { SourceError, type SourceApi, type SourceType } from "../source-type.js";
import { types } from "node:util";
import { harmless, isRecord, parseDuration } from "../util.js";

/**
 * GitHub workflow runs, new issues and new pull requests, polled. Needs no
 * inbound route.
 *
 * Three layers, so a consumer with its own scheduler and ledger can take only
 * what it needs:
 *
 * - {@link normalizeGitHubWorkflowRun}, {@link normalizeGitHubIssue} and
 *   {@link normalizeGitHubPullRequest}: one REST object to allow-listed
 *   string fields, or a closed refusal. Free text written by whoever triggered
 *   the run or opened the item (titles, bodies, labels, commit messages, actor
 *   names, a head branch name) is never read.
 * - {@link listGitHubWorkflowRuns} and {@link githubPollStep}: one bounded
 *   listing, and the pure cursor arithmetic over it (overlap, partial pages,
 *   freshness), ordered on `updated_at`. {@link listGitHubIssues},
 *   {@link listGitHubPullRequests} and {@link githubCreatedPollStep} are the
 *   same for issues and pull requests, cursored on the item number GitHub
 *   assigns: an undefined cursor is a baseline that reports nothing, and
 *   every number after it is classified in ascending order, so nothing is
 *   inferred from a listing's order and nothing is skipped.
 * - {@link githubPollSourceType}: the source, which runs them on the host's
 *   poll and applies the delivery rules (first look is the starting point,
 *   an unchanged look does nothing, a failed look backs off).
 */

export const WORKFLOW_RUN_COMPLETED = "workflow_run.completed";
export const ISSUE_OPENED = "issue.opened";
export const PULL_REQUEST_OPENED = "pull_request.opened";

/** Fields a normalized run may carry. Matchers and episode keys can name only these. */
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

export type GitHubRunRefusalReason = "malformed_request" | "wrong_repository" | "stale_event";

/** Listing lag tolerated behind the cursor before a run counts as seen. */
export const CURSOR_OVERLAP_MS = 10 * 60 * 1000;
/** Runs older than this are refused as `stale_event`. */
export const DEFAULT_MAX_EVENT_AGE_MS = 72 * 60 * 60 * 1000;
export const GITHUB_RUNS_PER_PAGE = 20;
export const MAX_PINNED_WORKFLOW_FILES = 4;
const MAX_FIELD_LENGTH = 256;
const MAX_LISTING_BYTES = 1024 * 1024;
const MAX_PER_PAGE = 30;
const REQUEST_DEADLINE_MS = 10_000;
const MIN_INTERVAL_MS = 60_000;
const MAX_INTERVAL_MS = 86_400_000;

const HEAD_SHA = /^[0-9a-f]{40}$/;
const POSITIVE_INTEGER = /^[1-9][0-9]{0,15}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the class names the refused characters.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** GitHub REST timestamps: second-precision UTC. */
const GITHUB_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/;
const WORKFLOW_FILE = /^[A-Za-z0-9_.-]{1,100}\.ya?ml$/;

export type GitHubRunNormalization =
  | Readonly<{ kind: "event"; semanticKey: string; fields: Readonly<Record<string, string>>; updatedAtMs: number }>
  | Readonly<{ kind: "refused"; reason: GitHubRunRefusalReason; semanticKey: string; updatedAtMs?: number }>;

const boundedText = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_FIELD_LENGTH && !CONTROL.test(value) ? value : undefined;

const decimalId = (value: unknown): string | undefined => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return undefined;
  const text = String(value);
  return POSITIVE_INTEGER.test(text) ? text : undefined;
};

const parseTimestamp = (value: unknown): number | undefined => {
  if (typeof value !== "string" || !GITHUB_TIMESTAMP.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
};

/** Source-independent identity: a run seen by poll or by push is one key. */
export const workflowRunSemanticKey = (id: string, attempt: string) => `workflow_run:${id}:${attempt}:completed`;

const HEAD_REPOSITORY_OWNER = /^[A-Za-z0-9_-]{1,39}$/;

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
  const value = isRecord(run) ? run : undefined;
  const id = decimalId(value?.id);
  const attempt = decimalId(value?.run_attempt);
  const semanticKey = workflowRunSemanticKey(id ?? "invalid", attempt ?? "invalid");
  const updatedAtMs = parseTimestamp(value?.updated_at);
  const refuse = (reason: GitHubRunRefusalReason): GitHubRunNormalization => ({
    kind: "refused",
    reason,
    semanticKey,
    ...(updatedAtMs === undefined ? {} : { updatedAtMs }),
  });
  if (!value || !id || !attempt || updatedAtMs === undefined) return refuse("malformed_request");
  if (value.status !== "completed") return refuse("malformed_request");
  // Read as 0.1.1 reads it. The object the name came from is kept: it is the one proof is asked of.
  let polled: unknown;
  // biome-ignore lint/suspicious/noAssignInExpressions: the second read is the one whose name is used.
  const repository = boundedText(isRecord(value.repository) ? (polled = value.repository).full_name : undefined);
  if (!repository) return refuse("malformed_request");
  if (!sameRunRepository(repository, context.repository)) return refuse("wrong_repository");
  const conclusion = boundedText(value.conclusion);
  const event = boundedText(value.event);
  const workflowPath = boundedText(value.path);
  const headSha = typeof value.head_sha === "string" && HEAD_SHA.test(value.head_sha) ? value.head_sha : undefined;
  // Exact, never a prefix or a parse: a consumer may hand this URL on, so it
  // must point at this run in this repository and nowhere else.
  const htmlUrl = value.html_url === `https://github.com/${repository}/actions/runs/${id}` ? value.html_url : undefined;
  if (!conclusion || !event || !workflowPath || !headSha || !htmlUrl) return refuse("malformed_request");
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
    "run.conclusion": conclusion,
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

export type GitHubWorkflowRunListing =
  /** `partial`: the page is full, so runs older than it may exist; `githubPollStep` decides whether that matters. */
  | Readonly<{ kind: "runs"; runs: readonly unknown[]; partial: boolean }>
  | Readonly<{ kind: "failed"; outcome: "unauthorized" | "unavailable"; detail: string }>;

export type GitHubFetch = (input: string, init: RequestInit) => Promise<Response>;

/**
 * One page of completed workflow runs, bounded in size and time. Never
 * paginates: a full page (as many runs as were asked for) is `partial`, a
 * shorter one is not; the response's `total_count` and `Link` header are not
 * read, because `total_count` counts every run of the repository, not the page. A redirect,
 * an oversized or malformed response, or a timeout is `unavailable`; 401, and
 * a 403 that is not a rate limit, are `unauthorized`. The token is sent only
 * to api.github.com and never appears in the result.
 */
export async function listGitHubWorkflowRuns(input: {
  repository: string;
  workflowFile?: string;
  token?: string;
  perPage?: number;
  signal?: AbortSignal;
  fetch?: GitHubFetch;
}): Promise<GitHubWorkflowRunListing> {
  const [owner, repo, extra] = input.repository.split("/");
  if (!owner || !repo || extra !== undefined || !NAME.test(owner) || !NAME.test(repo)) throw new Error("repository must be owner/repo");
  if (input.workflowFile !== undefined && !WORKFLOW_FILE.test(input.workflowFile)) throw new Error("workflow file must be a .yml or .yaml file name");
  const perPage = input.perPage ?? GITHUB_RUNS_PER_PAGE;
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > MAX_PER_PAGE) throw new RangeError("perPage out of range");
  const fetcher = input.fetch ?? (globalThis.fetch as GitHubFetch);
  const signal = AbortSignal.any([AbortSignal.timeout(REQUEST_DEADLINE_MS), ...(input.signal ? [input.signal] : [])]);
  const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions`;
  const path = input.workflowFile ? `${base}/workflows/${encodeURIComponent(input.workflowFile)}/runs` : `${base}/runs`;
  const failed = (outcome: "unauthorized" | "unavailable", detail: string): GitHubWorkflowRunListing => ({ kind: "failed", outcome, detail });
  try {
    const response = await fetcher(`${path}?status=completed&per_page=${perPage}`, {
      method: "GET",
      redirect: "error",
      signal,
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "telltale",
        ...(input.token ? { Authorization: `Bearer ${input.token}` } : {}),
      },
    });
    if (response.redirected || response.type === "opaqueredirect") return failed("unavailable", "GitHub answered with a redirect");
    if (response.status === 401) return failed("unauthorized", "GitHub did not accept the credential");
    if (response.status === 403) {
      const limited = response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after");
      return limited ? failed("unavailable", "GitHub rate limit") : failed("unauthorized", "GitHub did not accept the credential");
    }
    if (response.status === 404 || response.status === 410) return failed("unavailable", "the repository or workflow is unavailable");
    if (!response.ok) return failed("unavailable", `GitHub answered HTTP ${response.status}`);
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (!Number.isFinite(declared) || declared > MAX_LISTING_BYTES) return failed("unavailable", "GitHub response too large");
    const reader = response.body?.getReader();
    if (!reader) return failed("unavailable", "GitHub response had no body");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_LISTING_BYTES) {
        await reader.cancel().catch(() => {});
        return failed("unavailable", "GitHub response too large");
      }
      chunks.push(next.value);
    }
    let value: unknown;
    try {
      value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return failed("unavailable", "GitHub response was not JSON");
    }
    const runs = isRecord(value) ? value.workflow_runs : undefined;
    if (!Array.isArray(runs) || runs.length > perPage) {
      return failed("unavailable", "GitHub workflow run response was incomplete");
    }
    return { kind: "runs", runs, partial: runs.length === perPage };
  } catch (error) {
    return failed("unavailable", error instanceof Error && error.name === "TimeoutError" ? "GitHub request timed out" : "GitHub request failed");
  }
}

/** Cursor state of one polled repository. */
export interface GitHubPollCursor {
  /** Newest accepted `updated_at` a complete poll processed (epoch ms). */
  cursorMs?: number;
}

export type GitHubPollObservation = GitHubRunNormalization;

export interface GitHubPollStep {
  outcome: "ok" | "partial" | "unauthorized" | "unavailable";
  /** Every valid fresh run on the page, and the refused rows the cursor has not passed, oldest first. */
  observations: GitHubPollObservation[];
  /**
   * The cursor to keep: after every look that did not fail, `partial` or not,
   * the newest of the previous cursor, the newest accepted run and the
   * freshness bound. A number, and never lower than before. Unchanged on a
   * failed look.
   */
  cursor: GitHubPollCursor;
}

/**
 * The pure part of one poll: given the listings and the previous cursor,
 * which runs to look at and where the cursor goes next.
 *
 * A page is the newest-created completed runs, and the cursor is a time on
 * `updated_at`, so a fresh run can show up late with a time before the cursor
 * (an older run exposed by a deletion, one that finished after a newer one).
 * The cursor therefore never hides a fresh run: every valid run on the page
 * inside the freshness bound is returned as an `event` observation, every look
 * it is there, and the consumer decides on its key whether it is new. Dedupe on
 * the key for as long as you can. The cursor leaves out only a refused row
 * (stale, malformed, another repository) older than `cursor - CURSOR_OVERLAP_MS`,
 * so it is not refused on every poll.
 *
 * After every look that did not fail the cursor is the newest of the previous
 * cursor, the newest accepted run and `observedAt - maxEventAgeMs`: store it
 * after `ok` and after `partial`. A refused run never moves it. A failed look
 * keeps it.
 *
 * `partial` describes this look only: some page is full and its oldest run is
 * newer than both the previous cursor and the freshness bound, so fresh runs
 * the poll has not seen may lie beyond the page. The cursor moves on anyway:
 * holding it only repeated `partial`. Any other listing is complete,
 * including the first poll of an established repository (a full page that
 * reaches past the bound).
 */
export function githubPollStep(input: {
  listings: readonly GitHubWorkflowRunListing[];
  cursor: GitHubPollCursor | undefined;
  repository: string;
  /** When the response was observed; runs are checked against this time. */
  observedAt: number;
  maxEventAgeMs?: number;
}): GitHubPollStep {
  const previous = input.cursor ?? {};
  const failed = input.listings.find((l) => l.kind === "failed");
  if (failed?.kind === "failed") return { outcome: failed.outcome, observations: [], cursor: previous };
  const maxEventAgeMs = input.maxEventAgeMs ?? DEFAULT_MAX_EVENT_AGE_MS;
  const updatedAtOf = (run: unknown) => {
    const ms = isRecord(run) && typeof run.updated_at === "string" ? Date.parse(run.updated_at) : Number.NaN;
    return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
  };
  // Oldest first, so a consumer opening an episode opens it on the first failing run.
  const runs = input.listings.flatMap((l) => (l.kind === "runs" ? l.runs : [])).sort((a, b) => updatedAtOf(a) - updatedAtOf(b));
  const skipBelow = previous.cursorMs === undefined ? Number.NEGATIVE_INFINITY : previous.cursorMs - CURSOR_OVERLAP_MS;
  const observations: GitHubPollObservation[] = [];
  let newest = Number.NEGATIVE_INFINITY;
  for (const run of runs) {
    const n = normalizeGitHubWorkflowRun(run, { repository: input.repository, receivedAt: input.observedAt, maxEventAgeMs });
    // A fresh, valid run is never left out: only a refused row the cursor has passed.
    if (n.kind === "refused" && n.updatedAtMs !== undefined && n.updatedAtMs < skipBelow) continue;
    observations.push(n);
    // A refused (e.g. future-dated) run never moves the cursor.
    if (n.kind === "event") newest = Math.max(newest, n.updatedAtMs);
  }
  // A page that may hold more leaves unseen runs beyond it only while its oldest run is
  // newer than everything already settled: the cursor, and the freshness bound, below
  // which a run is refused as stale anyway.
  const settled = Math.max(previous.cursorMs ?? Number.NEGATIVE_INFINITY, input.observedAt - maxEventAgeMs);
  const reachesBack = (l: GitHubWorkflowRunListing) => l.kind === "runs" && Math.min(...l.runs.map(updatedAtOf)) <= settled;
  const partial = input.listings.some((l) => l.kind === "runs" && l.partial && !reachesBack(l));
  return {
    outcome: partial ? "partial" : "ok",
    observations,
    cursor: { cursorMs: Math.max(settled, newest) },
  };
}

// ---- New issues and new pull requests ---------------------------------------

/** The resources reported when they are opened. */
export type GitHubCreatedResource = "issue" | "pull_request";

/** Fields a normalized issue may carry. Matchers can name only these. */
export const GITHUB_ISSUE_FIELDS = [
  "repository",
  "issue.id",
  "issue.number",
  "issue.html_url",
  "issue.author_association",
  "issue.created_at",
] as const;

/** Fields a normalized pull request may carry. Matchers can name only these. */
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

export type GitHubItemRefusalReason = GitHubRunRefusalReason;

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

/** What a poll hands on for one number: a normalization that always says which number it is. */
export type GitHubItemObservation = GitHubItemNormalization & { readonly number: number };

/**
 * Source-independent identity, built from GitHub's global id (not the
 * per-repository number): a webhook `issues` delivery with action `opened`
 * carries the same `issue.id`, so poll and push give one key.
 */
export const issueSemanticKey = (id: string) => `issue:${id}:opened`;
/** As {@link issueSemanticKey}, from the `pull_request.id` a `pull_request` delivery carries. */
export const pullRequestSemanticKey = (id: string) => `pull_request:${id}:opened`;

/** GitHub's closed set: how the author relates to the repository. Anything else is refused. */
const AUTHOR_ASSOCIATIONS = ["COLLABORATOR", "CONTRIBUTOR", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "MANNEQUIN", "MEMBER", "NONE", "OWNER"];
const API_REPOSITORY_URL = "https://api.github.com/repos/";

/** The first page of a listing: GitHub's largest, so it serves as many numbers as one request can. */
const ITEMS_PER_PAGE = 100;
/**
 * The allowance of calls one poll may make for single numbers and for the
 * pulls page, in the walk and above the top together, and how many numbers
 * in a row above the top must be nothing before the search there ends.
 *
 * It counts calls, not numbers: a number the newest page holds costs none,
 * and a pull request neither page holds costs two (its number, then its
 * description). The page, the reads that confirm the top (three at most)
 * and the read of the repository are outside it.
 *
 * GitHub allows 5,000 requests an hour with a token and 60 without. A source
 * polls every five minutes by default, twelve times an hour.
 *
 * - With a token: 30 calls, and 10 in a row above the top. A quiet poll is
 *   the page and those 10: 11 requests, 132 an hour. A poll that uses the
 *   whole allowance is the page, one read to confirm the top, the 30, and
 *   the repository: 33. The most a poll can ask is 35: two more reads for
 *   the top. Ten in a row, because runs of five numbers that are not items
 *   were seen in a busy repository.
 * - Without one: 2 calls, and 1 above the top. A quiet poll is 2 requests,
 *   24 an hour. A poll that uses the allowance is 5 requests, so catching up
 *   through every poll of an hour is 60, all GitHub allows. The most a poll
 *   can ask is 7, which sustained would be past that: GitHub then refuses,
 *   and the poll is `unavailable`.
 *
 * Past the allowance the poll stops and the next one goes on from there:
 * nothing is skipped.
 */
const DIRECT_READS_WITH_TOKEN = 30;
const DIRECT_READS_WITHOUT_TOKEN = 2;
const PROBES_WITH_TOKEN = 10;
const PROBES_WITHOUT_TOKEN = 1;
/** How many of the page's highest numbers are asked about before no row of the page is believed above the watermark. */
const TOP_CONFIRMATIONS = 3;
/**
 * Issue and pull request objects carry their body (up to 65,536 characters,
 * as much as six bytes each once encoded) and cannot be asked for without
 * it. The bounds cover a full page of the largest bodies, and one largest
 * item with room to spare, so a few long issues cannot make every later poll
 * fail.
 */
const MAX_ITEM_PAGE_BYTES = 64 * 1024 * 1024;
const MAX_ITEM_BYTES = 2 * 1024 * 1024;
/**
 * How far ahead of the caller's clock a creation time may lie. Further is
 * not a clock running slow but a value that cannot be right.
 */
const FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;

const REPOSITORY_PART = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * A GitHub `owner/repo`: two parts of letters, digits, `.`, `_` and `-`, at
 * most 100 each, neither of them `.` or `..`. For the repository a caller
 * configures for issues and pull requests, and for the name GitHub returns
 * of it: anything else is not a repository name, so no URL is built from it
 * and it never reaches an event.
 */
function repositoryName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const [owner, repo, extra] = value.split("/");
  if (owner === undefined || repo === undefined || extra !== undefined) return undefined;
  for (const part of [owner, repo]) if (!REPOSITORY_PART.test(part) || part === "." || part === "..") return undefined;
  return value;
}

/**
 * GitHub names are case-insensitive and it answers with its own casing
 * whatever was asked. Both names passed the grammar first, so only ASCII
 * letters are ever folded.
 */
const sameRepository = (canonical: string, configured: string | undefined) =>
  configured !== undefined && canonical.toLowerCase() === configured.toLowerCase();

/** A GitHub timestamp that names a real instant: `Date.parse` alone rolls 31 February over into March. */
function parseCreatedAt(value: unknown): number | undefined {
  const ms = parseTimestamp(value);
  return ms !== undefined && new Date(ms).toISOString().slice(0, 19) === (value as string).slice(0, 19) ? ms : undefined;
}

/** An item's number in the repository, when it can serve as one. */
const itemNumber = (item: unknown): number | undefined =>
  isRecord(item) && typeof item.number === "number" && Number.isSafeInteger(item.number) && item.number >= 1 ? item.number : undefined;

/**
 * The issues endpoints return pull requests too, marked by a `pull_request`
 * member. Such an item is not an issue.
 */
const listedAsPullRequest = (item: unknown): boolean => isRecord(item) && Object.hasOwn(item, "pull_request");

/**
 * A base branch name as an event may carry it: letters, digits, `.`, `_`,
 * `-` and `/`, starting with a letter or digit, at most 100 characters,
 * with no `..` or `//` and no `.lock` or `/` at the end. A conservative
 * filter, not Git's rule for a ref: Git allows far more, and whoever may
 * create a branch chooses its name, so a name outside the filter is left
 * out rather than passed on.
 */
const BASE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const baseRef = (value: string): string | undefined =>
  BASE_REF.test(value) && !value.includes("..") && !value.includes("//") && !value.endsWith(".lock") && !value.endsWith("/") ? value : undefined;

/** An issue names its repository only as an API URL; the pull request as `base.repo.full_name`. */
function itemRepository(resource: GitHubCreatedResource, value: Record<string, unknown>): string | undefined {
  if (resource === "pull_request") return repositoryName(isRecord(value.base) && isRecord(value.base.repo) ? value.base.repo.full_name : undefined);
  const url = boundedText(value.repository_url);
  return url?.startsWith(API_REPOSITORY_URL) ? repositoryName(url.slice(API_REPOSITORY_URL.length)) : undefined;
}

function normalizeCreated(
  resource: GitHubCreatedResource,
  item: unknown,
  context: { repository: string; receivedAt: number; maxEventAgeMs?: number },
): GitHubItemNormalization {
  const value = isRecord(item) ? item : undefined;
  const id = decimalId(value?.id);
  const semanticKey = (resource === "issue" ? issueSemanticKey : pullRequestSemanticKey)(id ?? "invalid");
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
  // The configured name is checked against the grammar before any case is folded.
  if (!sameRepository(repository, repositoryName(context.repository))) return refuse("wrong_repository");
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
  }
  const maxAge = context.maxEventAgeMs ?? DEFAULT_MAX_EVENT_AGE_MS;
  if (createdAtMs < context.receivedAt - maxAge) return refuse("stale_event");
  if (createdAtMs > context.receivedAt + FUTURE_TOLERANCE_MS) return refuse("malformed_request");
  return { kind: "event", semanticKey, number: placed, fields, createdAtMs };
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
  return normalizeCreated("issue", issue, context);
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
  return normalizeCreated("pull_request", pullRequest, context);
}

/**
 * Where an issue or pull request poll stands, for one stream of one
 * repository: every number at or below the watermark has been classified,
 * and if it was an item of this stream it has been handed on. Store it
 * whole, as returned, per source and stream. It is plain JSON.
 */
export interface GitHubCreatedPollCursor {
  resource: GitHubCreatedResource;
  /** The configured `owner/repo`, lower-cased. */
  repository: string;
  /**
   * GitHub's id of the repository the watermark was counted in. A name can
   * be given to another repository (deleted and created again, renamed over);
   * the id cannot, and numbers start again in a new one.
   */
  repositoryId: number;
  /** 0 for a repository with no items. */
  watermark: number;
}

const CURSOR_KEYS = ["repository", "repositoryId", "resource", "watermark"];

/**
 * The values of a plain record's own members, or undefined when it is not
 * one: not an object, a proxy, an array, an instance of anything, or holding
 * a member that is not plain, enumerable data. The proxy check comes before
 * anything that could run a trap (a revoked proxy throws on the least
 * touch), and only property descriptors are read, so no getter is ever run.
 * Enumerable, because a member that does not enumerate is lost the moment
 * the record is written as JSON.
 */
function plainMembers(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || types.isProxy(value) || Array.isArray(value)) return undefined;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length) return undefined;
  const members: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) return undefined;
    members[key] = descriptor.value;
  }
  return members;
}

const positiveInteger = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined);

/**
 * A stored cursor, checked in full. Anything that is not exactly a cursor
 * for this stream of this repository is `invalid`, never "no cursor": only
 * `undefined` starts a baseline. The result is a fresh plain record; the
 * value passed in is neither kept nor written to.
 */
function checkedCursor(cursor: unknown, resource: GitHubCreatedResource, repository: string): GitHubCreatedPollCursor | "invalid" {
  const members = plainMembers(cursor, CURSOR_KEYS);
  if (members === undefined || members.resource !== resource) return "invalid";
  const stored = repositoryName(members.repository);
  if (stored === undefined || stored.toLowerCase() !== repository.toLowerCase()) return "invalid";
  const repositoryId = positiveInteger(members.repositoryId);
  const watermark = members.watermark;
  if (repositoryId === undefined || typeof watermark !== "number" || !Number.isSafeInteger(watermark) || watermark < 0) return "invalid";
  // -0 is a safe integer that is not below 0, and JSON writes it as 0: it is taken for 0, so a cursor always equals what comes back from storing it.
  return { resource, repository: repository.toLowerCase(), repositoryId, watermark: watermark === 0 ? 0 : watermark };
}

/**
 * The cursor to store once `observation` has been durably handled: the same
 * stream and repository, with the watermark at the observation's number.
 * Observations come lowest number first, so storing this after each one
 * keeps the stored watermark at the last number that is done; if handling
 * one fails, the next poll starts again at exactly that one. After the last
 * observation, store the step's own cursor: it also covers the numbers that
 * were not items.
 */
export function githubCreatedCursorAfter(cursor: GitHubCreatedPollCursor, observation: GitHubItemObservation): GitHubCreatedPollCursor {
  return { resource: cursor.resource, repository: cursor.repository, repositoryId: cursor.repositoryId, watermark: observation.number };
}

type GitHubListingFailure = Readonly<{ kind: "failed"; outcome: "unauthorized" | "unavailable"; detail: string }>;
const listingFailed = (outcome: "unauthorized" | "unavailable", detail: string): GitHubListingFailure => ({ kind: "failed", outcome, detail });

/**
 * What GitHub said about one number.
 *
 * - `issue`, `pull_request`: it is one. `item` is the row, cut down to the
 *   members the normalizers read; it is left out when the stream has no use
 *   for it (a pull request on the issue stream, an issue on the pull request
 *   stream).
 * - `nothing`: GitHub answered that no issue or pull request has this number
 *   here (404, 410 or 301): never assigned, a discussion, deleted,
 *   transferred away.
 * - `unreadable`: GitHub answered 200 with something that is not the item
 *   of this number.
 */
export type GitHubNumberReading =
  | Readonly<{ number: number; found: "issue" | "pull_request"; item?: unknown }>
  | Readonly<{ number: number; found: "nothing" | "unreadable" }>;

export type GitHubItemListing =
  | Readonly<{
      kind: "items";
      /** The highest number GitHub was found to hold an item at: on the newest page, confirmed by a read of that number, or above it. 0 when there is none. */
      top: number;
      /** One reading for each number from the cursor's watermark upward, in order and without a hole, as far as the reading got and never beyond `top`. Empty at the baseline. */
      numbers: readonly GitHubNumberReading[];
      /** GitHub's id of the repository, read by name after everything else. Present whenever the readings would move a cursor, at the baseline, and when `top` is below the watermark. */
      repositoryId?: number;
      /** Why the reading ended early: the allowance of calls was spent, or a request failed. */
      stopped?: "budget" | "unauthorized" | "unavailable";
      /** With a failed request: which one, in fixed words. */
      detail?: string;
    }>
  | GitHubListingFailure;

/** What a listed member becomes when it is not the plain value it should be. No normalizer accepts it anywhere. */
const MALFORMED: readonly never[] = Object.freeze([]);
const member = (record: Record<string, unknown>, key: string): unknown => (Object.hasOwn(record, key) ? record[key] : undefined);
const plain = (value: unknown): unknown =>
  value === undefined || typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : MALFORMED;

/**
 * `base` or `head`: its one plain member and its repository. Of the base
 * repository the name and id are kept; of the head repository only the id,
 * so no name its owner chose is held anywhere. A deleted fork is
 * `repo: null` and stays so.
 */
function projectedSide(value: unknown, key: "ref" | "sha"): unknown {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return MALFORMED;
  const repo = member(value, "repo");
  const id = isRecord(repo) ? { id: plain(member(repo, "id")) } : undefined;
  const projectedRepo =
    repo === undefined || repo === null ? repo : id === undefined ? MALFORMED : key === "ref" ? { ...id, full_name: plain(member(repo as Record<string, unknown>, "full_name")) } : id;
  return key === "ref" ? { ref: plain(member(value, "ref")), repo: projectedRepo } : { sha: plain(member(value, "sha")), repo: projectedRepo };
}

/**
 * What the normalizers read of an item, and nothing else: each member
 * copied by name, and only when it is a string, number or boolean. The body,
 * title, labels and people are dropped as each answer arrives, and a member
 * of any other shape (an object where a number belongs) becomes one fixed
 * marker, so nothing GitHub nests there is kept.
 */
function projected(item: unknown): unknown {
  if (!isRecord(item)) return MALFORMED;
  return {
    id: plain(member(item, "id")),
    number: plain(member(item, "number")),
    created_at: plain(member(item, "created_at")),
    html_url: plain(member(item, "html_url")),
    author_association: plain(member(item, "author_association")),
    repository_url: plain(member(item, "repository_url")),
    draft: plain(member(item, "draft")),
    ...(Object.hasOwn(item, "pull_request") ? { pull_request: true } : {}),
    base: projectedSide(member(item, "base"), "ref"),
    head: projectedSide(member(item, "head"), "sha"),
  };
}

type GitHubAnswer = Readonly<{ kind: "json"; value: unknown }> | Readonly<{ kind: "absent" }> | GitHubListingFailure;

/**
 * One GET to api.github.com for the item listers, answered within the
 * deadline or not at all.
 *
 * The request and every read of its body race the caller's signal and the
 * deadline. When either fires the body is cancelled without waiting for the
 * cancel to settle, and the answer is `unavailable`: a response whose body
 * never ends, or never starts, cannot hold a poll. A response that arrives
 * after the signal fired is cancelled before a reader is taken. A reader
 * that was taken is released on every path: after a completed read, and
 * after the cancel (which is not waited for) on an abort, at the deadline
 * and over the bound. The deadline's timer is cleared on every path. So
 * nothing of this function's is left reading, locked or ticking. A transport
 * that ignores the signal may still keep its own request open; that is the
 * transport's, and its late response is cancelled when it arrives.
 *
 * Only a 200's body is read. A 401 is `unauthorized`. Every other status is
 * `unavailable`, named by its number and by what was asked for (`what`),
 * and by nothing the response said; except that for one number
 * (`absent: true`) a 404, 410 or 301 is GitHub's answer that the number is
 * not an item here. Redirects are not followed, so the token goes nowhere a
 * response names.
 */
async function askGitHub(
  url: string,
  input: { token?: string; signal?: AbortSignal; fetch?: GitHubFetch },
  options: { maxBytes: number; absent: boolean; what: string },
): Promise<GitHubAnswer> {
  const { what } = options;
  const incomplete = () => listingFailed("unavailable", `the request for ${what} did not complete`);
  const fetcher = input.fetch ?? (globalThis.fetch as GitHubFetch);
  if (input.signal?.aborted) return incomplete();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), REQUEST_DEADLINE_MS);
  const signal = AbortSignal.any([deadline.signal, ...(input.signal ? [input.signal] : [])]);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let giveUp: () => void = () => {};
  /** Lets go of the body. After a cancel no read is pending, so this never throws for a stream; a reader that will not let go is not waited for. */
  const release = () => {
    try {
      reader?.releaseLock();
    } catch {
      // Nothing to do: the read is over either way.
    }
  };
  const givenUp = new Promise<GitHubAnswer>((resolve) => {
    giveUp = () => {
      // Not awaited: a stream that will not cancel must not be waited for either.
      void reader?.cancel().catch(() => {});
      release();
      resolve(deadline.signal.aborted ? listingFailed("unavailable", `GitHub did not answer in time for ${what}`) : incomplete());
    };
  });
  signal.addEventListener("abort", giveUp, { once: true });
  const answered = (async (): Promise<GitHubAnswer> => {
    const response = await fetcher(url, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "telltale",
        ...(input.token ? { Authorization: `Bearer ${input.token}` } : {}),
      },
    });
    const { status } = response;
    // Too late, or not a 200: nothing in the body is needed. It is cancelled, never read, and no reader is taken.
    if (signal.aborted || status !== 200) {
      void response.body?.cancel().catch(() => {});
      if (signal.aborted) return incomplete();
      if (status === 401) return listingFailed("unauthorized", `GitHub did not accept the credential for ${what}`);
      if (options.absent && (status === 404 || status === 410 || status === 301)) return { kind: "absent" };
      return listingFailed("unavailable", `GitHub answered HTTP ${Number.isInteger(status) ? status : 0} for ${what}`);
    }
    const tooLarge = listingFailed("unavailable", `GitHub's answer for ${what} was too large`);
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (!Number.isFinite(declared) || declared > options.maxBytes) {
      void response.body?.cancel().catch(() => {});
      return tooLarge;
    }
    reader = response.body?.getReader();
    if (!reader) return listingFailed("unavailable", `GitHub's answer for ${what} had no body`);
    try {
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const next = await reader.read();
        if (signal.aborted) {
          void reader.cancel().catch(() => {});
          return incomplete();
        }
        if (next.done) break;
        size += next.value.byteLength;
        if (size > options.maxBytes) {
          void reader.cancel().catch(() => {});
          return tooLarge;
        }
        chunks.push(next.value);
      }
      try {
        return { kind: "json", value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
      } catch {
        return listingFailed("unavailable", `GitHub's answer for ${what} was not JSON`);
      }
    } finally {
      // Read to the end, over the bound or stopped: the body is let go of.
      release();
    }
  })().catch((): GitHubAnswer => incomplete());
  try {
    // Whichever comes first. Giving up settles the moment the signal fires, so an answer that arrives after it is never taken.
    return await Promise.race([answered, givenUp]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", giveUp);
  }
}

interface ItemListingInput {
  repository: string;
  token?: string;
  /** The cursor the step will be given: numbers are read from its watermark upward. Leave it out for the baseline. */
  cursor?: GitHubCreatedPollCursor | undefined;
  signal?: AbortSignal;
  fetch?: GitHubFetch;
}

async function listCreated(resource: GitHubCreatedResource, input: ItemListingInput): Promise<GitHubItemListing> {
  const repository = repositoryName(input.repository);
  if (repository === undefined) throw new Error("repository must be owner/repo");
  const cursor = input.cursor === undefined ? undefined : checkedCursor(input.cursor, resource, repository);
  // A cursor the step will refuse: nothing is asked of GitHub on its behalf.
  if (cursor === "invalid") return { kind: "items", top: 0, numbers: [] };
  const [owner, repo] = repository.split("/") as [string, string];
  const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const firstPage = (path: "issues" | "pulls") =>
    askGitHub(`${base}/${path}?state=all&sort=created&direction=desc&per_page=${ITEMS_PER_PAGE}&page=1`, input, {
      maxBytes: MAX_ITEM_PAGE_BYTES,
      absent: false,
      what: `the ${path} listing`,
    });
  const one = (path: "issues" | "pulls", number: number) =>
    askGitHub(`${base}/${path}/${number}`, input, { maxBytes: MAX_ITEM_BYTES, absent: true, what: path === "issues" ? "an issue" : "a pull request" });
  /**
   * A page as a lookup by number, and every number it claims. A row without
   * a usable number is not in the lookup. Neither are two rows that claim
   * one number: which of them is right is for a read of that number to say.
   */
  const lookup = (value: unknown): { rows: Map<number, unknown>; claimed: Set<number> } | undefined => {
    if (!Array.isArray(value) || value.length > ITEMS_PER_PAGE) return undefined;
    const rows = new Map<number, unknown>();
    const claimed = new Set<number>();
    for (const row of value.map(projected)) {
      const number = itemNumber(row);
      if (number === undefined) continue;
      if (claimed.has(number)) rows.delete(number);
      else rows.set(number, row);
      claimed.add(number);
    }
    return { rows, claimed };
  };

  // The newest page of the issues listing, for both streams: issues and pull
  // requests share one sequence of numbers and this listing shows both.
  const page = await firstPage("issues");
  if (page.kind !== "json") return page.kind === "failed" ? page : listingFailed("unavailable", "GitHub answered HTTP 404 for the issues listing");
  const listed = lookup(page.value);
  const notAListing = listingFailed("unavailable", "GitHub's answer for the issues listing was not a listing");
  if (listed === undefined) return notAListing;
  // Rows, and not one number among them: the top cannot be told, so nothing is known.
  if (listed.claimed.size === 0 && (page.value as unknown[]).length > 0) return notAListing;

  // The top: the highest number the page claims. It is the one thing taken
  // from a listing's order, and before it is trusted for anything new it is
  // confirmed by a read of that very number. A claim that is not confirmed
  // is dropped and the next highest tried, a few times at most.
  let top = 0;
  let confirmed = listed.claimed.size === 0;
  let tries = TOP_CONFIRMATIONS;
  /** The highest number the page claims that no read was spent on, when the tries ran out: how far the page says there is something to look for. */
  let hint = 0;
  /** Numbers a read of this very poll answered "not an item" for: they are not asked about twice. */
  const gone = new Set<number>();
  for (const candidate of [...listed.claimed].sort((a, b) => b - a)) {
    // At or below the watermark there is nothing new to trust it for.
    if (cursor !== undefined && candidate <= cursor.watermark) {
      top = candidate;
      confirmed = true;
      break;
    }
    if (tries === 0) {
      hint = candidate;
      break;
    }
    tries -= 1;
    const answer = await one("issues", candidate);
    if (answer.kind === "failed") return answer;
    const row = answer.kind === "json" ? projected(answer.value) : undefined;
    if (itemNumber(row) === candidate) {
      listed.rows.set(candidate, row);
      top = candidate;
      confirmed = true;
      break;
    }
    listed.rows.delete(candidate);
    if (answer.kind === "absent") gone.add(candidate);
  }
  // No claim was confirmed. A baseline cannot be counted from that: the next poll takes it.
  if (!confirmed && cursor === undefined) return listingFailed("unavailable", "the newest number in the issues listing could not be confirmed");
  // With a cursor that is no reason to stop: the newest items may simply have
  // been deleted between the listing and the reads, with items still waiting
  // below them. Nothing above the watermark is known, so the numbers are asked
  // for upward from it, as they are above a confirmed top. The page's rows are
  // not believed there; they only say how far it is worth looking.
  if (!confirmed && cursor !== undefined) top = cursor.watermark;
  /** Up to here a row of the page is believed for its number: the top a read confirmed. Above it only a read of the number itself says what it is. */
  const trusted = top;
  // The page can end below the watermark and be right: the newest item was
  // deleted or transferred away after it was handed on, or the item at the
  // watermark was transferred in and is not listed as newest. Nothing is
  // asked about the watermark's own number: what tells this from a listing
  // of another repository is the repository's id, read below.

  const numbers: GitHubNumberReading[] = [];
  let reads = input.token ? DIRECT_READS_WITH_TOKEN : DIRECT_READS_WITHOUT_TOKEN;
  let pulls: Map<number, unknown> | undefined;
  /** Why the reading ended. `present`: the number it ended at is known to be an item, and could not be described. */
  type Stop = Readonly<{ stop: "budget" | "unauthorized" | "unavailable"; detail?: string; present?: true }>;
  const failedAs = (failure: GitHubListingFailure): Stop => ({ stop: failure.outcome, detail: failure.detail });
  const known = (stop: Stop): Stop => ({ ...stop, present: true });
  /**
   * What GitHub says about one number: from the page when the page holds
   * it, otherwise by asking for that number. Never a guess: when it cannot
   * be told, the answer is to stop.
   */
  const classify = async (number: number): Promise<GitHubNumberReading | Stop> => {
    let row = number <= trusted ? listed.rows.get(number) : undefined;
    if (row === undefined) {
      if (gone.has(number)) return { number, found: "nothing" };
      if (reads === 0) return { stop: "budget" };
      reads -= 1;
      const answer = await one("issues", number);
      if (answer.kind === "failed") return failedAs(answer);
      if (answer.kind === "absent") return { number, found: "nothing" };
      row = projected(answer.value);
      if (itemNumber(row) !== number) return { number, found: "unreadable" };
    }
    const isPullRequest = listedAsPullRequest(row);
    if (resource === "issue") return isPullRequest ? { number, found: "pull_request" } : { number, found: "issue", item: row };
    if (!isPullRequest) return { number, found: "issue" };
    // A pull request's details are not on the issues endpoints. The newest
    // page of the pulls listing serves most of them in one request; it is
    // asked for only now that there is a pull request to describe, and only
    // while a read of the number could still follow it: with one read left
    // the number is asked for directly, so that every poll classifies at
    // least one number.
    //
    // From here the number is known to be a pull request. A stop below
    // leaves it known and not described, and says so.
    if (pulls === undefined && reads >= 2) {
      reads -= 1;
      const pullsPage = await firstPage("pulls");
      if (pullsPage.kind !== "json") return known(pullsPage.kind === "failed" ? failedAs(pullsPage) : { stop: "unavailable", detail: "GitHub answered HTTP 404 for the pulls listing" });
      const described = lookup(pullsPage.value);
      if (described === undefined) return known({ stop: "unavailable", detail: "GitHub's answer for the pulls listing was not a listing" });
      pulls = described.rows;
    }
    let pull = pulls?.get(number);
    if (pull === undefined) {
      if (reads === 0) return known({ stop: "budget" });
      reads -= 1;
      const answer = await one("pulls", number);
      if (answer.kind === "failed") return known(failedAs(answer));
      // Gone between the two reads: no longer a pull request here.
      if (answer.kind === "absent") return { number, found: "nothing" };
      pull = projected(answer.value);
      if (itemNumber(pull) !== number) return { number, found: "unreadable" };
    }
    return { number, found: "pull_request", item: pull };
  };

  // Every number above the watermark up to the top, lowest first, each one
  // classified before the next. The walk never passes a number it could not
  // classify; it stops before it. At the baseline nothing below the top is
  // read: it was all there before anyone asked.
  const from = cursor?.watermark ?? top;
  let stopped: Stop | undefined;
  for (let number = from + 1; number <= top && stopped === undefined; number++) {
    const reading = await classify(number);
    if ("stop" in reading) stopped = reading;
    else numbers.push(reading);
  }
  // Above the top. An issue transferred in takes the next number but keeps
  // its old creation time, so the newest page never shows it. Numbers above
  // the top are therefore asked for one by one until enough of them in a row
  // are nothing; each item found is classified like any other and the search
  // goes on from it. The numbers found to be nothing above the last item are
  // not passed: nothing may be there yet, and they are asked for again.
  //
  // When no top could be confirmed this is the whole reading: upward from
  // the watermark, and on past numbers that are nothing for as far as the
  // page claimed there was something (`hint`), within the budget.
  const enough = input.token ? PROBES_WITH_TOKEN : PROBES_WITHOUT_TOKEN;
  for (let number = Math.max(from, top) + 1, absent = 0; (absent < enough || number <= hint) && stopped === undefined; number++) {
    const reading = cursor === undefined ? await classifyPresence(number) : await classify(number);
    if ("stop" in reading) {
      stopped = reading;
      // Known to be an item and not yet described: it is the top, so the poll is behind by it and not caught up.
      if (reading.present) top = number;
    } else if (reading.found === "nothing") {
      absent += 1;
      if (cursor !== undefined) numbers.push(reading);
    } else {
      absent = 0;
      top = number;
      if (cursor !== undefined) numbers.push(reading);
    }
  }
  while (numbers.length > 0 && (numbers.at(-1) as GitHubNumberReading).number > top) numbers.pop();
  // A baseline that could not look above the top is not taken: the next poll takes it.
  if (cursor === undefined && stopped !== undefined && stopped.stop !== "budget") return listingFailed(stopped.stop, stopped.detail ?? "GitHub was unavailable");

  // Which repository this was. A name can come to stand for another
  // repository, whose numbers start again, and a repository that stops
  // answering by its name answers "not here" for every number. So whenever
  // the readings would move a cursor or start one, whenever the top lies
  // below the watermark (which only the same repository makes harmless), and
  // whenever the page's newest numbers could not be confirmed, the
  // repository is read by name, last: if it does not answer as this
  // repository, none of what was read is believed.
  let repositoryId: number | undefined;
  if (cursor === undefined || numbers.length > 0 || top < cursor.watermark || !confirmed) {
    const answer = await askGitHub(base, input, { maxBytes: MAX_ITEM_BYTES, absent: false, what: "the repository" });
    if (answer.kind === "failed") return answer;
    const record = answer.kind === "json" && isRecord(answer.value) ? answer.value : undefined;
    repositoryId = positiveInteger(record?.id);
    const named = repositoryName(record?.full_name);
    if (repositoryId === undefined || named === undefined || !sameRepository(named, repository)) {
      return listingFailed("unavailable", "GitHub's answer for the repository was not this repository");
    }
  }
  return {
    kind: "items",
    top,
    numbers,
    ...(repositoryId === undefined ? {} : { repositoryId }),
    ...(stopped === undefined ? {} : { stopped: stopped.stop, ...(stopped.detail === undefined ? {} : { detail: stopped.detail }) }),
  };

  /** At the baseline only whether a number is an item matters: nothing about it is handed on. */
  async function classifyPresence(number: number): Promise<GitHubNumberReading | Stop> {
    if (gone.has(number)) return { number, found: "nothing" };
    if (reads === 0) return { stop: "budget" };
    reads -= 1;
    const answer = await one("issues", number);
    if (answer.kind === "failed") return failedAs(answer);
    return answer.kind === "absent" ? { number, found: "nothing" } : { number, found: "unreadable" };
  }
}

/**
 * What GitHub says about the numbers above a cursor's watermark, for the
 * issue stream.
 *
 * - **The top.** It reads the newest page of the repository's issues listing
 *   (open and closed, 100 rows) and takes the highest number on it, once a
 *   read of that very number confirms it (when it is above the watermark; a
 *   claim that is not confirmed is dropped, three at most). It can be below
 *   the watermark: the newest item was deleted or transferred away, or the
 *   item at the watermark was transferred in and is not listed as newest.
 *   When none of the three is confirmed (listed, and gone before the read),
 *   a baseline is not taken; with a cursor the numbers are asked for upward
 *   from the watermark instead, and no row of the page is believed there.
 * - **The walk.** With a cursor it classifies every number from the
 *   watermark up to the top, lowest first: from the page when the page holds
 *   it (and no second row claims the same number), otherwise by one direct
 *   read. An answer of 404, 410 or 301 says the number is not an item; any
 *   other failure ends the reading before that number.
 * - **Above the top.** It then asks for the numbers above the top, one by
 *   one, until 10 in a row are nothing (1 without a token): an issue
 *   transferred in has the next number and an old creation time, so the
 *   listing does not show it. What is found is classified and raises `top`;
 *   so does a pull request that was found and could not be described, which
 *   the reading stops before. The baseline does the same and reports the
 *   highest item found.
 * - **The repository.** When the readings would move a cursor, at the
 *   baseline, and when `top` is below the watermark, it reads the repository
 *   by name last and returns its id. If that read does not answer as this
 *   repository the whole listing fails.
 *
 * The calls for single numbers and for the pulls page, in the walk and above
 * the top, share an allowance: 30 a call of this function with a token and 2
 * without. A quiet poll is the page and the reads above the top: 11 requests
 * with a token, 2 without; one more, the repository, while the page ends
 * below the watermark. No call of this function makes more than 35 requests
 * with a token, or 7 without.
 *
 * Every request is bounded in size and time and gives way to `signal`. Each
 * item is cut down to the members the normalizers read. Redirects are not
 * followed and no address is taken from a response. With a cursor that is
 * not one for this stream nothing is requested: the step refuses it.
 */
export function listGitHubIssues(input: ItemListingInput): Promise<GitHubItemListing> {
  return listCreated("issue", input);
}

/**
 * As {@link listGitHubIssues}, for the pull request stream. The numbers are
 * the same sequence and are classified the same way, from the issues
 * endpoints; each pull request is then described from the pulls endpoints
 * (the newest page of the pulls listing when it holds the number, otherwise
 * one read of that pull request), within the same budget. A token therefore
 * needs to read both issues and pull requests.
 */
export function listGitHubPullRequests(input: ItemListingInput): Promise<GitHubItemListing> {
  return listCreated("pull_request", input);
}

export interface GitHubCreatedPollStep {
  /**
   * `ok`: every number up to the newest was classified. `partial`: the
   * lister's allowance of calls ended first. `unauthorized`, `unavailable`: a
   * request failed. On those three there may still be observations, for the
   * numbers classified before the stop, and the next poll goes on from the
   * returned cursor. `repository_changed`: the name now stands for another
   * repository than the one the cursor was counted in. `invalid_cursor`:
   * the cursor is not one for this stream of this repository. On those two
   * nothing was done, and the caller must reset deliberately.
   */
  outcome: "ok" | "partial" | "invalid_cursor" | "repository_changed" | "unauthorized" | "unavailable";
  /** What to hand on, lowest number first: each an event, or a refusal with a closed reason. */
  observations: GitHubItemObservation[];
  /**
   * The cursor after the last number classified: a fresh plain record that
   * comes back unchanged from JSON. On `invalid_cursor` it is the very value
   * passed in.
   */
  cursor: GitHubCreatedPollCursor | undefined;
  /** How many numbers, up to the newest found, are still to be classified. 0 when caught up; absent when the newest could not be read. */
  behind?: number;
  /** With a failed request: which one, in fixed words. Never the response's. */
  detail?: string;
}

/** The refusal for a number whose answer was not that item, or carried no usable id: the key is the place, the repository and the number. */
const unreadable = (resource: GitHubCreatedResource, repository: string, number: number): GitHubItemObservation => ({
  kind: "refused",
  reason: "malformed_request",
  semanticKey: `${resource}:${repository.toLowerCase()}#${number}:unreadable`,
  number,
});

/**
 * The pure part of one poll for new issues or new pull requests: given what
 * a lister read and the previous cursor, what to hand on and where the
 * cursor goes.
 *
 * GitHub numbers a repository's issues and pull requests in one sequence.
 * The cursor's watermark means: every number at or below it has been
 * classified, and if it was an item of this stream it was handed on. The
 * step walks the numbers above it in ascending order and classifies each
 * from the listing's reading of it. Nothing is inferred from the order of a
 * listing, no clock decides what is new, and no number is ever skipped.
 *
 * **An undefined cursor is a baseline.** Nothing is handed on and the
 * watermark is the listing's `top`, so turning a consumer on does not
 * report what already exists.
 *
 * Otherwise, for each number in turn:
 * - an item of this stream is normalized: an event, or a refusal with a
 *   closed reason (`created_at` only classifies: older than the freshness
 *   bound is `stale_event`, more than a day after `observedAt` is
 *   `malformed_request`);
 * - an item of the other stream (a pull request on the issue stream, an
 *   issue on the pull request stream) and a number that is `nothing` are
 *   passed without a word;
 * - an `unreadable` number is one `malformed_request` refusal, keyed by the
 *   repository and the number. So is an item whose key was already handed
 *   on in this step: a key is given once.
 *
 * The watermark is the last number classified, and never beyond `top`: a
 * number found to be nothing above every item is not passed. When the
 * reading ended before `top`, the outcome says why and `behind` says how
 * far: the next poll goes on from there, oldest first, so a burst is caught
 * up over several polls rather than skipped.
 *
 * The cursor carries GitHub's id of the repository. A step that would move
 * a cursor, or start one, needs the listing to say which repository it
 * read: with another id the outcome is `repository_changed`, and without
 * one `unavailable`, and in both nothing is handed on and the cursor stays.
 * So does a listing whose `top` is below the watermark. In the same
 * repository that is `ok` with nothing new: the newest item was deleted or
 * transferred away after it was handed on, or the item at the watermark was
 * transferred in and is not listed as newest. The watermark stays.
 *
 * Each item is an observation at most once as long as the caller stores a
 * cursor only for what it has durably handled: see
 * {@link githubCreatedCursorAfter}. A number GitHub answered `nothing` for
 * below an item is not looked at again, even if GitHub later serves an item
 * under it.
 *
 * A cursor that is not valid for this resource and repository is
 * `invalid_cursor`: nothing is done and the very value passed in comes
 * back. On every other outcome the cursor returned is a fresh plain record.
 * `repository` must be an `owner/repo`; anything else throws, as it does in
 * the listers.
 */
export function githubCreatedPollStep(input: {
  resource: GitHubCreatedResource;
  listing: GitHubItemListing;
  /** What was last stored; undefined for the first poll. */
  cursor: GitHubCreatedPollCursor | undefined;
  repository: string;
  /** The caller's clock: what `created_at` is classified against, and nothing else. */
  observedAt: number;
  maxEventAgeMs?: number;
}): GitHubCreatedPollStep {
  const repository = repositoryName(input.repository);
  if (repository === undefined) throw new Error("repository must be owner/repo");
  const held = input.cursor === undefined ? undefined : checkedCursor(input.cursor, input.resource, repository);
  if (held === "invalid") return { outcome: "invalid_cursor", observations: [], cursor: input.cursor };
  const { listing } = input;
  const said = isRecord(listing) && typeof listing.detail === "string" ? { detail: listing.detail } : {};
  // Nothing done. The cursor is the checked copy: plain, and whole when written as JSON.
  const unchanged = (outcome: GitHubCreatedPollStep["outcome"], detail: { detail?: string } = said): GitHubCreatedPollStep => ({
    outcome,
    observations: [],
    cursor: held === undefined ? undefined : { ...held },
    ...detail,
  });
  if (!isRecord(listing) || listing.kind !== "items") return unchanged(isRecord(listing) && listing.outcome === "unauthorized" ? "unauthorized" : "unavailable");
  const { top } = listing;
  // A listing that does not say where the top is says nothing.
  if (typeof top !== "number" || !Number.isSafeInteger(top) || top < 0 || !Array.isArray(listing.numbers)) return unchanged("unavailable");
  const repositoryId = positiveInteger(listing.repositoryId);
  const unidentified = { detail: "the listing does not say which repository it read" };
  if (held === undefined) {
    if (repositoryId === undefined) return unchanged("unavailable", unidentified);
    return { outcome: "ok", observations: [], cursor: { resource: input.resource, repository: repository.toLowerCase(), repositoryId, watermark: top === 0 ? 0 : top }, behind: 0 };
  }
  // The name stands for another repository now. Its numbers are not ours to count on.
  if (repositoryId !== undefined && repositoryId !== held.repositoryId) return unchanged("repository_changed", {});
  // A top below the watermark: the newest item was deleted or transferred away after it was handed on, or the item
  // at the watermark was transferred in. In the same repository that is a poll with nothing new. Only the id says
  // that it is the same repository, so without one the listing is not believed.
  if (top < held.watermark && repositoryId === undefined) return unchanged("unavailable", unidentified);

  const context = { repository, receivedAt: input.observedAt, ...(input.maxEventAgeMs === undefined ? {} : { maxEventAgeMs: input.maxEventAgeMs }) };
  const observations: GitHubItemObservation[] = [];
  const given = new Set<string>();
  let watermark = held.watermark;
  for (const reading of listing.numbers) {
    const number = watermark + 1;
    // In order and without a hole, and never beyond the top: a reading that is not the next number ends the walk.
    if (number > top || !isRecord(reading) || reading.number !== number) break;
    let observation: GitHubItemObservation | undefined;
    if (reading.found === "unreadable") {
      observation = unreadable(input.resource, repository, number);
    } else if (reading.found === input.resource) {
      const normalized = normalizeCreated(input.resource, reading.item, context);
      // The row must be the item of this very number, with an id of its own and a key not yet given in this step.
      const placed =
        normalized.number === number && !(normalized.kind === "refused" && normalized.semanticKey.includes(":invalid:")) && !given.has(normalized.semanticKey);
      observation = placed ? { ...normalized, number } : unreadable(input.resource, repository, number);
    } else if (reading.found !== "nothing" && reading.found !== "issue" && reading.found !== "pull_request") {
      break;
    }
    if (observation !== undefined) {
      given.add(observation.semanticKey);
      observations.push(observation);
    }
    watermark = number;
  }
  // To move the cursor the listing must have said which repository it read, and it must be this one.
  if (watermark > held.watermark && repositoryId === undefined) return unchanged("unavailable", unidentified);
  const behind = Math.max(0, top - watermark);
  const failure = listing.stopped === "unauthorized" || listing.stopped === "unavailable" ? listing.stopped : undefined;
  return {
    outcome: failure ?? (behind === 0 ? "ok" : "partial"),
    observations,
    cursor: { ...held, watermark },
    behind,
    ...(failure === undefined ? {} : said),
  };
}

export interface GitHubPollBindings {
  /** Replaces the global `fetch` (tests, proxies). */
  fetch?: GitHubFetch;
  [key: string]: unknown;
}

/**
 * What the run source remembers, and where. A delivered run is recorded for
 * good under its own state key, `run:<id>`, whose value is the ascending list of
 * the attempts delivered: nothing is ever forgotten, so no sequence of clocks,
 * pages or restarts can make the source deliver a run it has delivered. The
 * `poll` record holds only what is bounded by one page: the cursor and the
 * refusals already reported for rows on the last page.
 *
 * Trust model: GitHub's API is trusted for what it reports; the untrusted
 * party is a fork's owner or an outside contributor, who choose the strings
 * GitHub passes through. Input is parsed JSON. Stored state is written by this
 * library into the consumer's own store: a damaged record stops the source
 * rather than cause a repeat, but an in-process caller handing in getters or
 * proxies is not an attacker.
 */
interface PollRecord {
  v: 3;
  /**
   * The step's cursor. Every record this version writes has one (the first look and the upgrade look
   * set it); it is moved only when an attempt newly recorded in a look is newer than it and the
   * freshness bound. At every look the step gets the newer of this and the bound, so a cursor that
   * is only the moving bound is not stored.
   */
  cursor?: GitHubPollCursor;
  /**
   * Refusals already reported, by key: what was refused (reason and run time)
   * and the run time. Kept while the key is on a listing of the look, dropped
   * when it is on none; changed only by a look in which every emit succeeded.
   * Apart from the delivery records: a refused observation must not stop a
   * later valid one of the same run (a future-dated run that time catches up
   * with) from being delivered.
   */
  refused: Record<string, { as: string; at: number }>;
}

/** What 0.1.0, 0.1.1 and 0.1.2 stored under `poll`: keys delivered, forgotten by time. */
interface LegacyPollRecord {
  cursor?: GitHubPollCursor;
  /** The keys it still held, validated: each names a run id and an attempt. */
  seen: readonly string[];
  refused: Record<string, { as: string; at: number }>;
}

const DAMAGED_STATE = "the stored poll state is damaged; clear its state to start again";
const isFiniteTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const runRecordKey = (id: string) => `run:${id}`;
const RUN_KEY = /^workflow_run:([1-9][0-9]{0,15}):([1-9][0-9]{0,15}):completed$/;
const REFUSAL_KEY = /^workflow_run:([1-9][0-9]{0,15}|invalid):([1-9][0-9]{0,15}|invalid):completed$/;
const canonicalSafe = (digits: string) => Number.isSafeInteger(Number(digits)) && String(Number(digits)) === digits;

/** A key a refusal can be kept under: the run id and the attempt are each a canonical positive safe integer, or `invalid` for a row that has none. */
function refusalKey(key: string): boolean {
  const match = REFUSAL_KEY.exec(key);
  return match !== null && [match[1], match[2]].every((part) => part === "invalid" || canonicalSafe(part as string));
}

/**
 * The run id and attempt a semantic key names, or undefined for a row that has
 * none (an invalid id or attempt). Both are canonical decimal positive safe
 * integers: sixteen digits are not always one.
 */
function parseRunKey(key: string): { id: string; attempt: number } | undefined {
  const match = RUN_KEY.exec(key);
  return match && canonicalSafe(match[1] as string) && canonicalSafe(match[2] as string) ? { id: match[1] as string, attempt: Number(match[2]) } : undefined;
}

/**
 * A plain object's own members, or undefined: not an object, a proxy, an array,
 * a class instance (a Map included), a member that is a getter, not enumerable
 * or a symbol, or a name outside `allowed`.
 */
function ownMembers(value: unknown, allowed: readonly string[]): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || types.isProxy(value) || Array.isArray(value)) return undefined;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const members: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.includes(key)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) return undefined;
    members[key] = descriptor.value;
  }
  return members;
}

/**
 * The own members of a plain object that serves as a map, as a Map: assigning
 * to a plain object would lose an own key named `__proto__`, and a key that is
 * not seen cannot be refused. Undefined for anything that is not a plain
 * object with own, enumerable data members and string names.
 */
function ownEntries(value: unknown): Map<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || types.isProxy(value) || Array.isArray(value)) return undefined;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const entries = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) return undefined;
    entries.set(key, descriptor.value);
  }
  return entries;
}

function checkedRefused(value: unknown): PollRecord["refused"] | undefined {
  const entries = ownEntries(value);
  if (entries === undefined) return undefined;
  const refused: PollRecord["refused"] = {};
  for (const [key, entry] of entries) {
    const members = ownMembers(entry, ["as", "at"]);
    if (!refusalKey(key) || members === undefined || typeof members.as !== "string" || !isFiniteTime(members.at)) return undefined;
    refused[key] = { as: members.as, at: members.at };
  }
  return refused;
}

/**
 * The stored `poll` record, checked in full before anything is delivered. A
 * record with no `v` is one of 0.1.0, 0.1.1 or 0.1.2 (`{ seen, refused, cursor }`);
 * this version's is `{ v: 3, cursor, refused }`. Anything else (`legacyBefore` included, which no release wrote) is
 * damaged and stops the look: a record read wrongly would let a run through
 * again. Times are any finite number: the clock is injectable and may read
 * before 1970.
 */
function checkedPoll(loaded: unknown): { legacy: LegacyPollRecord } | { current: PollRecord } | undefined {
  if (loaded === undefined) return undefined;
  const damaged = () => new SourceError(DAMAGED_STATE);
  const legacy = ownMembers(loaded, ["seen", "refused", "cursor"]);
  if (legacy !== undefined && !Object.hasOwn(legacy, "v")) {
    const seen = ownEntries(legacy.seen);
    if (seen === undefined || ![...seen].every(([key, at]) => parseRunKey(key) !== undefined && isFiniteTime(at))) throw damaged();
    const refused = legacy.refused === undefined ? {} : checkedRefused(legacy.refused);
    if (refused === undefined) throw damaged();
    let cursor: GitHubPollCursor | undefined;
    if (legacy.cursor !== undefined) {
      const members = ownMembers(legacy.cursor, ["cursorMs"]);
      if (members === undefined || (Object.hasOwn(members, "cursorMs") && !isFiniteTime(members.cursorMs))) throw damaged();
      cursor = members.cursorMs === undefined ? {} : { cursorMs: members.cursorMs as number };
    }
    return { legacy: { ...(cursor ? { cursor } : {}), seen: [...seen.keys()], refused } };
  }
  const members = ownMembers(loaded, ["v", "cursor", "refused"]);
  if (members === undefined || members.v !== 3) throw damaged();
  const refused = checkedRefused(members.refused);
  if (refused === undefined) throw damaged();
  // This version writes a cursor with every record it writes: one without is not its own.
  const held = ownMembers(members.cursor, ["cursorMs"]);
  if (held === undefined || !isFiniteTime(held.cursorMs)) throw damaged();
  return { current: { v: 3, cursor: { cursorMs: held.cursorMs }, refused } };
}

/** A `run:<id>` value: a plain, non-empty array of positive safe integers, ascending, with no repeat. */
function checkedAttempts(value: unknown): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype || Object.keys(value).length !== value.length || value.length === 0) {
    throw new SourceError(DAMAGED_STATE);
  }
  let last = 0;
  for (const attempt of value) {
    if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt <= last) throw new SourceError(DAMAGED_STATE);
    last = attempt;
  }
  return [...value] as number[];
}

/** The key GitHub's run row has, the normalizer's: rows without a valid id or attempt share one. */
const runRowKey = (run: unknown) =>
  workflowRunSemanticKey(decimalId(isRecord(run) ? run.id : undefined) ?? "invalid", decimalId(isRecord(run) ? run.run_attempt : undefined) ?? "invalid");

/**
 * One observation per key: when the listings hold a run twice (a pinned workflow
 * file and the whole repository, or one run with two times) the valid copy with
 * the newest `updated_at` is the one, and a refusal only stands when no copy is valid.
 */
function onePerKey(observations: readonly GitHubPollObservation[]): GitHubPollObservation[] {
  const chosen = new Map<string, GitHubPollObservation>();
  for (const obs of observations) {
    const held = chosen.get(obs.semanticKey);
    const newer = (obs.updatedAtMs ?? Number.NEGATIVE_INFINITY) > (held?.updatedAtMs ?? Number.NEGATIVE_INFINITY);
    if (held === undefined || (obs.kind === "event" && (held.kind === "refused" || newer)) || (obs.kind === "refused" && held.kind === "refused" && newer)) {
      chosen.set(obs.semanticKey, obs);
    }
  }
  return [...chosen.values()].sort((a, b) => (a.updatedAtMs ?? Number.POSITIVE_INFINITY) - (b.updatedAtMs ?? Number.POSITIVE_INFINITY));
}

/**
 * One look at the workflow runs of a repository: the listings, the step, and
 * delivery against the records. The run source's whole memory is described at
 * {@link PollRecord}.
 *
 * Delivery is at least once. A run is recorded after its event was taken by
 * every subscriber: one that rejects it leaves no record, and the run is
 * emitted again on a later look where it is on the page, valid and still
 * fresh, while the records of runs already delivered in this look are
 * written before the failure goes on. A record whose write fails after the
 * emit leaves the same: no record, and the run is emitted again.
 */
function runsLook(api: SourceApi<GitHubPollBindings>, o: GitHubPollOptions, files: readonly (string | undefined)[], maxEventAgeMs: number) {
  return async (signal: AbortSignal): Promise<void> => {
    const listings: GitHubWorkflowRunListing[] = [];
    for (const workflowFile of files) {
      listings.push(
        await listGitHubWorkflowRuns({
          repository: o.repository,
          ...(workflowFile ? { workflowFile } : {}),
          ...(o.token ? { token: o.token } : {}),
          signal,
          ...(api.bindings.fetch ? { fetch: api.bindings.fetch } : {}),
        }),
      );
      if (signal.aborted) return;
    }
    const observedAt = api.clock.now();
    const stored = checkedPoll(await api.state.get("poll"));
    // The freshness bound moves with the clock, so it is applied at every look and not stored: the step
    // gets the newer of the stored cursor and the bound, which is the cursor it would have been given
    // had the bound been stored at every look, and a look that finds nothing new writes nothing. That
    // equivalence holds while the clock does not go back and each accepted run is recorded at its first
    // look; after a backward clock a look may report `partial` where a cursor stored every look would
    // report `ok`. Delivery is unaffected: it is decided by the records, not the cursor.
    const bound = observedAt - maxEventAgeMs;
    const held = stored === undefined ? undefined : "legacy" in stored ? stored.legacy.cursor?.cursorMs : stored.current.cursor?.cursorMs;
    const step = githubPollStep({
      listings,
      cursor: held === undefined ? undefined : { cursorMs: Math.max(held, bound) },
      repository: o.repository,
      observedAt,
      maxEventAgeMs,
    });
    // A look that fails changes nothing and forgets nothing.
    if (step.outcome === "unauthorized" || step.outcome === "unavailable") {
      throw new SourceError(step.outcome === "unauthorized" ? "GitHub did not accept the credential" : "GitHub was unavailable");
    }

    const attemptsOf = new Map<string, number[]>();
    const load = async (id: string) => {
      let held = attemptsOf.get(id);
      if (held === undefined) attemptsOf.set(id, (held = checkedAttempts(await api.state.get(runRecordKey(id)))));
      return held;
    };
    const remember = async (id: string, attempts: readonly number[]) => {
      const held = await load(id);
      const merged = [...new Set([...held, ...attempts])].sort((a, b) => a - b);
      if (merged.length === held.length) return;
      // A store may keep the very value it is handed: it gets its own copy, never one this look goes on using.
      await api.state.set(runRecordKey(id), [...merged]);
      attemptsOf.set(id, merged);
    };

    // An older record (no `v`): this look is the upgrade look.
    const upgrading = stored !== undefined && "legacy" in stored;
    const old = upgrading ? stored.legacy : undefined;
    const carried = new Map<string, number[]>();
    for (const key of old?.seen ?? []) {
      const parsed = parseRunKey(key) as { id: string; attempt: number };
      carried.set(parsed.id, [...(carried.get(parsed.id) ?? []), parsed.attempt]);
    }
    // Before anything is written, delivered or recorded, the record of every run id on the raw pages
    // (stale or refused rows included) and of every key the old record held is read and checked.
    const pageIds = new Set(listings.flatMap((l) => (l.kind === "runs" ? l.runs.flatMap((r) => decimalId(isRecord(r) ? r.id : undefined) ?? []) : [])));
    for (const id of new Set([...pageIds, ...carried.keys()])) await load(id);

    // The upgrade look, in this order. (1) Everything has been validated above; nothing was written. (2) Every
    // attempt the old record still remembers is carried into its record: facts, safe to repeat, and a failure
    // here leaves the old `poll` record in place, so the next look starts again from (1). (3) The `poll` record
    // is written as `v: 3`: this is the commit, and from here on the old store is not consulted again, in this
    // look or any later one. (4) The silent records: what the old version would have left out at this look is
    // recorded as delivered without being emitted. (5) The rest is delivered as in any look.
    for (const [id, attempts] of carried) await remember(id, attempts);
    const oldCursorMs = old?.cursor?.cursorMs;
    const leaveBelow = oldCursorMs === undefined ? undefined : Math.max(oldCursorMs, bound) - CURSOR_OVERLAP_MS;
    const record: PollRecord =
      stored === undefined
        ? { v: 3, refused: {} }
        : old
          ? { v: 3, refused: { ...old.refused } }
          : { ...(stored as { current: PollRecord }).current, refused: { ...(stored as { current: PollRecord }).current.refused } };
    const first = stored === undefined;
    const baseline = first && !o.backfill;

    const chosen = onePerKey(step.observations);
    const isKnown = (parsed: { id: string; attempt: number } | undefined) => parsed !== undefined && (attemptsOf.get(parsed.id) ?? []).includes(parsed.attempt);
    // A valid run with no record older than the old cursor (or the bound) less the overlap: exactly what the old
    // version would have left out at this look. An old record whose cursor has no number leaves nothing out.
    const leftOut = new Map<string, { id: string; attempt: number }>();
    if (leaveBelow !== undefined) {
      for (const obs of chosen) {
        const parsed = parseRunKey(obs.semanticKey);
        if (obs.kind === "event" && parsed && !isKnown(parsed) && obs.updatedAtMs < leaveBelow) leftOut.set(obs.semanticKey, parsed);
      }
    }
    if (upgrading) {
      record.cursor = step.cursor;
      // A copy: the working record goes on changing in this look (refusals), and none of that is committed here.
      await api.state.set("poll", structuredClone(record));
      for (const { id, attempt } of leftOut.values()) await remember(id, [attempt]);
    }
    const written = JSON.stringify(record);

    // Taken as delivered at the starting point: recorded once every emit of this look has succeeded, with the `poll` record.
    const silent: { id: string; attempt: number; at: number }[] = [];
    let newest = Number.NEGATIVE_INFINITY;
    for (const obs of chosen) {
      const parsed = parseRunKey(obs.semanticKey);
      // Delivered: nothing, whatever the row says now (a newer time, a bad SHA, a stale run).
      if (isKnown(parsed)) continue;
      if (obs.kind === "refused") {
        // The same refusal (same reason, same run time) is reported once.
        const as = `${obs.reason}:${obs.updatedAtMs ?? ""}`;
        if (record.refused[obs.semanticKey]?.as === as) continue;
        if (!baseline) await api.refuse(obs.reason, { dedupKey: obs.semanticKey });
        record.refused[obs.semanticKey] = { as, at: obs.updatedAtMs ?? observedAt };
        continue;
      }
      delete record.refused[obs.semanticKey];
      if (leftOut.has(obs.semanticKey)) continue;
      if (baseline) {
        if (parsed) silent.push({ id: parsed.id, attempt: parsed.attempt, at: obs.updatedAtMs });
        continue;
      }
      await api.emit(WORKFLOW_RUN_COMPLETED, obs.fields, { dedupKey: obs.semanticKey, occurredAt: obs.updatedAtMs });
      if (parsed) await remember(parsed.id, [parsed.attempt]);
      newest = Math.max(newest, obs.updatedAtMs);
    }
    // Every emit succeeded: what was only taken as delivered at the starting point is recorded now, then the `poll` record.
    // A look that fails earlier writes no `poll` record at all (after the upgrade's commit, none but that one), so its
    // refusals are not committed.
    for (const { id, attempt, at } of silent) {
      await remember(id, [attempt]);
      newest = Math.max(newest, at);
    }
    // The cursor is written when none is stored, or when an attempt newly recorded in this look is newer
    // than the stored cursor and the bound. A cursor that is only the moving bound, and a known attempt
    // that comes back with a newer time, are not written.
    if (record.cursor?.cursorMs === undefined || newest > Math.max(record.cursor.cursorMs, bound)) record.cursor = step.cursor;
    // A refusal is kept only while its key is on a listing of this look. No time is involved.
    const onPage = new Set(listings.flatMap((l) => (l.kind === "runs" ? l.runs.map(runRowKey) : [])));
    for (const key of Object.keys(record.refused)) if (!onPage.has(key)) delete record.refused[key];
    if (first || JSON.stringify(record) !== written) await api.state.set("poll", structuredClone(record));
    api.status(step.outcome === "partial" ? "the last look may have missed runs beyond the page" : "");
  };
}

/** The `reports` option's values for the resources reported when opened. */
const CREATED_REPORTS = { issues: "issue", pull_requests: "pull_request" } as const satisfies Record<string, GitHubCreatedResource>;

interface GitHubPollOptions {
  repository: string;
  every: string;
  reports?: keyof typeof CREATED_REPORTS;
  workflowFiles?: string[];
  token?: string;
  backfill: boolean;
  maxEventAgeHours: number;
}

/**
 * One look for new issues or new pull requests: the listing, the step, and
 * delivery. The stored state is the step's cursor and nothing else.
 *
 * Observations are delivered lowest number first and the cursor is stored
 * after each, so the stored watermark is always the last number that every
 * subscriber took or that was not an item. If a subscriber fails on a
 * number, the stored watermark is the one before it and the next look
 * starts again at that number, whatever has arrived since.
 *
 * Delivery is therefore at least once: a subscriber that had already taken
 * the item another one failed on gets it again. Consumers dedupe on the
 * event's `dedupKey`. Nothing is kept about an item that was not taken: one
 * that passes the freshness bound before it is taken is refused as stale
 * when it is next read.
 */
function createdLook(api: SourceApi<GitHubPollBindings>, o: GitHubPollOptions, resource: GitHubCreatedResource) {
  const maxEventAgeMs = o.maxEventAgeHours * 3_600_000;
  const name = resource === "issue" ? ISSUE_OPENED : PULL_REQUEST_OPENED;
  return async (signal: AbortSignal): Promise<void> => {
    const stored = await api.state.get<GitHubCreatedPollCursor>("poll");
    const listing = await listCreated(resource, {
      repository: o.repository,
      ...(o.token ? { token: o.token } : {}),
      cursor: stored,
      signal,
      ...(api.bindings.fetch ? { fetch: api.bindings.fetch } : {}),
    });
    if (signal.aborted) return;
    // No stored cursor: the step takes this look as the baseline and returns nothing.
    const step = githubCreatedPollStep({ resource, listing, cursor: stored, repository: o.repository, observedAt: api.clock.now(), maxEventAgeMs });
    // Neither is ever taken for "no cursor": that would start over quietly and drop whatever was opened meanwhile.
    if (step.outcome === "invalid_cursor") throw new SourceError("the stored cursor is not this source's; clear its state to start again");
    if (step.outcome === "repository_changed") throw new SourceError("the repository is not the one this source started with; clear its state to start again");
    // Which request failed, in the lister's own fixed words.
    const failure =
      step.outcome === "unauthorized" || step.outcome === "unavailable"
        ? (step.detail ?? (step.outcome === "unauthorized" ? "GitHub did not accept the credential" : "GitHub was unavailable"))
        : undefined;
    if (step.cursor === undefined) throw new SourceError(failure ?? "GitHub was unavailable");
    let kept = stored?.watermark;
    const keep = async (cursor: GitHubCreatedPollCursor) => {
      // An unchanged look writes nothing.
      if (cursor.watermark === kept) return;
      await api.state.set("poll", cursor);
      kept = cursor.watermark;
    };
    for (const obs of step.observations) {
      try {
        if (obs.kind === "refused") await api.refuse(obs.reason, { dedupKey: obs.semanticKey });
        else await api.emit(name, obs.fields, { dedupKey: obs.semanticKey, occurredAt: obs.createdAtMs });
      } catch (error) {
        // Everything below this number is done: the numbers between were not items. This one is tried again.
        await keep({ ...step.cursor, watermark: obs.number - 1 });
        throw error;
      }
      await keep(githubCreatedCursorAfter(step.cursor, obs));
    }
    // The numbers after the last observation that were not items.
    await keep(step.cursor);
    api.status(step.behind ? `catching up: ${harmless(step.behind)} numbers behind` : "");
    // What was read is delivered and kept; the look still failed, and backs off.
    if (failure) throw new SourceError(failure);
  };
}

export const githubPollSourceType: SourceType<GitHubPollBindings> = {
  summary:
    "one repository's completed GitHub Actions workflow runs, or its new issues or new pull requests, polled: reports each once, with allow-listed fields only",
  options: {
    repository: { type: "string", required: true, description: "owner/repo" },
    every: { type: "string", description: 'how often to look, "1m" to "24h" (default "5m")' },
    reports: {
      type: "string",
      description:
        '"workflow_runs" (default): completed workflow runs. "issues" or "pull_requests": each one opened after the first look, which is the starting point',
    },
    workflowFiles: {
      type: "string[]",
      description: `up to ${MAX_PINNED_WORKFLOW_FILES} workflow file names under .github/workflows/ to list separately (keeps a long run on the first page); omit to list the whole repository. Workflow runs only`,
    },
    token: {
      type: "string",
      secret: true,
      description:
        "a GitHub token that may read what is reported: actions for workflow runs, issues for issues, issues and pull requests for pull requests; omit for a public repository",
    },
    backfill: {
      type: "boolean",
      description:
        "false (default): the first look is the starting point and reports nothing. true: the first look reports completed runs inside the freshness window. Workflow runs only",
    },
    maxEventAgeHours: { type: "number", description: "runs or items older than this are refused as stale_event (default 72)" },
  },
  plan(o) {
    const repository = String(o.repository);
    const [owner, repo, extra] = repository.split("/");
    const named =
      o.reports === "issues" || o.reports === "pull_requests"
        ? repositoryName(repository) !== undefined
        : !!owner && !!repo && extra === undefined && NAME.test(owner) && NAME.test(repo);
    if (!named) throw new Error(`github-poll: "repository" must be owner/repo`);
    const every = (o.every as string | undefined) ?? "5m";
    const ms = parseDuration(every);
    if (ms < MIN_INTERVAL_MS || ms > MAX_INTERVAL_MS) throw new Error(`github-poll: "every" must be from "1m" to "24h"`);
    const files = (o.workflowFiles as string[] | undefined) ?? [];
    if (files.length > MAX_PINNED_WORKFLOW_FILES) {
      throw new Error(`github-poll: at most ${MAX_PINNED_WORKFLOW_FILES} workflowFiles; omit them to list the whole repository`);
    }
    for (const f of files) if (!WORKFLOW_FILE.test(f)) throw new Error(`github-poll: "${f}" is not a workflow file name`);
    const hours = (o.maxEventAgeHours as number | undefined) ?? 72;
    if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 30) throw new Error(`github-poll: "maxEventAgeHours" must be an integer from 1 to 720`);
    // Omitted and "workflow_runs" are one configuration, so they share one cursor.
    const { reports, ...rest } = o;
    if (reports !== undefined && reports !== "workflow_runs") {
      if (reports !== "issues" && reports !== "pull_requests") {
        throw new Error(`github-poll: "reports" must be "workflow_runs", "issues" or "pull_requests"`);
      }
      if (o.workflowFiles !== undefined || o.backfill !== undefined) {
        throw new Error(`github-poll: "workflowFiles" and "backfill" apply to workflow runs only`);
      }
      const one = reports === "issues" ? "issue" : "pull request";
      return {
        options: { ...rest, reports, every, maxEventAgeHours: hours },
        does: [
          `ask api.github.com every ${every} for the newest issues and pull requests of ${repository}${o.token ? ", sending the token only there" : ""}`,
          `take the first look as the starting point, then report each ${one} opened after it once, in the order of their numbers`,
          `make at most ${o.token ? DIRECT_READS_WITH_TOKEN : DIRECT_READS_WITHOUT_TOKEN} more requests a look for numbers the newest page does not hold, and catch up over later looks when more were opened`,
          `stop, rather than start over, if ${repository} comes to name another repository`,
        ],
        opens: true,
      };
    }
    return {
      options: { ...rest, every, maxEventAgeHours: hours, backfill: o.backfill === true },
      does: [
        `ask api.github.com every ${every} for completed workflow runs of ${repository}${files.length ? ` (${files.join(", ")})` : ""}${o.token ? ", sending the token only there" : ""}`,
        o.backfill === true
          ? `report runs completed in the last ${hours}h on the first look, then each new run once`
          : "take the first look as the starting point, then report each new run once",
      ],
      opens: true,
    };
  },
  start(api: SourceApi<GitHubPollBindings>) {
    const o = api.options as unknown as GitHubPollOptions;
    const maxEventAgeMs = o.maxEventAgeHours * 3_600_000;
    const files = o.workflowFiles?.length ? [...o.workflowFiles].sort() : [undefined];
    api.secret(o.token);
    if (o.reports !== undefined) {
      api.poll(o.every, createdLook(api, o, CREATED_REPORTS[o.reports]));
      return;
    }
    api.poll(o.every, runsLook(api, o, files, maxEventAgeMs));
  },
};

/** The readers of what the run source stores, for the tests that every record it writes passes its own reader. Not public API: the index does not export them. */
export const storedStateReaders = { checkedPoll, checkedAttempts };
