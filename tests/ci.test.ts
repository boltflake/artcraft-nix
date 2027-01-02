// The update workflow's plumbing: parts, test scoping, merging parts,
// narrowing, issues (holds by fingerprint, closing evidence), candidates and
// the hourly backstop. As in t3code-nix's ci.test.ts, adapted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appParts, packageOf, testPart, TEST_PARTS } from "../scripts/lib/parts.ts";
import { BRANCH_ONLY, checksApply, drvInstallables, inScope, PACKAGES, runSuite, workingTree, type Nix } from "../scripts/ci/test.ts";
import { merge } from "../scripts/ci/merge-parts.ts";
import { decide, load, outcome, plan, verdict } from "../scripts/ci/narrow.ts";
import * as narrowMod from "../scripts/ci/narrow.ts";
import { publicationInputs } from "../scripts/ci/candidate.ts";
import { SCHEDULED } from "../scripts/ci/reconcile.ts";
import { apply, hasStudioHostsIssue, heldReleases, incompleteReason, metaOf, packagesFor, precedence as precedenceOf } from "../scripts/ci/issues.ts";
import { ALLOWED_ACTIONS } from "../scripts/ci/automerge.ts";
import { hasMoved, MAX_ATTEMPTS, restart } from "../scripts/ci/moved.ts";
import { assess } from "../scripts/ci/health.ts";
import { GitHub } from "../scripts/ci/gh.ts";
import { timing } from "../scripts/lib/util.ts";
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

test("parts: TEST_PARTS has the 6 ordinary parts; appParts reads x86_64 asset size from pinsDir and falls back to SIZE_MB", (t) => {
  assert.deepEqual([...TEST_PARTS], ["apps1", "apps2", "apps3", "studio", "flake", "default-build"]);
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

test("input kinds and publicationInputs: 3 kinds retained; strict selection rejects empty, duplicate, unknown, or ambiguous inputs", async () => {
  const { kindOf, KINDS, rules } = await import("../scripts/ci/candidate.ts");
  assert.deepEqual(Object.keys(KINDS).sort(), ["marker", "nixpkgs", "release"]);
  assert.deepEqual(["photocraft", "nixpkgs"].map((name) => kindOf({ name })), ["release", "nixpkgs"]);
  assert.equal(kindOf({ name: "pdfcraft", markerOnly: true }), "marker");
  assert.deepEqual(rules({ name: "photocraft" }), { holdable: true, passes: true, releases: true });
  assert.deepEqual(rules({ name: "pdfcraft", markerOnly: true }), { holdable: false, passes: false, releases: true });
  assert.deepEqual(rules({ name: "nixpkgs" }), { holdable: true, passes: true, releases: false });

  // Candidate order preserved regardless of selection order.
  assert.deepEqual(publicationInputs(inputs, ["figcraft", "photocraft"]).map((i) => i.name), ["photocraft", "figcraft"]);
  assert.deepEqual(publicationInputs(inputs, ["figcraft"]).map((i) => i.name), ["figcraft"]);
  for (const bad of [[], [""], ["photocraft", ""], ["photocraft", "photocraft"], ["unknown"], ["photocraft", "unknown"]]) {
    assert.throws(() => publicationInputs(inputs, bad), /publish|empty|duplicate|unknown/, JSON.stringify(bad));
  }
  assert.throws(() => publicationInputs([inputs[0], { ...inputs[0] }], ["photocraft"]), /duplicate input name/);
});

test("narrowing legs: main runs in the 6 parts, each input alone runs whole with part ''", () => {
  const l = narrowMod.legs(["main", "photocraft", "nixpkgs"]);
  assert.deepEqual(l, [
    ...TEST_PARTS.map((part) => ({ set: "main", part })),
    { set: "photocraft", part: "" },
    { set: "nixpkgs", part: "" },
  ]);
});

test("verdict: a passing final publishes; a failing final holds holdable inputs; invalid selections fail cleanly", () => {
  {
    // Only main's release's marker moved: its failure holds nothing, and its
    // landing passes no release.
    const marker = [{ name: "pdfcraft", files: ["versions/pdfcraft.json"], from: "0.20.0", to: "0.20.0", fingerprint: "fp-main", markerOnly: true }];
    assert.deepEqual(verdict(marker, load(results(both("candidate", { failed: ["x"] }))), "candidate", ["pdfcraft"]).observations, []);
    const d = decide([...marker, inputs[1]], load(results({ ...both("main", {}), ...both("pdfcraft", { failed: ["pdfcraft-smoke"] }), ...both(inputs[1].name, {}) })));
    assert.ok(!d.observations.some((o) => o.kind === "test-failed" && o.repo === "pdfcraft"));
    assert.ok(d.observations.some((o) => o.kind === "update-failed" && /only its unavailable marker/.test(o.detail)));
    // Marker-only failing final emits update-failed, never combination-failed.
    assert.deepEqual(verdict(marker, load(results(both("final", { failed: ["x"] }))), "final", ["pdfcraft"]).observations.map((o) => [o.kind, o.repo]), [["update-failed", null]]);
  }
  const ok = verdict(inputs, load(results(both("final", {}))), "final", ["photocraft", "figcraft"]);
  assert.deepEqual([ok.ok, ok.observations], [true, []], "test-passed comes from publish, once landed");
  const bad = verdict(inputs, load(results(both("final", { failed: ["aggregate"] }))), "final", ["photocraft", "figcraft"]);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.observations.map((o) => [o.kind, o.fingerprint]), [["combination-failed", "fp-photo"], ["combination-failed", "fp-fig"]]);
  // Both candidate and final validate names strictly via publicationInputs.
  for (const set of ["candidate", "final"] as const) {
    for (const badNames of [[], [""], ["photocraft", "photocraft"], ["unknown"], ["photocraft", "unknown"]]) {
      const r = verdict(inputs, load(results(both(set, {}))), set, badNames);
      assert.equal(r.ok, false, `${set} ${JSON.stringify(badNames)}`);
      assert.equal(r.observations[0].kind, "update-failed", `${set} ${JSON.stringify(badNames)}`);
    }
    const dupCand = verdict([inputs[0], { ...inputs[0] }], load(results(both(set, {}))), set, ["photocraft"]);
    assert.deepEqual([dupCand.ok, dupCand.observations[0].kind], [false, "update-failed"]);
  }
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

test("verdict CLI: rejects subset, empty, duplicate, and unknown names for candidate and final with tree: null", () => {
  const { dir, g } = candidateRepo();
  for (const repo of ["gridcraft", "photocraft"]) {
    const path = join(dir, "versions", `${repo}.json`);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), version: "9.9.9" }));
  }
  ciCommand(dir, "candidate.ts", "make", "out");
  const names = ciCommand(dir, "candidate.ts", "names", "out");
  assert.equal(names, "gridcraft,photocraft");
  g("add", "versions");
  const candTree = g("write-tree");
  const gridTree = ciCommand(dir, "candidate.ts", "tree", "out", "gridcraft");
  const r = results({ ...both("candidate", { tree: candTree }), ...both("final", { tree: gridTree }) });
  const check = (set: string, n: string) => JSON.parse(ciCommand(dir, "narrow.ts", "verdict", "out", r, set, n));
  assert.deepEqual(check("candidate", names), { ok: true, tree: candTree, observations: [] });
  assert.deepEqual(check("final", "gridcraft"), { ok: true, tree: gridTree, observations: [] });
  const subset = check("candidate", "gridcraft");
  assert.deepEqual([subset.ok, subset.tree], [false, null]);
  assert.equal(subset.observations[0].kind, "update-failed");
  assert.match(subset.observations[0].detail, /candidate.*(names|inputs|tree)/);
  for (const set of ["candidate", "final"]) {
    for (const bad of ["", "gridcraft,", "gridcraft,gridcraft", "unknown", "gridcraft,unknown"]) {
      const res = check(set, bad);
      assert.deepEqual([res.ok, res.tree], [false, null], `${set} ${JSON.stringify(bad)}`);
      assert.equal(res.observations[0].kind, "update-failed", `${set} ${JSON.stringify(bad)}`);
    }
  }
});

test("candidate: the working tree and the expected tree agree on exactly the chosen inputs", async () => {
  const { make, apply: copy } = await import("../scripts/ci/candidate.ts");
  const { pinFingerprint } = await import("../scripts/update.ts");
  const { sourceOf } = await import("../shared/sources.ts");
  const { dir, g } = candidateRepo();
  const old = process.cwd();
  process.chdir(dir);
  try {
    writeFileSync("flake.lock", JSON.stringify({ nodes: { nixpkgs: { locked: { rev: "bbb" } } } }));
    const grid = JSON.parse(readFileSync("versions/gridcraft.json", "utf8"));
    grid.version = "9.9.9";
    grid.tag = "v9.9.9";
    writeFileSync("versions/gridcraft.json", JSON.stringify(grid));
    const gridFp = pinFingerprint(sourceOf("gridcraft"), grid);
    assert.deepEqual(make("out"), ["nixpkgs", "gridcraft"]);
    const expected = narrowMod.expectedTrees("out", ["nixpkgs"]);
    assert.equal(expected.get("main"), g("rev-parse", "HEAD^{tree}"));
    assert.equal(expected.get("candidate"), workingTree());
    assert.equal(expected.get("final"), expected.get("nixpkgs"));
    assert.notEqual(expected.get("final"), expected.get("candidate"));
    writeFileSync("held.json", JSON.stringify([{ repo: "gridcraft", version: "9.9.9", fingerprint: gridFp }]));
    process.env.HELD_JSON = join(dir, "held.json");
    assert.deepEqual(make("filtered"), ["nixpkgs"]);
    assert.equal(workingTree(), expected.get("final"));
    g("checkout", "--", "flake.lock");
    copy("out", "gridcraft");
    assert.equal(workingTree(), expected.get("gridcraft"));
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

test("candidate: no catch-up input is generated, and versions/stable or nixpkgs-stable changes are rejected", async () => {
  const { make } = await import("../scripts/ci/candidate.ts");
  const { dir } = candidateRepo();
  const old = process.cwd();
  process.chdir(dir);
  try {
    // Nothing changed -> no inputs and no stable observations.
    assert.deepEqual(make("empty", "obs.json"), []);
    assert.deepEqual(JSON.parse(readFileSync("obs.json", "utf8")).observations, []);

    mkdirSync(join(dir, "versions", "stable"));
    writeFileSync(join(dir, "versions", "stable", "photocraft.json"), "{}");
    assert.throws(() => make("out"), /unexpected changed file/);
    rmSync(join(dir, "versions", "stable"), { recursive: true, force: true });

    writeFileSync(join(dir, "versions", "nixpkgs-stable.json"), JSON.stringify({ rev: "ccc" }));
    assert.throws(() => make("out"), /unknown repository "nixpkgs-stable"/);
  } finally { process.chdir(old); }
});

test("issues: resolve-failed closes on pass or probed, not on waiting", async () => {
  const gh = new Fake();
  await apply([{ kind: "resolve-failed", repo: "pdfcraft", version: null, detail: "read failed" }], gh, new Date("2026-11-22T00:00:00Z"));
  await apply([{ kind: "pass", repo: "pdfcraft", version: "0.21.1", detail: "" }], gh, new Date("2026-11-22T01:00:00Z"));
  assert.equal(gh.issueList[0].state, "closed");
  // A budget skip of nixpkgs (waiting) closes nothing; probed closes it.
  const ch = new Fake();
  await apply([{ kind: "resolve-failed", repo: "nixpkgs", version: null, detail: "channels" }], ch, new Date("2026-11-22T00:00:00Z"));
  await apply([{ kind: "waiting", repo: "nixpkgs", version: null, detail: "not enough time" }], ch, new Date("2026-11-22T01:00:00Z"));
  assert.equal(ch.issueList[0].state, "open");
  await apply([{ kind: "probed", repo: "nixpkgs", version: null, detail: "" }], ch, new Date("2026-11-22T02:00:00Z"));
  assert.equal(ch.issueList[0].state, "closed");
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

test("runSuite: an update run evaluates the branch-only checks, without building or reporting them", () => {
  const checks = Object.fromEntries(ALL_CHECKS.map((c) => [c, { out: `/o/${c}`, drv: `/d/${c}` }]));
  let asked: string[] = [];
  const built: string[] = [];
  const nix: Nix = { names: () => Object.keys(checks), evaluate: (_s, _rev, only) => { asked = only!; return checks; }, build: (cs) => { built.push(...drvInstallables(cs)); }, valid: () => true, forget: () => {} };
  const { result } = runSuite("candidate", "x86_64-linux", "flake", nix);
  for (const c of BRANCH_ONLY) assert.ok(asked.includes(c) && !built.includes(`/d/${c}^*`) && !result.checked.includes(c), c);
  assert.equal(runSuite("candidate", "x86_64-linux", "flake", { ...nix, evaluate: (_s, _rev, only) => (only!.includes("nix-lint") ? null : checks) }).result.complete, false);
});

test("branch CI: `tested` needs every other job, and reads every part the matrix runs (no stable job)", () => {
  const { jobs } = workflows().find(([f]) => f === "ci.yml")![1];
  assert.equal(jobs.stable, undefined);
  assert.deepEqual([...jobs.tested.needs].sort(), Object.keys(jobs).filter((j) => j !== "tested").sort());
  assert.deepEqual(jobs.test.strategy.matrix.part, [...TEST_PARTS]);
  const post = jobs.tested.steps.at(-1);
  assert.ok(post.run.includes(`for part in ${TEST_PARTS.join(" ")};`));
  assert.doesNotMatch(post.run, /stable/);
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
  }
  const status = (pass: boolean) => {
    const r = spawnSync("bash", ["-e", "-c", 'gh() { echo "$@"; }\n' + post.run], { cwd, encoding: "utf8", timeout: 5000,
      env: { PATH: process.env.PATH, ONE_COMMIT: "success", TEST: "success", EXTRAS: "success", DOWNLOAD: "success", SHA: "head" } });
    assert.equal(r.status, pass ? 0 : 1, r.stderr);
    assert.ok(r.stdout.includes(`state=${pass ? "success" : "failure"}`) && r.stdout.includes("context=tested"), r.stdout);
  };
  status(true);
  write("result-branch-aarch64-linux-studio", { complete: true, failed: ["artcraft-studio-smoke"] });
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
  assert.deepEqual(readHeld(join(dir, "missing.json")), { holds: [], waiting: [], studioHostsOpen: false });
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

test("held.ts's file: a malformed existing file is an error; legacy array and historical snapshotStuck are tolerated", async () => {
  const { readHeld } = await import("../scripts/ci/held.ts");
  const dir = mkdtempSync(join(tmpdir(), "held-bad-"));
  writeFileSync(join(dir, "h.json"), JSON.stringify({ holds: {} }));
  assert.throws(() => readHeld(join(dir, "h.json")), /isn't a held-releases file/);
  writeFileSync(join(dir, "h.json"), JSON.stringify({ holds: [{ repo: "a", version: "1" }] }));
  assert.throws(() => readHeld(join(dir, "h.json")), /isn't a held-releases file/);
  writeFileSync(join(dir, "h.json"), JSON.stringify({ holds: [], waiting: [{ repo: "a" }] }));
  assert.throws(() => readHeld(join(dir, "h.json")), /isn't a held-releases file/);
  writeFileSync(join(dir, "old.json"), JSON.stringify([{ repo: "a", version: "1", fingerprint: "f" }]));
  assert.deepEqual(readHeld(join(dir, "old.json")), { holds: [{ repo: "a", version: "1", fingerprint: "f" }], waiting: [], studioHostsOpen: false });
  // Historical snapshotStuck (even malformed or populated) is ignored.
  writeFileSync(join(dir, "legacy.json"), JSON.stringify({ holds: [], waiting: [], snapshotStuck: ["aaaa", 123], studioHostsOpen: true }));
  assert.deepEqual(readHeld(join(dir, "legacy.json")), { holds: [], waiting: [], studioHostsOpen: true });
});

test("issues: precedence drops base verdicts and env-ok once main moved", async () => {
  const { precedence } = await import("../scripts/ci/issues.ts");
  const run = [
    { kind: "env-ok", repo: null, version: null, detail: "" },
    { kind: "env-broken", repo: null, version: null, detail: "" },
    { kind: "test-failed", repo: "photocraft", version: "1", detail: "" },
    { kind: "combination-failed", repo: "figcraft", version: "1", detail: "" },
    { kind: "resolve-failed", repo: "gridcraft", version: null, detail: "" },
    { kind: "main-moved", repo: null, version: null, detail: "" },
  ] as any;
  assert.deepEqual(precedence(run).map((o) => o.kind), ["resolve-failed", "main-moved"]);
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
  await apply([{ ...failed("new", "build"), repo: "nixpkgs" }], gh, at(0));
  const main = { kind: "on-main", repo: "nixpkgs", version: "old", detail: "" };
  await apply([main, failed("1", "smoke"), passed("1")], gh, at(1), "", new Set(["vectorcraft"]));
  assert.deepEqual(statesOf(gh), ["open", "open"]);
  await apply([{ ...main, version: "new" }, passed("1")], gh, at(2));
  assert.deepEqual(statesOf(gh), ["closed", "closed"]);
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

test("held.ts and hasStudioHostsIssue: tracks unscoped channel-null studio-hosts issues, ignores retired scoped issues, and rejects malformed studioHostsOpen", async () => {
  const { writeHeld, readHeld } = await import("../scripts/ci/held.ts");
  const gh = new Fake();
  assert.equal(hasStudioHostsIssue(await gh.issues()), false);

  // Retired scoped issues (e.g. channel: "stable" or "default") do not trigger hasStudioHostsIssue.
  await apply([
    { kind: "studio-hosts", repo: "tracker.example", channel: "stable", version: "0.41.1", detail: "retired stable" } as any,
    { kind: "studio-hosts", repo: "(extraction)", channel: "default", version: "0.41.1", detail: "retired default" } as any,
  ], gh, at(0));
  assert.equal(hasStudioHostsIssue(await gh.issues()), false);

  // Unscoped (channel: null) findings use key studio-hosts/<host>/- and plain titles.
  await apply([
    { kind: "studio-hosts", repo: "tracker.example", channel: null, version: "0.41.1", detail: "new host" } as any,
    { kind: "studio-hosts", repo: "(extraction)", channel: null, version: "0.41.1", detail: "extract err" } as any,
  ], gh, at(1));
  const unscoped = gh.issueList.slice(2);
  assert.deepEqual(unscoped.map((i) => [i.title, metaOf(i)!.key]), [
    ["studio-hosts: tracker.example", "studio-hosts/tracker.example/-"],
    ["studio-hosts: (extraction)", "studio-hosts/(extraction)/-"],
  ]);
  assert.equal(hasStudioHostsIssue(await gh.issues()), true);
  const dir = mkdtempSync(join(tmpdir(), "held-studio-"));
  const file = join(dir, "held.json");
  await writeHeld(file, gh);
  assert.equal(readHeld(file).studioHostsOpen, true);

  // Closing the unscoped issues flips studioHostsOpen back to false without closing retired scoped ones.
  await apply([
    { kind: "studio-hosts-ok", repo: "tracker.example", channel: null, version: "0.41.1", detail: "" } as any,
    { kind: "studio-hosts-ok", repo: "(extraction)", channel: null, version: "0.41.1", detail: "" } as any,
  ], gh, at(5));
  assert.equal(hasStudioHostsIssue(await gh.issues()), false);
  assert.deepEqual(gh.issueList.map((i) => i.state), ["open", "open", "closed", "closed"]);
  await writeHeld(file, gh);
  assert.equal(readHeld(file).studioHostsOpen, false);

  // Backward compatibility: older held.json omitting studioHostsOpen defaults to false (and ignores snapshotStuck).
  writeFileSync(file, JSON.stringify({ holds: [], waiting: [], snapshotStuck: [] }));
  assert.equal(readHeld(file).studioHostsOpen, false);

  // Non-boolean studioHostsOpen is rejected.
  for (const bad of ["true", 1, null, {}]) {
    writeFileSync(file, JSON.stringify({ holds: [], waiting: [], studioHostsOpen: bad }));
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

test("workflows: update.yml uses the 6 ordinary legs, removes stable steps/move, and runs single-extraction studio-hosts", () => {
  const update = new Map(workflows()).get("update.yml");
  const { resolve, test: testJob, narrow, final: finalJob, publish, issues } = update.jobs;
  const studioJob = update.jobs["studio-hosts"];

  // Matrices & concurrency cap (<= 20).
  assert.deepEqual(testJob.strategy.matrix.leg, [...TEST_PARTS]);
  assert.deepEqual(finalJob.strategy.matrix.leg, [...TEST_PARTS]);
  const testJobs = testJob.strategy.matrix.system.length * testJob.strategy.matrix.leg.length;
  const finalJobs = finalJob.strategy.matrix.system.length * finalJob.strategy.matrix.leg.length;
  assert.ok(testJobs + 1 <= 20 && finalJobs <= 20, `concurrency cap: test+studio=${testJobs + 1}, final=${finalJobs}`);

  // No stable.ts, matrix.leg.stable, --group=stable, --move-json, or narrow-main download.
  const rawUpdate = readFileSync(join(import.meta.dirname, "..", ".github", "workflows", "update.yml"), "utf8");
  assert.doesNotMatch(rawUpdate, /scripts\/ci\/stable\.ts|matrix\.leg\.stable|--group=stable|--move-json|results-narrow-main-/);
  for (const job of [testJob, finalJob]) {
    const defStep = job.steps.find((s: any) => s.run?.includes("scripts/ci/test.ts"));
    assert.equal(defStep.if, undefined);
  }
  const narrowStep = narrow.steps.find((s: any) => s.run?.includes("scripts/ci/test.ts"));
  assert.equal(narrowStep.if, undefined);
  const pushStep = publish.steps.find((s: any) => s.run?.includes("scripts/ci/publish.ts"));
  assert.match(pushStep.run, /node scripts\/ci\/publish\.ts "\$RUNNER_TEMP\/candidate" "\$NAMES" "\$TREE"/);
  assert.equal(pushStep.env.MOVE, undefined);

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
  const runCandidate = (opts: { inputs: string; studioHostsEnv?: string; studioHostsOpen?: boolean }) => {
    const dir = mkdtempSync(join(tmpdir(), "resolve-gate-"));
    mkdirSync(join(dir, "tmp", "candidate"), { recursive: true });
    writeFileSync(join(dir, "tmp", "candidate", "inputs.json"), JSON.stringify({ inputs: [] }));
    writeFileSync(join(dir, "tmp", "held.json"), JSON.stringify({ holds: [], waiting: [], studioHostsOpen: opts.studioHostsOpen ?? false }));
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
  assert.equal(runCandidate({ inputs: "gridcraft,artcraft" }), "true", "artcraft among inputs runs");
  assert.equal(runCandidate({ inputs: "gridcraft" }), "false", "unrelated input skips");

  // Exercise studio-hosts initial fallback step.
  const initFallback = studioJob.steps.find((s: any) => s.name === "The fallback finding");
  assert.ok(initFallback, "initial fallback step exists");
  {
    const dir = mkdtempSync(join(tmpdir(), "studio-init-"));
    execFileSync("bash", ["-e", "-c", initFallback.run], { cwd: dir, encoding: "utf8", timeout: 5000, env: { PATH: process.env.PATH, RUNNER_TEMP: dir } });
    const files = readdirSync(join(dir, "obs"));
    assert.deepEqual(files, ["observations-studio-hosts.json"]);
    const obs = JSON.parse(readFileSync(join(dir, "obs", files[0]), "utf8")).observations;
    assert.deepEqual(obs.map((o: any) => [o.kind, o.repo, o.channel, o.version]), [["studio-hosts", "(extraction)", null, null]]);
  }

  // Exercise studio-hosts single extraction step bash snippet (success and failure).
  const studioRun = studioJob.steps.find((s: any) => s.name === "Studio's third-party hosts").run;
  const runStudio = (failNix = false) => {
    const dir = mkdtempSync(join(tmpdir(), "studio-single-"));
    mkdirSync(join(dir, "versions"), { recursive: true });
    mkdirSync(join(dir, "tmp", "obs"), { recursive: true });
    writeFileSync(join(dir, "versions", "artcraft.json"), JSON.stringify({ version: "0.42.0" }));
    const mock = `
      timeout() {
        while [[ "$1" == -* ]]; do shift; done
        shift
        "$@"
      }
      nix() {
        echo "nix:$*" >> calls
        ${failNix ? "return 1" : 'echo "/nix/store/fake-studio"'}
      }
      node() {
        echo "node:$*" >> calls
        local ver=$3
        jq -n --arg v "$ver" '{observations: [{kind: "studio-hosts-ok", repo: "(extraction)", channel: null, version: $v, detail: ""}]}'
      }
    `;
    execFileSync("bash", ["-e", "-c", `${mock}\n${studioRun}`], {
      cwd: dir, encoding: "utf8", timeout: 5000,
      env: { PATH: process.env.PATH, RUNNER_TEMP: join(dir, "tmp") },
    });
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
    const obsFiles = readdirSync(join(dir, "tmp", "obs")).sort();
    const obs = JSON.parse(readFileSync(join(dir, "tmp", "obs", "observations-studio-hosts.json"), "utf8"));
    return { calls, obsFiles, obs };
  };
  const okRes = runStudio(false);
  assert.equal(okRes.calls.filter((c) => c.startsWith("nix:")).length, 1);
  assert.equal(okRes.calls.filter((c) => c.startsWith("node:")).length, 1);
  assert.match(okRes.calls.find((c) => c.startsWith("node:"))!, /scripts\/studio-hosts\.ts \/nix\/store\/fake-studio 0\.42\.0$/);
  assert.deepEqual(okRes.obsFiles, ["observations-studio-hosts.json"]);
  assert.deepEqual(okRes.obs.observations.map((o: any) => [o.kind, o.repo, o.channel, o.version]), [["studio-hosts-ok", "(extraction)", null, "0.42.0"]]);

  const errRes = runStudio(true);
  assert.equal(errRes.calls.filter((c) => c.startsWith("nix:")).length, 1);
  assert.deepEqual(errRes.obsFiles, ["observations-studio-hosts.json"]);
  assert.deepEqual(errRes.obs.observations.map((o: any) => [o.kind, o.repo, o.channel, o.version]), [["studio-hosts", "(extraction)", null, "0.42.0"]]);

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
    const files = readdirSync(join(dir, "obs")).sort();
    return {
      files,
      parsed: files.length ? JSON.parse(readFileSync(join(dir, "obs", files[0]), "utf8")) : null,
    };
  };
  assert.deepEqual(runIssuesFallback({ STUDIO_EXPECTED: "false", STUDIO_RESULT: "skipped", STUDIO_OBS: "" }).files, [], "skipped on quiet run writes no fallback");
  assert.deepEqual(runIssuesFallback({ STUDIO_EXPECTED: "", STUDIO_RESULT: "skipped", STUDIO_OBS: "" }).files, [], "resolve failed writes no fallback");
  const lost = runIssuesFallback({ STUDIO_EXPECTED: "true", STUDIO_RESULT: "cancelled", STUDIO_OBS: "" });
  assert.deepEqual(lost.files, ["observations-studio-hosts.json"], "killed studio-hosts writes single fallback");
  assert.deepEqual(lost.parsed.observations.map((o: any) => [o.kind, o.repo, o.channel, o.version]), [["studio-hosts", "(extraction)", null, null]]);
  assert.deepEqual(runIssuesFallback({ STUDIO_EXPECTED: "true", STUDIO_RESULT: "success", STUDIO_OBS: "12345" }).files, [], "uploaded artifact writes no fallback");
});

test("workflows: tooling.yml probes nixpkgs overlay offline, passes GITHUB_TOKEN and probe flags, fails on unknown items, and defines read-only compatibility job", () => {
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

  // Separate read-only jobs.compatibility contract (outside the issues concurrency group).
  const compat = wf.jobs.compatibility;
  assert.ok(compat, "jobs.compatibility exists");
  assert.equal(compat.if, job.if);
  assert.equal(compat["runs-on"], "ubuntu-26.04");
  assert.equal(compat["timeout-minutes"], 15);
  assert.deepEqual(compat.permissions, { contents: "read" });
  assert.equal(compat.concurrency, undefined, "outside the issue-writing concurrency group");
  const setup = yaml(join(import.meta.dirname, "..", ".github", "actions", "setup", "action.yml"));
  const setupNix = setup.runs.steps.find((s: any) => s.uses?.startsWith("cachix/install-nix-action@")).uses;
  const cSteps: any[] = compat.steps;
  const co = cSteps.find((s) => s.uses?.startsWith("actions/checkout@"));
  assert.equal(co.with.ref, "main");
  assert.equal(co.with["persist-credentials"], false);
  assert.ok(!cSteps.some((s) => s.uses === "./.github/actions/setup"), "avoids unnecessary Node build");
  const nixInstall = cSteps.find((s) => s.uses === setupNix);
  assert.ok(nixInstall, "uses the exact pinned Nix installer from setup/action.yml");
  assert.match(nixInstall.with?.extra_nix_config ?? "", /^flake-registry =$/m);

  const resolveStep = cSteps.find((s) => s.id === "resolve");
  assert.ok(resolveStep, "resolution step exists");
  assert.equal(resolveStep.env.NIX_CONFIG, "access-tokens = github.com=${{ github.token }}");
  assert.match(resolveStep.run, /timeout --kill-after=10 180 nix flake metadata --json --no-write-lock-file github:NixOS\/nixpkgs\/nixos-26\.11/);
  const evalStep = cSteps.find((s) => s.run?.includes("lib/compatibility.nix"));
  assert.ok(evalStep, "offline evaluation step exists");
  assert.deepEqual(Object.keys(evalStep.env ?? {}), ["SRC"], "no token in offline eval step env");
  assert.equal(evalStep.env.SRC, "${{ steps.resolve.outputs.src }}");
  assert.match(evalStep.run, /timeout --kill-after=10 600 nix eval --offline --impure --json --file lib\/compatibility\.nix --arg nixpkgsPath "\$SRC" results/);

  // Exercise compatibility resolution & evaluation shell snippets offline with mocked nix.
  const cDir = mkdtempSync(join(tmpdir(), "compat-wf-"));
  try {
    const outPath = join(cDir, "output"), sumPath = join(cDir, "summary");
    const mockTimeout = `timeout() { while [[ "$1" == -* ]]; do shift; done; shift; "$@"; }`;
    execFileSync("bash", ["-e", "-c", `${mockTimeout}\nnix() { echo '{"locked":{"rev":"deadbeef"},"path":"/nix/store/abc-source"}'; }\n${resolveStep.run}`], {
      cwd: cDir, timeout: 5000, env: { PATH: process.env.PATH, GITHUB_OUTPUT: outPath, GITHUB_STEP_SUMMARY: sumPath },
    });
    assert.match(readFileSync(outPath, "utf8"), /^src=\/nix\/store\/abc-source$/m);
    assert.match(readFileSync(sumPath, "utf8"), /NixOS 26\.11 revision deadbeef/);

    const badPath = spawnSync("bash", ["-e", "-c", `${mockTimeout}\nnix() { echo '{"locked":{"rev":"deadbeef"},"path":"/tmp/not-store"}'; }\n${resolveStep.run}`], {
      cwd: cDir, timeout: 5000, encoding: "utf8", env: { PATH: process.env.PATH, GITHUB_OUTPUT: outPath, GITHUB_STEP_SUMMARY: sumPath },
    });
    assert.notEqual(badPath.status, 0, "rejects path outside /nix/store/");

    execFileSync("bash", ["-e", "-c", `${mockTimeout}\nnix() { echo '{"ok":true,"systems":["x86_64-linux"]}'; }\n${evalStep.run}`], {
      cwd: cDir, timeout: 5000, env: { PATH: process.env.PATH, SRC: "/nix/store/abc-source", GITHUB_STEP_SUMMARY: sumPath },
    });
    assert.match(readFileSync(sumPath, "utf8"), /NixOS 26\.11 compatibility[\s\S]*x86_64-linux/);
  } finally {
    rmSync(cDir, { recursive: true, force: true });
  }
});
