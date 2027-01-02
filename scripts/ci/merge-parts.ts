// The parts' results as the whole suite's, as in t3code-nix: the jobs after
// the tests read one result per set and system. For each set and system run
// in parts (result-SET-SYSTEM-PART.json), writes result-SET-SYSTEM.json:
// complete only when every part's file is there and complete; failed and
// drvs the union. For each NixOS-stable set, system and group run in halves
// (stable-SET-SYSTEM-GROUP-HALF.json), writes stable-SET-SYSTEM-GROUP.json
// (with `half` omitted). A set or group run whole (narrowing) is left as it is.
//
//   node merge-parts.ts RESULTS_DIR
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STABLE_HALVES, TEST_PARTS, type StableHalf } from "../lib/parts.ts";
import { readResult } from "../lib/result.ts";
import type { Group, StableResult } from "./stable.ts";
import type { Result } from "./test.ts";

const PART = new RegExp(`^result-(.+)-(x86_64-linux|aarch64-linux)-(${TEST_PARTS.join("|")})\\.json$`);
const STABLE_HALF = new RegExp(`^stable-(.+)-(x86_64-linux|aarch64-linux)-(stable|next)-(${STABLE_HALVES.join("|")})\\.json$`);

export function merge(dir: string, log = console.error): string[] {
  const groups = new Map<string, Map<string, Result | null>>();
  const stableGroups = new Map<string, Map<StableHalf, StableResult | null>>();
  for (const f of readdirSync(dir)) {
    const m = PART.exec(f);
    if (m) {
      const key = `${m[1]}\0${m[2]}`;
      if (!groups.has(key)) groups.set(key, new Map());
      groups.get(key)!.set(m[3], readResult<Result>(dir, f, { set: m[1], system: m[2], part: m[3] }, log));
      continue;
    }
    const sm = STABLE_HALF.exec(f);
    if (!sm) continue;
    const [, set, system, group, half] = sm;
    const key = `${set}\0${system}\0${group}`;
    if (!stableGroups.has(key)) stableGroups.set(key, new Map());
    const raw = readResult<StableResult>(dir, f, { set, system, group, half }, log);
    const valid = raw && typeof raw.complete === "boolean"
      && Array.isArray(raw.failed) && raw.failed.every((x) => typeof x === "string")
      ? raw : null;
    if (raw && !valid) log(`${f}: malformed stable result; counting it as missing`);
    stableGroups.get(key)!.set(half as StableHalf, valid);
  }
  const written: string[] = [];
  for (const [key, parts] of groups) {
    const [set, system] = key.split("\0");
    const missing = TEST_PARTS.filter((p) => !parts.get(p));
    const all = [...parts.values()].filter((r): r is Result => !!r);
    const trees = new Set(all.map((r) => r.tree));
    const merged: Result = {
      set, system, part: null,
      // Every part tested the same tree.
      tree: trees.size === 1 ? [...trees][0] : "",
      complete: missing.length === 0 && all.every((r) => r.complete) && trees.size === 1,
      incomplete: [...new Set(all.flatMap((r) => r.incomplete ?? []))].sort(),
      checked: [...new Set(all.flatMap((r) => r.checked))].sort(),
      failed: [...new Set(all.flatMap((r) => r.failed))].sort(),
      drvs: Object.assign({}, ...all.map((r) => r.drvs)),
    };
    if (missing.length) log(`merge-parts: ${set} ${system} is missing part(s) ${missing.join(", ")}: incomplete`);
    const name = `result-${set}-${system}.json`;
    writeFileSync(join(dir, name), JSON.stringify(merged, null, 2) + "\n");
    written.push(name);
  }
  for (const [key, halves] of stableGroups) {
    const [set, system, group] = key.split("\0") as [string, string, Group];
    const missing = STABLE_HALVES.filter((h) => !halves.get(h));
    const all = STABLE_HALVES.map((h) => halves.get(h)).filter((r): r is StableResult => !!r);
    const trees = new Set(all.map((r) => (typeof r.tree === "string" ? r.tree : "")));
    const tree = missing.length === 0 && trees.size === 1 ? [...trees][0] : "";
    const hasTree = tree.length > 0;
    const merged: StableResult = {
      set, system, group,
      tree,
      complete: missing.length === 0 && hasTree && all.every((r) => r.complete),
      failed: [...new Set(all.flatMap((r) => r.failed))].sort(),
    };
    if (group === "next") {
      if (missing.length > 0 || !hasTree) {
        merged.equivalent = false;
        merged.equivalence = missing.length
          ? `missing half: ${missing.join(", ")}`
          : "halves have missing or mismatched trees";
        merged.equivalenceUnknown = true;
      } else if (all.every((r) => r.equivalent === true)) {
        if (all.some((r) => r.equivalenceDefaults === true)) {
          merged.equivalent = true;
          merged.equivalence = all.find((r) => r.equivalenceDefaults && r.equivalence)?.equivalence
            ?? (all.map((r) => r.equivalence).filter(Boolean).join("; ") || "equivalent");
        } else {
          merged.equivalent = false;
          merged.equivalence = "default-check equivalence was not run";
          merged.equivalenceUnknown = true;
        }
      } else {
        const notEq = all.filter((r) => r.equivalent !== true);
        const definitive = notEq.filter((r) => r.equivalent === false && r.equivalence !== undefined && !r.equivalenceUnknown);
        merged.equivalent = false;
        if (definitive.length > 0) {
          merged.equivalence = [...new Set(definitive.map((r) => r.equivalence!))].join("; ");
        } else {
          merged.equivalence = [...new Set(notEq.map((r) => r.equivalence ?? "not run"))].join("; ");
          merged.equivalenceUnknown = true;
        }
      }
    }
    if (missing.length) log(`merge-parts: ${set} ${system} ${group} is missing half(s) ${missing.join(", ")}: incomplete`);
    const name = `stable-${set}-${system}-${group}.json`;
    writeFileSync(join(dir, name), JSON.stringify(merged, null, 2) + "\n");
    written.push(name);
  }
  return written;
}

if (import.meta.main) {
  const [dir] = process.argv.slice(2);
  if (!dir) {
    console.error("usage: merge-parts.ts RESULTS_DIR");
    process.exit(2);
  }
  for (const f of merge(dir)) console.log(f);
}
