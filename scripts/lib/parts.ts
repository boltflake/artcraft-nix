// Branch CI and the update runs' test and final jobs run the default suite in
// parts, each on a runner of its own, as in t3code-nix (scripts/lib/parts.ts).
// Here the apps are spread over the app parts by size, with an app's checks
// kept together (each part downloads only its share of the tarballs), Studio
// in a part of its own, `default-build` in one of its own (it fetches every
// tarball in `default`), and the flake-wide checks and the companions in
// `flake`. The exact layout is to be set from the first runs' timings.
//
// Both branch CI and the update runs' test and final jobs run NixOS stable
// (stable.ts) in two halves, split by repository, each running both groups
// (stable, stable-next): while the snapshot equals the pins (or only some
// apps move), the two groups' checks share derivations, which one runner
// builds once; merge-parts.ts combines the halves into whole-group results.
// Narrowing keeps a single `--group=stable` leg for main and nixpkgs-stable.
import { SOURCES } from "../../shared/sources.ts";
import { currentPin, VERSIONS, type Pin } from "./util.ts";

export const TEST_PARTS = ["apps1", "apps2", "apps3", "studio", "flake", "default-build"] as const;
export type TestPart = (typeof TEST_PARTS)[number];
const APP_PARTS: TestPart[] = ["apps1", "apps2", "apps3"];

/** Fallback x86_64 tarball size for each Craft App, in MiB (measured
 * 2027-01-02), used when a pin doesn't record `size`; the aarch64 ones are
 * within a few percent. A new app weighs the median. */
export const SIZE_MB: Record<string, number> = {
  photocraft: 246, vectorcraft: 245, filmcraft: 116, lightcraft: 166, pdfcraft: 155, effectcraft: 111, anicraft: 39,
  designcraft: 176, figcraft: 138, texturecraft: 68, materialcraft: 85, soundcraft: 28, wordcraft: 170, deckcraft: 131,
  cadcraft: 93, gridcraft: 61, "craft-anything": 74, stencilcraft: 154,
};

const MIB = 1048576;

function pinSizeMb(repo: string, pinsDir: string, allPackages: boolean): number | undefined {
  let pin: Pin | null;
  try {
    pin = currentPin(repo, pinsDir);
  } catch {
    return undefined;
  }
  const pkgs = pin?.packages;
  if (!pkgs || typeof pkgs !== "object") return undefined;
  const assets = allPackages
    ? Object.values(pkgs).map((bySystem) => bySystem?.["x86_64-linux"])
    : [pkgs[repo]?.["x86_64-linux"]];
  if (assets.length === 0) return undefined;
  let total = 0;
  for (const a of assets) {
    const size = a?.size;
    if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) return undefined;
    total += size;
  }
  return Math.max(1, Math.round(total / MIB));
}

/** The app parts, filled greedily by size (largest first, into the lightest
 * part), so each downloads about the same. Deterministic. */
export function appParts(
  apps = SOURCES.filter((s) => s.repo !== "artcraft").map((s) => s.repo),
  pinsDir = VERSIONS,
): Map<string, TestPart> {
  return spread(apps, APP_PARTS, {}, (r) => pinSizeMb(r, pinsDir, false));
}

function spread<P extends string>(
  items: string[],
  parts: readonly P[],
  extra: Record<string, number> = {},
  override: (item: string) => number | undefined = () => undefined,
): Map<string, P> {
  const known = Object.values(SIZE_MB).sort((a, b) => a - b);
  const median = known[Math.floor(known.length / 2)];
  const weights = new Map(items.map((a) => [a, override(a) ?? SIZE_MB[a] ?? extra[a] ?? median]));
  const weight = (a: string) => weights.get(a)!;
  const load = new Map(parts.map((p) => [p, 0]));
  const out = new Map<string, P>();
  for (const a of [...items].sort((x, y) => weight(y) - weight(x) || x.localeCompare(y))) {
    const part = parts.reduce((best, p) => (load.get(p)! < load.get(best)! ? p : best));
    out.set(a, part);
    load.set(part, load.get(part)! + weight(a));
  }
  return out;
}

export const STABLE_HALVES = ["half1", "half2"] as const;
export type StableHalf = (typeof STABLE_HALVES)[number];
/** What else a NixOS-stable half holds, weighed like an app by its time
 * beside theirs: Studio, and the suite-wide checks (the module's, evaluated
 * for each group, takes far longer to evaluate than all the apps'). */
const SUITE_WIDE = "suite-wide";
const STABLE_EXTRA = { artcraft: 47, [SUITE_WIDE]: 400 };

/** The half of NixOS-stable suites (branch CI and update runs' test/final)
 * that runs a check (named without its group's prefix): a repository's
 * checks together, the suite-wide ones together. Every check has one. */
export function stableHalf(check: string, sources = SOURCES, pinsDir = VERSIONS): StableHalf {
  const halves = spread(
    [...sources.map((s) => s.repo), SUITE_WIDE],
    STABLE_HALVES,
    STABLE_EXTRA,
    (r) => (r === SUITE_WIDE ? undefined : pinSizeMb(r, pinsDir, true)),
  );
  const p = packageOf(check, sources.flatMap((s) => Object.keys(s.packages)));
  const repo = p && sources.find((s) => Object.hasOwn(s.packages, p))!.repo;
  return halves.get(repo ?? SUITE_WIDE)!;
}

/** The app a check belongs to ("<app>-<check>"), or null for a flake-wide
 * check. The longest matching name wins (pdfcraft-cli before pdfcraft). */
export function packageOf(check: string, packages: string[]): string | null {
  let best: string | null = null;
  for (const p of packages) if (check.startsWith(`${p}-`) && (!best || p.length > best.length)) best = p;
  return best;
}

export function testPart(check: string, packages: string[], parts = appParts()): TestPart {
  if (check === "default-build") return "default-build";
  const p = packageOf(check, packages);
  if (p === "artcraft-studio") return "studio";
  if (p && parts.has(p)) return parts.get(p)!;
  return "flake";
}

/** The part given on the command line (`--part=NAME`, or another flag's),
 * checked; undefined when none is given (the whole suite). */
export function partArg<P extends string>(argv: string[], parts: readonly P[], flag = "--part"): P | undefined {
  const args = argv.filter((a) => a === flag || a.startsWith(`${flag}=`));
  if (args.length === 0) return undefined;
  if (args.length > 1) throw new Error(`${flag} given more than once`);
  const part = args[0].slice(flag.length + 1) as P;
  if (!parts.includes(part)) throw new Error(`${flag} must be one of ${parts.join(", ")}, not ${JSON.stringify(part)}`);
  return part;
}
