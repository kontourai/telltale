// Builds tests/fixtures/legacy-stores.json: the `poll` state the REAL workflow-run
// source of 0.1.0, 0.1.1 and 0.1.2 leaves behind, produced by building each
// release's source from its git tag and running it against a scripted GitHub,
// and what that same old source emits on one more look under each of the
// `variations` below (page and clock). The tests replay the variations on the
// new source, on the same store, and compare.
//
//   node tests/fixtures/make-legacy-stores.mjs
//
// It needs git with the tags v0.1.0, v0.1.1 and v0.1.2, and this checkout's
// node_modules (for the compiler). Nothing is fetched. The scenario, on a clock
// that starts at T0 (2026-11-01T12:00:00Z), with the default 72 hour window:
//
//   T0      first look, an empty page: the starting point
//   T0+5m   run 1 (updated T0+1m) is on the page and is delivered
//   T0+10m  the same page
//   T0+15m  run 2 (updated T0+14m) joins it and is delivered. The cursor is now
//           T0+14m, and the old source forgets keys below the cursor less ten
//           minutes (T0+4m): run 1's key is gone while run 1, still fresh, is
//           still on the page. That is the case the upgrade has to protect.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const T0 = Date.parse("2026-11-01T12:00:00Z");
const MINUTE = 60_000;
const REPO = "example-org/example-repo";
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

const run = (id, updatedMs) => ({
  id,
  run_attempt: 1,
  status: "completed",
  conclusion: "failure",
  event: "schedule",
  path: ".github/workflows/main-qualification.yml",
  head_branch: "main",
  head_sha: "0123456789abcdef0123456789abcdef01234567",
  head_repository: { full_name: REPO },
  repository: { full_name: REPO },
  html_url: `https://github.com/${REPO}/actions/runs/${id}`,
  updated_at: iso(updatedMs),
});

/**
 * One more look, on a page and a clock of its own, after the scenario above. `t`
 * is seconds from T0 (updated_at), `start` the clock, in seconds from T0. `attempt`
 * defaults to 1; `badSha` makes a row malformed.
 */
const MIN = 60;
const variations = [
  { name: "no clock change: the forgotten run still on the page, a new run", start: 20 * MIN, runs: [{ id: 1, t: 1 * MIN }, { id: 2, t: 14 * MIN }, { id: 3, t: 20 * MIN }] },
  { name: "two hours on, the forgotten run still on the page, a new run", start: 120 * MIN, runs: [{ id: 1, t: 1 * MIN }, { id: 2, t: 14 * MIN }, { id: 4, t: 100 * MIN }] },
  { name: "the forgotten run again with a newer time", start: 30 * MIN, runs: [{ id: 1, t: 16 * MIN }, { id: 2, t: 14 * MIN }] },
  { name: "a run never seen, older than the overlap, shows up", start: 30 * MIN, runs: [{ id: 2, t: 14 * MIN }, { id: 50, t: 3 * MIN }] },
  { name: "runs at and just before the overlap boundary (cursor less ten minutes)", start: 30 * MIN, runs: [{ id: 51, t: 4 * MIN }, { id: 52, t: 4 * MIN - 1 }, { id: 2, t: 14 * MIN }] },
  { name: "the clock set back to +10 minutes", start: 10 * MIN, runs: [{ id: 1, t: 1 * MIN }, { id: 2, t: 14 * MIN }, { id: 6, t: 9 * MIN }] },
  { name: "the clock set back to before the scenario", start: -3 * 60 * MIN, runs: [{ id: 1, t: 1 * MIN }, { id: 7, t: -3.5 * 60 * MIN }, { id: 8, t: -3 * 60 * MIN - 30 }] },
  { name: "the clock far forward: everything stale but one run", start: 100 * 60 * MIN, runs: [{ id: 1, t: 1 * MIN }, { id: 2, t: 14 * MIN }, { id: 9, t: 99 * 60 * MIN }] },
  { name: "the clock at the edge of the window", start: 72 * 60 * MIN + 5 * MIN, runs: [{ id: 2, t: 14 * MIN }, { id: 10, t: 4 * MIN + 30 }, { id: 11, t: 5 * MIN }] },
  { name: "a second attempt of a delivered run, and a first attempt of a new one", start: 25 * MIN, runs: [{ id: 2, t: 20 * MIN, attempt: 2 }, { id: 2, t: 14 * MIN }, { id: 12, t: 22 * MIN }] },
  { name: "a malformed row among fresh runs", start: 25 * MIN, runs: [{ id: 13, t: 20 * MIN, badSha: true }, { id: 14, t: 21 * MIN }] },
  { name: "an empty page", start: 25 * MIN, runs: [] },
  { name: "several runs older than the overlap and several newer", start: 40 * MIN, runs: [{ id: 20, t: 2 * MIN }, { id: 21, t: 3 * MIN }, { id: 22, t: 5 * MIN }, { id: 23, t: 30 * MIN }, { id: 1, t: 1 * MIN }] },
];

const rowOf = ({ id, t, attempt = 1, badSha = false }) => ({ ...run(id, T0 + t * 1000), run_attempt: attempt, ...(badSha ? { head_sha: "bad" } : {}) });

const page = (now) => {
  const runs = [];
  if (now >= T0 + 5 * MINUTE) runs.push(run(1, T0 + 1 * MINUTE));
  if (now >= T0 + 15 * MINUTE) runs.push(run(2, T0 + 14 * MINUTE));
  return runs;
};

const stores = {};
const oldEmits = {};
for (const version of ["0.1.0", "0.1.1", "0.1.2"]) {
  const work = mkdtempSync(join(tmpdir(), `telltale-${version}-`));
  try {
    const archive = execFileSync("git", ["archive", `v${version}`], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    execFileSync("tar", ["-x"], { cwd: work, input: archive });
    symlinkSync(join(root, "node_modules"), join(work, "node_modules"), "junction");
    execFileSync(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", work], { cwd: work, stdio: "inherit" });
    const { TelltaleHost, ManualClock, InMemoryStateStore } = await import(pathToFileURL(join(work, "dist", "index.js")).href);
    const clock = new ManualClock(T0);
    const state = new InMemoryStateStore();
    const host = new TelltaleHost({ clock, state, random: () => 0.5 });
    const fetch = async () => {
      const runs = page(clock.now());
      return new Response(JSON.stringify({ total_count: runs.length, workflow_runs: runs }));
    };
    host.add({ id: "ci", type: "github-poll", options: { repository: REPO, every: "5m" }, bindings: { fetch } });
    const delivered = [];
    await host.subscribe("ci", (event) => void delivered.push(event.dedupKey));
    await clock.advance(0);
    for (let look = 0; look < 3; look++) await clock.advance(5 * MINUTE);
    if (delivered.join() !== "workflow_run:1:1:completed,workflow_run:2:1:completed") throw new Error(`${version}: delivered ${delivered}`);
    stores[version] = Object.fromEntries(state.keys().map((key) => [key, state.get(key)]));
    await host.close();
    // The same old source, one more look on each variation, from a copy of that store.
    oldEmits[version] = {};
    for (const variation of variations) {
      const copy = new InMemoryStateStore();
      for (const [key, value] of Object.entries(stores[version])) copy.set(key, structuredClone(value));
      const later = new ManualClock(T0 + variation.start * 1000);
      const again = new TelltaleHost({ clock: later, state: copy, random: () => 0.5 });
      const rows = variation.runs.map(rowOf);
      again.add({
        id: "ci",
        type: "github-poll",
        options: { repository: REPO, every: "5m" },
        bindings: { fetch: async () => new Response(JSON.stringify({ total_count: rows.length, workflow_runs: rows })) },
      });
      const emitted = [];
      await again.subscribe("ci", (event) => void emitted.push(event.dedupKey));
      await later.advance(0);
      oldEmits[version][variation.name] = emitted.sort();
      await again.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
mkdirSync(here, { recursive: true });
writeFileSync(join(here, "legacy-stores.json"), `${JSON.stringify({ T0, repository: REPO, stores, variations, oldEmits }, null, 2)}\n`);
console.log(Object.keys(stores).join(", "));
