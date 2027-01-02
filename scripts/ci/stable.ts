// NixOS stable's legs, as in t3code-nix's stable.ts: the stable group (the
// snapshot's pins on nixpkgs-stable, legacyPackages.<system>.ci.stableChecks)
// and the stable-next group (the tree's pins on nixpkgs-stable,
// stableNextChecks), built apart from the default checks so nothing about
// NixOS stable can fail or delay them.
//
//   node stable.ts SET SYSTEM OUT_DIR --tree=TREE [--group=stable|next | --half=half1|half2] [--parent=TREE]
//   node stable.ts SET OUT_DIR --move-json
//
// Unpacks TREE (a tree in this repository's objects) and builds the group's
// checks. Writes OUT_DIR/stable-SET-SYSTEM-GROUP.json: {set, system, group,
// tree, complete, failed, equivalent, branch}, and the smokes' logs under
// OUT_DIR/smokes/stable-SET-SYSTEM-GROUP/.
//
// With --half (branch CI, and update runs' test and final stages), both
// groups' checks of that half (scripts/lib/parts.ts) are built together, so
// what the groups share is built once; one result per group, named
// stable-SET-SYSTEM-GROUP-HALF.json. merge-parts.ts combines the two halves
// into stable-SET-SYSTEM-GROUP.json for narrow.ts and publish (--move-json).
//
// The stable-next group also runs the equivalence step (for non-branch sets):
// with the snapshot moved to TREE's pins, every default check's derivation is
// unchanged, and the moved tree's stable checks are exactly the stable-next
// checks just built (same names, same derivations). With --half, each half
// checks the full stableChecks/stableNextChecks name sets and its own half's
// derivations, and the half without module-eval checks `checks.<system>`
// (recording equivalenceDefaults: true). Only then may publish move the
// snapshot (--move-json: stable-next passed, complete and equivalent, on both
// systems). Its evaluations run beside the build, one at a time: each takes a
// core and some 2.5 GB.
//
// With --parent (branch CI), `branch` lists the failures this commit
// introduces: those the parent's tree passes (or, when the parent's result is
// incomplete, every failure); branch CI fails on any.
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { movedTree } from "../lib/snapshot.ts";
import { readResult } from "../lib/result.ts";
import { partArg, STABLE_HALVES, stableHalf, type StableHalf } from "../lib/parts.ts";
import { SYSTEMS, tryRun, tryRunAsync, writeJson } from "../lib/util.ts";
import { CHECKS_APPLY, checksApply, drvInstallables, type Check } from "./test.ts";

export type Group = "stable" | "next";
export interface StableResult {
  set: string; system: string; group: Group; half?: StableHalf; tree?: string; complete: boolean; failed: string[];
  /** stable-next only: the equivalence step passed. */
  equivalent?: boolean; equivalence?: string; branch?: string[];
  /** The equivalence step couldn't be judged (an evaluation error): no
   * verdict on the move, retried. */
  equivalenceUnknown?: boolean;
  /** stable-next only: this result verified default-check (`checks.<system>`)
   * equivalence (or `moved === tree`). */
  equivalenceDefaults?: boolean;
}

export function unpack(tree: string): string {
  const dir = mkdtempSync(join(tmpdir(), "stable-"));
  const r = tryRun("sh", ["-c", `git archive "$1" | tar -x -C "$2"`, "sh", tree, dir]);
  if (r.status !== 0) throw new Error(`couldn't unpack ${tree}: ${r.stderr}`);
  return dir;
}

const GROUPS: Group[] = ["stable", "next"];
const attrOf = (group: Group) => (group === "stable" ? "stableChecks" : "stableNextChecks");
const prefixOf = (group: Group) => (group === "stable" ? "stable-" : "stable-next-");
export async function evaluate(src: string, attr: string, apply = CHECKS_APPLY): Promise<any> {
  const e = await tryRunAsync("nix", ["eval", "--json", `path:${src}#${attr}`, "--apply", apply], { timeout: 20 * 60_000 });
  if (e.status !== 0) {
    console.error(e.stderr);
    return null;
  }
  return JSON.parse(e.stdout);
}

/** The checks of a group that a half runs, by full name (its prefix
 * included), less the `-run` derivations. */
export const inHalf = (group: Group, names: string[], half: StableHalf) =>
  names.filter((n) => !n.endsWith("-run") && stableHalf(n.slice(prefixOf(group).length)) === half);

export interface StableNix {
  evaluate(src: string, attr: string, apply?: string): Promise<any>;
  /** True when the build was cut short (see test.ts). */
  build(checks: Check[]): Promise<boolean>;
  valid(path: string): boolean;
  forget(path: string): void;
}
const nix: StableNix = {
  evaluate,
  build: async (checks) => !!checks.length && !!(await tryRunAsync("nix", ["build", "--keep-going", "--no-link", "-L", ...drvInstallables(checks)],
    { inherit: true, timeout: 40 * 60_000 })).cut,
  valid: (p) => tryRun("nix-store", ["--check-validity", p]).status === 0,
  forget: (p) => { tryRun("nix-store", ["--delete", p]); },
};

/** Evaluate and build the groups' checks (a half's, when given) in one
 * build, and give each group its own result. When they don't evaluate
 * together, each runs alone: one group's error is never another's.
 * `beside` is given the evaluated groups as their build starts. */
export async function runGroups(src: string, set: string, system: string, groups: Group[], out: string | null = null, half?: StableHalf, n: StableNix = nix,
  beside?: (byGroup: Partial<Record<Group, Record<string, Check>>>, all?: Partial<Record<Group, string[]>>) => Promise<unknown> | void): Promise<StableResult[]> {
  const id = (group: Group) => ({ set, system, group, ...(half ? { half } : {}) });
  const unevaluated = async (): Promise<StableResult[]> => {
    if (groups.length === 1) return [{ ...id(groups[0]), complete: false, failed: [] }];
    const alone: StableResult[] = [];
    for (const g of groups) alone.push(...await runGroups(src, set, system, [g], out, half, n, g === "next" ? beside : undefined));
    return alone;
  };
  const attr = `legacyPackages.${system}.ci`;
  const each = (apply: (g: Group) => string) => `ci: { ${groups.map((g) => `${g} = (${apply(g)}) ci.${attrOf(g)};`).join(" ")} }`;
  // Only the names, then only this half's checks: the module's evaluation
  // takes most of a suite's.
  const only: Partial<Record<Group, string[]>> = {};
  let all: Record<Group, string[]> | null = null;
  if (half) {
    all = await n.evaluate(src, attr, each(() => "builtins.attrNames"));
    if (!all) return unevaluated();
    for (const g of groups) only[g] = inHalf(g, all[g], half);
  }
  const byGroup: Record<Group, Record<string, Check>> | null = await n.evaluate(src, attr, each((g) => (only[g] ? checksApply(only[g]) : CHECKS_APPLY)));
  if (!byGroup) return unevaluated();
  const checks: Record<string, Check> = Object.assign({}, ...groups.map((g) => byGroup[g]));
  const names = Object.keys(checks).filter((c) => !c.endsWith("-run")).sort();
  const building = n.build(names.map((c) => checks[c]));
  const meanwhile = beside?.(byGroup, all ?? undefined);
  await building;
  // Once more, rerunning a failed smoke itself (see test.ts).
  const missing = names.filter((c) => !n.valid(checks[c].out));
  // The rerun has the machine to itself.
  if (missing.length) await meanwhile;
  for (const c of missing) if (checks[`${c}-run`] && n.valid(checks[`${c}-run`].out)) n.forget(checks[`${c}-run`].out);
  // A build cut short (a timeout, a signal) leaves no verdict on what it
  // didn't build: incomplete, never failed.
  const cut = await n.build(missing.map((c) => checks[c]));
  const failedNow = names.filter((c) => !n.valid(checks[c].out));
  const incomplete = new Set(failedNow.filter((c) => cut || (checks[`${c}-run`] && !n.valid(checks[`${c}-run`].out))));
  return groups.map((group) => {
    const own = (c: string) => Object.hasOwn(byGroup[group], c);
    if (out) {
      for (const c of names.filter(own)) {
        const run = checks[`${c}-run`];
        if (!run || !n.valid(run.out)) continue;
        const dest = join(out, "smokes", `stable-${set}-${system}-${group}`, c);
        mkdirSync(dest, { recursive: true });
        cpSync(run.out, dest, { recursive: true, dereference: true });
      }
    }
    return { ...id(group), complete: ![...incomplete].some(own), failed: failedNow.filter((c) => own(c) && !incomplete.has(c)) };
  });
}

export interface Equivalence { equivalent: boolean; why: string; unknown?: boolean; defaultsChecked?: boolean }
export interface EquivalenceOpts { half?: StableHalf; allNext?: string[]; checkDefaults?: boolean }
/** The equivalence step (see the top); `next` is the stable-next checks as
 * evaluated for their build. */
export async function equivalence(tree: string, testedSrc: string, system: string, next: Record<string, Check>, n: Pick<StableNix, "evaluate"> = nix, opts?: EquivalenceOpts): Promise<Equivalence> {
  let moved: string;
  try {
    moved = movedTree(tree);
  } catch (e: any) {
    return { equivalent: false, why: e.message, unknown: true };
  }
  if (moved === tree) return { equivalent: true, why: "the snapshot already equals the tree's pins", defaultsChecked: true };
  const half = opts?.half;
  const checkDefaults = half ? (opts.checkDefaults ?? half !== stableHalf("module-eval")) : true;
  const movedSrc = unpack(moved);
  try {
    if (checkDefaults) {
      const before = await n.evaluate(testedSrc, `checks.${system}`);
      const after = await n.evaluate(movedSrc, `checks.${system}`);
      if (!before || !after) return { equivalent: false, why: "the default checks didn't evaluate", unknown: true };
      const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((c) => before[c]?.drv !== after[c]?.drv);
      if (changed.length) return { equivalent: false, why: `moving the snapshot changes default checks: ${changed.join(", ")}` };
    }
    let stable: Record<string, Check> | null;
    if (half) {
      if (!opts.allNext) return { equivalent: false, why: "the stable-next check names weren't evaluated", unknown: true };
      const movedAll: string[] | null = await n.evaluate(movedSrc, `legacyPackages.${system}.ci.stableChecks`, "builtins.attrNames");
      if (!movedAll) return { equivalent: false, why: "the stable checks didn't evaluate", unknown: true };
      const badNext = opts.allNext.filter((c) => !c.startsWith("stable-next-"));
      if (badNext.length) return { equivalent: false, why: `unexpected stable-next check names: ${badNext.join(", ")}` };
      const badMoved = movedAll.filter((c) => !c.startsWith("stable-"));
      if (badMoved.length) return { equivalent: false, why: `unexpected stable check names: ${badMoved.join(", ")}` };
      const nextSet = new Set(opts.allNext);
      const unpaired = opts.allNext.filter((c) => c.endsWith("-run") && !nextSet.has(c.slice(0, -4)));
      if (unpaired.length) return { equivalent: false, why: `unpaired -run stable-next checks: ${unpaired.join(", ")}` };
      const nextBare = new Set(opts.allNext.map((c) => c.slice("stable-next-".length)));
      const movedBare = new Set(movedAll.map((c) => c.slice("stable-".length)));
      const nameDiff = [...new Set([...nextBare, ...movedBare])].filter((c) => !nextBare.has(c) || !movedBare.has(c));
      if (nameDiff.length) return { equivalent: false, why: `the moved snapshot's stable checks aren't the tested stable-next ones: ${nameDiff.join(", ")}` };
      const movedMine = inHalf("stable", movedAll, half);
      stable = await n.evaluate(movedSrc, `legacyPackages.${system}.ci.stableChecks`, checksApply(movedMine));
    } else {
      stable = await n.evaluate(movedSrc, `legacyPackages.${system}.ci.stableChecks`);
    }
    if (!stable) return { equivalent: false, why: "the stable checks didn't evaluate", unknown: true };
    const bare = (o: Record<string, Check>, prefix: string) => new Map(Object.entries(o).map(([name, c]) => [name.slice(prefix.length), c.drv]));
    const a = bare(next, "stable-next-"), b = bare(stable, "stable-");
    const differ = [...new Set([...a.keys(), ...b.keys()])].filter((c) => a.get(c) !== b.get(c));
    return differ.length
      ? { equivalent: false, why: `the moved snapshot's stable checks aren't the tested stable-next ones: ${differ.join(", ")}` }
      : {
        equivalent: true,
        why: checkDefaults
          ? "moving the snapshot changes no default check, and gives exactly the tested stable-next checks"
          : `the moved snapshot's ${half} stable checks are exactly the tested stable-next ones`,
        ...(checkDefaults ? { defaultsChecked: true } : {}),
      };
  } finally {
    rmSync(movedSrc, { recursive: true, force: true });
  }
}

/** The failures a branch introduces: an incomplete result is one in
 * itself; a failure the parent shares (complete) isn't the branch's. */
export function regressions(ours: StableResult, parent: StableResult | null): string[] {
  if (!ours.complete) return ["(incomplete)"];
  if (!parent || !parent.complete) return ours.failed;
  return ours.failed.filter((f) => !parent.failed.includes(f));
}

/** publish's MOVE_JSON from the stable results of the set it publishes, all
 * of the given tree: whether the snapshot moves, and the stable group's own
 * outcome. */
export function moveOf(dir: string, set: string, tree: string | null = null, log = console.error): { move: boolean; reason: string; stable: "pass" | "fail" | "incomplete"; stableFailed: string[]; decided: boolean } {
  const files = new Set(readdirSync(dir));
  const of = (group: Group) => SYSTEMS.map((system) => {
    const file = `stable-${set}-${system}-${group}.json`;
    if (!files.has(file)) return null;
    const r = readResult<StableResult>(dir, file, { set, system, group, half: undefined }, log);
    return tree && r?.tree !== tree ? null : r;
  });
  const snap = of("stable");
  const stableFailed = snap.flatMap((r) => (r?.complete ? r.failed.map((f) => `${f} (${r.system})`) : []));
  const stable = snap.some((r) => !r || !r.complete) ? "incomplete" : stableFailed.length ? "fail" : "pass";
  const next = of("next");
  // `decided`: stable-next's results were complete, so a move that didn't
  // happen won't happen for this tree on a retry either.
  const base = { stable, stableFailed, decided: true } as const;
  if (next.some((r) => !r || !r.complete)) return { move: false, reason: "stable-next's results are incomplete", ...base, decided: false };
  const failed = next.flatMap((r) => r!.failed.map((f) => `${f} (${r!.system})`));
  if (failed.length) return { move: false, reason: `stable-next failed: ${failed.join(", ")}`, ...base };
  const notEq = next.filter((r) => !r!.equivalent);
  if (notEq.length) return { move: false, reason: `the equivalence step didn't pass: ${notEq.map((r) => `${r!.system}: ${r!.equivalence ?? "not run"}`).join("; ")}`, ...base,
    decided: notEq.every((r) => r!.equivalence !== undefined && !r!.equivalenceUnknown) };
  // The snapshot moves to exactly what stable-next tested: that's its state.
  return { move: true, reason: "stable-next passed, and the move is equivalent, on both systems", stable: "pass", stableFailed: [], decided: true };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const pos = argv.filter((a) => !a.startsWith("--"));
  if (argv.includes("--move-json")) {
    const [set, out] = pos;
    console.log(JSON.stringify(moveOf(out, set, argv.find((a) => a.startsWith("--tree="))?.slice(7) ?? null)));
    process.exit(0);
  }
  const [set, system, out] = pos;
  const tree = argv.find((a) => a.startsWith("--tree="))?.slice(7);
  const groupArg = argv.find((a) => a.startsWith("--group="))?.slice(8);
  const half = partArg(argv, STABLE_HALVES, "--half");
  // --half always runs both groups (each half's result carries `half` and
  // merge-parts.ts combines the two halves into the whole-group file).
  if (!set || !system || !out || !tree || ![undefined, ...GROUPS].includes(groupArg as Group) || (half && groupArg)) {
    console.error("usage: stable.ts SET SYSTEM OUT_DIR --tree=TREE [--group=stable|next | --half=half1|half2] [--parent=TREE]");
    process.exit(2);
  }
  const groups: Group[] = half ? GROUPS : [(groupArg ?? "stable") as Group];
  mkdirSync(out, { recursive: true });
  const parent = argv.find((a) => a.startsWith("--parent="))?.slice(9);
  const src = unpack(tree);
  let code = 1;
  // Stays null when the stable-next checks don't evaluate.
  const step: { equivalence: Promise<Equivalence> | null } = { equivalence: null };
  const beside = groups.includes("next") && set !== "branch"
    ? (byGroup: Partial<Record<Group, Record<string, Check>>>, all?: Partial<Record<Group, string[]>>) => {
      if (!byGroup.next) return;
      step.equivalence = equivalence(tree, src, system, byGroup.next, nix, half ? { half, allNext: all?.next } : undefined);
      // Its error is thrown where it's awaited, never mid-build.
      return step.equivalence.catch(() => {});
    }
    : undefined;
  try {
    const ours: StableResult[] = (await runGroups(src, set, system, groups, out, half, nix, beside)).map((r) => ({ ...r, tree }));
    let theirs: StableResult[] | null = null;
    const compare = ours.filter((r) => r.failed.length || !r.complete).map((r) => r.group);
    if (parent && compare.length) {
      const psrc = unpack(parent);
      try { theirs = await runGroups(psrc, "parent", system, compare, null, half); } finally { rmSync(psrc, { recursive: true, force: true }); }
    }
    for (const r of ours) {
      const { group } = r;
      if (group === "next" && set !== "branch") {
        const eq = await step.equivalence ?? { equivalent: false, why: "the stable checks didn't evaluate", unknown: true };
        r.equivalent = eq.equivalent;
        r.equivalence = eq.why;
        if (eq.unknown) r.equivalenceUnknown = true;
        if (eq.defaultsChecked) r.equivalenceDefaults = true;
      }
      if (parent) r.branch = regressions(r, theirs?.find((t) => t.group === group) ?? null);
      writeJson(join(out, `stable-${set}-${system}-${group}${half ? `-${half}` : ""}.json`), r);
      console.log(`NixOS ${group === "stable" ? "stable" : "stable-next"} ${system}${half ? ` (${half})` : ""}: ${r.complete ? `${r.failed.length} failed` : "incomplete"}${r.equivalence ? `; ${r.equivalence}` : ""}`);
    }
    code = ours.every((r) => r.complete) ? 0 : 1;
  } finally {
    await step.equivalence?.catch(() => {});
    rmSync(src, { recursive: true, force: true });
  }
  process.exit(code);
}
