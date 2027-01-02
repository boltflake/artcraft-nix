// Branch CI and the update runs' test and final jobs run the default suite in
// parts, each on a runner of its own, as in t3code-nix (scripts/lib/parts.ts).
// Here the apps are spread over the app parts by size, with an app's checks
// kept together (each part downloads only its share of the tarballs), Studio
// in a part of its own, `default-build` in one of its own (it fetches every
// tarball in `default`), and the flake-wide checks and the companions in
// `flake`. The exact layout is to be set from the first runs' timings.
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

function pinSizeMb(repo: string, pinsDir: string): number | undefined {
  let pin: Pin | null;
  try {
    pin = currentPin(repo, pinsDir);
  } catch {
    return undefined;
  }
  const size = pin?.packages?.[repo]?.["x86_64-linux"]?.size;
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) return undefined;
  return Math.max(1, Math.round(size / MIB));
}

/** The app parts, filled greedily by size (largest first, into the lightest
 * part), so each downloads about the same. Deterministic. */
export function appParts(
  apps = SOURCES.filter((s) => s.repo !== "artcraft").map((s) => s.repo),
  pinsDir = VERSIONS,
): Map<string, TestPart> {
  return spread(apps, APP_PARTS, (r) => pinSizeMb(r, pinsDir));
}

function spread<P extends string>(
  items: string[],
  parts: readonly P[],
  override: (item: string) => number | undefined = () => undefined,
): Map<string, P> {
  const known = Object.values(SIZE_MB).sort((a, b) => a - b);
  const median = known[Math.floor(known.length / 2)];
  const weights = new Map(items.map((a) => [a, override(a) ?? SIZE_MB[a] ?? median]));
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
