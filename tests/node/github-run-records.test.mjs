// What the workflow-run source remembers: each delivered run is recorded for
// good under `run:<id>`, nothing is forgotten, and the cursor only reports
// gaps. The pure step and the lister are tested here too, for the rules they
// carry. Stores of 0.1.0, 0.1.1 and 0.1.2 come from fixtures/legacy-stores.json,
// produced by running the real source of each release (see make-legacy-stores.mjs).
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CURSOR_OVERLAP_MS, InMemoryStateStore, githubPollStep, listGitHubWorkflowRuns } from "../../dist/index.js";
import { storedStateReaders } from "../../dist/sources/github-poll.js";
import { newHost, collect } from "./helpers.mjs";
import { REPO, T0, workflowRun } from "./run-field-rows.mjs";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const LEGACY = JSON.parse(readFileSync(new URL("../fixtures/legacy-stores.json", import.meta.url), "utf8"));

/** A run row: GitHub's shape, updated at `ms`. */
const row = (id, ms, { attempt = 1, sha } = {}) => ({ ...workflowRun({ id }), run_attempt: attempt, updated_at: iso(ms), ...(sha ? { head_sha: sha } : {}) });
const keyOf = (id, attempt = 1) => `workflow_run:${id}:${attempt}:completed`;
const keysOf = (events) => events.map((e) => e.dedupKey);
const respond = (runs, total = runs.length) => new Response(JSON.stringify({ total_count: total, workflow_runs: runs }), { status: 200 });

// Every store a test builds is read back by the source's own readers afterwards.
const stores = [];
afterEach(() => {
  while (stores.length) {
    const store = stores.pop();
    for (const key of store.keys()) {
      if (key.endsWith(":poll")) assert.ok(storedStateReaders.checkedPoll(store.get(key)) !== undefined, `${key} passes its reader`);
      else if (/:run:\d+$/.test(key)) storedStateReaders.checkedAttempts(store.get(key));
    }
  }
});

/** A source over a listing the test changes between looks. `listed({ file, now })` gives the page. */
function liveSource({ start = T0, state, options = {}, listed, total, register = true }) {
  const context = newHost({ start, ...(state ? { options: { state } } : {}) });
  const store = state ?? context.state;
  if (register) {
    stores.push(store);
    // Every write is checked as it happens: this version only writes what its own readers accept.
    const set = store.set.bind(store);
    store.set = (key, value) => {
      if (key.endsWith(":poll")) assert.ok("current" in (storedStateReaders.checkedPoll(value) ?? {}), "a poll record this version writes is a v 3 record with a cursor");
      else if (key.includes(":run:")) assert.ok(storedStateReaders.checkedAttempts(value).length > 0, "a run record is never empty");
      return set(key, value);
    };
  }
  const fetch = async (url) => {
    const file = /\/workflows\/([^/]+)\/runs/.exec(url)?.[1];
    const runs = listed({ file, now: context.clock.now() });
    return respond(runs, total);
  };
  context.host.add({ id: "ci", type: "github-poll", options: { repository: REPO, every: "5m", ...options }, bindings: { fetch } });
  return { ...context, state: store, poll: () => store.get(store.keys().find((key) => key.endsWith(":poll"))), runRecords: () => Object.fromEntries(store.keys().filter((k) => /:run:\d+$/.test(k)).map((k) => [k.split(":run:")[1], store.get(k)])) };
}

async function begin(source) {
  const seen = await collect(source.host, "ci");
  await source.clock.advance(0);
  return seen;
}

// ---- the lister and the step -------------------------------------------------------------------

test("the lister does not read total_count or Link: a full page is partial, a shorter one is not", async () => {
  const of = (body, headers = {}, perPage) => listGitHubWorkflowRuns({ repository: REPO, perPage, fetch: async () => new Response(JSON.stringify(body), { headers }) });
  const one = row(1, T0 - MINUTE);
  for (const total_count of [undefined, "818", null, -5, 1.5, 0, 818, 2 ** 60]) {
    const page = await of({ total_count, workflow_runs: [one] });
    assert.deepEqual([page.kind, page.partial], ["runs", false], String(total_count));
  }
  assert.equal((await of({ workflow_runs: [one] }, { link: '<x>; rel="next"' })).partial, false);
  assert.equal((await of({ workflow_runs: [one, row(2, T0)] }, {}, 2)).partial, true, "a full page");
  assert.equal((await of({ total_count: 1 })).outcome, "unavailable", "the runs array is still required");
});

test("the step returns every valid fresh run every look; the cursor leaves out only refused rows", () => {
  const newest = row(1, T0 - MINUTE);
  const late = row(2, T0 - 20 * MINUTE);
  const stale = row(3, T0 - 80 * HOUR);
  const page = (...runs) => [{ kind: "runs", runs, partial: false }];
  const one = githubPollStep({ listings: page(newest, stale), cursor: undefined, repository: REPO, observedAt: T0 });
  assert.equal(one.cursor.cursorMs, T0 - MINUTE);
  const two = githubPollStep({ listings: page(newest, late, stale), cursor: one.cursor, repository: REPO, observedAt: T0 + 5 * MINUTE });
  const events = two.observations.filter((o) => o.kind === "event").map((o) => o.semanticKey);
  assert.deepEqual(events, [keyOf(2), keyOf(1)], "a run 20 minutes before the cursor is fresh and valid: returned");
  assert.ok(!two.observations.some((o) => o.semanticKey === keyOf(3)), "a stale row the cursor has passed is left out");
  const again = githubPollStep({ listings: page(newest, late, stale), cursor: two.cursor, repository: REPO, observedAt: T0 + 10 * MINUTE });
  assert.deepEqual(again.observations.filter((o) => o.kind === "event").map((o) => o.semanticKey), [keyOf(2), keyOf(1)], "and every look after");
});

test("the step's cursor is the newest of the previous cursor, the newest accepted run and the freshness bound, after any look that did not fail", () => {
  const step = (runs, cursor, observedAt, partial = false) => githubPollStep({ listings: [{ kind: "runs", runs, partial }], cursor, repository: REPO, observedAt, maxEventAgeMs: HOUR });
  assert.equal(step([], undefined, T0).cursor.cursorMs, T0 - HOUR, "the bound, as a number");
  assert.equal(step([row(1, T0 - MINUTE)], undefined, T0).cursor.cursorMs, T0 - MINUTE);
  assert.equal(step([row(1, T0 - 30 * MINUTE)], { cursorMs: T0 - MINUTE }, T0).cursor.cursorMs, T0 - MINUTE, "never back");
  assert.equal(step([row(1, T0 - 30 * MINUTE)], { cursorMs: T0 + HOUR }, T0 - HOUR).cursor.cursorMs, T0 + HOUR, "a clock set back does not lower it");
  const future = step([row(1, T0 + 30 * MINUTE)], undefined, T0);
  assert.equal(future.observations[0].kind, "refused");
  assert.equal(future.cursor.cursorMs, T0 - HOUR, "a refused run never moves it");
  assert.equal(step([row(1, T0 - MINUTE), row(2, T0 - 2 * MINUTE)], undefined, T0, true).cursor.cursorMs, T0 - MINUTE, "a partial look moves it too");
  const failed = githubPollStep({ listings: [{ kind: "failed", outcome: "unavailable", detail: "x" }], cursor: { cursorMs: 5 }, repository: REPO, observedAt: T0 });
  assert.deepEqual([failed.outcome, failed.cursor], ["unavailable", { cursorMs: 5 }]);
});

test("partial: a full page whose oldest run is newer than both the previous cursor and the freshness bound, and only then", () => {
  const full = (...runs) => ({ kind: "runs", runs, partial: true });
  const step = (listing, cursor) => githubPollStep({ listings: [listing], cursor, repository: REPO, observedAt: T0, maxEventAgeMs: HOUR });
  const fresh = full(row(1, T0 - 20 * MINUTE), row(2, T0 - 10 * MINUTE));
  assert.equal(step(fresh, { cursorMs: T0 - 30 * MINUTE }).outcome, "partial", "newer than the cursor");
  assert.equal(step(fresh, undefined).outcome, "partial", "newer than the bound, with no cursor");
  assert.equal(step(full(row(1, T0 - 40 * MINUTE), row(2, T0 - 10 * MINUTE)), { cursorMs: T0 - 30 * MINUTE }).outcome, "ok", "reaches the cursor");
  assert.equal(step(full(row(1, T0 - 2 * HOUR), row(2, T0 - 10 * MINUTE)), undefined).outcome, "ok", "reaches past the bound");
  assert.equal(step(full(row(1, T0 - 30 * MINUTE), row(2, T0 - 10 * MINUTE)), { cursorMs: T0 - 30 * MINUTE }).outcome, "ok", "at the cursor");
  assert.equal(step({ kind: "runs", runs: [row(1, T0 - 20 * MINUTE)], partial: false }, { cursorMs: T0 - 30 * MINUTE }).outcome, "ok", "a short page");
  assert.equal(githubPollStep({ listings: [full(row(1, T0 - 2 * HOUR)), full(row(2, T0 - 10 * MINUTE))], cursor: undefined, repository: REPO, observedAt: T0, maxEventAgeMs: HOUR }).outcome, "partial", "one page that may hold more is enough");
});

// ---- #8 -----------------------------------------------------------------------------------------

test("#8: an established repository gets a cursor on the first look, and partial is only a burst, once", async () => {
  const PER_PAGE = 20;
  let listed = Array.from({ length: PER_PAGE }, (_, i) => row(818 - i, T0 - i * 25 * MINUTE));
  const source = liveSource({ listed: () => listed, total: 818, options: { maxEventAgeHours: 1 } });
  const { events } = await begin(source);
  assert.equal(typeof source.poll().cursor.cursorMs, "number", "the first look sets a numeric cursor");
  assert.equal(source.poll().cursor.cursorMs, T0);
  assert.equal(source.host.status("ci").note, "", "its full page reaches past the freshness bound: complete");
  for (let i = 0; i < 3; i++) {
    await source.clock.advance(5 * MINUTE);
    assert.equal(source.host.status("ci").note, "", `look ${i + 2}: not partial`);
    assert.equal(source.poll().cursor.cursorMs, T0);
  }
  assert.equal(events.length, 0, "the first look was the starting point");
  // A whole page of newer runs arrives.
  listed = Array.from({ length: PER_PAGE }, (_, i) => row(900 + i, T0 + 15 * MINUTE + i * 10_000));
  await source.clock.advance(5 * MINUTE);
  assert.equal(source.host.status("ci").note, "the last look may have missed runs beyond the page");
  assert.equal(source.poll().cursor.cursorMs, T0 + 15 * MINUTE + 19 * 10_000, "the cursor moved on");
  assert.equal(events.length, PER_PAGE);
  await source.clock.advance(5 * MINUTE);
  assert.equal(source.host.status("ci").note, "", "the next look is complete");
  assert.equal(events.length, PER_PAGE, "and delivers nothing again");
});

// ---- delivered once, across everything --------------------------------------------------------------

test("a delivered run is recorded under run:<id> as the ascending attempts delivered, and the poll record holds no seen map", async () => {
  let listed = [];
  const source = liveSource({ listed: () => listed });
  const { events } = await begin(source);
  listed = [row(5, T0 + MINUTE)];
  await source.clock.advance(5 * MINUTE);
  assert.deepEqual(source.runRecords(), { 5: [1] });
  listed = [row(5, T0 + 6 * MINUTE, { attempt: 2 }), row(5, T0 + MINUTE)];
  await source.clock.advance(5 * MINUTE);
  assert.deepEqual(source.runRecords(), { 5: [1, 2] });
  assert.deepEqual(keysOf(events), [keyOf(5, 1), keyOf(5, 2)]);
  assert.deepEqual(Object.keys(source.poll()).sort(), ["cursor", "refused", "v"]);
  assert.equal(source.poll().v, 3);
});

async function deliveredOnce(name, build) {
  test(name, async () => {
    const A = row(1, T0 + 2 * MINUTE);
    const N = row(2, T0 + 10 * MINUTE);
    await build({ A, N, options: { maxEventAgeHours: 1 } });
  });
}

deliveredOnce("delivered once across a restart; a never-delivered run is delivered", async ({ A, N, options }) => {
  let listed = [];
  const first = liveSource({ listed: () => listed, options });
  const one = await begin(first);
  listed = [A];
  await first.clock.advance(5 * MINUTE);
  await first.host.close();
  const second = liveSource({ state: first.state, start: T0 + 6 * MINUTE, listed: () => [A, N], options });
  const two = await begin(second);
  await second.clock.advance(5 * MINUTE);
  assert.deepEqual([keysOf(one.events), keysOf(two.events)], [[keyOf(1)], [keyOf(2)]]);
});

deliveredOnce("delivered once with the clock moved forward past the freshness window and back", async ({ A, N, options }) => {
  let listed = [];
  const first = liveSource({ listed: () => listed, options });
  const one = await begin(first);
  listed = [A];
  await first.clock.advance(5 * MINUTE);
  await first.host.close();
  const later = liveSource({ state: first.state, start: T0 + 10 * HOUR, listed: () => [A], options });
  const two = await begin(later);
  await later.clock.advance(5 * MINUTE);
  await later.host.close();
  const back = liveSource({ state: first.state, start: T0 + 30 * MINUTE, listed: () => [A, N], options });
  const three = await begin(back);
  await back.clock.advance(5 * MINUTE);
  assert.deepEqual([keysOf(one.events), two.events.length, two.refusals.length, keysOf(three.events)], [[keyOf(1)], 0, 0, [keyOf(2)]]);
});

deliveredOnce("delivered once when it leaves the page and returns after newer runs are deleted, with the clock set back", async ({ A, N, options }) => {
  const newer = Array.from({ length: 3 }, (_, i) => row(100 + i, T0 + 90 * MINUTE + i * MINUTE));
  let listed = [];
  const first = liveSource({ listed: () => listed, options });
  const one = await begin(first);
  listed = [A];
  await first.clock.advance(5 * MINUTE);
  listed = newer;
  for (let i = 0; i < 20; i++) await first.clock.advance(5 * MINUTE);
  assert.ok(first.clock.now() > T0 + 100 * MINUTE);
  await first.host.close();
  const back = liveSource({ state: first.state, start: T0 + 30 * MINUTE, listed: () => [A, N], options });
  const two = await begin(back);
  await back.clock.advance(5 * MINUTE);
  assert.deepEqual(keysOf(one.events).filter((k) => k === keyOf(1)), [keyOf(1)]);
  assert.deepEqual(keysOf(two.events), [keyOf(2)], "A is back on the page and fresh again: not delivered again; N is");
});

deliveredOnce("delivered once when the same attempt returns with a newer updated_at", async ({ A, N, options }) => {
  let listed = [];
  const source = liveSource({ listed: () => listed, options });
  const { events } = await begin(source);
  listed = [A];
  await source.clock.advance(5 * MINUTE);
  listed = [{ ...A, updated_at: iso(T0 + 20 * MINUTE) }, N];
  await source.clock.advance(5 * MINUTE);
  await source.clock.advance(5 * MINUTE);
  assert.deepEqual(keysOf(events), [keyOf(1), keyOf(2)]);
});

deliveredOnce("delivered once when a row turns malformed and valid again; a refusal is reported once", async ({ A, N, options }) => {
  let listed = [];
  const source = liveSource({ listed: () => listed, options });
  const { events, refusals } = await begin(source);
  listed = [A];
  await source.clock.advance(5 * MINUTE);
  const badA = { ...A, head_sha: "not-a-sha" };
  const badN = { ...N, head_sha: "not-a-sha" };
  listed = [badA, badN];
  await source.clock.advance(5 * MINUTE);
  await source.clock.advance(5 * MINUTE);
  listed = [A, N];
  await source.clock.advance(5 * MINUTE);
  await source.clock.advance(5 * MINUTE);
  assert.deepEqual(keysOf(events), [keyOf(1), keyOf(2)], "each once");
  assert.deepEqual(refusals.map((r) => [r.reason, r.dedupKey]), [["malformed_request", keyOf(2)]], "the never-delivered one was refused once; the delivered one is not refused");
});

deliveredOnce("delivered once when two listings hold the run with different times; the newest valid copy is the one", async ({ A, N, options }) => {
  const options2 = { ...options, workflowFiles: ["a.yml", "b.yml"] };
  const copies = (now) => ({ "a.yml": [{ ...A, updated_at: iso(T0 + 2 * MINUTE) }], "b.yml": [{ ...A, updated_at: iso(T0 + 4 * MINUTE) }, N] });
  let on = false;
  const source = liveSource({ listed: ({ file, now }) => (on ? copies(now)[file] : []), options: options2 });
  const { events } = await begin(source);
  on = true;
  await source.clock.advance(5 * MINUTE);
  await source.clock.advance(5 * MINUTE);
  assert.deepEqual(keysOf(events), [keyOf(1), keyOf(2)]);
  assert.equal(events[0].occurredAt, iso(T0 + 4 * MINUTE).replace("Z", ".000Z"), "the newest copy's time");
});

deliveredOnce("another event's subscriber rejecting does not repeat a run already delivered in the look, and does not lose the one rejected", async ({ A, options }) => {
  const N = row(2, T0 + 4 * MINUTE);
  let listed = [];
  const source = liveSource({ listed: () => listed, options });
  const taken = [];
  let rejecting = true;
  await source.host.subscribe("ci", (event) => {
    if (event.dedupKey === keyOf(2) && rejecting) throw new Error("subscriber down");
    taken.push(event.dedupKey);
  });
  await source.clock.advance(0);
  listed = [A, N];
  await source.clock.advance(5 * MINUTE);
  assert.deepEqual(taken, [keyOf(1)]);
  assert.deepEqual(source.runRecords(), { 1: [1] }, "A is recorded before the failure goes on, N is not");
  assert.equal(source.host.status("ci").state, "failing");
  rejecting = false;
  for (let i = 0; i < 8; i++) await source.clock.advance(5 * MINUTE);
  assert.deepEqual(taken, [keyOf(1), keyOf(2)], "N at the next look, A not again");
  assert.deepEqual(source.runRecords(), { 1: [1], 2: [1] });
});

test("#9's clock sequence, as the issue has it: deliver, advance past the bound, restart earlier with the same store: reported once", async () => {
  const run = row(9, T0 + 2 * MINUTE);
  const N = row(10, T0 + 10 * MINUTE);
  const options = { maxEventAgeHours: 1 };
  let listed = [];
  const first = liveSource({ listed: () => listed, options });
  const one = await begin(first);
  listed = [run];
  await first.clock.advance(5 * MINUTE);
  for (let i = 0; i < 16; i++) await first.clock.advance(5 * MINUTE);
  assert.equal(first.clock.now(), T0 + 85 * MINUTE);
  await first.host.close();
  const second = liveSource({ state: first.state, start: T0 + 30 * MINUTE, listed: () => [run, N], options });
  const two = await begin(second);
  await second.clock.advance(5 * MINUTE);
  await second.clock.advance(5 * MINUTE);
  assert.deepEqual([keysOf(one.events), keysOf(two.events), one.refusals.length + two.refusals.length], [[keyOf(9)], [keyOf(10)], 0]);
});

// ---- the first look, and refusals ---------------------------------------------------------------------

test("the first look with no poll record is the baseline: every valid run is recorded, none emitted; with backfill fresh ones are emitted and recorded", async () => {
  const runs = [row(1, T0 - 80 * HOUR), row(2, T0 - 30 * MINUTE), row(3, T0 - MINUTE), { ...row(4, T0 - MINUTE), head_sha: "bad" }];
  const plain = liveSource({ listed: () => runs });
  const one = await begin(plain);
  assert.deepEqual([one.events.length, one.refusals.length], [0, 0]);
  assert.deepEqual(plain.runRecords(), { 2: [1], 3: [1] });
  await plain.clock.advance(5 * MINUTE);
  assert.equal(one.events.length, 0, "and they are not delivered afterwards");
  const filled = liveSource({ listed: () => runs, options: { backfill: true } });
  const two = await begin(filled);
  assert.deepEqual(keysOf(two.events), [keyOf(2), keyOf(3)]);
  assert.deepEqual(two.refusals.map((r) => [r.reason, r.dedupKey]), [["stale_event", keyOf(1)], ["malformed_request", keyOf(4)]]);
  assert.deepEqual(filled.runRecords(), { 2: [1], 3: [1] });
});

test("a refusal is kept only while its key is on a listing of the look, a look that fails drops nothing, and no time is involved", async () => {
  const bad = { ...row(5, T0 - MINUTE), updated_at: "not a time" };
  let listed = [bad];
  const source = liveSource({ listed: () => listed, options: { backfill: true, every: "1h", maxEventAgeHours: 1 } });
  const { refusals } = await begin(source);
  for (let i = 0; i < 5; i++) await source.clock.advance(HOUR);
  assert.deepEqual(refusals.map((r) => r.dedupKey), [keyOf(5)], "reported once over six looks, six hours past the window");
  assert.deepEqual(Object.keys(source.poll().refused), [keyOf(5)]);
  listed = [];
  await source.clock.advance(HOUR);
  assert.deepEqual(source.poll().refused, {}, "dropped when on no listing");
  listed = [bad];
  await source.clock.advance(HOUR);
  assert.equal(refusals.length, 2, "and reported again when it returns");
});

test("a look that fails drops no refusal", async () => {
  const bad = { ...row(5, T0 - MINUTE), updated_at: "not a time" };
  let status = 200;
  const context = newHost({ start: T0 });
  stores.push(context.state);
  context.host.add({
    id: "ci",
    type: "github-poll",
    options: { repository: REPO, every: "5m", backfill: true },
    bindings: { fetch: async () => (status === 200 ? respond([bad]) : new Response("{}", { status })) },
  });
  await collect(context.host, "ci");
  await context.clock.advance(0);
  const key = context.state.keys().find((k) => k.endsWith(":poll"));
  const before = JSON.stringify(context.state.get(key));
  status = 401;
  await context.clock.advance(5 * MINUTE);
  assert.equal(context.host.status("ci").state, "failing");
  assert.equal(JSON.stringify(context.state.get(key)), before, "nothing changed");
});

// ---- an older store --------------------------------------------------------------------------------

/** The prefix a source with these options keeps its state under, found by running one. */
async function prefixFor(options) {
  const probe = liveSource({ listed: () => [], options, register: false });
  await collect(probe.host, "ci");
  await probe.clock.advance(0);
  return probe.state.keys().find((k) => k.endsWith(":poll")).replace(/poll$/, "");
}

/** A store holding what `version` left behind, moved to the prefix a source with `options` uses. */
async function legacyStore(version, options = {}) {
  const prefix = await prefixFor(options);
  const store = new InMemoryStateStore();
  for (const [key, value] of Object.entries(LEGACY.stores[version])) store.set(key.replace(/^.*:(poll)$/, `${prefix}$1`), structuredClone(value));
  return store;
}

const upgradedAt = T0 + 20 * MINUTE;
const page = (...extra) => [row(1, T0 + MINUTE), row(2, T0 + 14 * MINUTE), ...extra];

for (const version of Object.keys(LEGACY.stores)) {
  test(`upgrade from ${version}: a delivered, forgotten run still fresh on the page is not emitted, then or later; a newer run is, once; the record is v 3 with nothing of the old store kept`, async () => {
    assert.equal(Object.keys(LEGACY.stores[version])[0], `${(await prefixFor({}))}poll`, "the fixture's state keys are the ones this source uses");
    const state = await legacyStore(version);
    const N = row(3, T0 + 20 * MINUTE);
    const listed = page(N);
    const source = liveSource({ state, start: upgradedAt, listed: () => listed });
    const { events, refusals } = await begin(source);
    assert.deepEqual([keysOf(events), refusals.length], [[keyOf(3)], 0]);
    assert.deepEqual(source.runRecords(), { 1: [1], 2: [1], 3: [1] }, "run 1 was left out, run 2 carried over, run 3 delivered");
    assert.equal(source.poll().v, 3);
    assert.deepEqual(Object.keys(source.poll()).sort(), ["cursor", "refused", "v"], "nothing of the old store is remembered");
    let writes = 0;
    const set = state.set.bind(state);
    state.set = (...args) => (writes++, set(...args));
    await source.clock.advance(5 * MINUTE);
    await source.clock.advance(5 * MINUTE);
    assert.deepEqual([keysOf(events), writes], [[keyOf(3)], 0], "the next looks do nothing special");
    // Later looks, a day on included: run 1 is never emitted; a run never seen before, older than the old cursor, is.
    listed.push(row(77, T0 + 3 * MINUTE), row(4, T0 + 30 * MINUTE));
    await source.clock.advance(15 * MINUTE);
    for (let i = 0; i < 5; i++) await source.clock.advance(5 * HOUR);
    assert.deepEqual(keysOf(events), [keyOf(3), keyOf(77), keyOf(4)], "run 1 never; the unseen older run 77 is emitted on a later look; run 4 too");
  });
}

test("upgrade: the runs the new source emits on the upgrade look are the ones the old source emits on that look, over every variation of page and clock", async () => {
  assert.ok(LEGACY.variations.length >= 10);
  // 0.1.0 and 0.1.1 refused a run whose repository differs from the configured name only by case; from 0.1.2 on it
  // is admitted. The comparison holds for rows both admit, so no variation uses a name that differs by case.
  assert.ok(LEGACY.variations.every((variation) => variation.runs.every((r) => r.repository === undefined)), "every variation row is of the configured repository, spelled as configured");
  for (const version of Object.keys(LEGACY.stores)) {
    for (const variation of LEGACY.variations) {
      const state = await legacyStore(version);
      const rows = variation.runs.map(({ id, t, attempt, badSha }) => row(id, T0 + t * 1000, { attempt, sha: badSha ? "bad" : undefined }));
      const source = liveSource({ state, start: T0 + variation.start * 1000, listed: () => rows });
      const { events } = await begin(source);
      assert.deepEqual(keysOf(events).sort(), LEGACY.oldEmits[version][variation.name], `${version}: ${variation.name}`);
    }
  }
});

test("upgrade: the same run in two listings on both sides of the old cutoff is emitted, on the newest copy; both before it, left out", async () => {
  const options = { workflowFiles: ["a.yml", "b.yml"] };
  const state = await legacyStore("0.1.1", options);
  const copies = {
    "a.yml": [row(1, T0 + MINUTE), row(2, T0 + 14 * MINUTE), row(98, T0 + 2 * MINUTE), row(99, T0 + 2 * MINUTE)],
    "b.yml": [row(98, T0 + 3 * MINUTE), row(99, T0 + 6 * MINUTE)],
  };
  const source = liveSource({ state, start: upgradedAt, options, listed: ({ file }) => copies[file] });
  const { events } = await begin(source);
  assert.deepEqual(keysOf(events), [keyOf(99)], "99: copies at +2m and +6m, newest after +4m; 98: +2m and +3m, both before");
  assert.equal(events[0].occurredAt, iso(T0 + 6 * MINUTE).replace("Z", ".000Z"));
  assert.deepEqual(Object.keys(source.runRecords()).sort(), ["1", "2", "98", "99"]);
});

test("upgrade: the commit comes before anything is emitted: a rejected event leaves v 3 and the silent records in place, and is delivered on a later look", async () => {
  // The upgrade look at +35m: run 1 is left out (the old version would have left it out), run 40 (+30m) is rejected.
  const state = await legacyStore("0.1.1");
  const pollKey = state.keys().find((k) => k.endsWith(":poll"));
  const rows = [row(1, T0 + MINUTE), row(2, T0 + 14 * MINUTE), row(40, T0 + 30 * MINUTE)];
  let listed = rows;
  const source = liveSource({ state, start: T0 + 35 * MINUTE, listed: () => listed });
  const taken = [];
  let rejecting = true;
  await source.host.subscribe("ci", (event) => {
    if (rejecting && event.dedupKey === keyOf(40)) throw new Error("subscriber down");
    taken.push(event.dedupKey);
  });
  await source.clock.advance(0);
  assert.equal(source.host.status("ci").state, "failing");
  assert.equal(source.poll().v, 3, "the commit was written before the emit");
  assert.deepEqual(source.runRecords(), { 1: [1], 2: [1] }, "run 1 recorded silently, run 2 carried, run 40 not recorded");
  assert.ok(!("seen" in state.get(pollKey)));
  // The next look returns it, with another event succeeding; then half an hour on again.
  rejecting = false;
  listed = [...rows, row(41, T0 + 36 * MINUTE)];
  for (let i = 0; i < 6; i++) await source.clock.advance(5 * MINUTE);
  for (let i = 0; i < 3; i++) await source.clock.advance(30 * MINUTE);
  assert.deepEqual(taken, [keyOf(40), keyOf(41)], "run 40 is delivered, once, and so is the other; run 1 never");
  assert.equal(source.host.status("ci").state, "running");
});

test("upgrade: a silent record whose write fails after the commit: that run may be delivered once more, once, and the source keeps running", async () => {
  const state = await legacyStore("0.1.1");
  const N = row(3, T0 + 20 * MINUTE);
  let failing = true;
  const set = state.set.bind(state);
  state.set = (key, value) => {
    if (failing && key.endsWith(":run:1")) throw new Error("store down");
    return set(key, value);
  };
  const source = liveSource({ state, start: upgradedAt, listed: () => page(N) });
  const { events } = await begin(source);
  assert.equal(source.host.status("ci").state, "failing");
  assert.equal(source.poll().v, 3, "the commit stands");
  assert.deepEqual(keysOf(events), [], "nothing was emitted before the failure");
  failing = false;
  for (let i = 0; i < 8; i++) await source.clock.advance(30 * MINUTE);
  assert.deepEqual(keysOf(events).sort(), [keyOf(1), keyOf(3)], "run 1 is delivered once more (at least once), run 3 once; nothing twice");
  assert.equal(source.host.status("ci").state, "running");
});

test("upgrade: the commit write itself fails: nothing silent was written, the old record is intact, and the next look is a full upgrade look", async () => {
  const state = await legacyStore("0.1.1");
  const pollKey = state.keys().find((k) => k.endsWith(":poll"));
  const legacyRecord = structuredClone(state.get(pollKey));
  const N = row(3, T0 + 20 * MINUTE);
  let failing = true;
  const set = state.set.bind(state);
  state.set = (key, value) => {
    if (failing && key === pollKey) throw new Error("store down");
    return set(key, value);
  };
  const source = liveSource({ state, start: upgradedAt, listed: () => page(N) });
  const { events } = await begin(source);
  assert.equal(source.host.status("ci").state, "failing");
  assert.deepEqual(state.get(pollKey), legacyRecord, "the old record is intact");
  assert.deepEqual(source.runRecords(), { 2: [1] }, "only the carried attempt; no silent record");
  assert.equal(events.length, 0);
  failing = false;
  for (let i = 0; i < 8; i++) await source.clock.advance(30 * MINUTE);
  assert.deepEqual(keysOf(events), [keyOf(3)], "a full upgrade look: run 1 left out, run 3 delivered once");
  assert.deepEqual(source.runRecords(), { 1: [1], 2: [1], 3: [1] });
  assert.equal(source.poll().v, 3);
});

test("upgrade: a store failing during the upgrade look, at each write, then retried: the same store, and an event at most once more where a write failed after an emit or a silent record", async () => {
  const N = row(3, T0 + 20 * MINUTE);
  const snapshot = (state) => Object.fromEntries(state.keys().sort().map((k) => [k.replace(/^.*:(poll|run:\d+)$/, "$1"), state.get(k)]));
  const reference = liveSource({ state: await legacyStore("0.1.1"), start: upgradedAt, listed: () => page(N) });
  const base = await begin(reference);
  await reference.clock.advance(30 * MINUTE);
  // The writes of the upgrade look, in order: run 2 (carried), the poll record (the commit), run 1 (silent), run 3 (after its emit).
  const expected = { 1: [keyOf(3)], 2: [keyOf(3)], 3: [keyOf(1), keyOf(3)], 4: [keyOf(3), keyOf(3)] };
  for (const failOn of [1, 2, 3, 4]) {
    const state = await legacyStore("0.1.1");
    let writes = 0;
    const set = state.set.bind(state);
    state.set = (...args) => {
      if (++writes === failOn) throw new Error("store down");
      return set(...args);
    };
    const source = liveSource({ state, start: upgradedAt, listed: () => page(N) });
    const { events } = await begin(source);
    assert.equal(source.host.status("ci").state, "failing", `write ${failOn}`);
    for (let i = 0; i < 8; i++) await source.clock.advance(30 * MINUTE);
    assert.deepEqual(keysOf(events).sort(), expected[failOn], `write ${failOn}`);
    assert.equal(source.host.status("ci").state, "running", `write ${failOn}`);
    const [a, b] = [snapshot(state), snapshot(reference.state)];
    delete a.poll.cursor;
    delete b.poll.cursor;
    assert.deepEqual(a, b, `write ${failOn}: the same store`);
  }
  assert.deepEqual(keysOf(base.events), [keyOf(3)]);
});

test("upgrade: a failed upgrade look commits no refusal, even in a store that keeps the very object it is handed", async () => {
  // The store interface lets an implementation keep what it is given by reference.
  const copy = await legacyStore("0.1.1");
  const values = new Map(copy.keys().map((key) => [key, copy.get(key)]));
  const state = { get: (key) => values.get(key), set: (key, value) => void values.set(key, value), delete: (key) => void values.delete(key), keys: () => [...values.keys()] };
  const bad = { ...row(50, T0 + 16 * MINUTE), head_sha: "bad" };
  const source = liveSource({ state, start: upgradedAt, listed: () => page(bad, row(3, T0 + 19 * MINUTE)) });
  const reported = [];
  let rejecting = true;
  await source.host.subscribe("ci", {
    event: () => {
      if (rejecting) throw new Error("subscriber down");
    },
    refusal: (refusal) => void reported.push(refusal.dedupKey),
  });
  await source.clock.advance(0);
  assert.equal(source.host.status("ci").state, "failing");
  assert.equal(reported.length, 1, "the malformed row was reported before the event was rejected");
  assert.equal(source.poll().v, 3, "the commit stays");
  assert.deepEqual(Object.keys(source.poll().refused), [], "and holds no refusal of the look that failed");
  rejecting = false;
  for (let i = 0; i < 4; i++) await source.clock.advance(30 * MINUTE);
  assert.equal(source.host.status("ci").state, "running");
  assert.equal(Object.keys(source.poll().refused).length, 1, "the look that succeeds commits it");
});

test("limit (a): a run the old version delivered and forgot, absent from the page at the upgrade look, is delivered once more when it later appears valid and fresh", async () => {
  // Pinned on purpose: nothing of the old store is kept to tell run 1 from a run never seen.
  const state = await legacyStore("0.1.1");
  let listed = [row(2, T0 + 14 * MINUTE)];
  const source = liveSource({ state, start: upgradedAt, listed: () => listed });
  const { events } = await begin(source);
  assert.deepEqual(keysOf(events), [], "run 1 was not on the page at the upgrade look");
  listed = [row(1, T0 + MINUTE), row(2, T0 + 14 * MINUTE)];
  await source.clock.advance(5 * MINUTE);
  assert.deepEqual(keysOf(events), [keyOf(1)], "it is delivered once more");
  await source.clock.advance(5 * MINUTE);
  assert.deepEqual(keysOf(events), [keyOf(1)], "and only once more");
});

test("upgrade: an old record whose cursor has no number has nothing to leave out (a limit carried over from the old versions)", async () => {
  const old = row(1, T0 + MINUTE);
  const state = await legacyStore("0.1.1");
  const key = state.keys().find((k) => k.endsWith(":poll"));
  state.set(key, { seen: {}, refused: {}, cursor: {} });
  const source = liveSource({ state, start: upgradedAt, listed: () => [old] });
  const { events } = await begin(source);
  assert.deepEqual(keysOf(events), [keyOf(1)]);
  assert.deepEqual(Object.keys(source.poll()).sort(), ["cursor", "refused", "v"]);
});

test("upgrade: an old record with no cursor at all is not the first look: its starting point was taken long ago", async () => {
  const state = await legacyStore("0.1.1");
  const key = state.keys().find((k) => k.endsWith(":poll"));
  state.set(key, { seen: {}, refused: {} });
  const source = liveSource({ state, start: upgradedAt, listed: () => [row(1, T0 + MINUTE)] });
  const { events } = await begin(source);
  assert.deepEqual(keysOf(events), [keyOf(1)]);
});

// ---- damaged state -----------------------------------------------------------------------------------

async function withRecords(records, { start = T0 + 30 * MINUTE, listed }) {
  const probe = await prefixFor({});
  const state = new InMemoryStateStore();
  for (const [key, value] of Object.entries(records)) state.set(`${probe}${key}`, value);
  return liveSource({ state, start, listed, register: false });
}

test("damaged state stops the look before anything is delivered", async () => {
  const run = row(7, T0 + 10 * MINUTE);
  const ok = { v: 3, cursor: { cursorMs: T0 }, refused: {} };
  const poll = (record) => ({ poll: record });
  const cases = {
    "a poll record that is a Map": poll(new Map([["v", 3]])),
    "a poll record that is an array": poll([]),
    "a poll record that is a number": poll(5),
    "an empty poll record": poll({}),
    "another version": poll({ ...ok, v: 2 }),
    "a version 4": poll({ ...ok, v: 4 }),
    "a seen map in a record of this version": poll({ ...ok, seen: {} }),
    "a cutoff": poll({ ...ok, cutoff: 0 }),
    "an unknown member": poll({ ...ok, extra: 1 }),
    "a cursor that is a number": poll({ ...ok, cursor: 5 }),
    "a cursor with a text time": poll({ ...ok, cursor: { cursorMs: "5" } }),
    "a cursor with no time": poll({ ...ok, cursor: {} }),
    "a cursor with a null time": poll({ ...ok, cursor: { cursorMs: null } }),
    "a cursor with an infinite time": poll({ ...ok, cursor: { cursorMs: Number.POSITIVE_INFINITY } }),
    "refused as a Map": poll({ ...ok, refused: new Map() }),
    "refused as an array": poll({ ...ok, refused: [] }),
    "no refused": poll({ v: 3, cursor: ok.cursor }),
    "a null refusal": poll({ ...ok, refused: { [keyOf(1)]: null } }),
    "a refusal with no reason": poll({ ...ok, refused: { [keyOf(1)]: { at: 5 } } }),
    "a refusal with a number for a reason": poll({ ...ok, refused: { [keyOf(1)]: { as: 5, at: 5 } } }),
    "a refusal with a text time": poll({ ...ok, refused: { [keyOf(1)]: { as: "stale_event:5", at: "5" } } }),
    "a refusal with an infinite time": poll({ ...ok, refused: { [keyOf(1)]: { as: "x", at: Number.NaN } } }),
    "a refusal entry that is a Map": poll({ ...ok, refused: { [keyOf(1)]: new Map() } }),
    "a legacyBefore that is a number (no release wrote it)": poll({ ...ok, legacyBefore: 5 }),
    "a legacyBefore that is text": poll({ ...ok, legacyBefore: "5" }),
    "a legacyBefore that is null": poll({ ...ok, legacyBefore: null }),
    "a seen map holding an own key named __proto__": poll({ seen: JSON.parse('{"__proto__": 0}'), refused: {}, cursor: { cursorMs: T0 } }),
    "a seen key with an attempt beyond the safe range": poll({ seen: { "workflow_run:1:9007199254740992:completed": 5 }, refused: {}, cursor: { cursorMs: T0 } }),
    "a seen key with a run id beyond the safe range": poll({ seen: { "workflow_run:9007199254740993:1:completed": 5 }, refused: {}, cursor: { cursorMs: T0 } }),
    "refused with an own key named __proto__": poll({ ...ok, refused: JSON.parse('{"__proto__": {"as": "x", "at": 1}}') }),
    "refused under a key that names no run": poll({ ...ok, refused: { "not a key": { as: "x", at: 1 } } }),
    "refused under a key with a run id beyond the safe range": poll({ ...ok, refused: { "workflow_run:9007199254740993:1:completed": { as: "x", at: 1 } } }),
    "refused under a key with an attempt beyond the safe range": poll({ ...ok, refused: { "workflow_run:1:9007199254740993:completed": { as: "x", at: 1 } } }),
    "refused under a key with a leading zero": poll({ ...ok, refused: { "workflow_run:01:1:completed": { as: "x", at: 1 } } }),
    "a record with no cursor": poll({ v: 3, refused: {} }),
    "a run record that is empty": { poll: ok, "run:7": [] },
    "an old record with a null seen time": poll({ seen: { [keyOf(1)]: null }, refused: {}, cursor: { cursorMs: T0 } }),
    "an old record with a seen key that is no run": poll({ seen: { "workflow_run:x:1:completed": 5 }, refused: {}, cursor: { cursorMs: T0 } }),
    "an old record with seen as a Map": poll({ seen: new Map(), refused: {} }),
    "an old record with seen as an array": poll({ seen: [], refused: {} }),
    "a run record that is a Map": { poll: ok, "run:7": new Map() },
    "a run record that is an object": { poll: ok, "run:7": { 1: 1 } },
    "a run record that is a number": { poll: ok, "run:7": 1 },
    "a run record with a repeat": { poll: ok, "run:7": [1, 1] },
    "a run record out of order": { poll: ok, "run:7": [2, 1] },
    "a run record with zero": { poll: ok, "run:7": [0] },
    "a run record with a negative number": { poll: ok, "run:7": [-1] },
    "a run record with a float": { poll: ok, "run:7": [1.5] },
    "a run record with text": { poll: ok, "run:7": ["1"] },
    "a run record with a number beyond the safe range": { poll: ok, "run:7": [2 ** 60] },
    "a run record with a hole": { poll: ok, "run:7": [1, , 3] },
    "a run record with a null": { poll: ok, "run:7": [null] },
  };
  for (const [what, records] of Object.entries(cases)) {
    const source = await withRecords(records, { listed: () => [run] });
    const { events, refusals } = await collect(source.host, "ci");
    await source.clock.advance(0);
    assert.deepEqual([events.length, refusals.length], [0, 0], `${what}: nothing delivered`);
    assert.equal(source.host.status("ci").state, "failing", what);
    assert.match(source.host.status("ci").error, /stored poll state is damaged/, what);
    const written = source.state.keys().filter((k) => k.endsWith(":poll") || /:run:\d+$/.test(k)).length;
    assert.equal(written, Object.keys(records).length, `${what}: nothing was written`);
  }
  const fine = {
    "negative and pre-epoch times": { poll: { v: 3, cursor: { cursorMs: -1e12 }, refused: { [keyOf(1)]: { as: "stale_event:-5", at: -5 } } }, "run:7": [1, 2, 9007199254740991] },
    "an old record": { poll: { seen: { [keyOf(1)]: 5 }, refused: { [keyOf(2)]: { as: "x", at: 5 } }, cursor: { cursorMs: 5 } } },
  };
  for (const [what, records] of Object.entries(fine)) {
    const source = await withRecords(records, { listed: () => [run] });
    stores.push(source.state);
    await collect(source.host, "ci");
    await source.clock.advance(0);
    assert.notEqual(source.host.status("ci").state, "failing", what);
  }
});

test("nothing this version writes fails its own reader, with the clock before 1970", async () => {
  const before1970 = Date.parse("1969-12-20T00:00:00Z");
  const listed = [row(1, before1970 - 3 * 24 * HOUR), row(2, before1970 - HOUR), { ...row(3, before1970 - HOUR), head_sha: "bad" }];
  const source = liveSource({ start: before1970, listed: () => listed, options: { backfill: true, maxEventAgeHours: 24 } });
  const { events, refusals } = await begin(source);
  assert.deepEqual([keysOf(events), refusals.map((r) => r.reason)], [[keyOf(2)], ["stale_event", "malformed_request"]]);
  assert.ok(source.poll().cursor.cursorMs < 0 && Object.values(source.poll().refused).every((r) => r.at < 0));
  for (let look = 0; look < 6; look++) await source.clock.advance(5 * MINUTE);
  assert.equal(source.host.status("ci").state, "running", "every later look reads what an earlier one wrote");
});

// ---- memory ------------------------------------------------------------------------------------------

test("200 looks of new pages: the poll record does not grow, and run: records equal the runs delivered", async () => {
  let look = 0;
  const page3 = () => Array.from({ length: 3 }, (_, i) => row(look * 3 + i + 1, T0 + look * 5 * MINUTE - MINUTE));
  const source = liveSource({ listed: () => page3() });
  const { events } = await begin(source);
  const sizes = [];
  for (look = 0; look < 200; look++) {
    await source.clock.advance(look === 0 ? 0 : 5 * MINUTE);
    sizes.push(JSON.stringify(source.poll()).length);
  }
  assert.equal(events.length, 3 * 199, "every run of every later page, once");
  assert.equal(Object.keys(source.runRecords()).length, events.length + 3, "one record per run delivered or taken at the starting point");
  assert.ok(Math.max(...sizes) <= Math.min(...sizes) + 8, `the poll record has the same size at every look (${Math.min(...sizes)}..${Math.max(...sizes)})`);
  assert.deepEqual(Object.keys(source.poll()).sort(), ["cursor", "refused", "v"]);
  assert.deepEqual(source.poll().refused, {});
  assert.equal(source.state.keys().filter((k) => /:run:\d+$/.test(k)).length, 600);
});

test("a delivered run's record is never deleted or rewritten except to add an attempt", async () => {
  let listed = [];
  const source = liveSource({ listed: () => listed });
  await begin(source);
  const writes = [];
  const set = source.state.set.bind(source.state);
  const del = source.state.delete.bind(source.state);
  let deleted = 0;
  source.state.set = (key, value) => (writes.push([key.split(":").slice(-2).join(":"), JSON.stringify(value)]), set(key, value));
  source.state.delete = (key) => (deleted++, del(key));
  listed = [row(1, T0 + MINUTE)];
  await source.clock.advance(5 * MINUTE);
  listed = [row(1, T0 + 9 * MINUTE), row(1, T0 + 8 * MINUTE, { attempt: 2 })];
  for (let i = 0; i < 40; i++) await source.clock.advance(HOUR);
  // The run leaves the page for good, long past the freshness window.
  listed = [row(2, T0 + 40 * HOUR)];
  for (let i = 0; i < 40; i++) await source.clock.advance(HOUR);
  assert.equal(deleted, 0);
  assert.deepEqual(writes.filter(([key]) => key.startsWith("run:")), [["run:1", "[1]"], ["run:1", "[1,2]"], ["run:2", "[1]"]]);
  assert.deepEqual(source.runRecords(), { 1: [1, 2], 2: [1] }, "run 1's record is still there");
});

// ---- a cursor that is only the moving bound is not written -------------------------------------------

test("a quiet look writes nothing at all, on an empty page and on a page of known runs", async () => {
  for (const known of [[], [row(1, T0 - 2 * MINUTE), row(2, T0 - MINUTE)]]) {
    const source = liveSource({ listed: () => known });
    const { events } = await begin(source);
    const writes = [];
    const set = source.state.set.bind(source.state);
    source.state.set = (key, value) => (writes.push(key), set(key, value));
    for (let look = 0; look < 12; look++) await source.clock.advance(5 * MINUTE);
    assert.deepEqual(writes, [], `${known.length} runs: no poll write, no run write`);
    assert.equal(events.length, 0);
    assert.equal(source.host.status("ci").state, "running");
  }
});

// The equivalence holds while the clock does not go back and each accepted run is recorded at its first
// look, which is what this sequence does. After a backward clock the source's effective cursor can be lower
// than one stored at every look (which keeps the larger bound), so a look may report `partial` where that
// model would report `ok`; delivery is unaffected, because delivery is decided by the records.
test("the effective cursor, after a restart too, is what it would be had it been stored at every look (a clock that does not go back)", async () => {
  const options = { maxEventAgeHours: 1 };
  const PER_PAGE = 20;
  // Looks every 5 minutes: quiet, a run, quiet, a stale row turning up, a burst that fills the page, quiet again.
  const pages = new Map();
  const burst = Array.from({ length: PER_PAGE }, (_, i) => row(500 + i, T0 + 30 * MINUTE + i * 5_000));
  pages.set(2, [row(1, T0 + 8 * MINUTE)]);
  pages.set(3, [row(1, T0 + 8 * MINUTE)]);
  pages.set(5, [row(1, T0 + 8 * MINUTE), row(9, T0 - 3 * HOUR)]);
  pages.set(8, burst);
  let at = 0;
  let current = [];
  const listed = () => {
    current = pages.get(at) ?? current;
    return current;
  };
  let source = liveSource({ listed, options });
  let seen = await begin(source);
  let modelCursor;
  let refusalsSeen = 0;
  const bound = () => source.clock.now() - HOUR;
  const look = async (restart) => {
    const observedAt = source.clock.now();
    // The model stores the step's cursor at every look.
    const listing = await listGitHubWorkflowRuns({ repository: REPO, fetch: async () => respond(current) });
    const step = githubPollStep({ listings: [listing], cursor: modelCursor, repository: REPO, observedAt, maxEventAgeMs: HOUR });
    modelCursor = step.cursor;
    const stored = source.poll().cursor?.cursorMs;
    assert.equal(Math.max(stored ?? Number.NEGATIVE_INFINITY, bound()), modelCursor.cursorMs, `look ${at}${restart ? " after a restart" : ""}: the effective cursor`);
    assert.equal(source.host.status("ci").note === "", step.outcome === "ok", `look ${at}: partial exactly when the model's look is`);
    return step;
  };
  const refusedRows = [];
  await look(false);
  for (at = 1; at <= 14; at++) {
    if (at === 6 || at === 11) {
      // A restart: a new host on the same store.
      await source.host.close();
      source = liveSource({ state: source.state, start: source.clock.now(), listed, options });
      seen = await begin(source);
    } else await source.clock.advance(5 * MINUTE);
    const step = await look(at === 6 || at === 11);
    for (const obs of step.observations) if (obs.kind === "refused") refusedRows.push(obs.semanticKey);
  }
  refusalsSeen += seen.refusals.length;
  assert.deepEqual(refusedRows, [], "the model leaves the stale row out: the source did too, and reported nothing");
  assert.equal(refusalsSeen, 0);
  assert.ok(source.host.status("ci").state === "running");
});

test("the step gets the newer of the stored cursor and the freshness bound at every look, as in 0.1.1: a stale row below the bound is left out, not refused", async () => {
  const options = { maxEventAgeHours: 1 };
  let listed = [];
  const source = liveSource({ listed: () => listed, options });
  const { refusals } = await begin(source);
  assert.equal(source.poll().cursor.cursorMs, T0 - HOUR, "stored once, as the bound of the first look");
  // At the first look after, the bound is at -55m. A row at -68m is not older than the stored cursor (-60m)
  // less the overlap, but it is older than the bound less the overlap: left out, and so not refused.
  listed = [row(9, T0 - 68 * MINUTE)];
  for (let look = 0; look < 6; look++) await source.clock.advance(5 * MINUTE);
  assert.deepEqual(refusals, []);
  assert.equal(source.poll().cursor.cursorMs, T0 - HOUR, "and the stored cursor was not rewritten to the moving bound");
});

// ---- fix round 1 ---------------------------------------------------------------------------------------

test("refusals are committed only by a look in which every emit succeeds: ten failed looks, each with a different malformed row before the rejected event, leave the stored record as it was", async () => {
  const N = row(1, T0 + 5 * MINUTE);
  let looks = 0;
  const listed = () => {
    looks++;
    // The malformed row is older than the event, so it is handled (and reported) before the event is rejected.
    return looks === 1 ? [] : [{ ...row(100 + looks, T0 + 3 * MINUTE), head_sha: "bad" }, N];
  };
  const source = liveSource({ listed, start: T0 + 10 * MINUTE });
  const taken = [];
  const reported = [];
  let rejecting = false;
  await source.host.subscribe("ci", {
    event: (event) => {
      if (rejecting) throw new Error("subscriber down");
      taken.push(event.dedupKey);
    },
    refusal: (refusal) => void reported.push(refusal.dedupKey),
  });
  await source.clock.advance(0);
  const before = JSON.stringify(source.poll());
  rejecting = true;
  for (let i = 0; i < 10; i++) await source.clock.advance(HOUR);
  assert.ok(looks >= 11, `ten more looks happened (${looks})`);
  assert.equal(source.host.status("ci").state, "failing");
  assert.ok(new Set(reported).size >= 10, "each malformed row was reported to the subscriber before the event was rejected");
  assert.equal(JSON.stringify(source.poll()), before, "and the stored record is exactly what it was");
  assert.deepEqual(Object.keys(source.poll().refused), [], "no refusal accumulated");
  rejecting = false;
  for (let i = 0; i < 4; i++) await source.clock.advance(HOUR);
  assert.equal(source.host.status("ci").state, "running");
  assert.equal(Object.keys(source.poll().refused).length, 1, "the next successful look commits the refusal of the row then on the page");
});

test("a known attempt that comes back with a newer updated_at changes nothing and writes nothing", async () => {
  let listed = [];
  const source = liveSource({ listed: () => listed });
  const { events } = await begin(source);
  listed = [row(1, T0 + 2 * MINUTE)];
  await source.clock.advance(5 * MINUTE);
  assert.deepEqual(keysOf(events), [keyOf(1)]);
  const writes = [];
  const set = source.state.set.bind(source.state);
  source.state.set = (key, value) => (writes.push(key), set(key, value));
  const before = JSON.stringify(source.poll());
  listed = [row(1, T0 + 30 * MINUTE)];
  for (let i = 0; i < 6; i++) await source.clock.advance(5 * MINUTE);
  assert.deepEqual(writes, [], "no poll write, no run write");
  assert.equal(JSON.stringify(source.poll()), before);
  assert.equal(events.length, 1);
});

test("the record of every run id on the raw pages is checked before anything is delivered, a stale row's included", async () => {
  const ok = { v: 3, cursor: { cursorMs: T0 }, refused: {} };
  const stale = row(55, T0 - 100 * HOUR);
  const fresh = row(56, T0 + 10 * MINUTE);
  const source = await withRecords({ poll: ok, "run:55": [2, 1] }, { listed: () => [stale, fresh] });
  const { events, refusals } = await collect(source.host, "ci");
  await source.clock.advance(0);
  assert.deepEqual([events.length, refusals.length], [0, 0], "the fresh run was not emitted");
  assert.match(source.host.status("ci").error, /stored poll state is damaged/);
  assert.deepEqual(source.state.keys().filter((k) => /:run:56$/.test(k)), [], "and nothing was recorded for it");
  // The same for a run only the old record names.
  const old = await withRecords({ poll: { seen: { [keyOf(8)]: T0, [keyOf(9)]: T0 }, refused: {}, cursor: { cursorMs: T0 } }, "run:9": "damaged" }, { listed: () => [fresh] });
  const two = await collect(old.host, "ci");
  await old.clock.advance(0);
  assert.equal(two.events.length, 0);
  assert.match(old.host.status("ci").error, /stored poll state is damaged/);
  assert.equal(old.state.get(old.state.keys().find((k) => k.endsWith(":poll"))).seen !== undefined, true, "the old record was not touched");
  assert.deepEqual(old.state.keys().filter((k) => /:run:\d+$/.test(k)), [old.state.keys().find((k) => k.endsWith(":run:9"))], "and step 1 wrote nothing: no record for run 8 either");
});
