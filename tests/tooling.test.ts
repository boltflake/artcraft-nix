// tooling.ts: the weekly check of the project's own CI tooling.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  actionlintLabels, EXCLUDED_UPSTREAM_APPS, fetchGitHub, formatUpstreamApps, inspectUpstreamRelease,
  NODE_RELEASES, nodeMajors, nodejs, nixpkgsOverlay, offeredUbuntu, RUNNER_IMAGES, runnerImage,
  STORYTOLD_REPOS, tooling, upstreamApps, usedUbuntu, type GitHubGet,
} from "../scripts/ci/tooling.ts";
import { MANIFEST, SIGNATURE, SOURCES } from "../shared/sources.ts";
import * as issues from "../scripts/ci/issues.ts";
import { obs } from "../scripts/update.ts";
import { Fake } from "./fake-gh.ts";

const README = [
  "# GitHub Actions Runner Images",
  "| Image | Architecture | YAML Label | Included Software |",
  "| --------------------| -----| ----| ----|",
  "| Ubuntu 28.04 [![preview](x)] | x64 | `ubuntu-28.04` | [ubuntu-28.04] |",
  "| Ubuntu 26.04 | x64 | `ubuntu-26.04` | [ubuntu-26.04], see `ubuntu-30.04` |",
  "| Ubuntu 26.04 Arm64 | arm64 | `ubuntu-26.04-arm` | [ubuntu-26.04-arm64] |",
  "| Ubuntu 24.04 | x64 | `ubuntu-latest` or `ubuntu-24.04` | [ubuntu-24.04] |",
  "",
  "| Other table | `ubuntu-30.04` |",
  "Text mentioning `ubuntu-32.04`.",
].join("\n");

function repo(workflows: Record<string, string>, files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tooling-"));
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  mkdirSync(join(dir, ".github", "actions", "setup"), { recursive: true });
  mkdirSync(join(dir, "lib"), { recursive: true });
  for (const [f, body] of Object.entries(workflows)) writeFileSync(join(dir, ".github", "workflows", f), body);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ engines: { node: ">=26" } }));
  writeFileSync(join(dir, ".github", "actions", "setup", "action.yml"), "attrs=(nixpkgs#nodejs_26)\n        node-version: 26\n");
  writeFileSync(join(dir, "lib", "checks.nix"), "  nodejs_26,\n");
  for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body);
  return dir;
}
const wf = (x64: string, arm: string) => `jobs:\n  a:\n    runs-on: ${x64}\n  b:\n    runs-on: ${arm}\n`;
const kinds = (r: { observations: { kind: string; repo: string | null }[] }) => r.observations.map((o) => `${o.kind} ${o.repo}`);

test("runner images: the README's label column only (no preview), against every label in use, per architecture", () => {
  assert.deepEqual(offeredUbuntu(README), { x64: 26.04, arm: 26.04 });
  assert.deepEqual(offeredUbuntu("no table here"), { x64: null, arm: null });
  // A workflow behind while another is current (and a comment naming the
  // new one) still counts as behind.
  const mixed = repo({ "a.yml": wf("ubuntu-26.04", "ubuntu-26.04-arm"), "b.yml": `# moving to ubuntu-26.04 soon\n${wf("ubuntu-24.04", "ubuntu-26.04-arm")}` });
  const current = repo({ "a.yml": wf("ubuntu-26.04", "ubuntu-26.04-arm") });
  const x64only = repo({ "a.yml": "jobs:\n  a:\n    runs-on: ubuntu-24.04\n" });
  try {
    assert.deepEqual(usedUbuntu(join(mixed, ".github", "workflows")), { x64: [26.04, 24.04], arm: [26.04, 26.04] });
    const r = runnerImage(join(mixed, ".github", "workflows"), README);
    assert.deepEqual(kinds(r), ["tooling-outdated runner-image"]);
    assert.equal(r.observations[0].version, "ubuntu-26.04", "the affected target only, not arm's");
    assert.match(r.observations[0].detail, /ubuntu-26\.04 \(the workflows use ubuntu-24\.04\)/);
    assert.deepEqual(kinds(runnerImage(join(current, ".github", "workflows"), README)), ["tooling-ok runner-image"]);
    // x64 only in use: arm missing from the table doesn't matter.
    const noArm = README.split("\n").filter((l) => !l.includes("-arm")).join("\n");
    assert.deepEqual(kinds(runnerImage(join(x64only, ".github", "workflows"), noArm)), ["tooling-outdated runner-image"]);
    // An architecture in use that the table doesn't show: unknown, nothing written.
    const r2 = runnerImage(join(current, ".github", "workflows"), noArm);
    assert.deepEqual(r2.observations, []);
    assert.match(r2.unknown[0].why, /no arm Ubuntu image/);
  } finally {
    for (const d of [mixed, current, x64only]) rmSync(d, { recursive: true, force: true });
  }
});

test("nodejs: a newer LTS line than the oldest Node the project is on (a Current release isn't one)", () => {
  const dir = repo({ "a.yml": wf("ubuntu-26.04", "ubuntu-26.04-arm") });
  const index = (rows: [string, string | false][]) => JSON.stringify(rows.map(([version, lts]) => ({ version, lts })));
  try {
    assert.deepEqual(nodeMajors(dir), { majors: [26, 26, 26, 26], missing: [] });
    assert.deepEqual(kinds(nodejs(dir, index([["v27.1.0", false], ["v26.13.1", "Lyra"]]))), ["tooling-ok nodejs"]);
    const r = nodejs(dir, index([["v28.0.1", "Mira"], ["v26.13.1", "Lyra"]]));
    assert.deepEqual([r.observations[0].kind, r.observations[0].version], ["tooling-outdated", "28"]);
    // engines moved but the setup action still installs 26: still behind.
    writeFileSync(join(dir, "package.json"), JSON.stringify({ engines: { node: ">=28" } }));
    assert.deepEqual(kinds(nodejs(dir, index([["v28.0.1", "Mira"]]))), ["tooling-outdated nodejs"]);
    // An index that isn't one: unknown.
    assert.deepEqual(nodejs(dir, "not json").observations, []);
    // Quoted, or nodejs-slim: still read. A place that names no version:
    // unknown, never a pass on what's left.
    writeFileSync(join(dir, ".github", "actions", "setup", "action.yml"), 'attrs=(nixpkgs#nodejs-slim_26)\n        node-version: "26"\n');
    assert.deepEqual(nodeMajors(dir).majors.sort(), [26, 26, 26, 28]);
    // A "node" script, or a commented-out pin, isn't a version.
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { node: "node 30" } }));
    writeFileSync(join(dir, "lib", "checks.nix"), "  # nodejs_30,\n  nodejs,\n");
    assert.deepEqual(nodeMajors(dir).missing, ["package.json's engines", "lib/checks.nix's Node"]);
    const r2 = nodejs(dir, index([["v28.0.1", "Mira"]]));
    assert.deepEqual(r2.observations, []);
    assert.match(r2.unknown[0].why, /lib\/checks\.nix's Node/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("actionlint labels: the file can go once the pinned actionlint passes the workflows without it (the workflow's probe)", () => {
  const none = repo({});
  const dir = repo({}, { ".github/actionlint.yaml": "self-hosted-runner:\n  labels:\n    - ubuntu-26.04\n" });
  try {
    assert.deepEqual(kinds(actionlintLabels(none, null)), ["tooling-ok actionlint-labels"], "no file: nothing to remove");
    assert.deepEqual(kinds(actionlintLabels(dir, "known")), ["tooling-outdated actionlint-labels"]);
    assert.match(actionlintLabels(dir, "known").observations[0].detail, /delete it.*closes this issue/s);
    assert.deepEqual(kinds(actionlintLabels(dir, "unknown")), ["tooling-ok actionlint-labels"]);
    for (const probe of [null, "error"]) {
      const r = actionlintLabels(dir, probe);
      assert.deepEqual(r.observations, [], `probe ${probe}: nothing written`);
      assert.equal(r.unknown.length, 1);
    }
  } finally {
    for (const d of [none, dir]) rmSync(d, { recursive: true, force: true });
  }
});

test("this repository: every place that pins Node reads, and its runs-on labels are found", () => {
  const root = join(import.meta.dirname, "..");
  const { majors, missing } = nodeMajors(root);
  assert.deepEqual(missing, []);
  assert.ok(majors.length >= 4 && majors.every((m) => m === majors[0]), majors.join(" "));
  const used = usedUbuntu(join(root, ".github", "workflows"));
  assert.ok(used.x64.length > 0 && used.arm.length > 0);
});

test("nixpkgsOverlay: empty is ok, unlisted names are outdated and sorted, bad probes are unknown", () => {
  assert.deepEqual(kinds(nixpkgsOverlay("[]")), ["tooling-ok nixpkgs-overlay"]);
  const out = nixpkgsOverlay(JSON.stringify(["boxcraft", "anicraft", "anicraft"]));
  assert.deepEqual(kinds(out), ["tooling-outdated nixpkgs-overlay"]);
  assert.equal(out.observations[0].version, "anicraft boxcraft");
  assert.match(out.observations[0].detail, /sameAsNixpkgs.*lib\/overlay\.nix.*README\.md/s);
  assert.deepEqual(out.unknown, []);

  for (const bad of [null, "", "   ", "{not json", JSON.stringify({ error: "boom" }), JSON.stringify([1]), JSON.stringify([""]), JSON.stringify({ a: 1 })]) {
    const r = nixpkgsOverlay(bad);
    assert.deepEqual(r.observations, [], `bad probe ${JSON.stringify(bad)} emits no observations`);
    assert.equal(r.unknown.length, 1);
    assert.equal(r.unknown[0].item, "nixpkgs-overlay");
  }
  const errRes = nixpkgsOverlay(JSON.stringify({ error: `  ${"x".repeat(400)}  ` }));
  assert.equal(errRes.observations.length, 0);
  assert.ok(errRes.unknown[0].why.length <= 305, "long error message is truncated");
  assert.match(errRes.unknown[0].why, /^x+\.\.\.$/);
});

test("inspectUpstreamRelease and formatUpstreamApps: filters releases, checks arches and signing, and keeps tags out of detail", async () => {
  const asset = (name: string, state = "uploaded") => ({ name, state });
  // Skips invalid payloads, drafts, prereleases, empty tags, non-tarball releases, and non-uploaded assets.
  assert.equal(inspectUpstreamRelease("a", null), null);
  assert.equal(inspectUpstreamRelease("a", { draft: true, prerelease: false, tag_name: "v1.0.0", assets: [asset("a-1.0.0-linux-x86_64.tar.gz")] }), null);
  assert.equal(inspectUpstreamRelease("a", { draft: false, prerelease: true, tag_name: "v1.0.0", assets: [asset("a-1.0.0-linux-x86_64.tar.gz")] }), null);
  assert.equal(inspectUpstreamRelease("a", { draft: false, prerelease: false, tag_name: "", assets: [asset("a-1.0.0-linux-x86_64.tar.gz")] }), null);
  assert.equal(inspectUpstreamRelease("a", { draft: false, prerelease: false, tag_name: "v1.0.0", assets: [asset("a-1.0.0-darwin-arm64.dmg")] }), null);
  assert.equal(inspectUpstreamRelease("a", { draft: false, prerelease: false, tag_name: "v1.0.0", assets: [asset("a-1.0.0-linux-x86_64.tar.gz", "starter")] }), null);

  // x86_64-only, aarch64-only, and both; signing states.
  const x64 = inspectUpstreamRelease("xcraft", {
    draft: false, prerelease: false, tag_name: "v0.1.0",
    assets: [asset("xcraft-0.1.0-linux-x86_64.tar.gz"), asset(MANIFEST), asset(SIGNATURE)],
  });
  assert.deepEqual(x64, { repo: "xcraft", tag: "v0.1.0", arches: ["x86_64"], hasManifest: true, hasSignature: true });

  const arm = inspectUpstreamRelease("armcraft", {
    draft: false, prerelease: false, tag_name: "v0.2.0",
    assets: [asset("armcraft-0.2.0-linux-aarch64.tar.gz"), asset(MANIFEST), asset(SIGNATURE, "starter")],
  });
  assert.deepEqual(arm, { repo: "armcraft", tag: "v0.2.0", arches: ["aarch64"], hasManifest: true, hasSignature: false });

  const both = inspectUpstreamRelease("bothcraft", {
    draft: false, prerelease: false, tag_name: "v1.0.0",
    assets: [asset("bothcraft-1.0.0-linux-x86_64.tar.gz"), asset("bothcraft-1.0.0-linux-aarch64.tar.gz"), asset(SIGNATURE)],
  });
  assert.deepEqual(both, { repo: "bothcraft", tag: "v1.0.0", arches: ["aarch64", "x86_64"], hasManifest: false, hasSignature: true });

  const unsigned = inspectUpstreamRelease("rawcraft", {
    draft: false, prerelease: false, tag_name: "v0.3.0",
    assets: [asset("rawcraft-0.3.0-linux-x86_64.tar.gz")],
  });
  assert.deepEqual(unsigned, { repo: "rawcraft", tag: "v0.3.0", arches: ["x86_64"], hasManifest: false, hasSignature: false });

  assert.deepEqual(kinds(formatUpstreamApps([])), ["tooling-ok upstream-apps"]);
  const formatted = formatUpstreamApps([x64!, arm!, both!, unsigned!]);
  assert.deepEqual(kinds(formatted), ["tooling-outdated upstream-apps"]);
  assert.equal(formatted.observations[0].version, "armcraft v0.2.0, bothcraft v1.0.0, rawcraft v0.3.0, xcraft v0.1.0");
  const detail = formatted.observations[0].detail;
  assert.doesNotMatch(detail, /v0\.1\.0|v0\.2\.0|v1\.0\.0|v0\.3\.0/, "tags are omitted from detail");
  assert.match(detail, /- https:\/\/github\.com\/storytold\/armcraft \(Linux tarballs: aarch64; missing SHA256SUMS\.txt\.asc\)/);
  assert.match(detail, /- https:\/\/github\.com\/storytold\/bothcraft \(Linux tarballs: aarch64, x86_64; missing SHA256SUMS\.txt\)/);
  assert.match(detail, /- https:\/\/github\.com\/storytold\/rawcraft \(Linux tarballs: x86_64; missing SHA256SUMS\.txt and SHA256SUMS\.txt\.asc\)/);
  assert.match(detail, /- https:\/\/github\.com\/storytold\/xcraft \(Linux tarballs: x86_64; signed\)/);

  // Quiet tag bump vs Changed: comment in issues.apply.
  const gh = new Fake();
  const t0 = Date.UTC(2026, 10, 20, 6), week = 7 * 86400_000;
  await issues.apply(formatUpstreamApps([{ repo: "newcraft", tag: "v0.1.0", arches: ["x86_64"], hasManifest: false, hasSignature: false }]).observations, gh, new Date(t0));
  assert.equal(gh.issueList.length, 1);
  assert.deepEqual(gh.issueList[0].comments, []);
  // Tag bump only: body updates quietly, no comment.
  await issues.apply(formatUpstreamApps([{ repo: "newcraft", tag: "v0.2.0", arches: ["x86_64"], hasManifest: false, hasSignature: false }]).observations, gh, new Date(t0 + week));
  assert.deepEqual(gh.issueList[0].comments, []);
  assert.match(gh.issueList[0].body, /newcraft v0\.2\.0/);
  // Signing changes: posts a Changed: comment.
  await issues.apply(formatUpstreamApps([{ repo: "newcraft", tag: "v0.2.1", arches: ["x86_64"], hasManifest: true, hasSignature: true }]).observations, gh, new Date(t0 + 2 * week));
  assert.equal(gh.issueList[0].comments!.length, 1);
  assert.match(gh.issueList[0].comments![0], /^Changed at ` newcraft v0\.2\.1 `:/);
  // Repo set changes: posts another Changed: comment.
  await issues.apply(formatUpstreamApps([
    { repo: "newcraft", tag: "v0.2.1", arches: ["x86_64"], hasManifest: true, hasSignature: true },
    { repo: "othercraft", tag: "v0.1.0", arches: ["aarch64"], hasManifest: true, hasSignature: true },
  ]).observations, gh, new Date(t0 + 3 * week));
  assert.equal(gh.issueList[0].comments!.length, 2);
  assert.match(gh.issueList[0].comments![1], /othercraft/);
});

test("upstreamApps: paginates, deduplicates, filters, handles 404, and fails closed on errors and limits", async () => {
  const mkRepo = (name: string, extra: Record<string, unknown> = {}) => ({ name, archived: false, disabled: false, fork: false, ...extra });
  const release = (name: string, tag: string) => ({
    draft: false, prerelease: false, tag_name: tag,
    assets: [
      { name: `${name}-${tag.slice(1)}-linux-x86_64.tar.gz`, state: "uploaded" },
      { name: MANIFEST, state: "uploaded" },
      { name: SIGNATURE, state: "uploaded" },
    ],
  });

  // Multi-page pagination with overlap, skipped repos, 404 repo, and a valid new app.
  const page1 = [
    mkRepo(SOURCES[0].repo), // tracked
    mkRepo([...EXCLUDED_UPSTREAM_APPS.keys()][0]), // excluded (craft-launcher)
    mkRepo("old-archived", { archived: true }),
    mkRepo("old-disabled", { disabled: true }),
    mkRepo("a-fork", { fork: true }),
    mkRepo("docs-only"), // 404 on /releases/latest
    mkRepo("newcraft"),
    ...Array.from({ length: 93 }, (_, i) => mkRepo(`skip-archived-${i}`, { archived: true })),
  ];
  const page2 = [
    mkRepo("newcraft"), // duplicate across pages
    mkRepo("secondcraft"),
  ];
  const probed: string[] = [];
  const okGet: GitHubGet = async (url) => {
    if (url === `${STORYTOLD_REPOS}&page=1`) return { status: 200, json: page1 };
    if (url === `${STORYTOLD_REPOS}&page=2`) return { status: 200, json: page2 };
    probed.push(url);
    if (url.endsWith("/docs-only/releases/latest")) return { status: 404, json: null };
    if (url.endsWith("/newcraft/releases/latest")) return { status: 200, json: release("newcraft", "v0.4.0") };
    if (url.endsWith("/secondcraft/releases/latest")) return { status: 200, json: { draft: false, prerelease: false, tag_name: "v1.0.0", assets: [] } };
    throw new Error(`unexpected url ${url}`);
  };
  const r = await upstreamApps(okGet);
  assert.deepEqual(r.unknown, []);
  assert.deepEqual(kinds(r), ["tooling-outdated upstream-apps"]);
  assert.equal(r.observations[0].version, "newcraft v0.4.0");
  assert.deepEqual(probed.sort(), [
    "https://api.github.com/repos/storytold/docs-only/releases/latest",
    "https://api.github.com/repos/storytold/newcraft/releases/latest",
    "https://api.github.com/repos/storytold/secondcraft/releases/latest",
  ]);

  // Org listing errors (thrown, non-200, non-array) -> unknown, never tooling-ok.
  for (const get of [
    async () => { throw new Error("HTTP 503"); },
    async () => ({ status: 500, json: null }),
    async () => ({ status: 200, json: { message: "not an array" } }),
  ] as GitHubGet[]) {
    const err = await upstreamApps(get);
    assert.deepEqual(err.observations, []);
    assert.equal(err.unknown.length, 1);
    assert.equal(err.unknown[0].item, "upstream-apps");
  }

  // Page-limit overflow: page maxRepoPages still returns 100 items -> unknown.
  const overflowPages = await upstreamApps(
    async () => ({ status: 200, json: Array.from({ length: 100 }, (_, i) => mkRepo(`arch-${i}`, { archived: true })) }),
    { maxRepoPages: 2 },
  );
  assert.deepEqual(overflowPages.observations, []);
  assert.match(overflowPages.unknown[0].why, /more than 2 pages/);

  // Probe-limit overflow: candidate count > maxReleaseProbes -> unknown.
  const overflowProbes = await upstreamApps(
    async () => ({ status: 200, json: [mkRepo("a"), mkRepo("b"), mkRepo("c")] }),
    { maxReleaseProbes: 2 },
  );
  assert.deepEqual(overflowProbes.observations, []);
  assert.match(overflowProbes.unknown[0].why, /exceed the release probe limit/);

  // Per-repo non-404 error fails fast via AbortController and emits no partial observations.
  let abortedCount = 0;
  let releaseBad!: () => void;
  const badReady = new Promise<void>((r) => { releaseBad = r; });
  const started: string[] = [];
  const failFast = await upstreamApps(
    async (url, signal) => {
      if (url.startsWith(STORYTOLD_REPOS)) {
        return { status: 200, json: [mkRepo("good"), mkRepo("slow1"), mkRepo("bad"), mkRepo("slow2"), mkRepo("never-reached")] };
      }
      started.push(url);
      if (url.endsWith("/good/releases/latest")) return { status: 200, json: release("good", "v1.0.0") };
      if (url.endsWith("/slow2/releases/latest")) {
        releaseBad();
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => { abortedCount++; reject(new Error("aborted")); }, { once: true });
        });
      }
      if (url.endsWith("/bad/releases/latest")) {
        await badReady;
        throw new Error("HTTP 403");
      }
      if (url.endsWith("/slow1/releases/latest")) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => { abortedCount++; reject(new Error("aborted")); }, { once: true });
        });
      }
      return { status: 404, json: null };
    },
    { concurrency: 3 },
  );
  assert.deepEqual(failFast.observations, []);
  assert.equal(failFast.unknown.length, 1);
  assert.match(failFast.unknown[0].why, /HTTP 403/);
  assert.equal(abortedCount, 2, "in-flight sibling probes received abort signal");
  assert.ok(!started.some((u) => u.endsWith("/never-reached/releases/latest")), "queued probe not started after failure");

  // Budget timeout -> unknown, and does not close an open upstream-apps issue.
  const timedOut = await upstreamApps(
    async (_url, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
    }),
    { budgetMs: 25 },
  );
  assert.deepEqual(timedOut.observations, []);
  assert.match(timedOut.unknown[0].why, /timed out/);

  // Malformed HTTP 200 release responses -> unknown (never tooling-ok), while
  // valid releases with empty assets remain non-qualifying (tooling-ok).
  for (const bad of [null, [], { tag_name: "v1.0.0" }, { assets: [] }]) {
    const malformed = await upstreamApps(async (url) => {
      if (url.startsWith(STORYTOLD_REPOS)) return { status: 200, json: [{ name: "newcraft" }] };
      return { status: 200, json: bad };
    });
    assert.deepEqual(malformed.observations, []);
    assert.equal(malformed.unknown.length, 1);
    assert.match(malformed.unknown[0].why, /expected a release object|missing tag_name or assets/);
  }
  const emptyAssets = await upstreamApps(async (url) => {
    if (url.startsWith(STORYTOLD_REPOS)) return { status: 200, json: [{ name: "newcraft" }] };
    return { status: 200, json: { tag_name: "v1.0.0", draft: false, prerelease: false, assets: [] } };
  });
  assert.deepEqual(emptyAssets.unknown, []);
  assert.deepEqual(kinds(emptyAssets), ["tooling-ok upstream-apps"]);

  const gh = new Fake();
  const t0 = Date.UTC(2026, 10, 20, 6);
  await issues.apply(r.observations, gh, new Date(t0));
  await issues.apply(timedOut.observations, gh, new Date(t0 + 7 * 86400_000));
  assert.deepEqual(gh.issueList.map((i) => i.state), ["open"]);
});

test("fetchGitHub: sends bearer token only to https://api.github.com, returns 404 cleanly, throws on other errors", async () => {
  const realFetch = globalThis.fetch;
  const oldGh = process.env.GH_TOKEN;
  const oldGithub = process.env.GITHUB_TOKEN;
  const calls: { url: string; headers: Record<string, string> }[] = [];
  process.env.GITHUB_TOKEN = "secret-token";
  delete process.env.GH_TOKEN;
  try {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      if (url.includes("/404")) return new Response("not found", { status: 404 });
      if (url.includes("/500")) return new Response("boom", { status: 500 });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const ok = await fetchGitHub("https://api.github.com/orgs/storytold/repos");
    assert.deepEqual(ok, { status: 200, json: { ok: true } });
    assert.equal(calls[0].headers.Authorization, "Bearer secret-token");

    await fetchGitHub("https://example.com/repos");
    assert.equal(calls[1].headers.Authorization, undefined);

    await fetchGitHub("http://api.github.com/repos");
    assert.equal(calls[2].headers.Authorization, undefined);

    await fetchGitHub("https://api.github.com:8443/repos");
    assert.equal(calls[3].headers.Authorization, undefined);

    assert.deepEqual(await fetchGitHub("https://api.github.com/repos/storytold/x/404"), { status: 404, json: null });
    await assert.rejects(() => fetchGitHub("https://api.github.com/repos/storytold/x/500"), /HTTP 500/);
  } finally {
    globalThis.fetch = realFetch;
    if (oldGithub === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = oldGithub;
    if (oldGh === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = oldGh;
  }
});

test("tooling: one observation per item across all 5 checks, or why it's unknown (failures leave open issues open)", async () => {
  const dir = repo({ "a.yml": wf("ubuntu-24.04", "ubuntu-24.04-arm") });
  const getText = async (url: string) => (url === RUNNER_IMAGES ? README : JSON.stringify([{ version: "v26.13.1", lts: "Lyra" }]));
  const emptyOrg: GitHubGet = async () => ({ status: 200, json: [] });
  try {
    const all = await tooling(dir, { actionlint: null, overlay: "[]" }, { getText, getGitHub: emptyOrg });
    assert.deepEqual(kinds(all).sort(), [
      "tooling-ok actionlint-labels",
      "tooling-ok nixpkgs-overlay",
      "tooling-ok nodejs",
      "tooling-ok upstream-apps",
      "tooling-outdated runner-image",
    ]);
    assert.deepEqual(all.unknown, []);

    const down = await tooling(
      dir,
      { actionlint: null, overlay: JSON.stringify({ error: "nix eval failed" }) },
      {
        getText: async (url) => { if (url === NODE_RELEASES) throw new Error("HTTP 503"); return README; },
        getGitHub: async () => { throw new Error("HTTP 502"); },
      },
    );
    assert.deepEqual(kinds(down).sort(), ["tooling-ok actionlint-labels", "tooling-outdated runner-image"]);
    assert.deepEqual(down.unknown.map((u) => u.item), ["nodejs", "nixpkgs-overlay", "upstream-apps"]);
    assert.equal(down.unknown[0].why, `${NODE_RELEASES}: HTTP 503`);

    // That week, issues.ts gets the script's observations: open issues for
    // unknown items stay open.
    const gh = new Fake();
    const t0 = Date.UTC(2026, 10, 20, 6);
    await issues.apply([
      obs("tooling-outdated", "nodejs", "28", "Node 28"),
      obs("tooling-outdated", "nixpkgs-overlay", "anicraft", "anicraft in nixpkgs"),
      obs("tooling-outdated", "upstream-apps", "newcraft v0.1.0", "- https://github.com/storytold/newcraft"),
    ], gh, new Date(t0));
    await issues.apply(down.observations, gh, new Date(t0 + 7 * 86400_000));
    assert.deepEqual(
      gh.issueList.filter((i) => !i.title.includes("runner-image")).map((i) => [i.title, i.state]),
      [
        ["tooling-outdated: nodejs", "open"],
        ["tooling-outdated: nixpkgs-overlay", "open"],
        ["tooling-outdated: upstream-apps", "open"],
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("issues: tooling-outdated opens one per item, and tooling-ok closes that item's", async () => {
  const gh = new Fake();
  const t0 = Date.UTC(2026, 10, 20, 6), week = 7 * 86400_000;
  await issues.apply([obs("tooling-outdated", "runner-image", "ubuntu-26.04", "GitHub offers ubuntu-26.04"), obs("tooling-outdated", "nodejs", "28", "Node 28")], gh, new Date(t0));
  assert.deepEqual(gh.issueList.map((i) => [i.title, i.state]), [["tooling-outdated: runner-image", "open"], ["tooling-outdated: nodejs", "open"]]);
  await issues.apply([obs("tooling-ok", "runner-image")], gh, new Date(t0 + week));
  assert.deepEqual(gh.issueList.map((i) => i.state), ["closed", "open"]);
});

// A path taken from `nix build --print-out-paths` is one path only if the
// installable names exactly one output: gnupg has four, and its `man` output
// came first, so `$gpg/bin/gpg` didn't exist.
test("workflows: each captured nixpkgs build names exactly one output", () => {
  const root = join(import.meta.dirname, "..");
  const files = readdirSync(join(root, ".github", "workflows")).map((f) => join(".github", "workflows", f));
  for (const a of readdirSync(join(root, ".github", "actions"))) {
    for (const f of readdirSync(join(root, ".github", "actions", a))) files.push(join(".github", "actions", a, f));
  }
  const bad: string[] = [];
  for (const f of files) {
    // Shell continuations joined, so a command split over lines is one.
    const text = readFileSync(join(root, f), "utf8").replace(/\\\n\s*/g, " ");
    for (const line of text.split("\n")) {
      if (!/\bnix\s+build\b.*--print-out-paths/.test(line)) continue;
      const found = [...line.matchAll(/nixpkgs#[\w.-]+(\^[\w,*]+)?/g)];
      // One installable, one output: two installables are two paths too.
      if (found.length > 1) bad.push(`${f}: ${found.map((m) => m[0]).join(" ")}`);
      for (const m of found) {
        if (!m[1] || !/^\^\w+$/.test(m[1])) bad.push(`${f}: ${m[0]}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});
