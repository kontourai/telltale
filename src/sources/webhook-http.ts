import { createHmac, timingSafeEqual } from "node:crypto";
import type { ReceivedRequest, ReceiveResult } from "../source-type.js";
import type { WebhookCredentials, WebhookRefusalReason } from "./webhook-guards.js";

/** Internal HTTP/crypto helpers shared by `webhook` and `github-webhook`. Not public API. */

export const DEFAULT_RETENTION_HOURS = 168;
export const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
export const MAX_MAX_BODY_BYTES = 10 * 1024 * 1024;
export const RATE_WINDOW_MS = 60_000;
/** The shortest lease a reservation is extended by while its delivery runs. */
export const MIN_LEASE_MS = 60_000;
export const DEFAULT_PER_CREDENTIAL_PER_MINUTE = 60;
export const DEFAULT_UNAUTHENTICATED_PER_MINUTE = 300;

export const CREDENTIAL_ID = /^[A-Za-z0-9_.-]{1,128}$/;
export const DELIVERY = /^[A-Za-z0-9_.:-]{1,128}$/;
export const HEX_SIGNATURE = /^sha256=([a-f0-9]{64})$/i;
export const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;

export const WEBHOOK_STATUS: Record<WebhookRefusalReason, 400 | 401 | 403 | 429 | 503> = {
  disabled: 403,
  unknown_token: 401,
  revoked_token: 403,
  malformed_request: 400,
  stale_timestamp: 403,
  invalid_signature: 403,
  replay: 403,
  rate_limited: 429,
  policy_unavailable: 403,
  delivery_failed: 503,
};

export function webhookRefusal(reason: WebhookRefusalReason, extra: { retryAfterSeconds?: number } = {}): ReceiveResult {
  return {
    accepted: false,
    status: WEBHOOK_STATUS[reason],
    reason,
    retryable: reason === "rate_limited" || reason === "delivery_failed",
    ...extra,
  };
}

export function staticCredentials(id: string, secret: string): WebhookCredentials {
  return { lookup: (presented) => ({ enabled: true, credential: presented === id ? { id, secret } : undefined }) };
}

/** The one signature comparison: format first, then equal lengths, then Node's constant-time primitive. */
export function signatureMatches(secret: string, signed: Buffer, signature: string | undefined): boolean {
  const match = signature ? HEX_SIGNATURE.exec(signature) : null;
  if (!match) return false;
  const expected = createHmac("sha256", secret).update(signed).digest();
  const received = Buffer.from(match[1]!, "hex");
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export function headerReader(headers: ReceivedRequest["headers"]): (name: string) => string | undefined {
  if (headers && typeof (headers as { get?: unknown }).get === "function") {
    const h = headers as { get(name: string): string | null };
    return (name) => h.get(name) ?? undefined;
  }
  // A repeated header is ambiguous for a credential: two spellings of one name,
  // or an array of several values, read as absent. Never first-wins or last-wins.
  const lower = new Map<string, string | null>();
  for (const [k, v] of Object.entries((headers ?? {}) as Record<string, string | string[] | undefined>)) {
    if (v === undefined) continue;
    const name = k.toLowerCase();
    const value = Array.isArray(v) ? (v.length === 1 ? v[0]! : null) : v;
    lower.set(name, lower.has(name) ? null : value);
  }
  return (name) => lower.get(name.toLowerCase()) ?? undefined;
}

export async function readBody(body: ReceivedRequest["body"], max: number): Promise<Buffer | null> {
  let value: Uint8Array | string | null | undefined;
  try {
    value = typeof body === "function" ? await body() : body;
  } catch {
    return null;
  }
  if (value === null || value === undefined) return null;
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return bytes.length > max ? null : bytes;
}
