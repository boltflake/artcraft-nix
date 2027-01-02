// The update workflow's plumbing: parts, test scoping, merging parts,
// narrowing, issues (holds by fingerprint, closing evidence), candidates and
// the hourly backstop. As in t3code-nix's ci.test.ts, adapted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appParts, packageOf, STABLE_HALVES, stableHalf, testPart, TEST_PARTS } from "../scripts/lib/parts.ts";
import { BRANCH_ONLY, checksApply, drvInstallables, inScope, PACKAGES, runSuite, workingTree, type Nix } from "../scripts/ci/test.ts";
import { merge } from "../scripts/ci/merge-parts.ts";
import { decide, load, outcome, plan, verdict } from "../scripts/ci/narrow.ts";
import * as narrowMod from "../scripts/ci/narrow.ts";
import { SCHEDULED } from "../scripts/ci/reconcile.ts";
import { apply, hasStudioHostsIssue, heldReleases, incompleteReason, metaOf, packagesFor, precedence as precedenceOf } from "../scripts/ci/issues.ts";
import { ALLOWED_ACTIONS } from "../scripts/ci/automerge.ts";
import { hasMoved, MAX_ATTEMPTS, restart } from "../scripts/ci/moved.ts";
import { assess } from "../scripts/ci/health.ts";
import { GitHub } from "../scripts/ci/gh.ts";
import { equivalence, inHalf, moveOf, regressions, runGroups, type StableNix } from "../scripts/ci/stable.ts";
import { timing, tryRunAsync } from "../scripts/lib/util.ts";
import { SOURCES, SYSTEMS } from "../shared/sources.ts";
import { Fake } from "./fake-gh.ts";

const ALL_CHECKS = [
  ...PACKAGES.flatMap((p) => [`${p}-version`, `${p}-libs`, `${p}-files`, `${p}-smoke`, `${p}-smoke-run`]),
  "anicraft-smoke-gl", "pdfcraft-cli-job", "aggregate", "module-eval", "default-build", "unit", "nix-format", "nix-lint", "as-shipped",
];

test("parts: every app's checks together, Studio alone, default-build alone, flake-wide in `flake`; apps spread by size", () => {
  const parts = appParts();
  for (const p of PACKAGES.filter((x) => !["artcraft-studio", "pdfcraft-cli", "figcraft-server"].includes(x))) {
    const where = new Set(ALL_CHECKS.filter((c) => packageOf(c, PACKAGES) === p).map((c) => testPart(c, PACKAGES, parts)));
    assert.equal(where.size, 1, `${p}'s checks are in one part`);
  }
  assert.equal(testPart("artcraft-studio-smoke", PACKAGES, parts), "studio");
  assert.equal(testPart("default-build", PACKAGES, parts), "default-build");
  assert.equal(testPart("aggregate", PACKAGES, parts), "flake");
  // pdfcraft-cli is a companion (flake), not pdfcraft's.
  assert.equal(packageOf("pdfcraft-cli-job", PACKAGES), "pdfcraft-cli");
  assert.equal(testPart("pdfcraft-cli-job", PACKAGES, parts), "flake");
  const counts = new Map<string, number>();
  for (const [, part] of parts) counts.set(part, (counts.get(part) ?? 0) + 1);
  assert.deepEqual([...counts.keys()].sort(), ["apps1", "apps2", "apps3"]);
  assert.deepEqual(appParts(), parts, "deterministic");
});

test("parts: appParts and stableHalf read x86_64 asset size from pinsDir and fall back to SIZE_MB", (t) => {
  const empty = mkdtempSync(join(tmpdir(), "pins-empty-"));
  const custom = mkdtempSync(join(tmpdir(), "pins-custom-"));
  t.after(() => {
    rmSync(empty, { recursive: true, force: true });
    rmSync(custom, { recursive: true, force: true });
  });
  const mib = 1048576;
  const subset = ["photocraft", "gridcraft", "anicraft", "soundcraft"];
  const fallback = appParts(subset, empty);
  assert.equal(fallback.get("photocraft"), "apps1");
  assert.equal(fallback.get("gridcraft"), "apps2");
  assert.equal(fallback.get("anicraft"), "apps3");
  assert.equal(fallback.get("soundcraft"), "apps3");

  // Dynamic pin sizes flip soundcraft (500 MiB) ahead of photocraft (10 MiB);
  // gridcraft has an invalid size (0) and anicraft has no pin, so both fall back.
  writeFileSync(join(custom, "soundcraft.json"), JSON.stringify({ packages: { soundcraft: { "x86_64-linux": { size: 500 * mib } } } }));
  writeFileSync(join(custom, "photocraft.json"), JSON.stringify({ packages: { photocraft: { "x86_64-linux": { size: 10 * mib } } } }));
  writeFileSync(join(custom, "gridcraft.json"), JSON.stringify({ packages: { gridcraft: { "x86_64-linux": { size: 0 } } } }));
  const dynamic = appParts(subset, custom);
  assert.equal(dynamic.get("soundcraft"), "apps1");
  assert.equal(dynamic.get("gridcraft"), "apps2");
  assert.equal(dynamic.get("anicraft"), "apps3");
  assert.equal(dynamic.get("photocraft"), "apps3");

  // stableHalf sums x86_64 sizes across a repo's packages (including artcraft-studio)
  // and falls back when a pin or size is absent/invalid.
  const miniSources = SOURCES.filter((s) => ["pdfcraft", "artcraft", "soundcraft"].includes(s.repo));
  assert.equal(stableHalf("module-eval", miniSources, empty), "half1");
  assert.equal(stableHalf("pdfcraft-version", miniSources, empty), "half2");
  assert.equal(stableHalf("pdfcraft-cli-job", miniSources, empty), "half2");
  assert.equal(stableHalf("artcraft-studio-version", miniSources, empty), "half2");
  assert.equal(stableHalf("soundcraft-version", miniSources, empty), "half2");

  writeFileSync(join(custom, "pdfcraft.json"), JSON.stringify({
    packages: {
      pdfcraft: { "x86_64-linux": { size: 300 * mib } },
      "pdfcraft-cli": { "x86_64-linux": { size: 200 * mib } },
    },
  }));
  writeFileSync(join(custom, "artcraft.json"), JSON.stringify({
    packages: { "artcraft-studio": { "x86_64-linux": { size: 300 * mib } } },
  }));
  // Reset soundcraft to absent so it falls back to SIZE_MB (28).
  rmSync(join(custom, "soundcraft.json"));
  // Weights: pdfcraft 500 -> half1, suite-wide 400 -> half2, artcraft 300 -> half2, soundcraft 28 -> half1.
  assert.equal(stableHalf("pdfcraft-version", miniSources, custom), "half1");
  assert.equal(stableHalf("pdfcraft-cli-job", miniSources, custom), "half1");
  assert.equal(stableHalf("module-eval", miniSources, custom), "half2");
  assert.equal(stableHalf("artcraft-studio-version", miniSources, custom), "half2");
  assert.equal(stableHalf("soundcraft-version", miniSources, custom), "half1");
});

test("scoping: an input alone runs its repository's checks, the flake-wide ones and any whose derivation differs; nix-format and nix-lint in branch CI only", () => {
  const pdf = inScope("pdfcraft", ALL_CHECKS);
  assert.ok(pdf.includes("pdfcraft-smoke") && pdf.includes("pdfcraft-cli-job") && pdf.includes("aggregate"));
  assert.ok(!pdf.includes("photocraft-smoke"));
  assert.ok(!pdf.some((c) => c.endsWith("-run")));
  assert.ok(inScope("pdfcraft", ALL_CHECKS, (c) => c === "photocraft-files").includes("photocraft-files"));
  assert.equal(inScope("nixpkgs", ALL_CHECKS).length, inScope("main", ALL_CHECKS).length);
  assert.deepEqual([...BRANCH_ONLY].sort(), ["nix-format", "nix-lint"]);
  // Every branch-only name is a real check (lib/checks.nix defines it).
  const checksNix = readFileSync(join(import.meta.dirname, "..", "lib", "checks.nix"), "utf8");
  for (const name of BRANCH_ONLY) assert.match(checksNix, new RegExp(`\\n  ${name} =\\n`), `${name} is a check`);
  for (const c of ["nix-format", "nix-lint"]) {
    assert.ok(!inScope("candidate", ALL_CHECKS).includes(c));
    assert.ok(inScope("branch", ALL_CHECKS).includes(c));
  }
});

test("runSuite: a build cut short (a timeout) leaves what it didn't build incomplete, never failed", () => {
  const checks = Object.fromEntries(ALL_CHECKS.map((c) => [c, { out: `/o/${c}`, drv: `/d/${c}` }]));
  const nix: Nix = { names: () => Object.keys(checks), evaluate: () => checks, build: () => true, valid: () => false, forget: () => {} };
  const { result } = runSuite("candidate", "x86_64-linux", "default-build", nix);
  assert.deepEqual([result.complete, result.failed], [false, []]);
  assert.ok(result.incomplete.includes("default-build"));
});

test("runSuite: a check whose output didn't appear is built once more before it counts; an input alone evaluates main's too", () => {
  const built: string[][] = [];
  const valid = new Set(["/o/pdfcraft-smoke-run"]);
  let evaluations = 0;
  const forgot: string[] = [];
  const checks = Object.fromEntries(ALL_CHECKS.map((c) => [c, { out: `/o/${c}`, drv: `/d/${c}` }]));
  const nix: Nix = {
    names: () => Object.keys(checks),
    evaluate: (_s, rev) => { evaluations++; return rev !== undefined ? { ...checks, "photocraft-files": { out: "x", drv: "/other" } } : checks; },
    build: (cs) => { const names = cs.map((c) => c.out.slice(3)); built.push(names); for (const n of names) if (built.length > 1 || n !== "pdfcraft-smoke") valid.add(`/o/${n}`); },
    valid: (p) => valid.has(p),
    forget: (path) => forgot.push(path),
  };
  const { result } = runSuite("pdfcraft", "x86_64-linux", undefined, nix);
  assert.equal(evaluations, 2);
  assert.deepEqual(forgot, ["/o/pdfcraft-smoke-run"]);
  assert.deepEqual(built[1], ["pdfcraft-smoke"]);
  assert.deepEqual(result.failed, []);
  assert.ok(result.checked.includes("photocraft-files"), "its derivation isn't main's");
});

type R = { complete?: boolean; failed?: string[]; checked?: string[]; tree?: string; incomplete?: string[]; present?: string[] };
function results(entries: Record<string, R | null>) {
  const dir = mkdtempSync(join(tmpdir(), "results-"));
  for (const [key, r] of Object.entries(entries)) {
    if (!r) continue;
    const [set, system] = key.split("@");
    writeFileSync(join(dir, `result-${set}-${system}.json`), JSON.stringify({ set, system, part: null, tree: r.tree ?? `tree-${set}`, complete: r.complete ?? true,
      checked: r.checked ?? r.failed ?? [], failed: r.failed ?? [], incomplete: r.incomplete ?? [], drvs: {}, ...(r.present ? { present: r.present } : {}) }));
  }
  return dir;
}
const both = (set: string, r: R) => ({ [`${set}@x86_64-linux`]: r, [`${set}@aarch64-linux`]: r });
const inputs = [
  { name: "photocraft", files: [], from: "1", to: "2", fingerprint: "fp-photo" },
  { name: "figcraft", files: [], from: "1", to: "2", fingerprint: "fp-fig" },
];

test("narrowing: an input alone inherits main's verdicts only for checks its tree has; main incomplete elsewhere doesn't block it", () => {
  // photocraft's marker: its checks are gone from the marker's tree.
  const marker = { name: "photocraft", kind: "marker" as const, files: [], from: "1", to: "1", fingerprint: "fp", markerOnly: true };
  const fig = inputs[1];
  const alone = { checked: ["aggregate"], present: ["aggregate", "gridcraft-smoke"] };
  // Main failed photocraft's smoke (complete): not inherited by the marker.
  const d1 = decide([marker, fig], load(results({ ...both("main", { checked: ["photocraft-smoke", "gridcraft-smoke", "aggregate"], failed: ["photocraft-smoke"] }),
    ...both("photocraft", alone), ...both("figcraft", { checked: ["figcraft-smoke", "photocraft-smoke"] }) })));
  assert.ok(d1.final.includes("photocraft"), JSON.stringify(d1));
  assert.ok(!d1.observations.some((o) => o.kind === "env-broken"));
  // Main couldn't build photocraft's smoke (incomplete there only): the
  // marker needs no verdict on it.
  const d2 = decide([marker, fig], load(results({ ...both("main", { complete: false, checked: ["gridcraft-smoke", "aggregate"], incomplete: ["photocraft-smoke"] }),
    ...both("photocraft", alone), ...both("figcraft", { checked: ["figcraft-smoke"] }) })));
  assert.ok(d2.final.includes("photocraft"), JSON.stringify(d2));
  // A skipped check main has no verdict on: incomplete, as before.
  const d3 = decide([marker, fig], load(results({ ...both("main", { complete: false, checked: ["aggregate"], incomplete: ["gridcraft-smoke"] }),
    ...both("photocraft", alone), ...both("figcraft", { checked: ["figcraft-smoke"] }) })));
  assert.ok(!d3.final.includes("photocraft"));
});

test("narrowing, from real results: main incomplete only on a check the marker's tree lacks doesn't block the marker", () => {
  const dir = mkdtempSync(join(tmpdir(), "real-"));
  // Main's tree: PhotoCraft's smoke among the checks, and nix-format (branch only).
  const mainChecks = Object.fromEntries(["aggregate", "default-build", "gridcraft-version", "photocraft-smoke", "photocraft-smoke-run", "nix-format"].map((c) => [c, { out: `/o/${c}`, drv: `/d/${c}` }]));
  const markerChecks = Object.fromEntries(Object.entries(mainChecks).filter(([c]) => !c.startsWith("photocraft")));
  // PhotoCraft's smoke left no output in main: incomplete there only.
  const valid = (p: string) => !p.includes("photocraft");
  for (const system of ["x86_64-linux", "aarch64-linux"]) {
    for (const part of TEST_PARTS) {
      const nix: Nix = { names: () => Object.keys(mainChecks), evaluate: () => mainChecks, build: () => {}, valid, forget: () => {} };
      writeFileSync(join(dir, `result-main-${system}-${part}.json`), JSON.stringify(runSuite("main", system, part, nix, "tree-main").result));
    }
    const alone: Nix = { names: () => Object.keys(markerChecks), evaluate: () => markerChecks, build: () => {}, valid: () => true, forget: () => {} };
    writeFileSync(join(dir, `result-photocraft-${system}.json`), JSON.stringify(runSuite("photocraft", system, undefined, alone, "tree-photocraft").result));
  }
  merge(dir, () => {});
  const sets = load(dir);
  assert.equal(outcome(sets, "main"), "incomplete");
  assert.equal(outcome(sets, "photocraft", null, true), "pass");
  // An input that runs its tree's every check (the nixpkgs bump) needs no
  // main at all.
  const all = mkdtempSync(join(tmpdir(), "all-"));
  const every: Nix = { names: () => Object.keys(markerChecks), evaluate: () => markerChecks, build: () => {}, valid: () => true, forget: () => {} };
  for (const system of ["x86_64-linux", "aarch64-linux"]) {
    writeFileSync(join(all, `result-nixpkgs-${system}.json`), JSON.stringify(runSuite("nixpkgs", system, undefined, every, "tree-nixpkgs").result));
  }
  assert.equal(outcome(load(all), "nixpkgs", null, true), "pass", "no main results at all");
});

test("merge-parts: complete only with every part there and complete; failures the union", () => {
  const dir = mkdtempSync(join(tmpdir(), "parts-"));
  for (const part of TEST_PARTS) {
    writeFileSync(join(dir, `result-candidate-x86_64-linux-${part}.json`), JSON.stringify({ set: "candidate", system: "x86_64-linux", part, tree: "T", complete: true, checked: [`${part}-a`], failed: part === "studio" ? ["artcraft-studio-smoke"] : [], drvs: {} }));
    if (part !== "flake") writeFileSync(join(dir, `result-candidate-aarch64-linux-${part}.json`), JSON.stringify({ set: "candidate", system: "aarch64-linux", part, complete: true, checked: [], failed: [], drvs: {} }));
  }
  merge(dir, () => {});
  const x = JSON.parse(readFileSync(join(dir, "result-candidate-x86_64-linux.json"), "utf8"));
  const a = JSON.parse(readFileSync(join(dir, "result-candidate-aarch64-linux.json"), "utf8"));
  assert.deepEqual([x.complete, x.failed], [true, ["artcraft-studio-smoke"]]);
  assert.equal(a.complete, false, "a part is missing");
  writeFileSync(join(dir, "result-candidate-x86_64-linux-flake.json"), JSON.stringify({ ...x, part: "flake", tree: "other" }));
  merge(dir, () => {});
  assert.equal(load(dir).get("candidate")!.get("x86_64-linux")!.complete, false, "mixed trees");
});

for (const [field, value] of Object.entries({ set: "main", system: "x86_64-linux", part: "apps2" })) {
  test(`merge-parts: a mislabeled ${field} counts as a missing part`, () => {
    const dir = results({});
    const bad = "result-final-aarch64-linux-apps1.json";
    for (const system of SYSTEMS) for (const part of TEST_PARTS) {
      const file = `result-final-${system}-${part}.json`;
      const r = { set: "final", system, part, tree: "T", complete: true, checked: [part], failed: [], incomplete: [], drvs: {} };
      writeFileSync(join(dir, file), JSON.stringify(file === bad ? { ...r, [field]: value } : r));
    }
    const logs: string[] = [];
    merge(dir, (line) => logs.push(line));
    const sets = load(dir);
    assert.equal(outcome(sets, "final"), "incomplete");
    assert.equal(sets.get("final")!.get("x86_64-linux")!.complete, true);
    assert.ok(!sets.get("final")!.get("aarch64-linux")!.checked.includes("apps1"));
    assert.ok(logs.some((line) => line.includes(bad) && line.includes(field) && line.includes(value)));
  });
}

test("narrowing: a passing candidate needs none; with one input only main is tested, and its result is the candidate's", () => {
  assert.equal(plan(inputs, load(results(both("candidate", {})))), null);
  assert.deepEqual(plan(inputs, load(results(both("candidate", { failed: ["x"] })))), ["main", "photocraft", "figcraft"]);
  assert.deepEqual(plan([inputs[0]], load(results(both("candidate", { failed: ["x"] })))), ["main"]);
  const d = decide([inputs[0]], load(results({ ...both("candidate", { failed: ["photocraft-smoke"] }), ...both("main", {}) })));
  assert.deepEqual(d.final, []);
  assert.ok(d.observations.some((o) => o.kind === "test-failed" && o.fingerprint === "fp-photo"));
  // Main's ARM leg timed out: the failure may be the environment's, no hold.
  const noBase = decide([inputs[0]], load(results({ ...both("candidate", { failed: ["photocraft-smoke"] }), "main@x86_64-linux": {}, "main@aarch64-linux": null })));
  assert.ok(!noBase.observations.some((o) => o.kind === "test-failed"));
  assert.ok(noBase.observations.some((o) => o.kind === "update-failed"));
});

test("env-broken only when main fails and every input fails too", () => {
  const all = load(results({ ...both("main", { failed: ["module-eval"] }), ...both("photocraft", { failed: ["module-eval"] }), ...both("figcraft", { failed: ["module-eval"] }) }));
  const d = decide(inputs, all);
  assert.deepEqual(d.final, []);
  assert.deepEqual(d.observations.map((o) => o.kind), ["env-broken"]);
});

test("main fails and one input passes: that input publishes (a change that fixes main gets through)", () => {
  const d = decide(inputs, load(results({ ...both("main", { failed: ["photocraft-smoke"] }), ...both("photocraft", { checked: ["photocraft-smoke"] }), ...both("figcraft", { failed: ["figcraft-smoke"] }) })));
  assert.deepEqual(d.final, ["photocraft"]);
  assert.ok(d.observations.some((o) => o.kind === "test-failed" && o.repo === "figcraft" && o.fingerprint === "fp-fig"));
  assert.ok(!d.observations.some((o) => o.kind === "env-broken"));
});

test("a missing result is update-failed, holds nothing, and never makes env-broken", () => {
  const d = decide(inputs, load(results({ ...both("main", { failed: ["x"] }), ...both("photocraft", { failed: ["x"] }), "figcraft@x86_64-linux": { failed: ["y"] }, "figcraft@aarch64-linux": null })));
  assert.ok(!d.observations.some((o) => o.kind === "env-broken"));
  assert.ok(d.observations.some((o) => o.kind === "update-failed"));
  assert.ok(!d.observations.some((o) => o.kind === "test-failed" && o.repo === "figcraft"));
  assert.equal(outcome(load(results({ "x@x86_64-linux": {} })), "x"), "incomplete");
});

test("an input alone inherits main's verdict for each check it skipped, so main's failure is never a combination's", () => {
  const sets = load(results({ ...both("main", { failed: ["photocraft-smoke"], checked: ["photocraft-smoke", "figcraft-smoke"] }),
    ...both("figcraft", { checked: ["figcraft-smoke"] }), ...both("photocraft", { checked: ["photocraft-smoke"] }) }));
  const d = decide(inputs, sets);
  assert.deepEqual(d.final, ["photocraft"], "photocraft fixes main's failure");
  assert.ok(d.observations.some((o) => o.kind === "test-failed" && o.repo === "figcraft" && /photocraft-smoke/.test(o.detail)));
  // Without main's result, an input alone is incomplete.
  const noMain = decide(inputs, load(results({ ...both("figcraft", {}), ...both("photocraft", {}) })));
  assert.deepEqual(noMain.final, []);
  assert.ok(!noMain.observations.some((o) => o.kind === "test-failed"));
});

test("a failure on one system while the other's result is missing is incomplete, never a hold; a result of another tree doesn't count", () => {
  const one = load(results({ "candidate@x86_64-linux": { failed: ["x"] } }));
  assert.equal(outcome(one, "candidate"), "incomplete");
  const arm = load(results({ "candidate@x86_64-linux": {}, "candidate@aarch64-linux": { failed: ["aggregate"] } }));
  assert.equal(verdict(inputs, arm, "candidate", ["photocraft", "figcraft"]).ok, false);
  const wrongTree = load(results(both("candidate", { tree: "other" })));
  assert.equal(outcome(wrongTree, "candidate", new Map([["candidate", "expected"]])), "incomplete");
  assert.equal(outcome(wrongTree, "candidate", new Map([["candidate", "other"]])), "pass");
});

test("input kinds: markers and the catch-up take main's result and are never held; main failing alone holds none of them", async () => {
  const { kindOf, rules } = await import("../scripts/ci/candidate.ts");
  assert.deepEqual(["photocraft", "nixpkgs", "nixpkgs-stable", "stable-pdfcraft", "stable-snapshot"].map((name) => kindOf({ name })),
    ["release", "nixpkgs", "stable-pin", "stable-marker", "catch-up"]);
  assert.equal(kindOf({ name: "pdfcraft", markerOnly: true }), "marker");
  assert.ok(!rules({ name: "stable-snapshot" }).holdable && !rules({ name: "stable-pdfcraft" }).ownJob);
  const ins = [inputs[1], { name: "stable-pdfcraft", files: ["versions/stable/pdfcraft.json"], from: "0.2", to: "0.2" }, { name: "stable-snapshot", files: [], from: null, to: null }];
  // figcraft reran main's failing check and passes it: it fixes main.
  const d = decide(ins, load(results({ ...both("main", { failed: ["a"] }), ...both("figcraft", { checked: ["a", "figcraft-smoke"] }) })));
  assert.deepEqual(d.final, ["figcraft"]);
  assert.ok(!d.observations.some((o) => o.kind === "test-failed"), JSON.stringify(d.observations));
});

test("stable gating follows the kind, not the name", () => {
  const pin = { name: "renamed-pin", kind: "stable-pin" as const, files: ["versions/nixpkgs-stable.json"], from: "a", to: "b", fingerprint: "b" };
  // Default results pass, stable results missing: not a pass.
  assert.notEqual(plan([pin], load(results(both("candidate", {})))), null);
  assert.ok(narrowMod.legs(["main", "renamed-pin"], [pin]).some((l) => l.set === "renamed-pin" && l.stable));
});

test("verdict: a passing final publishes; a failing final holds its inputs as combination-failed", () => {
  {
    // Only main's release's marker moved: its failure holds nothing, and its
    // landing passes no release.
    const marker = [{ name: "pdfcraft", files: ["versions/pdfcraft.json"], from: "0.20.0", to: "0.20.0", fingerprint: "fp-main", markerOnly: true }];
    assert.deepEqual(verdict(marker, load(results(both("candidate", { failed: ["x"] }))), "candidate", ["pdfcraft"]).observations, []);
    const d = decide([...marker, inputs[1]], load(results({ ...both("main", {}), ...both("pdfcraft", { failed: ["pdfcraft-smoke"] }), ...both(inputs[1].name, {}) })));
    assert.ok(!d.observations.some((o) => o.kind === "test-failed" && o.repo === "pdfcraft"));
    assert.ok(d.observations.some((o) => o.kind === "update-failed" && /only its unavailable marker/.test(o.detail)));
  }
  {
    // The snapshot catch-up alone: main's tree failing holds nothing.
    const snap = [{ name: "stable-snapshot", files: [], from: null, to: null }];
    assert.deepEqual(verdict(snap, load(results(both("final", { failed: ["x"] }))), "final", ["stable-snapshot"]).observations.map((o) => [o.kind, o.repo]), [["update-failed", null]], "not silent");
    assert.deepEqual(verdict(snap, load(results(both("candidate", { failed: ["x"] }))), "candidate", ["stable-snapshot"]).observations, []);
  }
  const ok = verdict(inputs, load(results(both("final", {}))), "final", ["photocraft", "figcraft"]);
  assert.deepEqual([ok.ok, ok.observations], [true, []], "test-passed comes from publish, once landed");
  const bad = verdict(inputs, load(results(both("final", { failed: ["aggregate"] }))), "final", ["photocraft", "figcraft"]);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.observations.map((o) => [o.kind, o.fingerprint]), [["combination-failed", "fp-photo"], ["combination-failed", "fp-fig"]]);
});

test("issues: a hold records the release's fingerprint; a new fingerprint for the same version is a change", async () => {
  const gh = new Fake();
  await apply([{ kind: "test-failed", repo: "photocraft", version: "0.24.0", detail: "photocraft-smoke", fingerprint: "fp1" }], gh, new Date("2026-11-22T00:00:00Z"));
  assert.deepEqual(heldReleases(await gh.issues()), [{ repo: "photocraft", version: "0.24.0", fingerprint: "fp1" }]);
  await apply([{ kind: "integrity", repo: "photocraft", version: "0.24.0", detail: "bad signature", fingerprint: "fp2" }], gh, new Date("2026-11-22T00:05:00Z"));
  assert.equal(heldReleases(await gh.issues()).length, 2, "integrity holds too");
  // test-passed at the same version closes the test failure.
  await apply([{ kind: "test-passed", repo: "photocraft", version: "0.24.0", detail: "" }], gh, new Date("2026-11-22T00:10:00Z"));
  const open = (await gh.issues()).filter((i) => i.state === "open").map((i) => metaOf(i)!.key);
  assert.deepEqual(open, ["integrity/photocraft/-"]);
  // A pass (the pin verified) closes integrity.
  await apply([{ kind: "pass", repo: "photocraft", version: "0.24.1", detail: "" }], gh, new Date("2026-11-22T00:15:00Z"));
  assert.deepEqual((await gh.issues()).filter((i) => i.state === "open"), []);
});

test("issues: incomplete-release closes with the reason", async () => {
  assert.equal(incompleteReason("0.24.0", "0.24.0"), "0.24.0 became eligible");
  assert.equal(incompleteReason("0.24.0", "0.25.0"), "a higher release, 0.25.0, is eligible");
  assert.match(incompleteReason("0.24.0", "0.23.1"), /withdrawn/);
  const gh = new Fake();
  await apply([{ kind: "incomplete-release", repo: "figcraft", version: "0.19.0", detail: "missing x" }], gh, new Date("2026-11-22T00:00:00Z"));
  await apply([{ kind: "incomplete-ok", repo: "figcraft", version: "0.18.0", detail: "" }], gh, at(30));
  assert.equal(gh.issueList[0].state, "open");
  await apply([{ kind: "incomplete-ok", repo: "figcraft", version: "0.19.0", detail: "" }], gh, new Date("2026-11-22T01:00:00Z"));
  const [issue] = gh.issueList;
  assert.equal(issue.state, "closed");
  assert.match(issue.comments!.at(-1)!, /0.19.0 became eligible/);
});

test("issues: unavailable closes on `available` (main's own pin), not before", async () => {
  const gh = new Fake();
  await apply([{ kind: "unavailable", repo: "figcraft", version: "0.18.1", detail: "figcraft-server gone" }], gh, new Date("2026-11-22T00:00:00Z"));
  await apply([{ kind: "pass", repo: "figcraft", version: "0.18.1", detail: "" }], gh, new Date("2026-11-22T00:01:00Z"));
  assert.equal(gh.issueList[0].state, "open");
  await apply([{ kind: "available", repo: "figcraft", version: "0.18.1", detail: "" }], gh, new Date("2026-11-22T00:02:00Z"));
  assert.equal(gh.issueList[0].state, "closed");
});

function candidateRepo() {
  const dir = mkdtempSync(join(tmpdir(), "cand-"));
  const g = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main");
  mkdirSync(join(dir, "versions"));
  for (const s of SOURCES) execFileSync("cp", [join(import.meta.dirname, "..", "versions", `${s.repo}.json`), join(dir, "versions")]);
  writeFileSync(join(dir, "flake.lock"), JSON.stringify({ nodes: { nixpkgs: { locked: { rev: "aaa" } } } }));
  g("add", "-A");
  g("commit", "-q", "-m", "base");
  return { dir, g };
}

function ciCommand(dir: string, script: string, ...args: string[]) {
  return execFileSync(process.execPath, [join(import.meta.dirname, "../scripts/ci", script), ...args], { cwd: dir, encoding: "utf8" }).trim();
}

test("verdict: passing the whole candidate does not approve a requested subset", () => {
  const { dir, g } = candidateRepo();
  for (const repo of ["gridcraft", "photocraft"]) {
    const path = join(dir, "versions", `${repo}.json`);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), version: "9.9.9" }));
  }
  ciCommand(dir, "candidate.ts", "make", "out");
  const names = ciCommand(dir, "candidate.ts", "names", "out");
  assert.equal(names, "gridcraft,photocraft");
  g("add", "versions");
  const tree = g("write-tree");
  const r = results(both("candidate", { tree }));
  const check = (n: string) => JSON.parse(ciCommand(dir, "narrow.ts", "verdict", "out", r, "candidate", n));
  assert.deepEqual(check(names), { ok: true, tree, observations: [] });
  const subset = check("gridcraft");
  assert.deepEqual([subset.ok, subset.tree], [false, null]);
  assert.equal(subset.observations[0].kind, "update-failed");
  assert.match(subset.observations[0].detail, /candidate.*(names|inputs|tree)/);
});

test("verdict: candidate and narrowed final include stable markers and the file-less catch-up", () => {
  const { dir, g } = candidateRepo();
  const snapshot = join(dir, "versions/stable");
  mkdirSync(snapshot);
  const photo = JSON.parse(readFileSync(join(dir, "versions/photocraft.json"), "utf8"));
  writeFileSync(join(snapshot, "photocraft.json"), JSON.stringify({ ...photo, unavailable: { since: "x", issue: null, packages: ["photocraft"] } }));
  g("add", "versions");
  g("commit", "-qm", "snapshot behind");
  const main = g("rev-parse", "HEAD^{tree}");
  for (const input of ["stable-snapshot", "stable-photocraft"]) {
    if (input === "stable-photocraft") {
      writeFileSync(join(snapshot, "photocraft.json"), JSON.stringify(photo));
      writeFileSync(join(dir, "versions/gridcraft.json"), JSON.stringify({ ...JSON.parse(g("show", "HEAD:versions/gridcraft.json")), version: "9.9.9" }));
    }
    ciCommand(dir, "candidate.ts", "make", "out");
    const names = ciCommand(dir, "candidate.ts", "names", "out");
    g("add", "versions");
    const candidate = g("write-tree");
    const check = (set: string, tree: string, selected: string) =>
      JSON.parse(ciCommand(dir, "narrow.ts", "verdict", "out", results(both(set, { tree })), set, selected));
    assert.deepEqual(check("candidate", candidate, names), { ok: true, tree: candidate, observations: [] });
    // Both kinds take main's verdict without a job of their own. GridCraft fails alone.
    const alone = input === "stable-snapshot" ? {} : both("gridcraft", {
      tree: ciCommand(dir, "candidate.ts", "tree", "out", "gridcraft"), failed: ["gridcraft-smoke"],
    });
    const legs = results({ ...both("main", { tree: main }), ...alone });
    const final = JSON.parse(ciCommand(dir, "narrow.ts", "decide", "out", legs)).final.join(",");
    assert.equal(final, input);
    g("reset", "-q", "HEAD", "--", "versions/gridcraft.json");
    const tree = g("write-tree");
    assert.equal(tree === main, input === "stable-snapshot");
    assert.deepEqual(check("final", tree, final), { ok: true, tree, observations: [] });
    if (tree !== candidate) assert.equal(check("final", candidate, final).ok, false);
  }
});

test("candidate: the working tree and the expected tree agree on exactly the chosen inputs", async () => {
  const { make, apply: copy } = await import("../scripts/ci/candidate.ts");
  const { dir, g } = candidateRepo();
  const old = process.cwd();
  process.chdir(dir);
  try {
    writeFileSync("flake.lock", JSON.stringify({ nodes: { nixpkgs: { locked: { rev: "bbb" } } } }));
    writeFileSync("versions/nixpkgs-stable.json", JSON.stringify({ rev: "ccc" }));
    assert.deepEqual(make("out"), ["nixpkgs", "nixpkgs-stable"]);
    const expected = narrowMod.expectedTrees("out", ["nixpkgs"]);
    assert.equal(expected.get("main"), g("rev-parse", "HEAD^{tree}"));
    assert.equal(expected.get("candidate"), workingTree());
    assert.equal(expected.get("final"), expected.get("nixpkgs"));
    assert.notEqual(expected.get("final"), expected.get("candidate"));
    writeFileSync("held.json", JSON.stringify([{ repo: "nixpkgs-stable", version: "ccc", fingerprint: "ccc" }]));
    process.env.HELD_JSON = join(dir, "held.json");
    assert.deepEqual(make("filtered"), ["nixpkgs"]);
    assert.equal(workingTree(), expected.get("final"));
    g("checkout", "--", "flake.lock");
    copy("out", "nixpkgs-stable");
    assert.equal(workingTree(), expected.get("nixpkgs-stable"));
  } finally {
    process.chdir(old);
    delete process.env.HELD_JSON;
  }
});

test("gate: a queued run may pick up new pins, but a change to the workflow or its code needs a fresh run", async () => {
  const { current } = await import("../scripts/ci/gate.ts");
  const { dir, g } = candidateRepo();
  const old = process.cwd();
  process.chdir(dir);
  try {
    for (const path of ["versions", ".github", "scripts", "shared"]) {
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "change"), "new");
      g("add", path);
      g("commit", "-q", "-m", path);
      assert.equal(current("HEAD^", "HEAD"), path === "versions", path);
    }
  } finally { process.chdir(old); }
});

test("candidate: a held release (its fingerprint) is left out unless every input is held; a held version with new assets isn't held", async () => {
  const { make } = await import("../scripts/ci/candidate.ts");
  const { pinFingerprint } = await import("../scripts/update.ts");
  const { sourceOf } = await import("../shared/sources.ts");
  const { dir } = candidateRepo();
  const bump = (repo: string, id: number) => {
    const p = JSON.parse(readFileSync(join(dir, "versions", `${repo}.json`), "utf8"));
    p.version = p.version.replace(/\d+$/, (n: string) => String(Number(n) + 1));
    p.packages[repo]["x86_64-linux"].assetId = id;
    writeFileSync(join(dir, "versions", `${repo}.json`), JSON.stringify(p));
    return pinFingerprint(sourceOf(repo), p);
  };
  const fpPhoto = bump("photocraft", 1);
  bump("gridcraft", 2);
  const held = join(dir, "held.json");
  writeFileSync(held, JSON.stringify([{ repo: "photocraft", version: "x", fingerprint: fpPhoto }]));
  const old = process.cwd();
  process.chdir(dir);
  process.env.HELD_JSON = held;
  try {
    const names = make(join(dir, "out"), join(dir, "obs.json"));
    assert.deepEqual(names, ["gridcraft"]);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "obs.json"), "utf8")).observations.map((o: any) => [o.kind, o.repo]), [["held", "photocraft"]]);
    // photocraft was reverted; with only it changed (and held), it's retried.
    bump("photocraft", 1);
    execFileSync("git", ["checkout", "-q", "--", "versions/gridcraft.json"]);
    assert.deepEqual(make(join(dir, "out2")), ["photocraft"]);
    // New assets for the held version: a new fingerprint, not held.
    execFileSync("git", ["checkout", "-q", "--", "versions/photocraft.json"]);
    bump("photocraft", 99);
    bump("gridcraft", 3);
    assert.deepEqual(make(join(dir, "out3")).sort(), ["gridcraft", "photocraft"]);
  } finally {
    process.chdir(old);
    delete process.env.HELD_JSON;
  }
});

test("candidate: an input whose only change is main's release's marker says so", async () => {
  const { make, load: loadCand } = await import("../scripts/ci/candidate.ts");
  const { dir } = candidateRepo();
  const p = JSON.parse(readFileSync(join(dir, "versions", "photocraft.json"), "utf8"));
  writeFileSync(join(dir, "versions", "photocraft.json"), JSON.stringify({ ...p, unavailable: { since: "x", issue: null, packages: ["photocraft"] } }));
  const old = process.cwd();
  process.chdir(dir);
  try {
    assert.deepEqual(make(join(dir, "out")), ["photocraft"]);
    assert.equal(loadCand(join(dir, "out")).inputs[0].markerOnly, true);
  } finally { process.chdir(old); }
});

test("candidate: the stable snapshot never changes in resolve", async () => {
  const { make } = await import("../scripts/ci/candidate.ts");
  const { dir, g } = candidateRepo();
  mkdirSync(join(dir, "versions", "stable"));
  writeFileSync(join(dir, "versions", "stable", "photocraft.json"), "{}");
  const old = process.cwd();
  process.chdir(dir);
  try {
    assert.throws(() => make("out"), /only the publish job/);
    const path = "versions/stable/photocraft.json";
    execFileSync("cp", ["versions/photocraft.json", path]);
    g("add", path);
    g("commit", "-q", "-m", "snapshot");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), version: "9.9.9" }));
    assert.throws(() => make("out"), /only the publish job/);
  } finally { process.chdir(old); }
});

test("candidate: with nothing else new, a snapshot lagging main's pins (a marker too) is the stable-snapshot input; once equal, stable-current", async () => {
  const { make } = await import("../scripts/ci/candidate.ts");
  const { dir, g } = candidateRepo();
  mkdirSync(join(dir, "versions", "stable"));
  const photo = JSON.parse(readFileSync(join(dir, "versions", "photocraft.json"), "utf8"));
  for (const s of SOURCES) execFileSync("cp", [join(dir, "versions", `${s.repo}.json`), join(dir, "versions", "stable")]);
  writeFileSync(join(dir, "versions", "stable", "photocraft.json"), JSON.stringify({ ...photo, unavailable: { since: "x", issue: null, packages: ["photocraft"] } }));
  g("add", "-A");
  g("commit", "-q", "-m", "snapshot, marked");
  const old = process.cwd();
  process.chdir(dir);
  try {
    assert.deepEqual(make(join(dir, "out"), join(dir, "obs0.json")), ["stable-snapshot"], "a marker that differs is lag, as publish judges it");
    assert.ok(!JSON.parse(readFileSync(join(dir, "obs0.json"), "utf8")).observations.some((o: any) => o.kind === "stable-current"), "behind by a marker: not current");
    // The snapshot exactly main's pins (a hand repair): stable-current.
    execFileSync("cp", [join(dir, "versions", "photocraft.json"), join(dir, "versions", "stable", "photocraft.json")]);
    g("commit", "-q", "-am", "repaired");
    make(join(dir, "out0"), join(dir, "obs1.json"));
    assert.ok(JSON.parse(readFileSync(join(dir, "obs1.json"), "utf8")).observations.some((o: any) => o.kind === "stable-current"));
    // In a run with something new too (a held retry that keeps failing).
    writeFileSync(join(dir, "versions", "gridcraft.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "versions", "gridcraft.json"), "utf8")), version: "9.9.7" }));
    make(join(dir, "out0b"), join(dir, "obs1b.json"));
    assert.ok(JSON.parse(readFileSync(join(dir, "obs1b.json"), "utf8")).observations.some((o: any) => o.kind === "stable-current"));
    g("checkout", "-q", "--", "versions/gridcraft.json");
    writeFileSync(join(dir, "versions", "stable", "photocraft.json"), JSON.stringify({ ...photo, version: "0.0.1" }));
    g("commit", "-q", "-am", "snapshot behind");
    assert.deepEqual(make(join(dir, "out2")), ["stable-snapshot"]);
    // stable-next already turned this tree down with complete results.
    const held = join(dir, "stuck.json");
    writeFileSync(held, JSON.stringify({ holds: [], waiting: [], snapshotStuck: [g("rev-parse", "HEAD^{tree}")] }));
    process.env.HELD_JSON = held;
    try { assert.deepEqual(make(join(dir, "out2b")), [], "not retried until main moves"); } finally { delete process.env.HELD_JSON; }
    // A held release retried alone: the catch-up goes with it.
    const { pinFingerprint } = await import("../scripts/update.ts");
    const { sourceOf } = await import("../shared/sources.ts");
    const fig = JSON.parse(readFileSync(join(dir, "versions", "figcraft.json"), "utf8"));
    fig.version = "9.9.8";
    fig.tag = "v9.9.8";
    writeFileSync(join(dir, "versions", "figcraft.json"), JSON.stringify(fig));
    writeFileSync(held, JSON.stringify({ holds: [{ repo: "figcraft", version: "9.9.8", fingerprint: pinFingerprint(sourceOf("figcraft"), fig) }], waiting: [] }));
    process.env.HELD_JSON = held;
    try { assert.deepEqual(make(join(dir, "out2c")), ["figcraft", "stable-snapshot"]); } finally { delete process.env.HELD_JSON; }
    g("checkout", "-q", "--", "versions/figcraft.json");
    // Anything else new: that run moves the snapshot if it can.
    writeFileSync(join(dir, "versions", "gridcraft.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "versions", "gridcraft.json"), "utf8")), version: "9.9.9" }));
    assert.deepEqual(make(join(dir, "out3")), ["gridcraft"]);
  } finally { process.chdir(old); }
});

for (const [field, value] of Object.entries({ set: "candidate", system: "x86_64-linux", group: "stable", half: "half1" })) {
  test(`NixOS stable: a mislabeled ${field} cannot justify a snapshot move`, () => {
    const dir = results({});
    const logs: string[] = [];
    const put = (system: string, group: string, changes = {}) => {
      const file = `stable-final-${system}-${group}.json`;
      const r = { set: "final", system, group, tree: "T", complete: true, failed: [], ...(group === "next" ? { equivalent: true } : {}), ...changes };
      writeFileSync(join(dir, file), JSON.stringify(r));
      return file;
    };
    const arm = "aarch64-linux", x86 = "x86_64-linux";
    for (const system of SYSTEMS) for (const group of ["stable", "next"]) put(system, group);
    assert.equal(moveOf(dir, "final", "T").move, true);
    // Swap the two identities so a reader looking only at the contents still finds both.
    if (field === "system") put(x86, "next", { system: arm });
    if (field === "group") put(arm, "stable", { group: "next", equivalent: true });
    const bad = put(arm, "next", { [field]: value });
    const m = moveOf(dir, "final", "T", (line) => logs.push(line));
    assert.deepEqual([m.move, m.decided], [false, false]);
    assert.match(m.reason, /incomplete/);
    assert.ok(logs.some((line) => line.includes(bad) && line.includes(field) && line.includes(value)));
  });
}

test("NixOS stable: branch halves are not whole groups", () => {
  const dir = results({});
  for (const system of SYSTEMS) for (const group of ["stable", "next"]) for (const half of STABLE_HALVES) {
    const r = { set: "branch", system, group, half, tree: "T", complete: true, failed: [], branch: [] };
    writeFileSync(join(dir, `stable-branch-${system}-${group}-${half}.json`), JSON.stringify(r));
  }
  const m = moveOf(dir, "branch", "T");
  assert.equal(m.stable, "incomplete");
  assert.match(m.reason, /incomplete/);
});

test("narrowing: a stable half cannot stand in for a whole baseline group", () => {
  const dir = results({});
  stableResults(dir, "main");
  const file = "stable-main-aarch64-linux-stable.json";
  const r = JSON.parse(readFileSync(join(dir, file), "utf8"));
  writeFileSync(join(dir, file), JSON.stringify({ ...r, half: "half2" }));
  const logs: string[] = [];
  assert.equal(narrowMod.stableOutcome(load(dir, (line) => logs.push(line)), "main"), "incomplete");
  assert.ok(logs.some((line) => line.includes(file) && line.includes("half")));
});

test("NixOS stable: moveOf says whether its verdict is decided; open stable-behind issues name the stuck trees", async () => {
  const { stuckTrees } = await import("../scripts/ci/issues.ts");
  const dir = mkdtempSync(join(tmpdir(), "move-"));
  const put = (system: string, group: string, r: object) => writeFileSync(join(dir, `stable-final-${system}-${group}.json`), JSON.stringify({ set: "final", system, group, tree: "T", complete: true, failed: [], ...r }));
  for (const s of ["x86_64-linux", "aarch64-linux"]) put(s, "stable", {});
  put("x86_64-linux", "next", { failed: ["stable-next-photocraft-smoke"], equivalent: true });
  assert.equal(moveOf(dir, "final", "T").decided, false, "one system missing");
  put("aarch64-linux", "next", { equivalent: false, equivalence: "the stable checks didn't evaluate", equivalenceUnknown: true });
  put("x86_64-linux", "next", { equivalent: false, equivalence: "the stable checks didn't evaluate", equivalenceUnknown: true });
  assert.equal(moveOf(dir, "final", "T").decided, false, "an evaluation error is no verdict");
  put("aarch64-linux", "next", { equivalent: true });
  put("x86_64-linux", "next", { failed: ["stable-next-photocraft-smoke"], equivalent: true });
  const m = moveOf(dir, "final", "T");
  assert.deepEqual([m.move, m.decided], [false, true]);
  put("x86_64-linux", "next", { equivalent: true });
  assert.equal(moveOf(dir, "final", "T").move, true);
  put("aarch64-linux", "next", { equivalent: true, tree: "stale" });
  assert.equal(moveOf(dir, "final", "T").move, false);
  put("aarch64-linux", "next", { equivalent: false, equivalence: "changed derivation" });
  assert.equal(moveOf(dir, "final", "T").move, false);
  const gh = new Fake();
  await apply([{ kind: "stable-behind", repo: null, version: null, detail: "lags", fingerprint: "tree:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }], gh, new Date("2026-11-22T00:00:00Z"));
  assert.deepEqual(stuckTrees(gh.issueList as any), ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]);
  // A hand-edited value is skipped, never a broken held file.
  const odd = new Fake();
  await apply([{ kind: "stable-behind", repo: null, version: null, detail: "lags", fingerprint: "tree:" }], odd, new Date("2026-11-22T00:00:00Z"));
  assert.deepEqual(stuckTrees(odd.issueList as any), []);
  // A later incomplete turn-down clears it: retried again.
  await apply([{ kind: "stable-behind", repo: null, version: null, detail: "lags, incomplete" }], gh, new Date("2026-11-22T01:00:00Z"));
  assert.deepEqual(stuckTrees(gh.issueList as any), []);
});

test("issues: resolve-failed closes per scope: main's pin by pass, the stable snapshot's by its own probe", async () => {
  const gh = new Fake();
  await apply([{ kind: "resolve-failed", repo: "pdfcraft", version: "0.20.0", detail: "probe failed", channel: "stable" },
    { kind: "resolve-failed", repo: "pdfcraft", version: null, detail: "read failed" }], gh, new Date("2026-11-22T00:00:00Z"));
  await apply([{ kind: "pass", repo: "pdfcraft", version: "0.21.1", detail: "" }], gh, new Date("2026-11-22T01:00:00Z"));
  const state = () => gh.issueList.map((i: any) => [i.body.includes("probe failed"), i.state]);
  assert.deepEqual(state(), [[true, "open"], [false, "closed"]]);
  // A budget skip of the NixOS channels' read (waiting) closes nothing.
  const ch = new Fake();
  await apply([{ kind: "resolve-failed", repo: "nixpkgs-stable", version: null, detail: "channels" }], ch, new Date("2026-11-22T00:00:00Z"));
  await apply([{ kind: "waiting", repo: "nixpkgs-stable", version: null, detail: "not enough time" }], ch, new Date("2026-11-22T01:00:00Z"));
  assert.equal(ch.issueList[0].state, "open");
  await apply([{ kind: "probed", repo: "pdfcraft", version: "0.20.0", detail: "", channel: "stable" }], gh, new Date("2026-11-22T02:00:00Z"));
  assert.deepEqual(state(), [[true, "closed"], [false, "closed"]]);
});

test("issues: every problem kind has evidence that closes it", async () => {
  const { CLOSES, PROBLEMS } = await import("../scripts/ci/issues.ts");
  const closable = new Set(Object.values(CLOSES).flatMap((r) => [r].flat().flatMap((x: any) => [...x.kinds])));
  // test-failed and combination-failed also close by `pass` (CLOSED_BY_PASS).
  assert.deepEqual([...PROBLEMS].filter((k) => !closable.has(k)), []);
});

test("health: a lower eligible release while the pin stands (it lost files) is no lag; a pulled pin's is", () => {
  const now = new Date("2026-11-22T12:00:00Z");
  const repo = (pinned: object) => ({ read: "2026-11-22T11:59:00Z", error: null, pinned, eligible: { tag: "v0.9.0", version: "0.9.0", firstSeen: "2026-11-22T09:00:00Z" } });
  const body = (pinned: object) => ({ deployed: "v1", state: { written: "2026-11-22T11:55:00Z", deployed: "v1", poll: {}, pins: {}, dispatch: {},
    repos: Object.fromEntries(SOURCES.map((s) => [s.repo, repo(pinned)])) } });
  const pins = Object.fromEntries(SOURCES.map((s) => [s.repo, { version: "1.0.0", tag: "v1.0.0" } as any]));
  const kinds = (pinned: object) => [...new Set(assess(body(pinned), null, pins, new Set(), now).filter((o) => o.repo === "photocraft").map((o) => o.kind))];
  assert.deepEqual(kinds({ tag: "v1.0.0", fingerprint: "x", pulled: false }), ["lag-ok"]);
  assert.deepEqual(kinds({ tag: "v1.0.0", fingerprint: "x", pulled: true }), ["update-lag"]);
});

test("dependabot: every composite action has its own entry", () => {
  const yml = readFileSync(join(import.meta.dirname, "..", ".github", "dependabot.yml"), "utf8");
  const listed = new Set([...yml.matchAll(/^\s+- (\/\S*)\s*$/gm)].map((m) => m[1]));
  const actions = execFileSync("ls", [join(import.meta.dirname, "..", ".github", "actions")], { encoding: "utf8" }).split("\n").filter(Boolean);
  for (const a of actions) assert.ok(listed.has(`/.github/actions/${a}`), `${a} is missing from dependabot.yml's directories`);
  assert.ok(listed.has("/"));
  // Two groups in order: `tested` (minor and patch of what automerge.yml may
  // land) before the catch-all, so the two aren't mixed in one PR.
  const groups = yaml(join(import.meta.dirname, "..", ".github", "dependabot.yml")).updates[0].groups;
  assert.deepEqual(Object.keys(groups), ["tested", "actions"]);
  assert.deepEqual(groups.tested, { patterns: [...ALLOWED_ACTIONS], "update-types": ["minor", "patch"] });
  assert.deepEqual(groups.actions, { patterns: ["*"] });
});

test("automerge: branch CI runs every action it may land, and every file pins it to that SHA", () => {
  const root = join(import.meta.dirname, "..", ".github");
  const usesOf = (doc: any): string[] => [...Object.values(doc.jobs ?? {}).flatMap((j: any) => j.steps ?? []), ...(doc.runs?.steps ?? [])]
    .map((s: any) => s.uses).filter((u: any) => typeof u === "string");
  const setup = usesOf(yaml(join(root, "actions", "setup", "action.yml")));
  const files = [...workflows().map(([f, wf]): [string, string[]] => [f, usesOf(wf)]), ["setup", setup] as [string, string[]]];
  const ci = files.find(([f]) => f === "ci.yml")![1];
  const refs = (uses: string[], action: string) => [...new Set(uses.filter((u) => u.startsWith(`${action}@`)))];
  for (const action of ALLOWED_ACTIONS) {
    const [ref, ...more] = refs(action === "actions/setup-node" ? setup : ci, action);
    assert.ok(ref && more.length === 0, `branch CI runs ${action} at one SHA`);
    for (const [f, uses] of files) for (const u of refs(uses, action)) assert.equal(u, ref, f);
  }
  const steps = yaml(join(root, "actions", "setup", "action.yml")).runs.steps;
  const node = steps.find((s: any) => s.uses?.startsWith("actions/setup-node@"));
  assert.equal(condition(node), "inputs.nix!='true'");
  const oneCommit = workflows().find(([f]) => f === "ci.yml")![1].jobs["one-commit"].steps;
  assert.ok(oneCommit.some((s: any) => s.uses === "./.github/actions/setup" && s.with.nix === false), "setup's non-Nix path");
});

test("GitHub client: an issue is created with the label the next run reads", async (t) => {
  const gh = new GitHub("o/r", "token");
  let saved: { labels: string[] } | undefined;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (init.method === "POST") {
      saved = { number: 1, state: "open", ...JSON.parse(String(init.body)) };
      return Response.json(saved);
    }
    const label = new URL(url).searchParams.get("labels") ?? "";
    return Response.json(saved?.labels?.includes(label) ? [saved] : []);
  });
  await apply([failed("1", "smoke")], gh, at(0));
  assert.deepEqual(heldReleases(await gh.issues()), [{ repo: "vectorcraft", version: "1", fingerprint: "fp-1" }]);
});

test("GitHub client: retry transient reads, with bounded waits and a fresh timeout", async (t) => {
  const gh = new GitHub("o/r", "token");
  const waits: number[] = [];
  t.mock.method(Date, "now", () => Date.UTC(2026, 0, 1));
  t.mock.method(timing, "sleep", async (ms: number) => { waits.push(ms); });
  const signals = new Set<AbortSignal>();
  let replies: (() => Response)[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    signals.add(init.signal!);
    return replies.shift()!();
  });
  const down = () => new Response("down", { status: 503 });
  const dropped = () => new Response(new ReadableStream({ start(c) { c.error(new TypeError("connection lost")); } }));
  const active = () => Response.json({ state: "active" });
  const limited = (status: number, headers: Record<string, string>) => () => new Response("slow down", { status, headers });
  for (const [first, second, expected] of [
    [down, () => { throw new DOMException("timeout", "TimeoutError"); }, [1000, 2000]],
    [dropped, down, [1000, 2000]],
    [() => { throw new TypeError("network"); }, limited(429, { "retry-after": "7" }), [1000, 7000]],
    [limited(403, { "retry-after": "4" }), limited(429, { "retry-after": "30" }), [4000, 30_000]],
    [limited(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.now() / 1000 + 8) }),
      limited(503, { "retry-after": new Date(Date.now() + 5000).toUTCString() }), [8000, 5000]],
    // A reset just past (the clocks differ a little) still waits.
    [limited(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.now() / 1000 - 1) }), down, [1000, 2000]],
  ] as const) {
    replies = [first, second, active];
    signals.clear();
    assert.equal(await gh.workflowState("w"), "active");
    assert.deepEqual(waits.splice(0), expected);
    assert.equal(signals.size, 3);
  }
  replies = [down, down, down, active];
  await assert.rejects(gh.workflowState("w"), /GET .*: HTTP 503 down/);
  assert.deepEqual(waits, [1000, 2000]);
  assert.equal(replies.length, 1);
  // A wait too long for the job, or a rate limit that names none (GitHub
  // asks for a minute), isn't cut short: the read fails at once.
  waits.length = 0;
  for (const reply of [
    limited(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.now() / 1000 + 3600) }),
    limited(429, { "retry-after": "120" }),
    limited(503, { "retry-after": "120" }),
    limited(429, {}),
  ]) {
    replies = [reply, active];
    await assert.rejects(gh.workflowState("w"), /HTTP \d+ slow down/);
    assert.equal(replies.length, 1);
  }
  assert.deepEqual(waits, []);
});

test("GitHub client: a missing release stays missing, other 4xx fail at once", async (t) => {
  const gh = new GitHub("o/r", "token");
  const sleep = t.mock.method(timing, "sleep", async () => {});
  let status = 404;
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("no", { status }));
  assert.equal(await gh.latestRelease(), null);
  assert.equal(await gh.releaseByTag("tag"), null);
  assert.equal(await gh.runCompleted("42"), true);
  for (status of [401, 403, 404, 422]) await assert.rejects(gh.workflowState("w"), new RegExp(`HTTP ${status} no`));
  assert.deepEqual([fetch.mock.callCount(), sleep.mock.callCount()], [7, 0]);
});

test("GitHub client: never repeat a write, even if the reply was lost", async (t) => {
  const gh = new GitHub("o/r", "token");
  const sleep = t.mock.method(timing, "sleep", async () => {});
  let lost = false;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    if (lost) throw new TypeError("network");
    return new Response("down", { status: 503 });
  });
  for (lost of [false, true]) {
    for (const write of [() => gh.dispatch("w", "main", {}), () => gh.editIssue(1, {}), () => gh.enableWorkflow("w"), () => gh.deleteRef("refs/x")]) {
      fetch.mock.resetCalls();
      await assert.rejects(write(), lost ? /network/ : /HTTP 503 down/);
      assert.deepEqual([fetch.mock.callCount(), sleep.mock.callCount()], [1, 0]);
    }
  }
});

test("health: stale KV writes, a stale repository, auth, and update-lag after an hour", () => {
  const now = new Date("2026-11-22T12:00:00Z");
  const repos = Object.fromEntries(SOURCES.map((s) => [s.repo, { read: "2026-11-22T11:59:00Z", error: null, eligible: { tag: "v1", version: "1.0.0", firstSeen: "2026-11-22T10:00:00Z" } }]));
  const state = (over: any = {}) => ({ deployed: "v1", state: { written: "2026-11-22T11:55:00Z", deployed: "v1", poll: {}, pins: {}, dispatch: {}, repos, ...over } });
  const pins = Object.fromEntries(SOURCES.map((s) => [s.repo, { version: "1.0.0" } as any]));
  assert.deepEqual([...new Set(assess(state(), null, pins, new Set(), now).map((o) => o.kind))].sort(), ["lag-ok", "watcher-healthy"]);
  const stale = assess(state({ written: "2026-11-22T10:00:00Z" }), null, pins, new Set(), now);
  assert.ok(stale.some((o) => o.kind === "watcher-stalled" && /KV writes are stale/.test(o.detail)));
  assert.ok(!stale.some((o) => o.kind === "update-lag"), "no lag judged from stale state");
  const behind = { ...pins, photocraft: { version: "0.9.0" } as any };
  const lag = assess(state(), null, behind, new Set(), now);
  assert.ok(lag.some((o) => o.kind === "update-lag" && o.repo === "photocraft"));
  assert.ok(!assess(state(), null, behind, new Set(["photocraft\u00001.0.0"]), now).some((o) => o.kind === "update-lag"), "held: has its own issue");
  assert.equal(assess(null, "timeout", pins, new Set(), now)[0].kind, "watcher-stalled");
});

test("health: a timed send's auth error is watcher-auth without watcher-healthy beside it; stuck for 6 hours, watcher-stalled", () => {
  const now = new Date("2026-11-22T12:00:00Z");
  const repos = Object.fromEntries(SOURCES.map((s) => [s.repo, { read: "2026-11-22T11:59:00Z", error: null, eligible: { tag: "v1", version: "1.0.0", firstSeen: "2026-11-22T10:00:00Z" } }]));
  const state = (timed: object) => ({ deployed: "v1", state: { written: "2026-11-22T11:55:00Z", deployed: "v1", poll: {}, pins: {}, dispatch: {}, repos, timed } });
  const pins = Object.fromEntries(SOURCES.map((s) => [s.repo, { version: "1.0.0" } as any]));
  const kinds = (timed: object) => [...new Set(assess(state(timed), null, pins, new Set(), now).map((o) => o.kind))].sort();
  const auth = assess(state({ "health.yml": { error: { kind: "auth", message: "HTTP 401", since: "2026-11-22T11:00:00Z" } } }), null, pins, new Set(), now);
  assert.deepEqual([...new Set(auth.map((o) => o.kind))].sort(), ["lag-ok", "watcher-auth"]);
  assert.match(auth.find((o) => o.kind === "watcher-auth")!.detail, /health\.yml: HTTP 401/);
  const stuck = assess(state({ "pages.yml": { error: { kind: "http", message: "HTTP 502", since: "2026-11-22T05:00:00Z" } } }), null, pins, new Set(), now);
  assert.ok(stuck.some((o) => o.kind === "watcher-stalled" && /pages\.yml: failing for more than 6 hours/.test(o.detail)));
  assert.deepEqual(kinds({ "pages.yml": { error: { kind: "rate-limit", message: "429", since: "2026-11-22T11:00:00Z" } } }), ["lag-ok", "watcher-healthy"]);
});

test("NixOS stable in branch CI: only failures the branch introduces count; incomplete counts", () => {
  const r = (failed: string[], complete = true) => ({ set: "b", system: "x", group: "stable" as const, complete, failed });
  assert.deepEqual(regressions(r(["a", "b"]), r(["a"])), ["b"]);
  assert.deepEqual(regressions(r(["a"]), r(["a"], false)), ["a"]);
  assert.deepEqual(regressions(r([], false), null), ["(incomplete)"]);
});

test("runSuite: a part evaluates and builds its own checks alone, and still lists every name", () => {
  const checks = Object.fromEntries(ALL_CHECKS.map((c) => [c, { out: `/o/${c}`, drv: `/d/${c}` }]));
  const asked: (string[] | undefined)[] = [];
  const seen: string[] = [];
  for (const part of TEST_PARTS) {
    const nix: Nix = {
      names: () => Object.keys(checks),
      evaluate: (_s, _rev, only) => { asked.push(only); return Object.fromEntries(only!.flatMap((c) => [c, `${c}-run`]).filter((c) => checks[c]).map((c) => [c, checks[c]])); },
      build: () => {}, valid: () => true, forget: () => {},
    };
    const { result } = runSuite("branch", "x86_64-linux", part, nix);
    assert.deepEqual(asked.at(-1), result.checked);
    assert.ok(result.checked.every((c) => testPart(c, PACKAGES) === part));
    assert.equal(result.present!.length, ALL_CHECKS.filter((c) => !c.endsWith("-run")).length);
    seen.push(...result.checked);
  }
  assert.deepEqual(seen.sort(), ALL_CHECKS.filter((c) => !c.endsWith("-run")).sort(), "the parts cover the suite, each check once");
  assert.match(checksApply(["a-smoke"]), /\[ "a-smoke" "a-smoke-run" \]/);
  assert.deepEqual(drvInstallables([{ out: "/o", drv: "/d" }, { out: "/o", drv: "/d" }]), ["/d^*"]);
});

test("stable halves: every check in exactly one, a repository's together, both with work", () => {
  const names = ALL_CHECKS.filter((c) => !c.endsWith("-run"));
  for (const [group, prefix] of [["stable", "stable-"], ["next", "stable-next-"]] as const) {
    const halves = STABLE_HALVES.map((h) => inHalf(group, ALL_CHECKS.map((c) => prefix + c), h));
    assert.ok(halves.every((h) => h.length > 10));
    assert.deepEqual(halves.flat().sort(), names.map((c) => prefix + c).sort());
  }
  for (const s of SOURCES) assert.equal(new Set(Object.keys(s.packages).map((p) => stableHalf(`${p}-version`))).size, 1, s.repo);
  assert.equal(stableHalf("module-eval"), stableHalf("font-catalogue"));
});

test("runGroups: both groups in one build, each with its own verdict; a failed smoke is rerun", async () => {
  // figcraft's next pin fails; the smoke left no output in stable.
  const suite = (p: string, drv: string) => ({ [`${p}module-eval`]: { out: "/o/module", drv: "/d/module" }, [`${p}figcraft-version`]: { out: `/o/${drv}`, drv: `/d/${drv}` } });
  const smoke = { "stable-figcraft-smoke": { out: "/o/smoke", drv: "/d/smoke" }, "stable-figcraft-smoke-run": { out: "/o/run", drv: "/d/run" } };
  const groups = { stable: { ...suite("stable-", "old"), ...smoke }, next: suite("stable-next-", "new") };
  const built: string[][] = [];
  const run = (over: Partial<StableNix> = {}) => runGroups("/src", "branch", "x86_64-linux", ["stable", "next"], null, undefined, {
    evaluate: async () => groups, build: async (cs) => { built.push(drvInstallables(cs)); return false; }, valid: (p) => p !== "/o/new", forget: () => {}, ...over });
  const [stable, next] = await run();
  assert.deepEqual(built[0].filter((d) => d === "/d/module^*").length, 1, "shared: built once");
  assert.deepEqual(built[1], ["/d/new^*"]);
  assert.deepEqual([stable.complete, stable.failed], [true, []]);
  assert.deepEqual([next.complete, next.failed], [true, ["stable-next-figcraft-version"]]);
  const forgot: string[] = [];
  const [failed] = await run({ valid: (p) => p !== "/o/smoke", forget: (p) => forgot.push(p) });
  assert.deepEqual([failed.complete, failed.failed, forgot], [true, ["stable-figcraft-smoke"], ["/o/run"]]);
  const noRun = await run({ valid: (p) => !["/o/smoke", "/o/run"].includes(p) });
  assert.deepEqual(noRun.map((r) => [r.complete, r.failed]), [[false, []], [true, []]]);
  assert.deepEqual((await run({ build: async () => true, valid: (p) => p !== "/o/new" })).map((r) => r.complete), [true, false], "cut short");
  assert.deepEqual((await run({ evaluate: async () => null })).map((r) => r.complete), [false, false]);
});

test("runSuite: an update run evaluates the branch-only checks, without building or reporting them", () => {
  const checks = Object.fromEntries(ALL_CHECKS.map((c) => [c, { out: `/o/${c}`, drv: `/d/${c}` }]));
  let asked: string[] = [];
  const built: string[] = [];
  const nix: Nix = { names: () => Object.keys(checks), evaluate: (_s, _rev, only) => { asked = only!; return checks; }, build: (cs) => { built.push(...drvInstallables(cs)); }, valid: () => true, forget: () => {} };
  const { result } = runSuite("candidate", "x86_64-linux", "flake", nix);
  for (const c of BRANCH_ONLY) assert.ok(asked.includes(c) && !built.includes(`/d/${c}^*`) && !result.checked.includes(c), c);
  assert.equal(runSuite("candidate", "x86_64-linux", "flake", { ...nix, evaluate: (_s, _rev, only) => (only!.includes("nix-lint") ? null : checks) }).result.complete, false);
});

test("runGroups: a half asks each group for its own names; one group's evaluation error leaves the other's verdict", async () => {
  const suites: any = {
    stableChecks: Object.fromEntries(ALL_CHECKS.map((c) => [`stable-${c}`, { out: `/o/${c}`, drv: `/d/${c}` }])),
    stableNextChecks: Object.fromEntries(ALL_CHECKS.map((c) => [`stable-next-${c}`, { out: `/n/${c}`, drv: `/e/${c}` }])),
  };
  // As Nix would: each group's attribute, with the names asked of it.
  const evaluate = (broken: string | null) => async (_src: string, _attr: string, apply?: string) => {
    const parts = [...apply!.matchAll(/(stable|next) = \((.*?)\) ci\.(\w+);/g)];
    assert.ok(parts.length > 0);
    if (parts.some((p) => p[3] === broken)) return null;
    return Object.fromEntries(parts.map(([, group, fn, attr]) => {
      if (fn === "builtins.attrNames") return [group, Object.keys(suites[attr])];
      const names = [...fn.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
      return [group, Object.fromEntries(names.filter((c) => suites[attr][c]).map((c) => [c, suites[attr][c]]))];
    }));
  };
  for (const half of STABLE_HALVES) {
    const old = ALL_CHECKS.find((c) => c.endsWith("-version") && stableHalf(c) === half)!;
    const run = async (broken: string | null) => {
      const built = new Set<string>();
      const rs = await runGroups("/src", "branch", "x86_64-linux", ["stable", "next"], null, half, { evaluate: evaluate(broken),
        build: async (cs) => { for (const d of drvInstallables(cs)) built.add(d); return false; }, valid: (p) => p !== `/o/${old}`, forget: () => {} });
      return { rs, built };
    };
    const mine = ALL_CHECKS.filter((c) => !c.endsWith("-run") && stableHalf(c) === half);
    const whole = await run(null);
    assert.deepEqual([...whole.built].sort(), mine.flatMap((c) => [`/d/${c}^*`, `/e/${c}^*`]).sort());
    assert.deepEqual(whole.rs.map((r) => [r.group, r.half, r.complete, r.failed]), [["stable", half, true, [`stable-${old}`]], ["next", half, true, []]]);
    const { rs } = await run("stableNextChecks");
    assert.deepEqual(rs.map((r) => [r.group, r.complete, r.failed]), [["stable", true, [`stable-${old}`]], ["next", false, []]]);
    // So a failure the parent shares isn't put on the branch.
    assert.deepEqual(regressions(whole.rs[0], rs[0]), []);
  }
});

test("runGroups: `beside` starts with the build, on its evaluation; a rerun waits for it", async () => {
  const next = { "stable-next-a": { out: "/o/a", drv: "/d/a" } };
  const run = async (valid: boolean) => {
    const log: string[] = [];
    const finish: (() => void)[] = [];
    await runGroups("/src", "candidate", "x86_64-linux", ["next"], null, undefined, {
      evaluate: async () => { log.push("evaluate"); return { next }; },
      build: async (cs) => { log.push(`build ${cs.length}`); await new Promise((r) => setTimeout(r, 5)); log.push("built"); finish.forEach((f) => f()); return false; },
      valid: () => valid, forget: () => {},
    }, async (byGroup) => {
      assert.equal(byGroup.next, next);
      log.push("beside");
      await new Promise<void>((r) => finish.push(r));
      await new Promise((r) => setTimeout(r, 5));
      log.push("beside done");
    });
    return log;
  };
  assert.deepEqual((await run(true)).slice(0, 4), ["evaluate", "build 1", "beside", "built"]);
  assert.deepEqual((await run(false)).slice(0, 6), ["evaluate", "build 1", "beside", "built", "beside done", "build 1"]);
  let called = false;
  const [r] = await runGroups("/src", "candidate", "x86_64-linux", ["next"], null, undefined,
    { evaluate: async () => null, build: async () => false, valid: () => true, forget: () => {} }, async () => { called = true; });
  assert.deepEqual([r.complete, called], [false, false], "nothing evaluated: nothing to judge");
});

test("equivalence: judged on the build's stable-next evaluation, one evaluation at a time; an evaluation error is no verdict", async () => {
  const { dir, g } = candidateRepo();
  mkdirSync(join(dir, "versions", "stable"));
  for (const s of SOURCES) execFileSync("cp", [join(dir, "versions", `${s.repo}.json`), join(dir, "versions", "stable")]);
  g("add", "-A");
  const same = g("write-tree");
  const photo = join(dir, "versions", "stable", "photocraft.json");
  writeFileSync(photo, JSON.stringify({ ...JSON.parse(readFileSync(photo, "utf8")), version: "0.0.1" }));
  g("add", "-A");
  const behind = g("write-tree");
  const c = (drv: string) => ({ out: `/o/${drv}`, drv: `/d/${drv}` });
  const next = { "stable-next-a": c("a"), "stable-next-b": c("b") };
  const good = { before: { x: c("x") }, after: { x: c("x") }, stable: { "stable-a": c("a"), "stable-b": c("b") } };
  const judge = async (tree: string, over: Record<string, any> = {}) => {
    const asked: string[] = [];
    let running = 0;
    const eq = await equivalence(tree, "/tested", "x86_64-linux", next, { evaluate: async (src, attr) => {
      const what = attr.endsWith(".ci.stableChecks") ? "stable" : src === "/tested" ? "before" : "after";
      assert.ok(what !== "before" || attr === "checks.x86_64-linux");
      if (src !== "/tested") assert.equal(readFileSync(join(src, "versions/stable/photocraft.json"), "utf8"), readFileSync(join(src, "versions/photocraft.json"), "utf8"), "the moved tree");
      asked.push(what);
      assert.equal(++running, 1);
      await new Promise((r) => setTimeout(r, 1));
      running--;
      return { ...good, ...over }[what];
    } });
    return { ...eq, asked };
  };
  const old = process.cwd();
  process.chdir(dir);
  try {
    const at = await judge(same);
    assert.deepEqual([at.equivalent, at.asked], [true, []]);
    const ok = await judge(behind);
    assert.deepEqual([ok.equivalent, ok.unknown, ok.asked], [true, undefined, ["before", "after", "stable"]]);
    assert.equal((await judge(behind, { after: { ...good.after, added: c("z") } })).equivalent, false);
    const changed = await judge(behind, { after: { x: c("y") } });
    assert.deepEqual([changed.equivalent, changed.unknown, changed.why], [false, undefined, "moving the snapshot changes default checks: x"]);
    for (const [stable, differ] of [[{ "stable-a": c("a"), "stable-b": c("z") }, "b"], [{ "stable-a": c("a") }, "b"], [{ ...good.stable, "stable-c": c("c") }, "c"]] as const) {
      const r = await judge(behind, { stable });
      assert.deepEqual([r.equivalent, r.unknown], [false, undefined]);
      assert.ok(r.why.endsWith(`: ${differ}`), r.why);
    }
    for (const broken of ["before", "after", "stable"]) {
      const r = await judge(behind, { [broken]: null });
      assert.deepEqual([r.equivalent, r.unknown], [false, true], broken);
    }
  } finally { process.chdir(old); }
});

test("tryRunAsync: as tryRun, a command that didn't run to its own end is cut", async () => {
  assert.deepEqual(await tryRunAsync("sh", ["-c", "echo out; echo err >&2"]), { status: 0, stdout: "out", stderr: "err" });
  assert.deepEqual(await tryRunAsync("sh", ["-c", "echo err >&2; exit 3"]), { status: 3, stdout: "", stderr: "err" });
  const cut = async (cmd: string, args: string[], timeout?: number) => { const r = await tryRunAsync(cmd, args, { timeout }); return [r.status !== 0, r.cut]; };
  assert.deepEqual(await cut("/nonexistent", []), [true, true]);
  assert.deepEqual(await cut("sh", ["-c", "x".repeat(4 << 20)]), [true, true], "arguments too long");
  assert.deepEqual(await cut("sh", ["-c", "kill -9 $$"]), [true, true]);
  assert.deepEqual(await cut("sh", ["-c", "head -c 140000000 /dev/zero; head -c 140000000 /dev/zero >&2"]), [true, true], "too much output");
  const started = Date.now();
  for (const then of ["wait", "exit 0"]) assert.deepEqual(await cut("sh", ["-c", `sleep 20 & ${then}`], 200), [true, true], "a process left behind");
  assert.ok(Date.now() - started < 10_000);
  // As Nix may: ended by the timeout, with an exit status of its own.
  assert.deepEqual(await cut(process.execPath, ["-e", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"], 1000), [true, true]);
});

test("branch CI: `tested` needs every other job, and reads every part and half the matrices run", () => {
  const { jobs } = workflows().find(([f]) => f === "ci.yml")![1];
  assert.deepEqual([...jobs.tested.needs].sort(), Object.keys(jobs).filter((j) => j !== "tested").sort());
  assert.deepEqual(jobs.test.strategy.matrix.part, [...TEST_PARTS]);
  assert.deepEqual(jobs.stable.strategy.matrix.half, [...STABLE_HALVES]);
  const post = jobs.tested.steps.at(-1);
  assert.ok(post.run.includes(`for part in ${TEST_PARTS.join(" ")};`) && post.run.includes(`for half in ${STABLE_HALVES.join(" ")};`));
  for (const j of jobs.tested.needs) {
    const name = Object.keys(post.env).find((k) => post.env[k] === `\${{ needs.${j}.result }}`);
    assert.ok(name && post.run.includes(`[ "$${name}" = success ]`), j);
  }
  // The plan runs 20 jobs at once.
  const count = (j: any) => Object.values(j.strategy?.matrix ?? {}).reduce((n: number, v: any) => n * v.length, 1);
  assert.ok(Object.entries(jobs).filter(([j]) => !["one-commit", "tested"].includes(j)).reduce((n, [, j]) => n + count(j), 0) <= 20);
});

test("branch CI: the status reflects failures in the downloaded results, even when every job succeeded", () => {
  const { jobs } = new Map(workflows()).get("ci.yml");
  const post = jobs.tested.steps.at(-1);
  const cwd = mkdtempSync(join(tmpdir(), "tested-"));
  mkdirSync(join(cwd, "results"));
  const write = (name: string, r: object) => writeFileSync(join(cwd, "results", name + ".json"), JSON.stringify(r));
  for (const system of SYSTEMS) {
    for (const part of TEST_PARTS) write(`result-branch-${system}-${part}`, { complete: true, failed: [] });
    for (const group of ["stable", "next"]) for (const half of STABLE_HALVES) write(`stable-branch-${system}-${group}-${half}`, { branch: [] });
  }
  const status = (pass: boolean) => {
    const r = spawnSync("bash", ["-e", "-c", 'gh() { echo "$@"; }\n' + post.run], { cwd, encoding: "utf8", timeout: 5000,
      env: { PATH: process.env.PATH, ONE_COMMIT: "success", TEST: "success", EXTRAS: "success", STABLE: "success", DOWNLOAD: "success", SHA: "head" } });
    assert.equal(r.status, pass ? 0 : 1, r.stderr);
    assert.ok(r.stdout.includes(`state=${pass ? "success" : "failure"}`) && r.stdout.includes("context=tested"), r.stdout);
  };
  status(true);
  write("result-branch-aarch64-linux-studio", { complete: true, failed: ["artcraft-studio-smoke"] });
  status(false);
  write("result-branch-aarch64-linux-studio", { complete: true, failed: [] });
  write("stable-branch-x86_64-linux-next-half2", { branch: ["stable-next-aggregate"] });
  status(false);
});

test("workflows: publish waits for final and requires a passing verdict; only the writers can write", () => {
  const all = new Map(workflows());
  const update = all.get("update.yml");
  const { publish, issues } = update.jobs;
  assert.ok(publish.needs.includes("final"));
  const push = publish.steps.find((s: any) => s.run?.includes("scripts/ci/publish.ts"));
  assert.equal(condition(push), "steps.verdict.outputs.ok=='true'");
  assert.deepEqual(update.permissions, { contents: "read" });
  assert.deepEqual(publish.permissions, { contents: "write", statuses: "write", actions: "write" });
  assert.deepEqual(issues.permissions, { issues: "write" });
  assert.deepEqual(all.get("tooling.yml").jobs.check.permissions, { contents: "read", issues: "write" });
  for (const job of ["test", "narrow-plan", "narrow", "decide", "final", "studio-hosts"]) {
    assert.deepEqual(update.jobs[job].permissions ?? update.permissions, { contents: "read" }, job);
  }
});

test("deploy-watcher: roll back a failed deployment only if it is still live", () => {
  const { steps } = new Map(workflows()).get("deploy-watcher.yml").jobs.deploy;
  const rollback = steps.find((s: any) => s.run?.includes("wrangler rollback ")).run;
  const mock = `wrangler() {
    if [ "$1" = deployments ]; then echo '{"versions":[{"version_id":"live"}]}'
    else echo "$1 $2"; fi
  }`;
  for (const version of ["live", "superseded", ""]) {
    const r = spawnSync("bash", ["-e", "-c", mock + "\n" + rollback], { encoding: "utf8", timeout: 5000,
      env: { PATH: process.env.PATH, NEW: version, PREVIOUS: "old" } });
    assert.equal(r.status, 1, r.stderr);
    assert.deepEqual(r.stdout.split("\n").filter((l) => l.startsWith("rollback ")), version === "live" ? ["rollback old"] : []);
  }
});

test("health: update-lag only from a repository read fresh and without error; none eligible is lag-ok", () => {
  const now = new Date("2026-11-22T12:00:00Z");
  const fresh = { read: "2026-11-22T11:59:00Z", error: null, eligible: { tag: "v1", version: "1.0.0", firstSeen: "2026-11-22T10:00:00Z" } };
  const repos: any = Object.fromEntries(SOURCES.map((s) => [s.repo, fresh]));
  repos.photocraft = { ...fresh, read: "2026-11-22T09:00:00Z" };
  repos.gridcraft = { ...fresh, error: { kind: "http", message: "502", since: "2026-11-22T11:50:00Z" } };
  repos.figcraft = { read: "2026-11-22T11:59:00Z", error: null, eligible: null };
  const body = { deployed: "v1", state: { written: "2026-11-22T11:55:00Z", deployed: "v1", poll: {}, pins: {}, dispatch: {}, repos } };
  const pins = Object.fromEntries(SOURCES.map((s) => [s.repo, { version: "0.9.0" } as any]));
  const o = assess(body, null, pins, new Set(), now);
  const lag = o.filter((x) => x.kind === "update-lag").map((x) => x.repo);
  assert.ok(!lag.includes("photocraft") && !lag.includes("gridcraft"));
  assert.ok(lag.includes("vectorcraft"));
  assert.ok(o.some((x) => x.kind === "lag-ok" && x.repo === "figcraft"));
});

// Contract tests: each file passed between scripts, from its real writer to
// its real readers.
test("contract: held.ts's file, as candidate.ts, update.ts and health.ts read it", async () => {
  const { writeHeld, readHeld } = await import("../scripts/ci/held.ts");
  const gh = new Fake();
  await apply([
    { kind: "test-failed", repo: "photocraft", version: "0.24.0", detail: "x", fingerprint: "fp-hold" },
    { kind: "incomplete-release", repo: "figcraft", version: "0.19.0", detail: "missing" },
  ], gh, new Date("2026-11-22T00:00:00Z"));
  const dir = mkdtempSync(join(tmpdir(), "held-"));
  await writeHeld(join(dir, "held.json"), gh);
  const doc = readHeld(join(dir, "held.json"));
  assert.deepEqual(doc.holds, [{ repo: "photocraft", version: "0.24.0", fingerprint: "fp-hold" }]);
  assert.deepEqual(doc.waiting, [{ repo: "figcraft", version: "0.19.0" }]);
  assert.deepEqual(readHeld(join(dir, "missing.json")), { holds: [], waiting: [], snapshotStuck: [], studioHostsOpen: false });
  // candidate.ts make with that very file (the resolve job's order).
  const { make } = await import("../scripts/ci/candidate.ts");
  const { dir: repo } = candidateRepo();
  const old = process.cwd();
  process.chdir(repo);
  process.env.HELD_JSON = join(dir, "held.json");
  try {
    assert.deepEqual(make(join(repo, "out")), []);
  } finally {
    process.chdir(old);
    delete process.env.HELD_JSON;
  }
});

test("contract: test.ts's results through merge-parts.ts into narrow.ts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chain-"));
  const checks = Object.fromEntries(ALL_CHECKS.map((c) => [c, { out: `/o/${c}`, drv: `/d/${c}` }]));
  const nix: Nix = { names: () => Object.keys(checks), evaluate: () => checks, build: () => {}, valid: (p) => !p.endsWith("gridcraft-smoke"), forget: () => {} };
  for (const system of ["x86_64-linux", "aarch64-linux"]) {
    for (const part of TEST_PARTS) {
      const { result } = runSuite("candidate", system, part, nix, "tree-c");
      writeFileSync(join(dir, `result-candidate-${system}-${part}.json`), JSON.stringify(result));
    }
  }
  merge(dir, () => {});
  const sets = load(dir);
  assert.equal(outcome(sets, "candidate", new Map([["candidate", "tree-c"]])), "fail");
  assert.deepEqual(sets.get("candidate")!.get("x86_64-linux")!.failed, ["gridcraft-smoke"]);
  assert.equal(outcome(sets, "candidate", new Map([["candidate", "tree-other"]])), "incomplete");
});

test("contract: candidate.ts's inputs.json as narrow.ts and status-reads.ts read it", async () => {
  const { make, load: loadCandidate } = await import("../scripts/ci/candidate.ts");
  const { candidateInputs } = await import("../scripts/ci/status-reads.ts");
  const { dir } = candidateRepo();
  const p = JSON.parse(readFileSync(join(dir, "versions", "gridcraft.json"), "utf8"));
  p.version = "9.9.9";
  writeFileSync(join(dir, "versions", "gridcraft.json"), JSON.stringify(p));
  const old = process.cwd();
  process.chdir(dir);
  try {
    make(join(dir, "out"));
  } finally {
    process.chdir(old);
  }
  const c = loadCandidate(join(dir, "out"));
  assert.deepEqual(c.inputs.map((i) => [i.name, i.to]), [["gridcraft", "9.9.9"]]);
  const read = candidateInputs(readFileSync(join(dir, "out", "inputs.json")), new Set(SOURCES.map((s) => s.repo)));
  assert.deepEqual(read?.map((i: any) => [i.name, i.version]), [["gridcraft", "9.9.9"]]);
});

function stableResults(dir: string, set: string, failed: string[] = [], complete = true, tree = `tree-${set}`) {
  for (const system of ["x86_64-linux", "aarch64-linux"]) {
    writeFileSync(join(dir, `stable-${set}-${system}-stable.json`), JSON.stringify({ set, system, group: "stable", tree, complete, failed }));
  }
}
const stableInput = { name: "nixpkgs-stable", files: [], from: "a", to: "b", fingerprint: "b" };

test("nixpkgs-stable is gated on NixOS stable: the candidate narrows unless stable passes; alone it passes only with no new stable failure", () => {
  const dir = results({ ...both("candidate", {}) });
  stableResults(dir, "candidate", ["stable-gridcraft-smoke"]);
  assert.deepEqual(plan([stableInput], load(dir)), ["main"]);
  const ok = results({ ...both("candidate", {}) });
  stableResults(ok, "candidate");
  assert.equal(plan([stableInput], load(ok)), null);
  // Alone (with another input): fails on a stable failure main doesn't have,
  // passes when main has it too.
  const two = [inputs[0], stableInput];
  const d1 = results({ ...both("main", {}), ...both("photocraft", { checked: ["photocraft-smoke"] }), ...both("nixpkgs-stable", {}) });
  stableResults(d1, "main");
  stableResults(d1, "nixpkgs-stable", ["stable-gridcraft-smoke"]);
  const r1 = decide(two, load(d1));
  assert.deepEqual(r1.final, ["photocraft"]);
  assert.ok(r1.observations.some((o) => o.kind === "test-failed" && o.repo === "nixpkgs-stable" && o.fingerprint === "b"));
  const d2 = results({ ...both("main", {}), ...both("photocraft", { checked: ["photocraft-smoke"] }), ...both("nixpkgs-stable", {}) });
  stableResults(d2, "main", ["stable-gridcraft-smoke"]);
  stableResults(d2, "nixpkgs-stable", ["stable-gridcraft-smoke"]);
  assert.deepEqual(decide(two, load(d2)).final.sort(), ["nixpkgs-stable", "photocraft"]);
  // A final with it publishes only with stable passing (beyond main's).
  const f = results({ ...both("final", {}) });
  stableResults(f, "final", ["stable-gridcraft-smoke"]);
  stableResults(f, "main");
  const v = verdict(two, load(f), "final", ["photocraft", "nixpkgs-stable"]);
  assert.equal(v.ok, false);
  assert.ok(v.observations.some((o) => o.kind === "combination-failed" && o.repo === "nixpkgs-stable"));
});

test("a stable snapshot marker takes main's result and needs no narrowing job", () => {
  const marker = { name: "stable-gridcraft", files: [], from: "1", to: "1" };
  assert.deepEqual(plan([marker], load(results(both("candidate", { failed: ["x"] })))), ["main"]);
  assert.deepEqual(plan([inputs[0], marker], load(results(both("candidate", { failed: ["x"] })))), ["main", "photocraft"]);
  const d = decide([inputs[0], marker], load(results({ ...both("main", {}), ...both("photocraft", { checked: ["photocraft-smoke"] }) })));
  assert.deepEqual(d.final.sort(), ["photocraft", "stable-gridcraft"]);
});

test("issues: `available` closes only its own scope's unavailable issue", async () => {
  const gh = new Fake();
  await apply([{ kind: "unavailable", repo: "figcraft", version: "1", detail: "", channel: "stable" } as any], gh, new Date("2026-11-22T00:00:00Z"));
  await apply([{ kind: "available", repo: "figcraft", version: "1", detail: "" }], gh, new Date("2026-11-22T00:01:00Z"));
  assert.equal(gh.issueList[0].state, "open");
  await apply([{ kind: "available", repo: "figcraft", version: "1", detail: "", channel: "stable" } as any], gh, new Date("2026-11-22T00:02:00Z"));
  assert.equal(gh.issueList[0].state, "closed");
});

test("NixOS stable: a result without its tree, or of another tree, doesn't count; a narrowed final needs main's baseline", () => {
  const { stableOutcome } = narrowMod;
  const d = results(both("candidate", {}));
  stableResults(d, "candidate");
  const exp = new Map([["candidate", "tree-candidate"]]);
  assert.equal(stableOutcome(load(d), "candidate", null, exp), "pass");
  assert.equal(stableOutcome(load(d), "candidate", null, new Map([["candidate", "other"]])), "incomplete");
  for (const system of ["x86_64-linux", "aarch64-linux"]) {
    writeFileSync(join(d, `stable-candidate-${system}-stable.json`), JSON.stringify({ set: "candidate", system, group: "stable", complete: true, failed: [] }));
  }
  assert.equal(stableOutcome(load(d), "candidate", null, exp), "incomplete", "no tree");
  const f = results(both("final", {}));
  stableResults(f, "final", ["stable-gridcraft-smoke"]);
  const two = [inputs[0], stableInput];
  const v = verdict(two, load(f), "final", ["photocraft", "nixpkgs-stable"]);
  assert.deepEqual([v.ok, v.observations.map((o) => o.kind)], [false, ["update-failed"]], "no baseline: incomplete, nothing held");
  stableResults(f, "final");
  const publishable = () => verdict(two, load(f), "final", ["photocraft", "nixpkgs-stable"]).ok;
  assert.equal(publishable(), false, "even a clean final needs the baseline");
  stableResults(f, "main", ["stable-gridcraft-smoke"]);
  stableResults(f, "final", ["stable-gridcraft-smoke"]);
  const opposite = load(f);
  opposite.stable!.get("final")!.get("x86_64-linux")!.failed = [];
  opposite.stable!.get("main")!.get("aarch64-linux")!.failed = [];
  assert.equal(verdict(two, opposite, "final", ["photocraft", "nixpkgs-stable"]).ok, false, "new on ARM");
  assert.equal(verdict(two, load(f), "final", ["photocraft", "nixpkgs-stable"]).ok, true, "main has that failure too");
});

test("a stable-only failure never makes env-broken; main's stable evidence is reported from narrowing", () => {
  const d = results({ ...both("candidate", {}), ...both("main", { failed: ["gridcraft-smoke"] }) });
  stableResults(d, "candidate", ["stable-x"]);
  stableResults(d, "main");
  const r = decide([stableInput], load(d));
  assert.ok(!r.observations.some((o) => o.kind === "env-broken"));
  assert.ok(r.observations.some((o) => o.kind === "test-failed" && o.repo === "nixpkgs-stable" && /stable-x/.test(o.detail)));
  assert.ok(r.observations.some((o) => o.kind === "stable-ok"));
});

test("held.ts's file: a malformed existing file is an error, never an empty hold list", async () => {
  const { readHeld } = await import("../scripts/ci/held.ts");
  const dir = mkdtempSync(join(tmpdir(), "held-bad-"));
  writeFileSync(join(dir, "h.json"), JSON.stringify({ holds: {} }));
  assert.throws(() => readHeld(join(dir, "h.json")), /isn't a held-releases file/);
  writeFileSync(join(dir, "h.json"), JSON.stringify({ holds: [{ repo: "a", version: "1" }] }));
  assert.throws(() => readHeld(join(dir, "h.json")), /isn't a held-releases file/);
  writeFileSync(join(dir, "old.json"), JSON.stringify([{ repo: "a", version: "1", fingerprint: "f" }]));
  assert.equal(readHeld(join(dir, "old.json")).holds.length, 1);
});

test("issues: a landed tree's stable evidence supersedes main's from narrowing", async () => {
  const { precedence } = await import("../scripts/ci/issues.ts");
  const gh = new Fake();
  await apply([{ kind: "stable-broken", repo: null, version: null, detail: "old" }], gh, new Date("2026-11-22T00:00:00Z"));
  const run = precedence([
    { kind: "stable-broken", package: null, channel: "main", version: null, detail: "main fails" },
    { kind: "stable-ok", package: null, channel: null, version: null, detail: "" },
    { kind: "published", package: null, channel: null, version: "2026.11.22.1", detail: "" },
  ] as any);
  await apply(run, gh, new Date("2026-11-22T00:05:00Z"));
  assert.equal(gh.issueList[0].state, "closed");
  // Without a landing, main's evidence counts as the run-wide key.
  // Main moved under the run: resolve's stable-current was about the old tree.
  const movedRun = precedence([{ kind: "stable-current", repo: null, version: null, detail: "" }, { kind: "env-ok", repo: null, version: null, detail: "" },
    { kind: "stable-broken", repo: null, channel: "main", version: null, detail: "" }, { kind: "main-moved", repo: null, version: null, detail: "" }] as any);
  assert.deepEqual(movedRun.map((o) => o.kind), ["main-moved"], "all about the old tree");
  // The snapshot resolve probed, replaced by the landing (or main moving).
  const probedOld = [{ kind: "stable-unfetchable", repo: null, version: null, detail: "" }, { kind: "unavailable", repo: "pdfcraft", channel: "stable", version: "0.20.0", detail: "" },
    { kind: "unavailable", repo: "pdfcraft", channel: null, version: "0.21.0", detail: "" }];
  const landed = precedence([...probedOld, { kind: "published", repo: null, version: "r", detail: "", snapshotMoved: true }] as any);
  assert.deepEqual(landed.map((o: any) => [o.kind, o.channel ?? null]), [["unavailable", null], ["published", null]], "main's own pin's evidence stays");
  assert.equal(precedence([...probedOld, { kind: "published", repo: null, version: "r", detail: "" }] as any).length, 4, "no move: it stands");
  // Studio's stable-scope diagnostic read the old snapshot's Studio too.
  assert.ok(!precedence([{ kind: "studio-hosts", repo: "(extraction)", channel: "stable", version: "0.41.0", detail: "" }, { kind: "published", repo: null, version: "r", detail: "", snapshotMoved: true }] as any).some((o) => o.kind === "studio-hosts"));
  const alone = precedence([{ kind: "stable-broken", package: null, channel: "main", version: null, detail: "x" }] as any);
  assert.deepEqual(alone.map((o: any) => [o.kind, o.channel]), [["stable-broken", null]]);
  // An app-only landing whose own stable legs were incomplete: main's
  // verdict still describes the same stable inputs, so it stands.
  const mainOnly = { kind: "stable-broken", package: null, channel: "main", version: null, detail: "main fails" };
  const appOnly = precedence([mainOnly, { kind: "published", package: null, channel: null, version: "r", detail: "", stableChanged: false }] as any);
  assert.deepEqual(appOnly.filter((o) => o.kind === "stable-broken").map((o: any) => o.channel), [null]);
  // A landing that changed NixOS stable's inputs: main's says nothing of it.
  const changed = precedence([mainOnly, { kind: "published", package: null, channel: null, version: "r", detail: "", stableChanged: true }] as any);
  assert.ok(!changed.some((o) => o.kind === "stable-broken"));
});

test("scoping: nixpkgs-stable alone runs only flake-wide checks and those whose derivation differs", () => {
  const s = inScope("nixpkgs-stable", ALL_CHECKS, (c) => c === "gridcraft-files");
  assert.ok(s.includes("aggregate") && s.includes("gridcraft-files"));
  assert.ok(!s.includes("photocraft-smoke") && !s.includes("default-build"));
});

test("status: a pin the watcher saw pulled (a prerelease again) counts as gone", async () => {
  const { upstream } = await import("../scripts/lib/watcher-health.ts");
  const now = new Date("2026-11-22T12:00:00Z");
  const repos: any = Object.fromEntries(SOURCES.map((s) => [s.repo, { read: "2026-11-22T11:59:00Z", error: null, pinned: { tag: "v1.0.0", fingerprint: "x", pulled: false }, eligible: { tag: "v1.0.0", version: "1.0.0", firstSeen: "2026-11-22T10:00:00Z" } }]));
  repos.photocraft = { ...repos.photocraft, pinned: { tag: "v1.0.0", fingerprint: "x", pulled: true } };
  repos.gridcraft = { ...repos.gridcraft, pinned: { tag: "v1.0.0", fingerprint: null } };
  const u = upstream({ deployed: "v", state: { written: "2026-11-22T11:58:00Z", deployed: "v", poll: {}, pins: {}, dispatch: {}, repos } }, now)!;
  assert.deepEqual([...u.pinGone.keys()].sort(), ["gridcraft", "photocraft"]);
  assert.equal(u.pinGone.get("photocraft"), "v1.0.0", "with the tag it was seen for");
});

// Each workflow as parsed YAML (yq, in the unit check's inputs), so a test
// reads its jobs and steps however they're written.
const condition = (step: { if: string }) => step.if.replace(/\s+|\$\{\{|\}\}/g, "");
function yaml(file: string): any {
  return JSON.parse(execFileSync("yq", ["-o=json", ".", file], { encoding: "utf8" }));
}
function workflows(): [string, any][] {
  const dir = join(import.meta.dirname, "..", ".github", "workflows");
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
  assert.ok(files.length > 0, "workflows found");
  return files.map((f) => {
    let json: string;
    try {
      json = execFileSync("yq", ["-o=json", ".", join(dir, f)], { encoding: "utf8" });
    } catch (e: any) {
      throw new Error(`yq couldn't read ${f} (the unit check has it): ${e.message}`);
    }
    try {
      return [f, JSON.parse(json)];
    } catch (e: any) {
      throw new Error(`${f}: not one YAML document: ${e.message}`);
    }
  });
}

test("workflows: every Nix install disables the global flake registry", () => {
  const setup = yaml(join(import.meta.dirname, "..", ".github", "actions", "setup", "action.yml"));
  const steps = [...setup.runs.steps, ...workflows().flatMap(([, wf]) => Object.values(wf.jobs).flatMap((j: any) => j.steps ?? []))];
  const installs = steps.filter((s) => s.uses?.startsWith("cachix/install-nix-action@"));
  assert.ok(installs.length >= 2);
  for (const step of installs) assert.match(step.with?.extra_nix_config ?? "", /^flake-registry =$/m);
});

// Run the workflow snippets offline. Even a failed transfer can leave valid
// JSON behind. Only a successful curl should count, including during deploy.
function runRead(script: string, succeedOn: number) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-read-"));
  const read = (file: string) => existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8").trim() : null;
  assert.doesNotMatch(script.replace(/^\s*#.*$/gm, ""), /--retry\b/);
  execFileSync("bash", ["-e", "-c", `
    git() { :; }
    node() { echo '{"digest":"built","live":true,"deploy":true,"fail":false}'; }
    sleep() { SECONDS=$((SECONDS + $1)); }
    curl() {
      echo "$*" >> calls
      local n
      n=$(wc -l < calls)
      if [ "$n" -eq ${succeedOn} ]; then
        echo '{"digest":"built","complete":true}'
        return 0
      fi
      if [ "$n" -eq 2 ] && [[ "$*" == *'?deploy='* ]]; then
        echo '{"digest":"old"}'
        return 0
      fi
      echo '{"digest":"built"}'
      echo "curl error $n" >&2
      return 56
    }
    ${script}
  `], { cwd: dir, timeout: 5000, stdio: "pipe", env: {
    PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_OUTPUT: "output", GITHUB_STEP_SUMMARY: "summary",
    GITHUB_REPOSITORY: "owner/site", GITHUB_REPOSITORY_OWNER: "owner", GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "2",
    DIGEST: "built", ENABLED: "true",
  } });
  return { read, calls: read("calls")!.split("\n") };
}

test("workflows: watcher and live-site reads discard partial bodies and report the final failure", () => {
  const all = new Map(workflows());
  const issues = all.get("health.yml").jobs.issues.steps;
  const build = all.get("pages.yml").jobs.build.steps;
  const health = issues.find((s: any) => s.run?.includes("curl ")).run;
  const watcher = build.find((s: any) => s.id === "health").run;
  const site = build.find((s: any) => s.id === "build").run;
  for (const [script, file] of [[health, "health.json"], [watcher, "health.json"], [site, "live-site.json"]]) {
    const ok = runRead(script, 2);
    assert.equal(ok.calls.length, 2);
    assert.equal(ok.read(file), '{"digest":"built","complete":true}');
    const failed = runRead(script, 0);
    assert.equal(failed.calls.length, 3);
    if (script === health) {
      assert.equal(ok.read("health.status"), "ok");
      assert.equal(failed.read("health.status"), 'curl error 3 {"digest":"built"}');
      assert.ok(issues.some((s: any) => s.run?.includes('node scripts/ci/health.ts - "$status"')));
    } else assert.equal(failed.read(file), null);
  }
});

test("pages: retry a failed deployment once and wait for the built digest", () => {
  const { build, deploy } = new Map(workflows()).get("pages.yml").jobs;
  assert.equal(build.outputs.digest, "${{ steps.build.outputs.digest }}");
  assert.match(runRead(build.steps.find((s: any) => s.id === "build").run, 1).read("output")!, /^digest=built$/m);
  assert.deepEqual(deploy.permissions, { pages: "write", "id-token": "write" });
  assert.equal(deploy.environment.url, "${{ steps.deploy_retry.outputs.page_url || steps.deploy.outputs.page_url }}");
  const [first, pause, retry, wait] = deploy.steps;
  assert.match(first.uses, /^actions\/deploy-pages@[a-f0-9]{40}$/);
  assert.deepEqual([first.id, first["continue-on-error"]], ["deploy", true]);
  assert.deepEqual([retry.id, retry.uses, retry["continue-on-error"]], ["deploy_retry", first.uses, undefined]);
  assert.equal(pause.if, "steps.deploy.outcome == 'failure'");
  assert.equal(retry.if, pause.if);
  assert.equal(wait.env.DIGEST, "${{ needs.build.outputs.digest }}");
  const { calls } = runRead(wait.run, 3);
  assert.equal(calls.length, 3, "ignore both a failed transfer and the previous digest");
  assert.notEqual(calls[0], calls[1], "each poll bypasses the previous response");
  assert.ok(runRead(wait.run, 0).calls.length <= 18, "give up after 90 seconds");
});

test("workflows: every scheduled workflow is in reconcile's SCHEDULED", () => {
  const scheduled = workflows().filter(([, wf]) => wf?.on?.schedule).map(([f]) => f);
  assert.ok(scheduled.length > 0);
  assert.deepEqual(SCHEDULED.map(([w]) => w).sort(), scheduled.sort());
});

const t0 = Date.parse("2026-11-22T00:00:00Z");
const at = (minutes: number) => new Date(t0 + minutes * 60_000);
const failed = (version: string, detail: string, fingerprint = `fp-${version}`) =>
  ({ kind: "test-failed", repo: "vectorcraft", version, detail, fingerprint });
const passed = (version: string) => ({ kind: "pass", repo: "vectorcraft", version, detail: "" });
const statesOf = (gh: Fake) => gh.issueList.map((i) => i.state);

test("issues: same-run failures win over recovery and a missing package list entry cannot clear a nixpkgs hold", async () => {
  const gh = new Fake();
  const revisions = ["nixpkgs", "nixpkgs-stable"];
  await apply(revisions.map((repo) => ({ ...failed("new", "build"), repo })), gh, at(0));
  const main = revisions.map((repo) => ({ kind: "on-main", repo, version: "old", detail: "" }));
  await apply([...main, failed("1", "smoke"), passed("1")], gh, at(1), "", new Set(["vectorcraft"]));
  assert.deepEqual(statesOf(gh), ["open", "open", "open"]);
  await apply([{ ...main[0], version: "new" }, passed("1")], gh, at(2));
  assert.deepEqual(statesOf(gh), ["closed", "open", "closed"]);
});

test("issues: three distinct healthy checks in a row close the watcher issues", async () => {
  const gh = new Fake();
  const check = (m: number, kind = "watcher-healthy") =>
    apply([{ kind, repo: null, version: null, detail: "" }], gh, at(m), "", null, at(m).toISOString());
  await check(0, "watcher-stalled");
  await check(1);
  await check(2, "watcher-auth");
  for (const m of [3, 3, 4]) await check(m);
  assert.deepEqual(statesOf(gh), ["open", "open"]);
  await check(5);
  assert.deepEqual(statesOf(gh), ["closed", "closed"]);
});

test("issues: a recurrence opens a new issue and leaves the closed one untouched", async () => {
  const gh = new Fake();
  await apply([failed("0.24.0", "vectorcraft-files")], gh, at(0), "https://run/1", null, at(0).toISOString());
  await apply([passed("0.24.1")], gh, at(1), "https://run/2", null, at(1).toISOString());
  const before = structuredClone(gh.issueList[0]);
  await apply([failed("0.27.0", "vectorcraft-files")], gh, at(2), "https://run/3", null, at(2).toISOString());
  assert.deepEqual(statesOf(gh), ["closed", "open"]);
  assert.deepEqual(gh.issueList[0], before, "no comment, no edit");
  assert.match(gh.issueList[1].body, /First seen in https:\/\/run\/3$/);
  assert.deepEqual(heldReleases(await gh.issues()), [{ repo: "vectorcraft", version: "0.27.0", fingerprint: "fp-0.27.0" }], "the new one holds");
  await apply([passed("0.27.1")], gh, at(3), "", null, at(3).toISOString());
  assert.deepEqual(statesOf(gh), ["closed", "closed"]);
  assert.deepEqual(gh.issueList[0], before);
});

test("issues: no reminders; the same failure at a new version or upload moves the hold quietly; a new detail is a comment", async () => {
  const gh = new Fake();
  await apply([failed("0.27.0", "files")], gh, at(0), "https://run/1");
  await apply([failed("0.27.0", "files")], gh, at(3 * 24 * 60), "https://run/2");
  assert.match(gh.issueList[0].body, /First seen in https:\/\/run\/1$/);
  await apply([failed("0.27.0", "files", "reupload")], gh, at(3 * 24 * 60 + 1), "https://run/3");
  assert.equal(heldReleases(await gh.issues())[0].fingerprint, "reupload");
  await apply([failed("0.28.0", "files")], gh, at(3 * 24 * 60 + 2), "https://run/4");
  assert.deepEqual(heldReleases(await gh.issues()), [{ repo: "vectorcraft", version: "0.28.0", fingerprint: "fp-0.28.0" }]);
  assert.match(gh.issueList[0].body, /version ` 0\.28\.0 `[\s\S]*First seen in https:\/\/run\/1\nLatest seen in https:\/\/run\/4$/);
  assert.deepEqual(gh.issueList[0].comments, []);
  await apply([failed("0.29.0", "smoke")], gh, at(3 * 24 * 60 + 3), "https://run/5");
  assert.deepEqual(gh.issueList[0].comments, ["Changed at ` 0.29.0 `:\n\n```\nsmoke\n```\n\nhttps://run/5"]);
  assert.equal(gh.issueList.length, 1);
  // An issue from before, with a reminder's time in its metadata, still
  // reads, and loses it on the next edit.
  const old = new Fake();
  await apply([failed("0.27.0", "files")], old, at(0));
  old.issueList[0].body = old.issueList[0].body.replace('"seen"', '"reminded":"2026-11-22T00:00:00.000Z","seen"');
  await apply([failed("0.28.0", "files")], old, at(1));
  assert.deepEqual([old.issueList.length, metaOf(old.issueList[0])!.version, old.issueList[0].body.includes("reminded")], [1, "0.28.0", false]);
});

test("issues: a run that read upstream before the close files nothing; a later one does", async () => {
  const gh = new Fake();
  gh.clock = () => at(30);
  await apply([failed("0.27.0", "files")], gh, at(10), "", null, at(10).toISOString());
  await apply([passed("0.27.0")], gh, at(30), "", null, at(20).toISOString());
  for (const m of [15, 25]) {
    await apply([failed("0.27.0", "files")], gh, at(40), "", null, at(m).toISOString());
    assert.deepEqual(statesOf(gh), ["closed"], `read at ${m}`);
  }
  await apply([failed("0.27.0", "files")], gh, at(41), "", null, at(35).toISOString());
  assert.deepEqual(statesOf(gh), ["closed", "open"]);
  // The run's own failure is about the run: it always counts.
  const own = { kind: "update-failed", repo: null, version: null, detail: "a job failed" };
  const run = new Fake();
  run.clock = () => at(30);
  await apply([own], run, at(10), "", null, at(10).toISOString());
  await apply([{ kind: "run-ok", repo: null, version: null, detail: "" }], run, at(30), "", null, at(20).toISOString());
  await apply([own], run, at(40), "", null, at(5).toISOString());
  assert.deepEqual(statesOf(run), ["closed", "open"]);
});

test("issues: main moved under the run: its verdicts on the old base are dropped, upstream's news stays", () => {
  const run = [failed("0.27.0", "files"), { kind: "combination-failed", repo: "figcraft", version: "1", detail: "" }, { kind: "env-broken", repo: null, version: null, detail: "" },
    { kind: "resolve-failed", repo: "figcraft", version: null, detail: "" }, { kind: "tag-mismatch", repo: null, version: null, detail: "" }] as any[];
  assert.equal(precedenceOf(run).length, 5);
  assert.deepEqual(precedenceOf([...run, { kind: "main-moved", repo: null, version: null, detail: "" }]).map((o) => o.kind), ["resolve-failed", "tag-mismatch", "main-moved"]);
  const versions = join(import.meta.dirname, "..", "versions");
  assert.ok(packagesFor({ SEEN_AT: at(0).toISOString() }, versions));
  assert.equal(packagesFor({ SEEN_AT: at(0).toISOString() }, versions, [], true), null, "an old checkout closes nothing as dropped");
});

test("moved: the target ref's movement, retries up to the cap, and errors", async () => {
  const [base, next] = ["a".repeat(40), "b".repeat(40)];
  const gh = new Fake();
  gh.refMap = { "refs/heads/main": base, "refs/heads/main-2": next };
  assert.equal(await hasMoved(base, gh, {}), false);
  gh.refMap["refs/heads/main"] = next;
  assert.equal(await hasMoved(base, gh, {}), true);
  const warned: string[] = [];
  assert.equal(await hasMoved(base, new Fake(), {}, (m) => warned.push(m)), false);
  assert.equal(await hasMoved(base, { refs: async () => { throw new Error("502"); } }, {}, (m) => warned.push(m)), false);
  assert.equal(warned.length, 2);
  assert.equal(await hasMoved(base, new Fake(), { MOVED: "true" }), true, "seen earlier in the run");
  const kinds = async (env: NodeJS.ProcessEnv, g: Pick<Fake, "dispatch"> = gh) => (await restart(g, env, "main moved")).map((o) => o.kind);
  assert.deepEqual(await kinds({ ATTEMPT: "0" }), ["main-moved", "redispatched"]);
  assert.deepEqual(await kinds({ GITHUB_REF: "refs/heads/fix/x", DRY_RUN: "true" }), ["main-moved", "redispatched"]);
  assert.deepEqual(await kinds({ ATTEMPT: String(MAX_ATTEMPTS - 1) }), ["main-moved", "update-failed"]);
  assert.deepEqual(await kinds({ ATTEMPT: "x" }), ["main-moved", "update-failed"]);
  assert.deepEqual(await kinds({}, { dispatch: async () => { throw new Error("503"); } }), ["main-moved", "update-failed"]);
  assert.deepEqual(gh.dispatches, [["update.yml", "main", { attempt: "1" }], ["update.yml", "fix/x", { attempt: "1", dry_run: "true" }]]);
});

test("workflows: a run whose main moved skips narrowing and starts again; landing a change starts one", () => {
  const all = new Map(workflows());
  const { jobs } = all.get("update.yml");
  for (const j of ["narrow", "decide"]) assert.match(jobs[j].if, /needs\.narrow-plan\.outputs\.moved != 'true'/, j);
  assert.equal(jobs["narrow-plan"].outputs.moved, "${{ steps.moved.outputs.moved }}");
  const steps: any[] = jobs.reconcile.steps;
  const index = (what: string) => steps.findIndex((s) => (s.run ?? s.uses).includes(what));
  assert.ok(index("reconcile.ts") >= 0 && index("reconcile.ts") < index("moved.ts") && index("moved.ts") < index("upload-artifact"), "after the repairs, before the upload");
  assert.match(steps[index("moved.ts")].if, /!cancelled\(\) && .*inputs != '' && \(needs\.publish\.result != 'success' \|\| needs\.publish\.outputs\.ok != 'true'\)/);
  assert.equal(steps[index("moved.ts")].env.MOVED, "${{ needs.narrow-plan.outputs.moved }}");
  assert.ok(jobs.reconcile.needs.includes("narrow-plan"));
  const landed = all.get("landed.yml");
  const dispatch = landed.jobs.dispatch.steps.find((s: any) => s.run?.includes("gh workflow"));
  const args = execFileSync("bash", ["-e", "-c", 'gh() { echo "$@"; }\n' + dispatch.run], {
    encoding: "utf8", timeout: 5000, env: { PATH: process.env.PATH, GITHUB_REPOSITORY: "o/r" },
  }).trim().split(/\s+/);
  assert.deepEqual(args.slice(0, 3), ["workflow", "run", "update.yml"]);
  assert.ok(args.includes("--ref") && args[args.indexOf("--ref") + 1] === "main");
  assert.ok(args.includes("-f") && args[args.indexOf("-f") + 1] === "studio_hosts=true");
  assert.deepEqual([landed.on.push, condition(landed.jobs.dispatch), landed.jobs.dispatch.permissions], [{ branches: ["main"] }, "vars.UPDATES=='true'", { actions: "write" }]);
});

test("merge-parts: NixOS-stable halves merge into whole-group files, validate identity/shape/trees/defaults, and leave narrow files untouched", () => {
  const dir = mkdtempSync(join(tmpdir(), "merge-stable-"));
  const write = (name: string, obj: object) => writeFileSync(join(dir, name), JSON.stringify(obj));
  const read = (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8"));

  // Unsplit narrow files must stay untouched.
  const mainNarrow = { set: "main", system: "x86_64-linux", group: "stable", tree: "TM", complete: true, failed: ["stable-a"] };
  const pinNarrow = { set: "nixpkgs-stable", system: "aarch64-linux", group: "stable", tree: "TP", complete: true, failed: [] };
  write("stable-main-x86_64-linux-stable.json", mainNarrow);
  write("stable-nixpkgs-stable-aarch64-linux-stable.json", pinNarrow);

  // Complete + equivalent + equivalenceDefaults (half2 checks defaults).
  for (const system of SYSTEMS) {
    write(`stable-candidate-${system}-stable-half1.json`, { set: "candidate", system, group: "stable", half: "half1", tree: "T1", complete: true, failed: ["stable-z"] });
    write(`stable-candidate-${system}-stable-half2.json`, { set: "candidate", system, group: "stable", half: "half2", tree: "T1", complete: true, failed: ["stable-a", "stable-z"] });
    write(`stable-candidate-${system}-next-half1.json`, { set: "candidate", system, group: "next", half: "half1", tree: "T1", complete: true, failed: [], equivalent: true, equivalence: "half1 ok" });
    write(`stable-candidate-${system}-next-half2.json`, { set: "candidate", system, group: "next", half: "half2", tree: "T1", complete: true, failed: [], equivalent: true, equivalence: "moving the snapshot changes no default check, and gives exactly the tested stable-next checks", equivalenceDefaults: true });
  }
  const written = merge(dir, () => {});
  assert.ok(written.includes("stable-candidate-x86_64-linux-stable.json"));
  assert.ok(written.includes("stable-candidate-x86_64-linux-next.json"));
  assert.deepEqual(read("stable-main-x86_64-linux-stable.json"), mainNarrow, "narrow main file untouched");
  assert.deepEqual(read("stable-nixpkgs-stable-aarch64-linux-stable.json"), pinNarrow, "narrow nixpkgs-stable file untouched");

  const st = read("stable-candidate-x86_64-linux-stable.json");
  assert.equal("half" in st, false);
  assert.deepEqual([st.tree, st.complete, st.failed], ["T1", true, ["stable-a", "stable-z"]]);
  const nx = read("stable-candidate-x86_64-linux-next.json");
  assert.equal("half" in nx, false);
  assert.deepEqual([nx.tree, nx.complete, nx.equivalent, nx.equivalenceUnknown], ["T1", true, true, undefined]);
  assert.equal(moveOf(dir, "candidate", "T1").move, true);

  // Missing half -> incomplete, tree "", equivalenceUnknown: true.
  const missDir = mkdtempSync(join(tmpdir(), "merge-stable-miss-"));
  writeFileSync(join(missDir, "stable-final-x86_64-linux-next-half1.json"), JSON.stringify({
    set: "final", system: "x86_64-linux", group: "next", half: "half1", tree: "T", complete: true, failed: [], equivalent: true, equivalence: "ok", equivalenceDefaults: true,
  }));
  const missLogs: string[] = [];
  merge(missDir, (l) => missLogs.push(l));
  const miss = JSON.parse(readFileSync(join(missDir, "stable-final-x86_64-linux-next.json"), "utf8"));
  assert.deepEqual([miss.complete, miss.tree, miss.equivalent, miss.equivalenceUnknown], [false, "", false, true]);
  assert.ok(missLogs.some((l) => l.includes("half2")));

  // Mislabeled set / system / group / half -> counted as missing.
  for (const [field, value] of Object.entries({ set: "other", system: "aarch64-linux", group: "stable", half: "half1" })) {
    const d = mkdtempSync(join(tmpdir(), "merge-stable-bad-"));
    const good1 = { set: "final", system: "x86_64-linux", group: "next", half: "half1", tree: "T", complete: true, failed: [], equivalent: true, equivalence: "ok" };
    const good2 = { set: "final", system: "x86_64-linux", group: "next", half: "half2", tree: "T", complete: true, failed: [], equivalent: true, equivalence: "ok", equivalenceDefaults: true };
    writeFileSync(join(d, "stable-final-x86_64-linux-next-half1.json"), JSON.stringify(good1));
    writeFileSync(join(d, "stable-final-x86_64-linux-next-half2.json"), JSON.stringify({ ...good2, [field]: value }));
    const logs: string[] = [];
    merge(d, (l) => logs.push(l));
    const r = JSON.parse(readFileSync(join(d, "stable-final-x86_64-linux-next.json"), "utf8"));
    assert.deepEqual([r.complete, r.tree, r.equivalent, r.equivalenceUnknown], [false, "", false, true], `mislabeled ${field}`);
    assert.ok(logs.some((l) => l.includes(field)), `logged ${field}`);
  }

  // Malformed shape (complete not boolean, failed has non-string) -> counted as missing.
  for (const badPatch of [{ complete: "yes" }, { failed: [123] }]) {
    const d = mkdtempSync(join(tmpdir(), "merge-stable-shape-"));
    writeFileSync(join(d, "stable-final-x86_64-linux-stable-half1.json"), JSON.stringify({ set: "final", system: "x86_64-linux", group: "stable", half: "half1", tree: "T", complete: true, failed: [] }));
    writeFileSync(join(d, "stable-final-x86_64-linux-stable-half2.json"), JSON.stringify({ set: "final", system: "x86_64-linux", group: "stable", half: "half2", tree: "T", complete: true, failed: [], ...badPatch }));
    merge(d, () => {});
    const r = JSON.parse(readFileSync(join(d, "stable-final-x86_64-linux-stable.json"), "utf8"));
    assert.deepEqual([r.complete, r.tree], [false, ""]);
  }

  // Mixed trees and empty trees -> incomplete, tree "", equivalenceUnknown: true.
  for (const [t1, t2] of [["T1", "T2"], ["", ""], [undefined, undefined]] as const) {
    const d = mkdtempSync(join(tmpdir(), "merge-stable-tree-"));
    writeFileSync(join(d, "stable-final-x86_64-linux-next-half1.json"), JSON.stringify({ set: "final", system: "x86_64-linux", group: "next", half: "half1", ...(t1 !== undefined ? { tree: t1 } : {}), complete: true, failed: [], equivalent: true, equivalence: "ok" }));
    writeFileSync(join(d, "stable-final-x86_64-linux-next-half2.json"), JSON.stringify({ set: "final", system: "x86_64-linux", group: "next", half: "half2", ...(t2 !== undefined ? { tree: t2 } : {}), complete: true, failed: [], equivalent: true, equivalence: "ok", equivalenceDefaults: true }));
    merge(d, () => {});
    const r = JSON.parse(readFileSync(join(d, "stable-final-x86_64-linux-next.json"), "utf8"));
    assert.deepEqual([r.complete, r.tree, r.equivalent, r.equivalenceUnknown], [false, "", false, true]);
  }

  // Missing equivalenceDefaults -> refused (unknown).
  const noDef = mkdtempSync(join(tmpdir(), "merge-stable-nodef-"));
  for (const system of SYSTEMS) {
    for (const half of STABLE_HALVES) {
      writeFileSync(join(noDef, `stable-final-${system}-stable-${half}.json`), JSON.stringify({ set: "final", system, group: "stable", half, tree: "T", complete: true, failed: [] }));
      writeFileSync(join(noDef, `stable-final-${system}-next-${half}.json`), JSON.stringify({ set: "final", system, group: "next", half, tree: "T", complete: true, failed: [], equivalent: true, equivalence: "ok" }));
    }
  }
  merge(noDef, () => {});
  const noDefR = JSON.parse(readFileSync(join(noDef, "stable-final-x86_64-linux-next.json"), "utf8"));
  assert.deepEqual([noDefR.equivalent, noDefR.equivalence, noDefR.equivalenceUnknown], [false, "default-check equivalence was not run", true]);
  assert.deepEqual([moveOf(noDef, "final", "T").move, moveOf(noDef, "final", "T").decided], [false, false]);

  // Definitive vs unknown equivalence failure (decided: true vs false).
  const defDir = mkdtempSync(join(tmpdir(), "merge-stable-def-"));
  const unkDir = mkdtempSync(join(tmpdir(), "merge-stable-unk-"));
  for (const d of [defDir, unkDir]) {
    for (const system of SYSTEMS) {
      for (const half of STABLE_HALVES) {
        writeFileSync(join(d, `stable-final-${system}-stable-${half}.json`), JSON.stringify({ set: "final", system, group: "stable", half, tree: "T", complete: true, failed: [] }));
      }
      writeFileSync(join(d, `stable-final-${system}-next-half1.json`), JSON.stringify({
        set: "final", system, group: "next", half: "half1", tree: "T", complete: true, failed: [],
        equivalent: false, equivalence: d === defDir ? "drv mismatch" : "eval failed", ...(d === unkDir ? { equivalenceUnknown: true } : {}),
      }));
      writeFileSync(join(d, `stable-final-${system}-next-half2.json`), JSON.stringify({
        set: "final", system, group: "next", half: "half2", tree: "T", complete: true, failed: [],
        equivalent: false, equivalence: "eval failed", equivalenceUnknown: true,
      }));
    }
    merge(d, () => {});
  }
  const defMerged = JSON.parse(readFileSync(join(defDir, "stable-final-x86_64-linux-next.json"), "utf8"));
  assert.deepEqual([defMerged.equivalent, defMerged.equivalence, defMerged.equivalenceUnknown], [false, "drv mismatch", undefined]);
  assert.deepEqual([moveOf(defDir, "final", "T").move, moveOf(defDir, "final", "T").decided], [false, true], "definitive failure wins over unknown");
  const unkMerged = JSON.parse(readFileSync(join(unkDir, "stable-final-x86_64-linux-next.json"), "utf8"));
  assert.deepEqual([unkMerged.equivalent, unkMerged.equivalenceUnknown], [false, true]);
  assert.deepEqual([moveOf(unkDir, "final", "T").move, moveOf(unkDir, "final", "T").decided], [false, false]);
});

test("equivalence and runGroups with --half: half1 skips checks, half2 checks defaults, name mismatches and unpaired -run caught, unevaluated fallback skips beside for stable-only", async () => {
  const { dir, g } = candidateRepo();
  mkdirSync(join(dir, "versions", "stable"));
  for (const s of SOURCES) execFileSync("cp", [join(dir, "versions", `${s.repo}.json`), join(dir, "versions", "stable")]);
  g("add", "-A");
  const same = g("write-tree");
  const photo = join(dir, "versions", "stable", "photocraft.json");
  writeFileSync(photo, JSON.stringify({ ...JSON.parse(readFileSync(photo, "utf8")), version: "0.0.1" }));
  g("add", "-A");
  const behind = g("write-tree");

  const c = (drv: string) => ({ out: `/o/${drv}`, drv: `/d/${drv}` });
  const h1Check = ALL_CHECKS.find((n) => !n.endsWith("-run") && stableHalf(n) === "half1")!;
  const h2Check = ALL_CHECKS.find((n) => !n.endsWith("-run") && stableHalf(n) === "half2")!;
  assert.equal(stableHalf("module-eval"), "half1");

  const baseNames = ["module-eval", h1Check, h2Check, "photocraft-smoke", "photocraft-smoke-run"];
  const allNext = baseNames.map((n) => `stable-next-${n}`);
  const movedAll = baseNames.map((n) => `stable-${n}`);
  const nextFor = (half: "half1" | "half2") => Object.fromEntries(
    inHalf("next", allNext, half).flatMap((n) => [n, `${n}-run`]).filter((n) => allNext.includes(n)).map((n) => [n, c(n.slice("stable-next-".length))]),
  );
  const stableMap = Object.fromEntries(movedAll.map((n) => [n, c(n.slice("stable-".length))]));

  const old = process.cwd();
  process.chdir(dir);
  try {
    // moved === tree sets defaultsChecked: true on both halves with zero evals.
    for (const half of STABLE_HALVES) {
      let evals = 0;
      const eq = await equivalence(same, "/tested", "x86_64-linux", nextFor(half), { evaluate: async () => { evals++; return null; } }, { half, allNext });
      assert.deepEqual([eq.equivalent, eq.defaultsChecked, evals], [true, true, 0], `same ${half}`);
    }

    const makeEval = (over: { movedAll?: string[] | null; before?: any; after?: any; stable?: any } = {}) => {
      const asked: string[] = [];
      const evaluate = async (src: string, attr: string, apply?: string) => {
        if (attr === "checks.x86_64-linux") {
          asked.push(src === "/tested" ? "before" : "after");
          return src === "/tested" ? (over.before ?? { x: c("x") }) : (over.after ?? { x: c("x") });
        }
        if (apply === "builtins.attrNames") {
          asked.push("movedAll");
          return over.movedAll !== undefined ? over.movedAll : movedAll;
        }
        asked.push("movedMine");
        if (over.stable !== undefined) return over.stable;
        const wanted = [...(apply ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
        return Object.fromEntries(wanted.filter((n) => stableMap[n]).map((n) => [n, stableMap[n]]));
      };
      return { asked, evaluate };
    };

    // half1 skips checks.<system> and does not set defaultsChecked.
    const e1 = makeEval();
    const r1 = await equivalence(behind, "/tested", "x86_64-linux", nextFor("half1"), { evaluate: e1.evaluate }, { half: "half1", allNext });
    assert.deepEqual([r1.equivalent, r1.defaultsChecked, e1.asked], [true, undefined, ["movedAll", "movedMine"]]);

    // half2 checks checks.<system> and sets defaultsChecked: true.
    const e2 = makeEval();
    const r2 = await equivalence(behind, "/tested", "x86_64-linux", nextFor("half2"), { evaluate: e2.evaluate }, { half: "half2", allNext });
    assert.deepEqual([r2.equivalent, r2.defaultsChecked, e2.asked], [true, true, ["before", "after", "movedAll", "movedMine"]]);

    // Full attrNames mismatch in the OTHER half is caught by half1.
    const otherMismatch = await equivalence(behind, "/tested", "x86_64-linux", nextFor("half1"),
      { evaluate: makeEval({ movedAll: [...movedAll, `stable-${h2Check}-extra`] }).evaluate }, { half: "half1", allNext });
    assert.deepEqual([otherMismatch.equivalent, otherMismatch.unknown], [false, undefined]);
    assert.match(otherMismatch.why, new RegExp(`${h2Check}-extra`));

    // Missing prefix in allNext or movedAll caught.
    const badNextPrefix = await equivalence(behind, "/tested", "x86_64-linux", nextFor("half1"),
      { evaluate: makeEval().evaluate }, { half: "half1", allNext: [...allNext, "oops-check"] });
    assert.deepEqual([badNextPrefix.equivalent, badNextPrefix.unknown], [false, undefined]);
    const badMovedPrefix = await equivalence(behind, "/tested", "x86_64-linux", nextFor("half1"),
      { evaluate: makeEval({ movedAll: [...movedAll, "oops-check"] }).evaluate }, { half: "half1", allNext });
    assert.deepEqual([badMovedPrefix.equivalent, badMovedPrefix.unknown], [false, undefined]);

    // Unpaired -run in allNext caught.
    const unpaired = await equivalence(behind, "/tested", "x86_64-linux", nextFor("half1"),
      { evaluate: makeEval({ movedAll: [...movedAll, "stable-orphan-run"] }).evaluate },
      { half: "half1", allNext: [...allNext, "stable-next-orphan-run"] });
    assert.deepEqual([unpaired.equivalent, unpaired.unknown], [false, undefined]);
    assert.match(unpaired.why, /unpaired -run/);

    // Missing allNext returns unknown: true.
    const noNames = await equivalence(behind, "/tested", "x86_64-linux", nextFor("half1"),
      { evaluate: makeEval().evaluate }, { half: "half1" });
    assert.deepEqual([noNames.equivalent, noNames.unknown], [false, true]);
  } finally {
    process.chdir(old);
  }

  // unevaluated() fallback with ["stable", "next"]: does not invoke beside for stable-only,
  // and DOES invoke beside with (byGroup, all) for next when stable fails and next succeeds.
  const suites: Record<string, Record<string, { out: string; drv: string }>> = {
    stableChecks: Object.fromEntries(baseNames.map((n) => [`stable-${n}`, c(n)])),
    stableNextChecks: Object.fromEntries(baseNames.map((n) => [`stable-next-${n}`, c(n)])),
  };
  const evalWithBroken = (broken: string) => async (_src: string, _attr: string, apply?: string) => {
    const parts = [...apply!.matchAll(/(stable|next) = \((.*?)\) ci\.(\w+);/g)];
    if (parts.some((p) => p[3] === broken)) return null;
    return Object.fromEntries(parts.map(([, group, fn, attr]) => {
      if (fn === "builtins.attrNames") return [group, Object.keys(suites[attr])];
      const names = [...fn.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
      return [group, Object.fromEntries(names.filter((n) => suites[attr][n]).map((n) => [n, suites[attr][n]]))];
    }));
  };
  const seenWhenNextBroken: string[] = [];
  const rsNextBroken = await runGroups("/src", "candidate", "x86_64-linux", ["stable", "next"], null, "half1",
    { evaluate: evalWithBroken("stableNextChecks"), build: async () => false, valid: () => true, forget: () => {} },
    (byGroup) => { seenWhenNextBroken.push(Object.keys(byGroup).join(",")); });
  assert.deepEqual(rsNextBroken.map((r) => [r.group, r.complete]), [["stable", true], ["next", false]]);
  assert.deepEqual(seenWhenNextBroken, [], "beside not invoked for stable-only fallback");

  const seenWhenStableBroken: { keys: string[]; allNext?: string[] }[] = [];
  const rsStableBroken = await runGroups("/src", "candidate", "x86_64-linux", ["stable", "next"], null, "half1",
    { evaluate: evalWithBroken("stableChecks"), build: async () => false, valid: () => true, forget: () => {} },
    (byGroup, all) => { seenWhenStableBroken.push({ keys: Object.keys(byGroup), allNext: all?.next }); });
  assert.deepEqual(rsStableBroken.map((r) => [r.group, r.complete]), [["stable", false], ["next", true]]);
  assert.deepEqual(seenWhenStableBroken, [{ keys: ["next"], allNext }]);
});

test("contract: stable.ts halves -> merge-parts.ts -> narrow.ts (stableOutcome) and stable.ts (moveOf)", async () => {
  const { dir, g } = candidateRepo();
  mkdirSync(join(dir, "versions", "stable"));
  for (const s of SOURCES) execFileSync("cp", [join(dir, "versions", `${s.repo}.json`), join(dir, "versions", "stable")]);
  const photo = join(dir, "versions", "stable", "photocraft.json");
  writeFileSync(photo, JSON.stringify({ ...JSON.parse(readFileSync(photo, "utf8")), version: "0.0.1" }));
  g("add", "-A");
  const tree = g("write-tree");

  const outDir = mkdtempSync(join(tmpdir(), "stable-e2e-"));
  const c = (drv: string) => ({ out: `/o/${drv}`, drv: `/d/${drv}` });
  const checkNames = ALL_CHECKS.filter((n) => !n.endsWith("-run"));
  const suites: Record<string, Record<string, { out: string; drv: string }>> = {
    stableChecks: Object.fromEntries(checkNames.map((n) => [`stable-${n}`, c(`s-${n}`)])),
    stableNextChecks: Object.fromEntries(checkNames.map((n) => [`stable-next-${n}`, c(`n-${n}`)])),
  };
  const movedStable = Object.fromEntries(checkNames.map((n) => [`stable-${n}`, c(`n-${n}`)]));

  const old = process.cwd();
  process.chdir(dir);
  try {
    for (const system of SYSTEMS) {
      for (const half of STABLE_HALVES) {
        let eqPromise: Promise<any> | null = null;
        const evaluate = async (_src: string, attr: string, apply?: string) => {
          if (attr === `checks.${system}`) return { aggregate: c("agg") };
          if (attr === `legacyPackages.${system}.ci.stableChecks`) {
            if (apply === "builtins.attrNames") return Object.keys(movedStable);
            const names = [...(apply ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
            return Object.fromEntries(names.filter((n) => movedStable[n]).map((n) => [n, movedStable[n]]));
          }
          const parts = [...apply!.matchAll(/(stable|next) = \((.*?)\) ci\.(\w+);/g)];
          return Object.fromEntries(parts.map(([, group, fn, a]) => {
            if (fn === "builtins.attrNames") return [group, Object.keys(suites[a])];
            const names = [...fn.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
            return [group, Object.fromEntries(names.filter((n) => suites[a][n]).map((n) => [n, suites[a][n]]))];
          }));
        };
        const res = await runGroups("/tested", "candidate", system, ["stable", "next"], null, half,
          { evaluate, build: async () => false, valid: () => true, forget: () => {} },
          (byGroup, all) => {
            if (!byGroup.next) return;
            eqPromise = equivalence(tree, "/tested", system, byGroup.next, { evaluate }, { half, allNext: all?.next });
            return eqPromise;
          });
        for (const r of res) {
          const rec: any = { ...r, tree };
          if (r.group === "next") {
            const eq = await eqPromise!;
            rec.equivalent = eq.equivalent;
            rec.equivalence = eq.why;
            if (eq.unknown) rec.equivalenceUnknown = true;
            if (eq.defaultsChecked) rec.equivalenceDefaults = true;
          }
          writeFileSync(join(outDir, `stable-candidate-${system}-${r.group}-${half}.json`), JSON.stringify(rec));
        }
      }
    }
    merge(outDir, () => {});
    assert.equal(narrowMod.stableOutcome(load(outDir), "candidate", null, new Map([["candidate", tree]])), "pass");
    const mv = moveOf(outDir, "candidate", tree);
    assert.deepEqual([mv.move, mv.stable, mv.decided], [true, "pass", true]);
  } finally {
    process.chdir(old);
  }
});

test("held.ts and hasStudioHostsIssue: tracks open vs closed studio-hosts issues and rejects malformed studioHostsOpen", async () => {
  const { writeHeld, readHeld } = await import("../scripts/ci/held.ts");
  const gh = new Fake();
  assert.equal(hasStudioHostsIssue(await gh.issues()), false);
  await apply([{ kind: "studio-hosts", repo: "tracker.example", channel: "default", version: "0.41.1", detail: "new host" } as any], gh, at(0));
  assert.equal(hasStudioHostsIssue(await gh.issues()), true);
  const dir = mkdtempSync(join(tmpdir(), "held-studio-"));
  const file = join(dir, "held.json");
  await writeHeld(file, gh);
  assert.equal(readHeld(file).studioHostsOpen, true);

  // Closing the studio-hosts issue flips studioHostsOpen back to false.
  await apply([{ kind: "studio-hosts-ok", repo: "tracker.example", channel: "default", version: "0.41.1", detail: "" } as any], gh, at(5));
  assert.equal(hasStudioHostsIssue(await gh.issues()), false);
  await writeHeld(file, gh);
  assert.equal(readHeld(file).studioHostsOpen, false);

  // Backward compatibility: older held.json omitting studioHostsOpen defaults to false.
  writeFileSync(file, JSON.stringify({ holds: [], waiting: [], snapshotStuck: [] }));
  assert.equal(readHeld(file).studioHostsOpen, false);

  // Non-boolean studioHostsOpen is rejected.
  for (const bad of ["true", 1, null, {}]) {
    writeFileSync(file, JSON.stringify({ holds: [], waiting: [], snapshotStuck: [], studioHostsOpen: bad }));
    assert.throws(() => readHeld(file), /isn't a held-releases file/, JSON.stringify(bad));
  }
});

test("gate.ts and moved.ts forward studio_hosts only when STUDIO_HOSTS is true", async () => {
  const { dispatchInputs } = await import("../scripts/ci/gate.ts");
  assert.deepEqual(dispatchInputs({}), { attempt: "0", dry_run: "false" });
  assert.deepEqual(dispatchInputs({ STUDIO_HOSTS: "false", ATTEMPT: "1", DRY_RUN: "true" }), { attempt: "1", dry_run: "true" });
  assert.deepEqual(dispatchInputs({ STUDIO_HOSTS: "true", ATTEMPT: "1", DRY_RUN: "true" }), { attempt: "1", dry_run: "true", studio_hosts: "true" });

  // End-to-end gate.ts CLI dry-run when workflow changed.
  const { dir, g } = candidateRepo();
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "scripts", "touch"), "x");
  g("add", "scripts");
  g("commit", "-q", "-m", "scripts");
  const head = g("rev-parse", "HEAD");
  const prev = g("rev-parse", "HEAD^");
  const runGate = (studioHosts: string | undefined) => {
    const tmp = mkdtempSync(join(tmpdir(), "gate-dry-"));
    execFileSync(process.execPath, [join(import.meta.dirname, "../scripts/ci/gate.ts"), prev, head], {
      cwd: dir, encoding: "utf8",
      env: { PATH: process.env.PATH, DRY_RUN: "true", RUNNER_TEMP: tmp, ...(studioHosts !== undefined ? { STUDIO_HOSTS: studioHosts } : {}) },
    });
    return JSON.parse(readFileSync(join(tmp, "dry-run-gate.json"), "utf8"));
  };
  assert.deepEqual(runGate("true")[0].inputs, { attempt: "0", dry_run: "true", studio_hosts: "true" });
  assert.deepEqual(runGate("false")[0].inputs, { attempt: "0", dry_run: "true" });
  assert.deepEqual(runGate(undefined)[0].inputs, { attempt: "0", dry_run: "true" });

  // moved.ts restart forwarding.
  const gh = new Fake();
  await restart(gh, { ATTEMPT: "0", STUDIO_HOSTS: "true" }, "moved");
  await restart(gh, { ATTEMPT: "0", STUDIO_HOSTS: "false" }, "moved");
  await restart(gh, { ATTEMPT: "0" }, "moved");
  assert.deepEqual(gh.dispatches, [
    ["update.yml", "main", { attempt: "1", studio_hosts: "true" }],
    ["update.yml", "main", { attempt: "1" }],
    ["update.yml", "main", { attempt: "1" }],
  ]);
});

test("workflows: update.yml uses stable-half1/stable-half2 within concurrency cap, keeps narrow --group=stable, and gates/deduplicates studio-hosts", () => {
  const update = new Map(workflows()).get("update.yml");
  const { resolve, test: testJob, narrow, final: finalJob, issues } = update.jobs;
  const studioJob = update.jobs["studio-hosts"];

  // Matrices & concurrency cap (<= 20).
  const expectedLegs = [...TEST_PARTS, "stable-half1", "stable-half2"];
  assert.deepEqual(testJob.strategy.matrix.leg, expectedLegs);
  assert.deepEqual(finalJob.strategy.matrix.leg, expectedLegs);
  const testJobs = testJob.strategy.matrix.system.length * testJob.strategy.matrix.leg.length;
  const finalJobs = finalJob.strategy.matrix.system.length * finalJob.strategy.matrix.leg.length;
  assert.ok(testJobs + 1 <= 20 && finalJobs <= 20, `concurrency cap: test+studio=${testJobs + 1}, final=${finalJobs}`);

  for (const job of [testJob, finalJob]) {
    const defStep = job.steps.find((s: any) => s.run?.includes("scripts/ci/test.ts"));
    const stStep = job.steps.find((s: any) => s.run?.includes("scripts/ci/stable.ts"));
    assert.equal(condition(defStep), "matrix.leg!='stable-half1'&&matrix.leg!='stable-half2'");
    assert.match(stStep.if, /matrix\.leg == 'stable-half1' \|\| matrix\.leg == 'stable-half2'/);
    assert.equal(stStep.env.HALF, "${{ matrix.leg == 'stable-half1' && 'half1' || 'half2' }}");
    assert.match(stStep.run, /--half="\$HALF"/);
  }
  const narrowStable = narrow.steps.find((s: any) => s.run?.includes("scripts/ci/stable.ts"));
  assert.match(narrowStable.run, /--group=stable/);

  // workflow_dispatch input, top-level env, resolve output, studio-hosts job gate, issues STUDIO_EXPECTED.
  assert.deepEqual(update.on.workflow_dispatch.inputs.studio_hosts.type, "boolean");
  assert.equal(update.on.workflow_dispatch.inputs.studio_hosts.default, false);
  assert.equal(update.env.STUDIO_HOSTS, "${{ inputs.studio_hosts && 'true' || 'false' }}");
  assert.equal(resolve.outputs["studio-hosts"], "${{ steps.candidate.outputs.studio-hosts }}");
  assert.equal(condition(studioJob), "needs.resolve.outputs.current=='true'&&needs.resolve.outputs.studio-hosts=='true'");
  const applyStep = issues.steps.find((s: any) => s.name === "Apply observations");
  assert.equal(applyStep.env.STUDIO_EXPECTED, "${{ needs.resolve.outputs.studio-hosts }}");

  // Exercise resolve's candidate step bash snippet for studio-hosts gating.
  const candStep = resolve.steps.find((s: any) => s.id === "candidate");
  const runCandidate = (opts: { inputs: string; studioHostsEnv?: string; studioHostsOpen?: boolean; stableDiffers?: boolean; hasStable?: boolean }) => {
    const dir = mkdtempSync(join(tmpdir(), "resolve-gate-"));
    mkdirSync(join(dir, "versions", "stable"), { recursive: true });
    mkdirSync(join(dir, "tmp", "candidate"), { recursive: true });
    writeFileSync(join(dir, "tmp", "candidate", "inputs.json"), JSON.stringify({ inputs: [] }));
    writeFileSync(join(dir, "tmp", "held.json"), JSON.stringify({ holds: [], waiting: [], snapshotStuck: [], studioHostsOpen: opts.studioHostsOpen ?? false }));
    writeFileSync(join(dir, "versions", "artcraft.json"), JSON.stringify({ version: "0.42.0" }));
    if (opts.hasStable !== false) {
      writeFileSync(join(dir, "versions", "stable", "artcraft.json"), JSON.stringify({ version: opts.stableDiffers ? "0.41.1" : "0.42.0" }));
    } else {
      rmSync(join(dir, "versions", "stable"), { recursive: true, force: true });
    }
    const mockNode = `node() { printf '%s\\n' "$MOCK_INPUTS"; }`;
    execFileSync("bash", ["-e", "-c", `${mockNode}\n${candStep.run}`], {
      cwd: dir, encoding: "utf8", timeout: 5000,
      env: {
        PATH: process.env.PATH, RUNNER_TEMP: join(dir, "tmp"), HELD_JSON: join(dir, "tmp", "held.json"),
        GITHUB_OUTPUT: join(dir, "out"), GITHUB_STEP_SUMMARY: join(dir, "summary"),
        STUDIO_HOSTS: opts.studioHostsEnv ?? "false", MOCK_INPUTS: opts.inputs,
      },
    });
    const out = readFileSync(join(dir, "out"), "utf8");
    return /^studio-hosts=(.+)$/m.exec(out)?.[1];
  };
  assert.equal(runCandidate({ inputs: "" }), "false", "quiet run skips");
  assert.equal(runCandidate({ inputs: "", studioHostsEnv: "true" }), "true", "STUDIO_HOSTS=true runs");
  assert.equal(runCandidate({ inputs: "", studioHostsOpen: true }), "true", "open studio-hosts issue runs");
  assert.equal(runCandidate({ inputs: "artcraft" }), "true", "artcraft input runs");
  assert.equal(runCandidate({ inputs: "gridcraft,stable-artcraft" }), "true", "stable-artcraft input runs");
  assert.equal(runCandidate({ inputs: "stable-snapshot" }), "true", "stable-snapshot input runs");
  assert.equal(runCandidate({ inputs: "gridcraft", stableDiffers: true }), "true", "non-empty inputs while snapshot differs runs");
  assert.equal(runCandidate({ inputs: "", stableDiffers: true }), "false", "empty inputs while snapshot differs skips");
  assert.equal(runCandidate({ inputs: "gridcraft", stableDiffers: false }), "false", "unrelated input with matching snapshot skips");
  assert.equal(runCandidate({ inputs: "gridcraft", hasStable: false }), "false", "missing stable snapshot does not fail");

  // Exercise studio-hosts deduplication step bash snippet.
  const studioRun = studioJob.steps.find((s: any) => s.name === "Studio's third-party hosts").run;
  const runStudio = (defPin: object, stPin: object | null, failNix = false) => {
    const dir = mkdtempSync(join(tmpdir(), "studio-dedup-"));
    mkdirSync(join(dir, "versions", "stable"), { recursive: true });
    mkdirSync(join(dir, "tmp", "obs"), { recursive: true });
    writeFileSync(join(dir, "versions", "artcraft.json"), JSON.stringify(defPin));
    if (stPin) writeFileSync(join(dir, "versions", "stable", "artcraft.json"), JSON.stringify(stPin));
    else rmSync(join(dir, "versions", "stable"), { recursive: true, force: true });
    const mock = `
      timeout() { shift; "$@"; }
      nix() {
        echo "nix:$*" >> calls
        ${failNix ? "return 1" : 'echo "/nix/store/fake-studio"'}
      }
      node() {
        echo "node:$*" >> calls
        local scopes=$3 ver=$4
        jq -n --arg s "$scopes" --arg v "$ver" '{observations: ($s | split(",") | map({kind: "studio-hosts-ok", repo: "(extraction)", channel: ., version: $v, detail: ""}))}'
      }
    `;
    execFileSync("bash", ["-e", "-c", `${mock}\n${studioRun}`], {
      cwd: dir, encoding: "utf8", timeout: 5000,
      env: { PATH: process.env.PATH, RUNNER_TEMP: join(dir, "tmp") },
    });
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
    const obsFiles = readdirSync(join(dir, "tmp", "obs")).sort();
    const defObs = JSON.parse(readFileSync(join(dir, "tmp", "obs", "observations-studio-hosts-default.json"), "utf8"));
    const stObs = JSON.parse(readFileSync(join(dir, "tmp", "obs", "observations-studio-hosts-stable.json"), "utf8"));
    return { calls, obsFiles, defObs, stObs };
  };
  const basePin = { version: "0.41.1", packages: { "artcraft-studio": { "x86_64-linux": { url: "https://u/a", hash: "sha256-aaa" } } } };
  const sameRes = runStudio(basePin, { ...basePin, released: { at: "other" } });
  assert.equal(sameRes.calls.filter((c) => c.startsWith("nix:")).length, 1, "identical pins build once");
  assert.equal(sameRes.calls.filter((c) => c.startsWith("node:")).length, 1, "identical pins extract once");
  assert.match(sameRes.calls.find((c) => c.startsWith("node:"))!, /default,stable 0\.41\.1$/);
  assert.deepEqual(sameRes.obsFiles, ["observations-studio-hosts-default.json", "observations-studio-hosts-stable.json"]);
  assert.deepEqual(sameRes.defObs.observations.map((o: any) => o.channel), ["default"]);
  assert.deepEqual(sameRes.stObs.observations.map((o: any) => o.channel), ["stable"]);

  const errRes = runStudio(basePin, basePin, true);
  assert.equal(errRes.calls.filter((c) => c.startsWith("nix:")).length, 1);
  assert.deepEqual(errRes.defObs.observations.map((o: any) => [o.kind, o.repo, o.channel, o.version]), [["studio-hosts", "(extraction)", "default", "0.41.1"]]);
  assert.deepEqual(errRes.stObs.observations.map((o: any) => [o.kind, o.repo, o.channel, o.version]), [["studio-hosts", "(extraction)", "stable", "0.41.1"]]);

  const diffPin = { version: "0.42.0", packages: { "artcraft-studio": { "x86_64-linux": { url: "https://u/b", hash: "sha256-bbb" } } } };
  const diffRes = runStudio(diffPin, basePin);
  assert.equal(diffRes.calls.filter((c) => c.startsWith("nix:")).length, 2, "different pins build twice");
  assert.deepEqual(diffRes.obsFiles, ["observations-studio-hosts-default.json", "observations-studio-hosts-stable.json"]);
  assert.equal(diffRes.defObs.observations[0].version, "0.42.0");
  assert.equal(diffRes.stObs.observations[0].version, "0.41.1");

  const unavailPin = { ...basePin, unavailable: { packages: ["artcraft-studio"] } };
  assert.equal(runStudio(unavailPin, basePin).calls.filter((c) => c.startsWith("nix:")).length, 2, "unavailable difference prevents dedup");

  // Exercise issues job STUDIO_EXPECTED fallback handling.
  const runIssuesFallback = (env: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "issues-studio-"));
    mkdirSync(join(dir, "obs"), { recursive: true });
    mkdirSync(join(dir, "dry-run"), { recursive: true });
    const mockNode = `node() { printf '%s\\n' "$@" > args; echo '{}'; }`;
    execFileSync("bash", ["-e", "-c", `${mockNode}\n${applyStep.run}`], {
      cwd: dir, encoding: "utf8", timeout: 5000,
      env: { PATH: process.env.PATH, RUNNER_TEMP: dir, FAILED: "false", ...env },
    });
    return readdirSync(join(dir, "obs")).sort();
  };
  assert.deepEqual(runIssuesFallback({ STUDIO_EXPECTED: "false", STUDIO_RESULT: "skipped", STUDIO_OBS: "" }), [], "skipped on quiet run writes no fallback");
  assert.deepEqual(runIssuesFallback({ STUDIO_EXPECTED: "", STUDIO_RESULT: "skipped", STUDIO_OBS: "" }), [], "resolve failed writes no fallback");
  assert.deepEqual(
    runIssuesFallback({ STUDIO_EXPECTED: "true", STUDIO_RESULT: "cancelled", STUDIO_OBS: "" }),
    ["observations-studio-hosts-default.json", "observations-studio-hosts-stable.json"],
    "killed studio-hosts writes fallback for both scopes",
  );
  assert.deepEqual(runIssuesFallback({ STUDIO_EXPECTED: "true", STUDIO_RESULT: "success", STUDIO_OBS: "12345" }), [], "uploaded artifact writes no fallback");
});

test("workflows: tooling.yml probes nixpkgs overlay offline, passes GITHUB_TOKEN and probe flags, and fails on unknown items", () => {
  const wf = new Map(workflows()).get("tooling.yml");
  assert.deepEqual(wf.permissions, { contents: "read" });
  const job = wf.jobs.check;
  assert.deepEqual(job.permissions, { contents: "read", issues: "write" });
  const steps: any[] = job.steps;
  const overlayStep = steps.find((s) => s.name === "Does pinned nixpkgs have unlisted storytold packages?");
  assert.ok(overlayStep, "overlay probe step exists");
  assert.match(overlayStep.run, /nix eval --json --offline --impure/);
  assert.match(overlayStep.run, /builtins\.fetchTree lock\.nodes\.nixpkgs\.locked/);
  assert.match(overlayStep.run, /builtins\.tryEval/);
  assert.match(overlayStep.run, /jq -Rs '\{ error: \. \}'/);
  assert.match(overlayStep.run, /\$RUNNER_TEMP\/overlay\.json/);
  // When nix eval fails, the step still exits 0 and writes valid {"error": ...} JSON.
  const dir = mkdtempSync(join(tmpdir(), "tooling-wf-"));
  try {
    execFileSync("bash", ["-e", "-c", `nix() { echo "eval exploded" >&2; return 1; }\n${overlayStep.run}`], {
      cwd: dir, timeout: 5000, stdio: "pipe", env: { PATH: process.env.PATH, RUNNER_TEMP: dir },
    });
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "overlay.json"), "utf8")), { error: "eval exploded\n" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const checkStep = steps.find((s) => s.name === "Check the tooling and write issues");
  assert.ok(checkStep, "check step exists");
  assert.equal(checkStep.env.GITHUB_TOKEN, "${{ github.token }}");
  assert.equal(checkStep.env.GH_TOKEN, "${{ github.token }}");
  assert.match(checkStep.run, /node scripts\/ci\/tooling\.ts --actionlint-probe "\$RUNNER_TEMP\/probe\.txt" --overlay-probe "\$RUNNER_TEMP\/overlay\.json"/);
  assert.match(checkStep.run, /jq -e '\.unknown == \[\]' "\$obs"/);
});
