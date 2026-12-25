import { createHash } from "node:crypto";
import type { ReceivedRequest, ReceiveResult, SourceApi, SourceType } from "../source-type.js";
import { DeliveryError, SourceStoppedError } from "../source-type.js";
import type { MaybePromise } from "../types.js";
import { digest, isRecord } from "../util.js";
import {
  GITHUB_WEBHOOK_EVENTS,
  type GitHubWebhookEventType,
  type GitHubWebhookRefusalReason,
  normalizeGitHubWebhookDelivery,
  repositoryName,
} from "./github-normalize.js";
import {
  AttemptLimiter,
  FailureBudget,
  InMemoryReplayLedger,
  InMemoryWebhookAudit,
  MIN_WEBHOOK_SECRET_LENGTH,
  NoiseAggregator,
  type ReplayReservation,
  type WebhookAuditEntry,
  type WebhookCredential,
  type WebhookCredentials,
  type WebhookLookup,
  type WebhookRefusalReason,
} from "./webhook-guards.js";
import {
  CREDENTIAL_ID,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_PER_CREDENTIAL_PER_MINUTE,
  DEFAULT_RETENTION_HOURS,
  DEFAULT_UNAUTHENTICATED_PER_MINUTE,
  DELIVERY,
  HEX_SIGNATURE,
  MAX_MAX_BODY_BYTES,
  MIN_LEASE_MS,
  RATE_WINDOW_MS,
  headerReader,
  readBody,
  signatureMatches,
  staticCredentials,
  webhookRefusal,
} from "./webhook-http.js";
import type { WebhookBindings } from "./webhook.js";

/**
 * A first-class GitHub push webhook source: transport-agnostic verification of
 * GitHub `X-Hub-Signature-256` webhook deliveries (`workflow_run`,
 * `check_suite`, `pull_request`, `issues`) producing the exact same
 * normalized, allow-listed, trust-stamped events and transport-agnostic
 * `dedupKey` as `github-poll`.
 *
 * Verification order (refuse at the first failure):
 * 1. global unauthenticated budget (admission; once tripped: no lookup, no per-request audit);
 * 2. per-credential attempt limit;
 * 3. credential lookup (re-read per request), off switch, unknown, revoked, 32-char secret floor;
 * 4. header-only checks (`X-GitHub-Delivery`, `X-GitHub-Event`, `X-Hub-Signature-256` shape);
 * 5. bounded body read (only after header checks pass);
 * 6. constant-time HMAC-SHA256 verification over the raw received bytes;
 * 7. strict UTF-8 JSON object parse and allow-listed GitHub event normalization (only after signature holds);
 * 8. atomic replay reservation keyed only on `(credentialId, sha256(body))` (never on unsigned headers),
 *    committed after delivery or released on failure;
 * 9. emit normalized event (`workflow_run.<action>`, `check_suite.completed`, `pull_request.<action>`, `issue.opened`)
 *    with transport-agnostic `dedupKey` and `deliveryId` from `X-GitHub-Delivery`.
 */

export type GitHubWebhookBindings = WebhookBindings;

const GITHUB_EVENT_HEADER = /^[a-z][a-z0-9_]{0,63}$/;
const DEFAULT_MAX_EVENT_AGE_HOURS = 72;

const GITHUB_REFUSAL_STATUS: Record<GitHubWebhookRefusalReason, 400 | 403> = {
  malformed_request: 400,
  unsupported_event: 400,
  wrong_repository: 403,
  stale_event: 403,
};

interface PlannedGitHubWebhook {
  secret?: string;
  repository?: string;
  events: GitHubWebhookEventType[];
  maxEventAgeHours: number;
  retentionHours: number;
  maxBodyBytes: number;
  perCredentialPerMinute: number;
  unauthenticatedPerMinute: number;
}

function planned(o: Readonly<Record<string, unknown>>): PlannedGitHubWebhook {
  const int = (key: string, fallback: number, min: number, max: number) => {
    const v = o[key] ?? fallback;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
      throw new Error(`github-webhook: "${key}" must be an integer from ${min} to ${max}`);
    }
    return v;
  };
  if (o.secret !== undefined && (o.secret as string).length < MIN_WEBHOOK_SECRET_LENGTH) {
    throw new Error(`github-webhook: "secret" must be at least ${MIN_WEBHOOK_SECRET_LENGTH} characters`);
  }
  let repository: string | undefined;
  if (o.repository !== undefined) {
    repository = repositoryName(o.repository);
    if (repository === undefined) throw new Error(`github-webhook: "repository" must be owner/repo`);
  }
  let events: GitHubWebhookEventType[];
  if (o.events !== undefined) {
    const raw = o.events as string[];
    if (raw.length === 0) throw new Error(`github-webhook: "events" must list at least one GitHub event`);
    for (const item of raw) {
      if (!(GITHUB_WEBHOOK_EVENTS as readonly string[]).includes(item)) {
        throw new Error(`github-webhook: unknown event "${item}" (supported: ${GITHUB_WEBHOOK_EVENTS.join(", ")})`);
      }
    }
    events = GITHUB_WEBHOOK_EVENTS.filter((e) => raw.includes(e));
  } else {
    events = [...GITHUB_WEBHOOK_EVENTS];
  }
  return {
    secret: o.secret as string | undefined,
    repository,
    events,
    maxEventAgeHours: int("maxEventAgeHours", DEFAULT_MAX_EVENT_AGE_HOURS, 1, 24 * 30),
    retentionHours: int("retentionHours", DEFAULT_RETENTION_HOURS, 1, 24 * 30),
    maxBodyBytes: int("maxBodyBytes", DEFAULT_MAX_BODY_BYTES, 1, MAX_MAX_BODY_BYTES),
    perCredentialPerMinute: int("perCredentialPerMinute", DEFAULT_PER_CREDENTIAL_PER_MINUTE, 1, 100_000),
    unauthenticatedPerMinute: int("unauthenticatedPerMinute", DEFAULT_UNAUTHENTICATED_PER_MINUTE, 1, 1_000_000),
  };
}

export const githubWebhookSourceType: SourceType<GitHubWebhookBindings> = {
  summary:
    "GitHub push webhooks (workflow_run, check_suite, pull_request, issues): verifies X-Hub-Signature-256, replay and rate limits, and emits allow-listed events with transport-agnostic dedupKeys",
  options: {
    secret: {
      type: "string",
      secret: true,
      description: `one shared GitHub webhook secret of at least ${MIN_WEBHOOK_SECRET_LENGTH} characters, when no named credentials are bound`,
    },
    repository: {
      type: "string",
      description: "optional owner/repo allowlist; deliveries for another repository are refused wrong_repository",
    },
    events: {
      type: "string[]",
      description: `optional X-GitHub-Event allowlist from ${GITHUB_WEBHOOK_EVENTS.join(", ")} (default: all four)`,
    },
    maxEventAgeHours: {
      type: "number",
      description: `events older than this are refused as stale_event (default ${DEFAULT_MAX_EVENT_AGE_HOURS})`,
    },
    retentionHours: {
      type: "number",
      description: `how long a signed body is remembered for replay detection (default ${DEFAULT_RETENTION_HOURS})`,
    },
    maxBodyBytes: {
      type: "number",
      description: `largest body read (default ${DEFAULT_MAX_BODY_BYTES})`,
    },
    perCredentialPerMinute: {
      type: "number",
      description: `attempts per credential per minute (default ${DEFAULT_PER_CREDENTIAL_PER_MINUTE})`,
    },
    unauthenticatedPerMinute: {
      type: "number",
      description: `refused attempts per minute before every request is refused for the rest of the minute (default ${DEFAULT_UNAUTHENTICATED_PER_MINUTE})`,
    },
  },
  plan(o) {
    const p = planned(o);
    return {
      options: {
        ...o,
        events: p.events,
        maxEventAgeHours: p.maxEventAgeHours,
        retentionHours: p.retentionHours,
        maxBodyBytes: p.maxBodyBytes,
        perCredentialPerMinute: p.perCredentialPerMinute,
        unauthenticatedPerMinute: p.unauthenticatedPerMinute,
      },
      does: [
        `verify GitHub X-Hub-Signature-256 webhooks${p.secret ? " with one shared secret" : " against named credentials looked up per request"}; signed bodies remembered ${p.retentionHours}h (a byte-identical body is a replay)`,
        `report normalized ${p.events.join(", ")} events${p.repository ? ` for ${p.repository}` : " for any valid owner/repo"} with allow-listed fields only, refusing events older than ${p.maxEventAgeHours}h`,
        `refuse more than ${p.perCredentialPerMinute} attempts a minute per credential, and every request for the rest of a minute with more than ${p.unauthenticatedPerMinute} refusals`,
      ],
      opens: true,
    };
  },
  start(api: SourceApi<GitHubWebhookBindings>) {
    const p = planned(api.options);
    const credentials: WebhookCredentials | undefined =
      api.bindings.credentials ?? (p.secret ? staticCredentials(api.id, p.secret) : undefined);
    if (!credentials) throw new Error(`github-webhook ${api.id}: needs a "secret" option or a "credentials" binding`);
    if (api.bindings.credentials && p.secret) {
      throw new Error(`github-webhook ${api.id}: give a "secret" option or a "credentials" binding, not both`);
    }
    const maxEventAgeMs = p.maxEventAgeHours * 3_600_000;

    // Kept with the registration, not this start: an unsubscribe and a new
    // subscriber must not hand a replayed request a fresh ledger or reset a limit.
    const replay = api.bindings.replay ?? api.keep("replay", () => new InMemoryReplayLedger());
    const audit = api.bindings.audit ?? api.keep("audit", () => new InMemoryWebhookAudit());
    const limiter = api.keep("limiter", () => new AttemptLimiter(p.perCredentialPerMinute, RATE_WINDOW_MS));
    const budget = api.bindings.budget ?? api.keep("budget", () => new FailureBudget(p.unauthenticatedPerMinute, RATE_WINDOW_MS));
    const handling = api.keep("handling", () => new Set<string>());

    const record = (reason: WebhookAuditEntry["reason"], credentialId?: string, count?: number) => {
      void Promise.resolve()
        .then(() =>
          audit.record({
            at: new Date(api.clock.now()).toISOString(),
            reason,
            ...(credentialId ? { credentialId } : {}),
            ...(count !== undefined ? { count } : {}),
          }),
        )
        .catch(() => {
          // A failing audit store must not become a second refusal oracle.
        });
    };
    const noise = new NoiseAggregator(api.clock, (count) => record("unauthenticated_flood", undefined, count));
    api.onStop(() => noise.stop());

    const untilStopped = <T>(work: () => MaybePromise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        if (api.signal.aborted) return reject(new SourceStoppedError(api.id));
        const onAbort = () => reject(new SourceStoppedError(api.id));
        api.signal.addEventListener("abort", onAbort, { once: true });
        Promise.resolve()
          .then(work)
          .then(resolve, reject)
          .finally(() => api.signal.removeEventListener("abort", onAbort));
      });

    const verify = async (request: ReceivedRequest, authenticated: () => void, held: Set<string>): Promise<ReceiveResult> => {
      const now = api.clock.now();
      const header = headerReader(request.headers);
      const refuse = (reason: WebhookRefusalReason, credentialId?: string, extra: { retryAfterSeconds?: number } = {}) => {
        budget.fail(api.clock.now());
        record(reason, credentialId);
        api.log.warn("github webhook request refused", { reason });
        return webhookRefusal(reason, extra);
      };

      // 2. Per-credential attempts. Every attempt counts, accepted or not.
      const presented = api.id;
      const retryAfter = limiter.retryAfterSeconds(presented, now);
      if (retryAfter !== undefined) return refuse("rate_limited", undefined, { retryAfterSeconds: retryAfter });
      limiter.record(presented, now);

      // 3. Credential, re-read per request: revocation and the off switch apply immediately.
      const credentialId = CREDENTIAL_ID.test(presented) ? presented : undefined;
      let credential: { id: string; secret: unknown; revoked: boolean } | undefined;
      try {
        const lookup: WebhookLookup = await untilStopped(() => credentials.lookup(credentialId ?? ""));
        if (!isRecord(lookup) || lookup.enabled !== true) {
          return lookup?.enabled === false ? refuse("disabled", credentialId) : refuse("policy_unavailable", credentialId);
        }
        const found: WebhookCredential | undefined = credentialId ? lookup.credential : undefined;
        if (isRecord(found)) credential = { id: found.id, secret: found.secret, revoked: found.revokedAt !== undefined };
      } catch (error) {
        if (error instanceof SourceStoppedError) throw error;
        api.log.warn("github webhook credentials unavailable", { code: "credential_lookup_failed" });
        return refuse("policy_unavailable", credentialId);
      }
      if (!credential || credential.id !== credentialId) return refuse("unknown_token");
      if (credential.revoked) return refuse("revoked_token", credential.id);
      const secret = credential.secret;
      if (typeof secret !== "string" || secret.length < MIN_WEBHOOK_SECRET_LENGTH) {
        api.log.warn(`github webhook credential "${credential.id}" has a secret shorter than ${MIN_WEBHOOK_SECRET_LENGTH} characters; rotate it`);
        return refuse("policy_unavailable", credential.id);
      }
      api.secret(secret);

      // 4. Header-only checks, before reading the body.
      const deliveryId = header("x-github-delivery");
      if (!deliveryId || !DELIVERY.test(deliveryId)) return refuse("malformed_request", credential.id);
      const eventHeader = header("x-github-event");
      if (!eventHeader || !GITHUB_EVENT_HEADER.test(eventHeader)) return refuse("malformed_request", credential.id);
      const signature = header("x-hub-signature-256");
      if (!signature || !HEX_SIGNATURE.test(signature)) return refuse("invalid_signature", credential.id);

      // 5. The body, only now, bounded.
      const body = await untilStopped(() => readBody(request.body, p.maxBodyBytes));
      if (!body) return refuse("malformed_request", credential.id);
      const received = api.clock.now();

      // 6. Constant-time HMAC-SHA256 over the raw received bytes.
      if (!signatureMatches(secret, body, signature)) return refuse("invalid_signature", credential.id);
      authenticated();

      // 7. Parse UTF-8 JSON object and normalize strictly after the signature holds.
      const parsed = parseJsonObject(body);
      const reportNormalizationRefusal = async (reason: GitHubWebhookRefusalReason, semanticKey?: string): Promise<ReceiveResult> => {
        if (reason === "malformed_request") record("malformed_request", credential.id);
        api.log.warn("github webhook delivery refused", { reason });
        try {
          await api.refuse(reason, semanticKey ? { dedupKey: semanticKey } : undefined);
        } catch (error) {
          if (error instanceof SourceStoppedError) throw error;
          if (!(error instanceof DeliveryError)) throw error;
        }
        return {
          accepted: false,
          status: GITHUB_REFUSAL_STATUS[reason],
          reason,
          retryable: false,
        };
      };
      if (parsed === undefined) return reportNormalizationRefusal("malformed_request");

      const norm = normalizeGitHubWebhookDelivery(eventHeader, parsed, {
        ...(p.repository !== undefined ? { repository: p.repository } : {}),
        events: p.events,
        receivedAt: received,
        maxEventAgeMs,
      });
      if (norm.kind === "refused") return reportNormalizationRefusal(norm.reason, norm.semanticKey);

      // 8. Replay reservation, keyed only on signed bytes (never unsigned headers).
      const replayKey = digest(credential.id, "signed-body", createHash("sha256").update(body).digest("hex"));
      const expiresAt = received + p.retentionHours * 3_600_000;
      if (handling.has(replayKey)) return refuse("replay", credential.id);
      handling.add(replayKey);
      held.add(replayKey);
      let reservation: ReplayReservation;
      const asked = Promise.resolve().then(() => replay.reserve(replayKey, expiresAt, received));
      try {
        reservation = await untilStopped(() => asked);
      } catch (error) {
        if (error instanceof SourceStoppedError) {
          void asked
            .then((late) =>
              isRecord(late) && late.outcome === "reserved" && typeof late.token === "string"
                ? replay.release(replayKey, late.token, api.clock.now())
                : undefined,
            )
            .catch(() => {});
          throw error;
        }
        api.log.warn("github webhook replay ledger unavailable", { code: "replay_reserve_failed" });
        return refuse("policy_unavailable", credential.id);
      }
      if (!isRecord(reservation) || (reservation.outcome === "reserved" ? typeof reservation.token !== "string" : reservation.outcome !== "replayed")) {
        api.log.warn("github webhook replay ledger unavailable", { code: "replay_reserve_malformed" });
        return refuse("policy_unavailable", credential.id);
      }
      if (reservation.outcome === "replayed") return refuse("replay", credential.id);
      const token = reservation.token;

      const settle = async (outcome: "commit" | "release") => {
        try {
          const owned =
            outcome === "commit"
              ? await replay.commit(replayKey, token, api.clock.now())
              : await replay.release(replayKey, token, api.clock.now());
          if (owned !== true) api.log.warn("github webhook replay reservation was not ours", { code: `replay_${outcome}_not_owned` });
        } catch {
          api.log.warn("github webhook replay ledger unavailable", { code: `replay_${outcome}_failed` });
        }
      };

      let delivering = true;
      let renewal: unknown;
      const lifetime = Math.max(expiresAt - received, MIN_LEASE_MS);
      const renewIn = (until: number) => {
        if (!delivering) return;
        renewal = api.clock.setTimer(renew, Math.max(1, (until - api.clock.now()) / 2));
      };
      const renew = () => {
        renewal = undefined;
        const t = api.clock.now();
        const until = t + lifetime;
        void Promise.resolve()
          .then(() => replay.extend(replayKey, token, until, t))
          .then(
            (owned) => {
              if (owned === true) renewIn(until);
              else api.log.warn("github webhook replay reservation lapsed during delivery", { code: "replay_extend_not_owned" });
            },
            () => api.log.warn("github webhook replay ledger unavailable", { code: "replay_extend_failed" }),
          );
      };
      renewIn(expiresAt);
      const stopRenewing = () => {
        delivering = false;
        if (renewal !== undefined) api.clock.clearTimer(renewal);
        renewal = undefined;
      };

      // 9. Report the normalized event with transport-agnostic dedupKey and transport deliveryId.
      try {
        const event = await api.emit(norm.name, norm.fields, {
          dedupKey: norm.semanticKey,
          deliveryId,
          occurredAt: norm.occurredAtMs,
        });
        stopRenewing();
        await settle("commit");
        return { accepted: true, status: 202, event };
      } catch (error) {
        stopRenewing();
        await settle("release");
        if (error instanceof SourceStoppedError) return { accepted: false, status: 404, reason: "not_listening", retryable: true };
        if (error instanceof DeliveryError) {
          record("delivery_failed", credential.id);
          return webhookRefusal("delivery_failed");
        }
        throw error;
      }
    };

    api.onReceive(async (request: ReceivedRequest): Promise<ReceiveResult> => {
      // 1. Global budget, before any lookup or audit write.
      if (!budget.admit(api.clock.now())) {
        noise.note();
        return webhookRefusal("rate_limited");
      }
      let admitted = true;
      const done = () => {
        if (!admitted) return;
        admitted = false;
        budget.release();
      };
      const held = new Set<string>();
      try {
        return await verify(request, done, held);
      } catch (error) {
        if (error instanceof SourceStoppedError) return { accepted: false, status: 404, reason: "not_listening", retryable: true };
        throw error;
      } finally {
        done();
        for (const key of held) handling.delete(key);
      }
    });
  },
};

function parseJsonObject(bytes: Buffer): Record<string, unknown> | undefined {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
