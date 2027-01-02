// The weekly check of the project's own CI tooling (tooling.yml): what no
// other update covers. The flake's input (nixpkgs, and with it actionlint,
// zizmor, shellcheck and the rest of the CI's Nix tools) moves with the
// update runs, and the pinned actions (Nix's installer among them) with
// Dependabot. Left are:
//   runner-image       a newer GitHub-hosted Ubuntu image (not a preview)
//                      than any runs-on label in the workflows, x64 and arm
//                      apart
//   nodejs             a newer Node LTS line than the Node CI installs
//                      (the setup action, lib/checks.nix) or package.json's
//                      engines ask for
//   actionlint-labels  .github/actionlint.yaml names runner labels for an
//                      actionlint that didn't know them: the pinned one now
//                      does, so the file can go
//   nixpkgs-overlay    the pinned nixpkgs now packages storytold apps that
//                      aren't in sameAsNixpkgs in lib/overlay.nix yet
//   upstream-apps      new public storytold repositories publishing Linux
//                      tarball releases that aren't in shared/sources.ts
//                      (or EXCLUDED_UPSTREAM_APPS) yet
//
//   node tooling.ts [--actionlint-probe FILE] [--overlay-probe FILE]
//   node tooling.ts [ACTIONLINT_PROBE_RESULT]
//
// Prints {observations, unknown}: tooling-outdated (package: the item) when
// there's something to do, tooling-ok (closing it) when there isn't, for
// issues.ts; and for each item it couldn't decide, why (nothing opens or
// closes for it; the workflow then fails, so a check that stops working
// shows).
// --actionlint-probe: a file the workflow writes: "known" (the pinned
// actionlint passes the workflows without the config), "unknown" (it fails
// on runner labels only) or anything else (it failed otherwise).
// --overlay-probe: a JSON file the workflow writes from an offline nix eval:
// an array of unlisted storytold package names in pinned nixpkgs, or
// {"error": "..."} when evaluation failed.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ARCH, MANIFEST, OWNER, SIGNATURE, SOURCES } from "../../shared/sources.ts";
import { ROOT, UA } from "../lib/util.ts";
import { obs, type Observation } from "../update.ts";

export const RUNNER_IMAGES = "https://raw.githubusercontent.com/actions/runner-images/main/README.md";
export const NODE_RELEASES = "https://nodejs.org/dist/index.json";
export const STORYTOLD_REPOS = `https://api.github.com/orgs/${OWNER}/repos?type=public&per_page=100`;
export const EXCLUDED_UPSTREAM_APPS: ReadonlyMap<string, string> = new Map([
  ["craft-launcher", "installs Flatpaks/AppImages beside Nix apps (pkgs/doctor/doctor.sh warns against it)"],
]);
export const MAX_REPO_PAGES = 10;
export const MAX_RELEASE_PROBES = 200;
export const UPSTREAM_CONCURRENCY = 5;
export const UPSTREAM_BUDGET_MS = 120_000;

export interface GitHubResponse { status: number; json: unknown }
export type GitHubGet = (url: string, signal?: AbortSignal) => Promise<GitHubResponse>;
export interface UpstreamApp { repo: string; tag: string; arches: string[]; hasManifest: boolean; hasSignature: boolean }
export interface ToolingProbes { actionlint?: string | null; overlay?: string | null }
export interface ToolingDeps { getText?: (url: string) => Promise<string>; getGitHub?: GitHubGet }
export interface UpstreamAppsOptions {
  tracked?: ReadonlySet<string>;
  excluded?: ReadonlyMap<string, string>;
  maxRepoPages?: number;
  maxReleaseProbes?: number;
  concurrency?: number;
  budgetMs?: number;
}

/** One attempt with a time limit: a source that's down is unknown this
 * week, never a reason to hold the job. */
export async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/** One GitHub API GET with a time limit; returns { status: 404, json: null }
 * on HTTP 404 and throws on any other non-2xx, network/timeout/abort error,
 * or invalid JSON. Authorization is sent only to https://api.github.com. */
export async function fetchGitHub(url: string, signal?: AbortSignal): Promise<GitHubResponse> {
  const parsed = new URL(url);
  const headers: Record<string, string> = {
    "User-Agent": UA,
    Accept: "application/vnd.github+json",
  };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token && parsed.origin === "https://api.github.com") {
    headers.Authorization = `Bearer ${token}`;
  }
  const timeout = AbortSignal.timeout(30_000);
  const reqSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const res = await fetch(url, { headers, signal: reqSignal });
  if (res.status === 404) {
    await res.body?.cancel();
    return { status: 404, json: null };
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`HTTP ${res.status}`);
  }
  return { status: res.status, json: await res.json() };
}

export interface Result { observations: Observation[]; unknown: { item: string; why: string }[] }
type Arch = "x64" | "arm";
const archOf = (arm: string | undefined): Arch => (arm ? "arm" : "x64");
const label = (v: number, arch: Arch) => `ubuntu-${v.toFixed(2)}${arch === "arm" ? "-arm" : ""}`;

/** Every Ubuntu runs-on label the workflows use (comments left out), by
 * architecture: the oldest decides. */
export function usedUbuntu(workflowsDir: string): Record<Arch, number[]> {
  const used: Record<Arch, number[]> = { x64: [], arm: [] };
  for (const f of readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f))) {
    const text = readFileSync(join(workflowsDir, f), "utf8").split("\n").map((l) => l.replace(/(^|\s)#.*$/, "")).join("\n");
    for (const m of text.matchAll(/\bubuntu-(\d{2}\.\d{2})(-arm)?\b/g)) used[archOf(m[2])].push(Number(m[1]));
  }
  return used;
}

/** The newest Ubuntu image GitHub offers per architecture: the YAML Label
 * column of the README's Available Images table, rows marked preview or
 * beta left out. Null for an architecture the table doesn't show. */
export function offeredUbuntu(readme: string): Record<Arch, number | null> {
  const offered: Record<Arch, number | null> = { x64: null, arm: null };
  const lines = readme.split("\n");
  const head = lines.findIndex((l) => l.startsWith("|") && /\|\s*YAML Label\s*\|/i.test(l));
  if (head < 0) return offered;
  const col = lines[head].split("|").findIndex((c) => /YAML Label/i.test(c));
  for (const row of lines.slice(head + 2)) {
    if (!row.startsWith("|")) break;
    if (/preview|beta/i.test(row)) continue;
    for (const m of (row.split("|")[col] ?? "").matchAll(/`ubuntu-(\d{2}\.\d{2})(-arm)?`/g)) {
      const a = archOf(m[2]), v = Number(m[1]);
      offered[a] = Math.max(offered[a] ?? v, v);
    }
  }
  return offered;
}

export function runnerImage(workflowsDir: string, readme: string): Result {
  const used = usedUbuntu(workflowsDir), offered = offeredUbuntu(readme);
  const behind: { target: string; text: string }[] = [], unknown: Result["unknown"] = [];
  for (const arch of ["x64", "arm"] as const) {
    if (!used[arch].length) continue;
    const newest = offered[arch];
    if (newest === null) { unknown.push({ item: "runner-image", why: `the README's table shows no ${arch} Ubuntu image` }); continue; }
    const old = [...new Set(used[arch].filter((v) => v < newest))].sort((a, b) => a - b);
    if (old.length) behind.push({ target: label(newest, arch), text: `${label(newest, arch)} (the workflows use ${old.map((v) => label(v, arch)).join(", ")})` });
  }
  if (unknown.length) return { observations: [], unknown };
  return {
    observations: [behind.length
      ? obs("tooling-outdated", "runner-image", behind.map((b) => b.target).join(" "),
        `GitHub offers ${behind.map((b) => b.text).join(" and ")}: move every workflow's runs-on to it (https://github.com/actions/runner-images#available-images).`)
      : obs("tooling-ok", "runner-image")],
    unknown: [],
  };
}

/** The Node majors the project is on, from every place that pins one:
 * package.json's engines floor, the setup action's nixpkgs#nodejs_N (or
 * nodejs-slim_N) and setup-node version, lib/checks.nix's nodejs_N. The
 * oldest decides; a place that's there but names no version is a reason the
 * check can't decide (never a silent pass). */
export function nodeMajors(root: string): { majors: number[]; missing: string[] } {
  // Comment lines left out (YAML's and Nix's #).
  const read = (p: string) => (existsSync(join(root, p)) ? readFileSync(join(root, p), "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n") : null);
  let engines: string | null = null;
  try { engines = String(JSON.parse(readFileSync(join(root, "package.json"), "utf8"))?.engines?.node ?? ""); } catch { /* no file or no JSON */ }
  const sources: [string, string | null, RegExp][] = [
    ["package.json's engines", engines, /^[^0-9]*(\d+)/g],
    ["the setup action's nixpkgs Node", read(".github/actions/setup/action.yml"), /nodejs(?:-slim)?_(\d+)/g],
    ["the setup action's setup-node version", read(".github/actions/setup/action.yml"), /node-version:\s*["']?(\d+)/g],
    ["lib/checks.nix's Node", read("lib/checks.nix"), /nodejs(?:-slim)?_(\d+)/g],
  ];
  const majors: number[] = [], missing: string[] = [];
  for (const [name, text, re] of sources) {
    const found = text === null ? [] : [...text.matchAll(re)].map((m) => Number(m[1]));
    if (found.length) majors.push(...found);
    else missing.push(name);
  }
  return { majors, missing };
}

export function nodejs(root: string, index: string): Result {
  const { majors: ours, missing } = nodeMajors(root);
  if (missing.length) return { observations: [], unknown: [{ item: "nodejs", why: `no Node version found in ${missing.join(", ")}` }] };
  let list: unknown;
  try { list = JSON.parse(index); } catch { list = null; }
  // An LTS line: a release that carries its LTS name.
  const lts = Array.isArray(list)
    ? list.filter((r: any) => typeof r?.lts === "string" && typeof r?.version === "string").map((r: any) => Number(/^v(\d+)\./.exec(r.version)?.[1])).filter(Number.isFinite)
    : [];
  if (!lts.length) return { observations: [], unknown: [{ item: "nodejs", why: "nodejs.org's index lists no LTS release" }] };
  const newest = Math.max(...lts), oldest = Math.min(...ours);
  return {
    observations: [newest > oldest
      ? obs("tooling-outdated", "nodejs", String(newest),
        `Node ${newest} is an LTS line; the project is on Node ${[...new Set(ours)].sort((a, b) => a - b).join(", ")}: package.json's engines, the setup action (nixpkgs#nodejs_N and setup-node's node-version) and lib/checks.nix's nodejs_N. Move them all to ${newest} once nixpkgs has nodejs_${newest}.`)
      : obs("tooling-ok", "nodejs", String(oldest))],
    unknown: [],
  };
}

export function actionlintLabels(root: string, probe: string | null): Result {
  // Without the file there's nothing to remove (and an old issue closes).
  if (!existsSync(join(root, ".github", "actionlint.yaml"))) return { observations: [obs("tooling-ok", "actionlint-labels")], unknown: [] };
  if (probe !== "known" && probe !== "unknown") return { observations: [], unknown: [{ item: "actionlint-labels", why: `the actionlint probe gave ${probe === null ? "no result" : "an error"}` }] };
  return {
    observations: [probe === "known"
      ? obs("tooling-outdated", "actionlint-labels", null,
        "The pinned actionlint passes the workflows without .github/actionlint.yaml now: delete it, and in lib/checks.nix the unit check's copy of it and its -config-file arguments. The next weekly check then finds no file and closes this issue.")
      : obs("tooling-ok", "actionlint-labels")],
    unknown: [],
  };
}

export function nixpkgsOverlay(probe: string | null): Result {
  const fail = (why: string): Result => ({ observations: [], unknown: [{ item: "nixpkgs-overlay", why }] });
  if (probe === null || !probe.trim()) return fail("the nixpkgs overlay probe gave no result");
  let parsed: unknown;
  try {
    parsed = JSON.parse(probe);
  } catch (e: unknown) {
    return fail(`the nixpkgs overlay probe returned invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof (parsed as Record<string, unknown>).error === "string") {
    const msg = ((parsed as Record<string, unknown>).error as string).trim();
    const short = msg.length > 300 ? `${msg.slice(0, 300)}...` : msg;
    return fail(short || "the nixpkgs overlay probe failed");
  }
  if (!Array.isArray(parsed) || !parsed.every((x): x is string => typeof x === "string" && x.trim().length > 0)) {
    return fail("the nixpkgs overlay probe did not return a list of package names");
  }
  const names = [...new Set(parsed)].sort();
  return {
    observations: [names.length
      ? obs("tooling-outdated", "nixpkgs-overlay", names.join(" "),
        `The pinned nixpkgs now packages these ${OWNER} apps: ${names.join(", ")}. Add them to sameAsNixpkgs in lib/overlay.nix (and update README.md).`)
      : obs("tooling-ok", "nixpkgs-overlay")],
    unknown: [],
  };
}

export function inspectUpstreamRelease(repo: string, release: unknown): UpstreamApp | null {
  if (!release || typeof release !== "object" || Array.isArray(release)) return null;
  const r = release as Record<string, unknown>;
  if (r.draft === true || r.prerelease === true) return null;
  if (typeof r.tag_name !== "string" || !r.tag_name.trim()) return null;
  if (!Array.isArray(r.assets)) return null;
  const uploaded: string[] = [];
  for (const a of r.assets) {
    if (a && typeof a === "object" && (a as Record<string, unknown>).state === "uploaded" && typeof (a as Record<string, unknown>).name === "string") {
      uploaded.push((a as Record<string, unknown>).name as string);
    }
  }
  const arches = [...new Set(Object.values(ARCH))]
    .filter((arch) => uploaded.some((name) => name.endsWith(`-linux-${arch}.tar.gz`)))
    .sort();
  if (!arches.length) return null;
  const names = new Set(uploaded);
  return {
    repo,
    tag: r.tag_name,
    arches,
    hasManifest: names.has(MANIFEST),
    hasSignature: names.has(SIGNATURE),
  };
}

export function formatUpstreamApps(apps: UpstreamApp[]): Result {
  const sorted = [...apps].sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0));
  if (!sorted.length) return { observations: [obs("tooling-ok", "upstream-apps")], unknown: [] };
  const version = sorted.map((a) => `${a.repo} ${a.tag}`).join(", ");
  const lines = sorted.map((a) => {
    const signing = a.hasManifest && a.hasSignature ? "signed"
      : a.hasManifest ? `missing ${SIGNATURE}`
      : a.hasSignature ? `missing ${MANIFEST}`
      : `missing ${MANIFEST} and ${SIGNATURE}`;
    return `- https://github.com/${OWNER}/${a.repo} (Linux tarballs: ${a.arches.join(", ")}; ${signing})`;
  });
  const detail = [
    `New public ${OWNER} repositories with Linux tarball releases (not in shared/sources.ts or EXCLUDED_UPSTREAM_APPS):`,
    ...lines,
  ].join("\n");
  return { observations: [obs("tooling-outdated", "upstream-apps", version, detail)], unknown: [] };
}

export async function upstreamApps(getGitHub: GitHubGet = fetchGitHub, opts: UpstreamAppsOptions = {}): Promise<Result> {
  const tracked = opts.tracked ?? new Set(SOURCES.map((s) => s.repo));
  const excluded = opts.excluded ?? EXCLUDED_UPSTREAM_APPS;
  const maxRepoPages = opts.maxRepoPages ?? MAX_REPO_PAGES;
  const maxReleaseProbes = opts.maxReleaseProbes ?? MAX_RELEASE_PROBES;
  const concurrency = Math.max(1, opts.concurrency ?? UPSTREAM_CONCURRENCY);
  const budgetMs = opts.budgetMs ?? UPSTREAM_BUDGET_MS;

  const fail = (why: string): Result => ({ observations: [], unknown: [{ item: "upstream-apps", why }] });
  const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`upstream-apps timed out after ${budgetMs} ms`));
  }, budgetMs);

  const call = (url: string): Promise<GitHubResponse> => {
    if (controller.signal.aborted) return Promise.reject(controller.signal.reason ?? new Error("aborted"));
    return new Promise<GitHubResponse>((resolve, reject) => {
      const onAbort = () => reject(controller.signal.reason ?? new Error("aborted"));
      controller.signal.addEventListener("abort", onAbort, { once: true });
      getGitHub(url, controller.signal).then(
        (v) => { controller.signal.removeEventListener("abort", onAbort); resolve(v); },
        (e) => { controller.signal.removeEventListener("abort", onAbort); reject(e); },
      );
    });
  };

  try {
    const seen = new Set<string>();
    const candidates: string[] = [];
    let finishedPages = false;
    for (let page = 1; page <= maxRepoPages; page++) {
      const url = `${STORYTOLD_REPOS}&page=${page}`;
      let res: GitHubResponse;
      try {
        res = await call(url);
      } catch (e) {
        return fail(timedOut ? `upstream-apps timed out after ${budgetMs} ms` : `${url}: ${errMsg(e)}`);
      }
      if (res.status !== 200) return fail(`${url}: HTTP ${res.status}`);
      if (!Array.isArray(res.json)) return fail(`${url}: expected a JSON array`);
      for (const item of res.json) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return fail(`${url}: invalid repository entry`);
        const r = item as Record<string, unknown>;
        if (typeof r.name !== "string" || !r.name) return fail(`${url}: repository entry missing name`);
        if (seen.has(r.name)) continue;
        seen.add(r.name);
        if (r.archived === true || r.disabled === true || r.fork === true) continue;
        if (tracked.has(r.name) || excluded.has(r.name)) continue;
        candidates.push(r.name);
      }
      if (res.json.length < 100) {
        finishedPages = true;
        break;
      }
    }
    if (!finishedPages) return fail(`${OWNER} has more than ${maxRepoPages} pages of public repositories`);
    if (candidates.length > maxReleaseProbes) {
      return fail(`${candidates.length} candidate repositories exceed the release probe limit (${maxReleaseProbes})`);
    }

    const found: UpstreamApp[] = [];
    let next = 0;
    let failure: string | null = null;
    const worker = async () => {
      while (!failure && !controller.signal.aborted) {
        const i = next++;
        if (i >= candidates.length) return;
        const repo = candidates[i];
        const url = `https://api.github.com/repos/${OWNER}/${encodeURIComponent(repo)}/releases/latest`;
        try {
          const res = await call(url);
          if (res.status === 404) continue;
          if (res.status !== 200) {
            failure ??= `${url}: HTTP ${res.status}`;
            controller.abort(new Error(failure));
            return;
          }
          const rel = res.json;
          if (!rel || typeof rel !== "object" || Array.isArray(rel)) {
            failure ??= `${url}: expected a release object`;
            controller.abort(new Error(failure));
            return;
          }
          const rec = rel as Record<string, unknown>;
          if (typeof rec.tag_name !== "string" || !rec.tag_name.trim() || !Array.isArray(rec.assets)) {
            failure ??= `${url}: release missing tag_name or assets`;
            controller.abort(new Error(failure));
            return;
          }
          const app = inspectUpstreamRelease(repo, rec);
          if (app) found.push(app);
        } catch (e) {
          failure ??= timedOut ? `upstream-apps timed out after ${budgetMs} ms` : `${url}: ${errMsg(e)}`;
          controller.abort(new Error(failure));
          return;
        }
      }
    };
    const workers = Math.min(concurrency, candidates.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
    if (failure || controller.signal.aborted) {
      return fail(failure ?? (timedOut ? `upstream-apps timed out after ${budgetMs} ms` : errMsg(controller.signal.reason)));
    }
    return formatUpstreamApps(found);
  } finally {
    clearTimeout(timer);
  }
}

export async function tooling(
  root = ROOT,
  probes: ToolingProbes | string | null = {},
  depsOrGet?: ToolingDeps | ((url: string) => Promise<string>),
): Promise<Result> {
  const { actionlint = null, overlay = null }: ToolingProbes =
    typeof probes === "string" || probes === null ? { actionlint: probes } : probes;
  const { getText = fetchText, getGitHub = fetchGitHub }: ToolingDeps =
    typeof depsOrGet === "function" ? { getText: depsOrGet } : (depsOrGet ?? {});

  const out: Result = { observations: [], unknown: [] };
  const add = (r: Result) => { out.observations.push(...r.observations); out.unknown.push(...r.unknown); };
  const read = async (item: string, url: string, then: (text: string) => Result) => {
    try { add(then(await getText(url))); } catch (e: any) { out.unknown.push({ item, why: `${url}: ${e?.message ?? e}` }); }
  };
  await read("runner-image", RUNNER_IMAGES, (t) => runnerImage(join(root, ".github", "workflows"), t));
  await read("nodejs", NODE_RELEASES, (t) => nodejs(root, t));
  add(actionlintLabels(root, actionlint));
  add(nixpkgsOverlay(overlay));
  add(await upstreamApps(getGitHub));
  return out;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    strict: true,
    allowPositionals: true,
    options: {
      "actionlint-probe": { type: "string" },
      "overlay-probe": { type: "string" },
    },
  });
  const readProbe = (file: string | undefined) => (file && existsSync(file) ? readFileSync(file, "utf8").trim() : null);
  const actionlint = readProbe(values["actionlint-probe"] ?? positionals[0]);
  const overlay = readProbe(values["overlay-probe"]);
  console.log(JSON.stringify(await tooling(ROOT, { actionlint, overlay }), null, 2));
}
