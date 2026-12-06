// Builds tests/fixtures/legacy-stores.json: the `poll` state the REAL workflow-run
// source of 0.1.0, 0.1.1 and 0.1.2 leaves behind, produced by building each
// release's source from its git tag and running it against a scripted GitHub.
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

const page = (now) => {
  const runs = [];
  if (now >= T0 + 5 * MINUTE) runs.push(run(1, T0 + 1 * MINUTE));
  if (now >= T0 + 15 * MINUTE) runs.push(run(2, T0 + 14 * MINUTE));
  return runs;
};

const stores = {};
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
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
mkdirSync(here, { recursive: true });
writeFileSync(join(here, "legacy-stores.json"), `${JSON.stringify({ T0, repository: REPO, stores }, null, 2)}\n`);
console.log(Object.keys(stores).join(", "));
