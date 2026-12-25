import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { type Clock, SystemClock } from "./clock.js";
import { deepFreeze, MIN_SECRET_LENGTH, SecretRegistry } from "./secrets.js";
import {
  DeliveryError,
  type EmitMeta,
  type OptionSpec,
  type ReceivedRequest,
  type ReceiveResult,
  SourceError,
  type SourceApi,
  type SourcePlan,
  SourceStoppedError,
  type SourceType,
} from "./source-type.js";
import { folderSourceType } from "./sources/folder.js";
import { githubPollSourceType } from "./sources/github-poll.js";
import { githubWebhookSourceType } from "./sources/github-webhook.js";
import { webhookSourceType } from "./sources/webhook.js";
import { InMemoryStateStore, type StateStore } from "./store.js";
import { type Logger, type MaybePromise, type Refusal, silentLogger, type TelltaleEvent, type Trust } from "./types.js";
import { parseDuration } from "./util.js";

/** The longest wait between looks of a source whose looks keep failing (or its own interval, if longer). */
export const POLL_BACKOFF_MAX_MS = 15 * 60_000;
/** Reactions chained beyond this are dropped as a probable loop. */
export const DEFAULT_MAX_HOPS = 8;

const SOURCE_ID = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const EVENT_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
const REASON = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_DEDUP_KEY = 512;
const STATUS_NOTE_MAX = 200;

/** A subscriber: a function for events, or an object that also takes refusals. */
export type Subscriber =
  | ((event: TelltaleEvent) => MaybePromise<void>)
  | {
      event(event: TelltaleEvent): MaybePromise<void>;
      refusal?(refusal: Refusal): MaybePromise<void>;
    };

export interface Subscription {
  /**
   * Stop receiving. The last subscriber leaving stops the source, and this
   * resolves once it has stopped. Called from inside a subscriber of the same
   * source, it resolves once the stop has begun (no further look starts, a
   * later emit is dropped); the current look finishes after the subscriber
   * returns.
   */
  unsubscribe(): Promise<void>;
}

export interface AddSourceInput<Bindings = Record<string, unknown>> {
  /** Consumer-chosen id: lowercase letters, digits, `_`, `.`, `-`; at most 64. */
  id: string;
  /** A registered source type name. */
  type: string;
  options?: Record<string, unknown>;
  /**
   * The trust every event from this source carries. Defaults to `untrusted`.
   * Say `owner` only for a source nobody but its owner can make speak. A
   * signed webhook is still `untrusted` when its body carries text other
   * people wrote (issue titles, commit messages), whatever the secret.
   */
  trust?: Trust;
  bindings?: Bindings;
}

/** How a source is doing, safe to show anywhere (no outside text, secrets redacted). */
export interface SourceStatus {
  state: "stopped" | "starting" | "running" | "failing";
  startedAt?: string;
  /** Polling sources only. */
  lastLookAt?: string;
  lastOkAt?: string;
  failingSince?: string;
  failures: number;
  /** Why it is failing: a source-authored `SourceError` message, else "unexpected failure". */
  error?: string;
  /** The source type's own line. */
  note?: string;
  emitted: number;
  refused: number;
}

export interface SourceInfo {
  id: string;
  type: string;
  trust: Trust;
  /** Options with every secret value masked. */
  options: Record<string, unknown>;
  subscribers: number;
  status: SourceStatus;
}

export interface TelltaleHostOptions {
  clock?: Clock;
  state?: StateStore;
  logger?: Logger;
  /** Extra source types, by name, beside the built-ins (`webhook`, `github-poll`, `github-webhook`, `folder`). */
  types?: Record<string, SourceType<any>>;
  /** Jitter source in [0, 1). Default `Math.random`. Tests pass a constant. */
  random?: () => number;
  maxHops?: number;
}

interface Registration {
  id: string;
  typeName: string;
  type: SourceType<any>;
  options: Record<string, unknown>;
  secretKeys: string[];
  trust: Trust;
  bindings: Record<string, unknown>;
  statePrefix: string;
  /** Objects a source keeps across starts (`api.keep`). They go with the registration. */
  kept: Map<string, unknown>;
}

interface Running {
  abort: AbortController;
  stops: Array<() => MaybePromise<void>>;
  receive?: (request: ReceivedRequest) => Promise<ReceiveResult>;
  polling: boolean;
  pollTimer?: unknown;
  inflight?: Promise<void>;
  /** Requests a receiving source is still handling. A stop waits for them. */
  active: Set<Promise<unknown>>;
  /** Set once the stop began: resolves when the current look and requests ended and the stop functions ran. */
  drained?: Promise<void>;
}

interface MutableStatus {
  startedAt?: number;
  lastLookAt?: number;
  lastOkAt?: number;
  failingSince?: number;
  failures: number;
  error?: string;
  note?: string;
  emitted: number;
  refused: number;
  starting: boolean;
}

/** Which (host, source) deliveries the current async call is inside, so a subscriber that stops its own source is not asked to wait for itself. */
const delivering = new AsyncLocalStorage<ReadonlyArray<{ host: TelltaleHost; id: string }>>();
// The same store marks every piece of a source's own work: its start, its looks,
// its request handler, its deliveries and its stop functions. A stop or close()
// called from any of them begins the stop and does not wait for its own work.
/** The look the current async call belongs to, so `changed()` stages its write until that look succeeded. */
const looking = new AsyncLocalStorage<{ run: Running; staged: Map<string, { value: unknown }> }>();

const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());

/**
 * Holds typed sources and the subscriptions to them.
 *
 * Being added does nothing. A source starts on its first subscriber and stops
 * when the last one leaves, so an unsubscribed source holds no timer, no
 * watcher and accepts no request. Every event a source emits is stamped here:
 * id, time, topic, the source it entered through and that source's trust.
 * A source type cannot set trust, and nothing in a payload can raise it.
 */
export class TelltaleHost {
  readonly clock: Clock;
  /** Every secret Telltale knows. Consumers may add their own (`secrets.add`). */
  readonly secrets = new SecretRegistry();
  readonly #state: StateStore;
  readonly #logger: Logger;
  readonly #random: () => number;
  readonly #maxHops: number;
  readonly #types = new Map<string, SourceType<any>>();
  readonly #sources = new Map<string, Registration>();
  readonly #subscribers = new Map<string, Set<Subscriber>>();
  readonly #running = new Map<string, Running>();
  readonly #starting = new Map<string, Promise<void>>();
  /** The run each pending start builds, so a stop can abort a start that waits on `api.signal`. */
  readonly #startingRuns = new Map<string, Running>();
  /** Runs whose stop began but has not finished draining, by source. */
  readonly #draining = new Map<string, Set<Running>>();
  /** close() calls in progress: no request is accepted meanwhile. */
  #closing = 0;
  readonly #status = new Map<string, MutableStatus>();

  constructor(options: TelltaleHostOptions = {}) {
    this.clock = options.clock ?? new SystemClock();
    this.#state = options.state ?? new InMemoryStateStore();
    this.#logger = options.logger ?? silentLogger;
    this.#random = options.random ?? Math.random;
    this.#maxHops = options.maxHops ?? DEFAULT_MAX_HOPS;
    this.registerType("webhook", webhookSourceType);
    this.registerType("github-poll", githubPollSourceType);
    this.registerType("github-webhook", githubWebhookSourceType);
    this.registerType("folder", folderSourceType);
    for (const [name, type] of Object.entries(options.types ?? {})) this.registerType(name, type);
  }

  /** Make a source type available under `name`. Refuses a name already taken. */
  registerType(name: string, type: SourceType<any>): void {
    if (!SOURCE_ID.test(name)) throw new Error(`"${name}" is not a usable type name`);
    if (this.#types.has(name)) throw new Error(`a source type named "${name}" is already registered`);
    if (typeof type?.start !== "function") throw new Error(`source type "${name}" has no start function`);
    this.#types.set(name, type);
  }

  /** The registered type names. */
  types(): string[] {
    return [...this.#types.keys()];
  }

  /**
   * What adding a source would do, without adding it. Secret options come
   * back masked, and a copy of a secret anywhere else in the plan (another
   * option, a `does` line) comes back redacted.
   */
  plan(typeName: string, options: Record<string, unknown> = {}): SourcePlan {
    // This request's secrets are not the host's yet (nothing was added), so they are
    // redacted from this answer only: from the plan, and from any error checking it throws.
    let secrets = this.#requestSecrets(typeName, options);
    try {
      const { type, plan } = this.#plan(typeName, options);
      secrets = secrets.with(secretValues(type.options, plan.options));
      return secrets.deep({ ...plan, options: mask(type.options, plan.options) });
    } catch (error) {
      throw redactError(error, secrets);
    }
  }

  /** Register a source. It does not start until something subscribes. */
  add<B extends Record<string, unknown>>(input: AddSourceInput<B>): SourceInfo {
    let checked: { type: SourceType<any>; plan: SourcePlan; trust: Trust };
    // Every check is inside the boundary: an id, a type name or an option may carry a copy of a secret.
    try {
      if (typeof input.id !== "string" || !SOURCE_ID.test(input.id)) {
        throw new Error(`"${input.id}" is not a usable source id (lowercase letters, digits, _ . -, at most 64)`);
      }
      if (this.#sources.has(input.id)) throw new Error(`a source with id "${input.id}" exists already`);
      const trust = input.trust ?? "untrusted";
      if (trust !== "owner" && trust !== "untrusted") throw new Error(`trust must be "owner" or "untrusted"`);
      checked = { ...this.#plan(input.type, input.options ?? {}), trust };
    } catch (error) {
      throw redactError(error, this.#requestSecrets(input?.type, input?.options ?? {}));
    }
    const { type, plan, trust } = checked;
    const secretKeys = Object.keys(type.options).filter((k) => type.options[k]?.secret === true);
    for (const key of secretKeys) {
      const value = plan.options[key];
      if (value !== undefined) this.secrets.add(value as string);
    }
    const publicOptions = Object.fromEntries(Object.entries(plan.options).filter(([k]) => !secretKeys.includes(k)));
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([input.type, canonical(publicOptions)]))
      .digest("hex")
      .slice(0, 16);
    this.#sources.set(input.id, {
      id: input.id,
      typeName: input.type,
      type,
      options: plan.options,
      secretKeys,
      trust,
      bindings: (input.bindings ?? {}) as Record<string, unknown>,
      statePrefix: `${input.id}:${fingerprint}:`,
      kept: new Map(),
    });
    this.#status.set(input.id, { failures: 0, emitted: 0, refused: 0, starting: false });
    return this.info(input.id)!;
  }

  /** Stop and unregister a source. Its subscriptions end. Its state stays, keyed by its configuration. */
  async remove(id: string): Promise<boolean> {
    if (!this.#sources.has(id)) return false;
    this.#subscribers.delete(id);
    await this.#stop(id);
    this.#sources.delete(id);
    this.#status.delete(id);
    return true;
  }

  /**
   * Subscribe to a source's events (and, with an object subscriber, its
   * refusals). The first subscriber starts the source; if it cannot start,
   * this rejects and nothing stays subscribed.
   */
  async subscribe(id: string, subscriber: Subscriber): Promise<Subscription> {
    if (!this.#sources.has(id)) throw redactError(new Error(`there is no source "${id}"`), this.secrets);
    let set = this.#subscribers.get(id);
    if (!set) this.#subscribers.set(id, (set = new Set()));
    // A distinct wrapper per call, so the same function subscribed twice is two subscriptions.
    const entry: Subscriber = typeof subscriber === "function" ? (e) => subscriber(e) : { ...subscriber };
    set.add(entry);
    try {
      await this.#ensure(id);
    } catch (error) {
      set.delete(entry);
      // A start's error may quote a secret it was given.
      throw redactError(error, this.secrets);
    }
    // close() or remove() ran while the source was starting: this subscription is already over.
    if (!this.#subscribers.get(id)?.has(entry)) throw new Error(`source "${id}" was stopped while it was starting`);
    let done = false;
    return {
      unsubscribe: async () => {
        // Removing the subscription happens once; joining the stop it caused happens on every call.
        if (!done) {
          done = true;
          const current = this.#subscribers.get(id);
          current?.delete(entry);
          if (!current || current.size === 0) return this.#stop(id);
        }
        // Already removed (perhaps from inside its own delivery): wait for the drain still running.
        if (!this.#inside(id)) await this.#drained(id);
      },
    };
  }

  /**
   * Hand a request to a receiving source (a webhook). The consumer owns the
   * HTTP server; it answers with `status` from the result.
   */
  async receive(id: string, request: ReceivedRequest): Promise<ReceiveResult> {
    if (!this.#sources.has(id)) return { accepted: false, status: 404, reason: "unknown_source", retryable: false };
    if (this.#closing > 0) return { accepted: false, status: 404, reason: "not_listening", retryable: true };
    const running = this.#running.get(id);
    if (!running?.receive) return { accepted: false, status: 404, reason: "not_listening", retryable: true };
    return running.receive(request);
  }

  info(id: string): SourceInfo | undefined {
    const reg = this.#sources.get(id);
    if (!reg) return undefined;
    return {
      id: reg.id,
      type: reg.typeName,
      trust: reg.trust,
      options: this.secrets.deep(mask(reg.type.options, reg.options)),
      subscribers: this.#subscribers.get(id)?.size ?? 0,
      status: this.status(id)!,
    };
  }

  list(): SourceInfo[] {
    return [...this.#sources.keys()].map((id) => this.info(id)!);
  }

  status(id: string): SourceStatus | undefined {
    const s = this.#status.get(id);
    if (!s) return undefined;
    const running = this.#running.has(id);
    return {
      state: s.starting ? "starting" : !running ? "stopped" : s.failures ? "failing" : "running",
      startedAt: running ? iso(s.startedAt) : undefined,
      lastLookAt: iso(s.lastLookAt),
      lastOkAt: iso(s.lastOkAt),
      failingSince: iso(s.failingSince),
      failures: s.failures,
      error: s.error,
      note: s.note,
      emitted: s.emitted,
      refused: s.refused,
    };
  }

  /**
   * Stop every source, including one still starting (its `api.signal` is
   * aborted, and a start that finishes afterwards never runs) and one already
   * stopping. Resolves once every source drained: current looks and requests
   * finished and stop functions ran. No request is accepted meanwhile.
   * Registrations stay.
   */
  async close(): Promise<void> {
    this.#closing++;
    try {
      this.#subscribers.clear();
      const ids = new Set([...this.#running.keys(), ...this.#starting.keys(), ...this.#draining.keys()]);
      await Promise.all([...ids].map((id) => this.#stop(id)));
    } finally {
      this.#closing--;
    }
  }

  /** A registry with the host's secrets and the secret options of one request that was not added (yet). */
  #requestSecrets(typeName: unknown, options: unknown): SecretRegistry {
    const spec = typeof typeName === "string" ? this.#types.get(typeName)?.options : undefined;
    if (!spec || !options || typeof options !== "object") return this.secrets;
    return this.secrets.with(
      secretValues(spec, options as Record<string, unknown>).filter((v) => v.length >= MIN_SECRET_LENGTH),
    );
  }

  #plan(typeName: string, raw: Record<string, unknown>): { type: SourceType<any>; plan: SourcePlan } {
    const type = this.#types.get(typeName);
    if (!type) throw new Error(`there is no source type "${typeName}"`);
    const options = checkOptions(typeName, type.options, raw);
    const plan = type.plan ? type.plan(options) : { options, does: [`start a ${typeName} source`], opens: true };
    // A plan may fill in defaults; it may not invent options the type does not declare.
    checkOptions(typeName, type.options, plan.options);
    return { type, plan: { ...plan, options: { ...plan.options } } };
  }

  async #ensure(id: string): Promise<void> {
    if (this.#running.has(id)) return;
    const pending = this.#starting.get(id);
    if (pending) return pending;
    const job = this.#launch(id).finally(() => this.#starting.delete(id));
    this.#starting.set(id, job);
    return job;
  }

  async #launch(id: string): Promise<void> {
    const reg = this.#sources.get(id)!;
    const status = this.#status.get(id)!;
    const run: Running = { abort: new AbortController(), stops: [], polling: false, active: new Set() };
    const api = this.#api(reg, run, status);
    status.starting = true;
    this.#startingRuns.set(id, run);
    try {
      await this.#within(id, () => reg.type.start(api));
    } catch (error) {
      await this.#beginStop(id, run);
      status.starting = false;
      // Aborted by a stop while it started: not a failure of the source.
      if (run.abort.signal.aborted && !this.#wanted(id)) throw new Error(`source "${id}" was stopped while it was starting`);
      status.error = describeFailure(error, this.secrets);
      this.#log(reg.id).warn("source could not start", { error: status.error });
      throw error;
    } finally {
      this.#startingRuns.delete(id);
    }
    status.starting = false;
    // Unsubscribed, removed or closed while it was starting: it never runs.
    if (!this.#wanted(id) || run.abort.signal.aborted) {
      await this.#beginStop(id, run);
      this.#log(reg.id).info("source stopped before it ran");
      throw new Error(`source "${id}" was stopped while it was starting`);
    }
    status.startedAt = this.clock.now();
    this.#running.set(id, run);
    this.#log(reg.id).info("source started");
  }

  #wanted(id: string): boolean {
    return this.#sources.has(id) && (this.#subscribers.get(id)?.size ?? 0) > 0;
  }

  /** Run `fn` as this source's own work (see `delivering`). */
  #within<T>(id: string, fn: () => T): T {
    return delivering.run([...(delivering.getStore() ?? []), { host: this, id }], fn);
  }

  /** Inside this source's own work (a delivery, a look, its start, its request handler, a stop function), where waiting for the source to finish would wait for ourselves. */
  #inside(id: string): boolean {
    return (delivering.getStore() ?? []).some((d) => d.host === this && d.id === id);
  }

  async #stop(id: string): Promise<void> {
    const inside = this.#inside(id);
    const pending = this.#starting.get(id);
    if (pending) {
      // Nobody wants it: abort the start itself, so one waiting on api.signal ends now.
      if (!this.#wanted(id)) this.#startingRuns.get(id)?.abort.abort();
      if (!inside) await pending.catch(() => {});
    }
    const run = this.#running.get(id);
    // Unless still wanted by someone who subscribed while we were getting here.
    if (run && !this.#wanted(id)) {
      this.#running.delete(id);
      void this.#beginStop(id, run);
      const status = this.#status.get(id);
      if (status) Object.assign(status, { failures: 0, failingSince: undefined, error: undefined });
      this.#log(id).info("source stopped");
    }
    // Called from a subscriber of this source: the stop has begun, and it finishes
    // draining after that delivery returns. Anyone else waits for every drain.
    if (!inside) await this.#drained(id);
  }

  /**
   * Begin a stop (abort, cancel the next look) and start draining: wait for the
   * current look and every request still being handled, then run the stop
   * functions. The run stays in `#draining` until that is done.
   */
  #beginStop(id: string, run: Running): Promise<void> {
    if (run.drained) return run.drained;
    run.abort.abort();
    if (run.pollTimer !== undefined) this.clock.clearTimer(run.pollTimer);
    run.pollTimer = undefined;
    let set = this.#draining.get(id);
    if (!set) this.#draining.set(id, (set = new Set()));
    const draining = set;
    draining.add(run);
    run.drained = (async () => {
      await (run.inflight ?? Promise.resolve()).catch(() => {});
      await Promise.allSettled([...run.active]);
      for (const fn of run.stops.splice(0).reverse()) await this.#within(id, () => Promise.resolve().then(fn)).catch(() => {});
    })().finally(() => {
      draining.delete(run);
      if (draining.size === 0 && this.#draining.get(id) === draining) this.#draining.delete(id);
    });
    return run.drained;
  }

  async #drained(id: string): Promise<void> {
    await Promise.all([...(this.#draining.get(id) ?? [])].map((r) => r.drained));
  }

  #log(id: string): Logger {
    const secrets = this.secrets;
    const base = this.#logger;
    const wrap = (level: "info" | "warn") => (message: string, meta?: Record<string, unknown>) => {
      try {
        base[level](secrets.text(message), secrets.deep({ source: id, ...(meta ?? {}) }));
      } catch {
        // Diagnostics never change what a source does.
      }
    };
    return { info: wrap("info"), warn: wrap("warn") };
  }

  async #deliver(id: string, kind: "event" | "refusal", value: TelltaleEvent | Refusal): Promise<void> {
    const subscribers = [...(this.#subscribers.get(id) ?? [])];
    let failures = 0;
    const context = [...(delivering.getStore() ?? []), { host: this, id }];
    for (const sub of subscribers) {
      try {
        await delivering.run(context, async () => {
          if (kind === "event") await (typeof sub === "function" ? sub(value as TelltaleEvent) : sub.event(value as TelltaleEvent));
          else if (typeof sub !== "function" && sub.refusal) await sub.refusal(value as Refusal);
        });
      } catch (error) {
        failures++;
        this.#log(id).warn(`a subscriber failed to take a ${kind}`, { error: error instanceof Error ? error.name : "error" });
      }
    }
    if (failures) throw new DeliveryError(id, failures);
  }

  #api(reg: Registration, run: Running, status: MutableStatus): SourceApi<any> {
    const host = this;
    const clock = this.clock;
    const secrets = this.secrets;
    const log = this.#log(reg.id);
    const stateStore = this.#state;
    const key = (k: string) => `${reg.statePrefix}${k}`;
    const live = () => {
      if (run.abort.signal.aborted) throw new SourceStoppedError(reg.id);
    };

    const state = {
      async get<T>(k: string): Promise<T | undefined> {
        return (await stateStore.get(key(k))) as T | undefined;
      },
      async set(k: string, value: unknown): Promise<void> {
        await stateStore.set(key(k), value);
      },
      async delete(k: string): Promise<void> {
        await stateStore.delete(key(k));
      },
    };

    return {
      id: reg.id,
      type: reg.typeName,
      options: Object.freeze({ ...reg.options }),
      bindings: reg.bindings,
      clock,
      log,
      signal: run.abort.signal,
      state,

      async emit(name: string, payload: unknown, meta: EmitMeta): Promise<TelltaleEvent> {
        live();
        if (typeof name !== "string" || !EVENT_NAME.test(name)) throw new Error(`source ${reg.id}: "${name}" is not a usable event name`);
        if (!meta || typeof meta.dedupKey !== "string" || !meta.dedupKey || meta.dedupKey.length > MAX_DEDUP_KEY) {
          throw new Error(`source ${reg.id}: every event needs a dedupKey of 1-${MAX_DEDUP_KEY} characters`);
        }
        const hops = meta.cause ? meta.cause.hops + 1 : 0;
        if (hops > host.#maxHops) {
          log.warn("event dropped: too many hops (a loop?)", { hops });
          throw new SourceError(`event dropped after ${hops} hops`);
        }
        const now = clock.now();
        // Built field by field: nothing the source passed besides these can reach the envelope.
        const event: TelltaleEvent = {
          schemaVersion: 1,
          id: randomUUID(),
          ts: new Date(now).toISOString(),
          topic: `${reg.id}/${name}`,
          name,
          source: { id: reg.id, type: reg.typeName },
          payload: secrets.deep(payload ?? {}),
          // Stamped from the registration, the place the event entered. Never from the payload or meta.
          trust: reg.trust,
          dedupKey: secrets.text(meta.dedupKey),
          ...(typeof meta.deliveryId === "string" && meta.deliveryId ? { deliveryId: secrets.text(meta.deliveryId) } : {}),
          ...(typeof meta.occurredAt === "number" && Number.isFinite(meta.occurredAt)
            ? { occurredAt: new Date(meta.occurredAt).toISOString() }
            : {}),
          ...(meta.cause ? { cause: meta.cause.id } : {}),
          hops,
        };
        deepFreeze(event);
        status.emitted++;
        await host.#deliver(reg.id, "event", event);
        return event;
      },

      async refuse(reason: string, meta?: { dedupKey?: string }): Promise<void> {
        live();
        if (typeof reason !== "string" || !REASON.test(reason)) throw new Error(`source ${reg.id}: "${reason}" is not a closed reason`);
        const refusal: Refusal = deepFreeze({
          sourceId: reg.id,
          reason,
          ...(meta?.dedupKey ? { dedupKey: secrets.text(String(meta.dedupKey).slice(0, MAX_DEDUP_KEY)) } : {}),
          at: new Date(clock.now()).toISOString(),
        });
        status.refused++;
        await host.#deliver(reg.id, "refusal", refusal);
      },

      poll(every: string | number, look: (signal: AbortSignal) => MaybePromise<void>): void {
        const ms = parseDuration(every);
        if (run.polling) throw new Error(`source ${reg.id}: a source polls one thing`);
        run.polling = true;
        const signal = run.abort.signal;
        const round = () => {
          run.pollTimer = undefined;
          if (signal.aborted) return;
          status.lastLookAt = clock.now();
          // Assigned before the look starts (a microtask later), so a stop the look
          // itself triggers already sees it as the work to drain.
          run.inflight = Promise.resolve().then(async () => {
            try {
              const staged = new Map<string, { value: unknown }>();
              await host.#within(reg.id, () => looking.run({ run, staged }, () => look(signal)));
              if (signal.aborted) return;
              // What changed() saw is remembered only now that the whole look, delivery included, worked.
              for (const [k, v] of staged) await state.set(k, v);
              if (status.failures) log.info(`works again after ${status.failures} failed look(s)`);
              Object.assign(status, { lastOkAt: clock.now(), failures: 0, failingSince: undefined, error: undefined });
            } catch (error) {
              if (signal.aborted || error instanceof SourceStoppedError) return;
              // Said once, not at every round: the status line carries it from here.
              if (!status.failures) log.warn("could not look", { error: describeFailure(error, secrets) });
              status.failures++;
              status.failingSince ??= clock.now();
              status.error = describeFailure(error, secrets);
            }
          });
          void run.inflight.then(() => {
            run.inflight = undefined;
            if (signal.aborted) return;
            const wait = status.failures
              ? Math.min(ms * 2 ** Math.min(status.failures, 12), Math.max(ms, POLL_BACKOFF_MAX_MS))
              : ms;
            run.pollTimer = clock.setTimer(round, wait * (0.9 + host.#random() * 0.2));
          });
        };
        // Not awaited: a slow first look must not hold up the start of everything else.
        run.pollTimer = clock.setTimer(round, 0);
      },

      async changed<T>(value: T, slot = ""): Promise<{ previous: T } | undefined> {
        const k = `seen:${slot}`;
        const look = looking.getStore();
        const staged = look?.run === run ? look.staged : undefined;
        const before = (staged?.has(k) ? (staged.get(k) as { value: T }) : await state.get<{ value: T }>(k)) ?? undefined;
        if (before && JSON.stringify(before.value) === JSON.stringify(value)) return undefined;
        // Inside a look, staged: a look that fails (a subscriber threw) sees the same change again next time.
        if (staged) staged.set(k, { value: structuredClone(value) });
        else await state.set(k, { value });
        return before ? { previous: before.value } : undefined;
      },

      keep<T>(name: string, create: () => T): T {
        if (!reg.kept.has(name)) reg.kept.set(name, create());
        return reg.kept.get(name) as T;
      },

      secret(value: string | undefined): void {
        if (value) secrets.add(value);
      },

      status(note: string): void {
        status.note = secrets.text(String(note)).slice(0, STATUS_NOTE_MAX);
      },

      onReceive(handler) {
        run.receive = async (request) => {
          if (run.abort.signal.aborted) return { accepted: false, status: 404, reason: "not_listening", retryable: true };
          // Tracked, so a stop waits for this request to finish.
          const handling = host.#within(reg.id, () => handler(request));
          run.active.add(handling);
          try {
            return await handling;
          } finally {
            run.active.delete(handling);
          }
        };
      },

      onStop(fn) {
        run.stops.push(fn);
      },
    };
  }
}

/** An error safe to hand back through a public method: the same message with every secret redacted, nothing else attached. */
function redactError(error: unknown, secrets: SecretRegistry): Error {
  const message = secrets.text(error instanceof Error ? error.message : String(error));
  const clean = error instanceof SourceError ? new SourceError(message) : new Error(message);
  // The name is redacted too, and set before the stack is first read, which formats the
  // stack's first line from it; the stack is then redacted once more as a whole.
  if (error instanceof Error && !(error instanceof SourceError)) clean.name = secrets.text(String(error.name));
  clean.stack = secrets.text(String(clean.stack));
  return clean;
}

/** Status text for a failure: a source-authored message, or nothing that could quote outside content. */
function describeFailure(error: unknown, secrets: SecretRegistry): string {
  if (error instanceof SourceError) return secrets.text(error.message).slice(0, STATUS_NOTE_MAX);
  return "unexpected failure";
}

function mask(spec: Readonly<Record<string, OptionSpec>>, options: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(options).map(([k, v]) => [k, spec[k]?.secret === true && v !== undefined ? "[secret]" : v]),
  );
}

function secretValues(spec: Readonly<Record<string, OptionSpec>>, options: Record<string, unknown>): string[] {
  return Object.entries(options).flatMap(([k, v]) => (spec[k]?.secret === true && typeof v === "string" ? [v] : []));
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

function checkOptions(
  typeName: string,
  spec: Readonly<Record<string, OptionSpec>>,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${typeName}: options must be an object`);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    const s = spec[k];
    if (!s) throw new Error(`${typeName}: unknown option "${k}"`);
    if (v === undefined) continue;
    const ok =
      s.type === "string[]"
        ? Array.isArray(v) && v.every((x) => typeof x === "string")
        : s.type === "object"
          ? !!v && typeof v === "object" && !Array.isArray(v)
          : typeof v === s.type && (s.type !== "number" || Number.isFinite(v));
    if (!ok) throw new Error(`${typeName}: option "${k}" must be ${s.type}`);
    if (s.secret && (typeof v !== "string" || v.length < 8)) throw new Error(`${typeName}: secret option "${k}" must be at least 8 characters`);
    out[k] = v;
  }
  for (const [k, s] of Object.entries(spec)) if (s.required && out[k] === undefined) throw new Error(`${typeName}: needs option "${k}"`);
  return out;
}
