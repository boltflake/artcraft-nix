// Offline documentation integrity checks: local links and heading anchors
// across README.md, MAINTAINING.md, SECURITY.md and docs/*.md, plus parity
// between docs/privacy.md's Studio host table and shared/studio-hosts.json.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = join(import.meta.dirname, "..");

function markdownFiles(): string[] {
  const docsDir = join(ROOT, "docs");
  const guides = readdirSync(docsDir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => join(docsDir, f));
  return [
    join(ROOT, "README.md"),
    join(ROOT, "MAINTAINING.md"),
    join(ROOT, "SECURITY.md"),
    ...guides,
  ];
}

function stripFencedCode(md: string): string {
  const lines = md.split(/\r?\n/);
  const out: string[] = [];
  let fence: { char: string; len: number } | null = null;
  for (const line of lines) {
    if (fence === null) {
      const open = line.match(/^\s*(`{3,}|~{3,})/);
      if (open) {
        fence = { char: open[1][0], len: open[1].length };
        continue;
      }
      out.push(line);
    } else {
      const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        fence = null;
      }
    }
  }
  return out.join("\n");
}

function stripHtmlTags(s: string): string {
  let out = "";
  let inTag = false;
  for (const ch of s) {
    if (ch === "<") inTag = true;
    else if (ch === ">") inTag = false;
    else if (!inTag) out += ch;
  }
  return out;
}

function githubSlug(heading: string): string {
  // Split around inline code spans so literal `_` or `*` inside code stays
  // intact while markdown emphasis outside code is stripped.
  const segments = heading.split(/(`[^`]*`)/g);
  const plain = segments
    .map((seg) => {
      if (seg.startsWith("`") && seg.endsWith("`")) {
        return seg.slice(1, -1);
      }
      return stripHtmlTags(seg.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1"))
        .replace(/[*~]/g, "")
        .replace(/(^|\s)_+|_+(\s|$)/g, "$1$2");
    })
    .join("")
    .trim()
    .toLowerCase();
  return plain
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/ /g, "-");
}

function anchorsOf(file: string): Set<string> {
  const text = stripFencedCode(readFileSync(file, "utf8"));
  const anchors = new Set<string>();
  const counts = new Map<string, number>();

  for (const line of text.split(/\r?\n/)) {
    const h = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
    if (h) {
      const base = githubSlug(h[1]);
      const seen = counts.get(base) ?? 0;
      counts.set(base, seen + 1);
      anchors.add(seen === 0 ? base : `${base}-${seen}`);
    }
  }

  for (const m of text.matchAll(/\bid="([^"]+)"/g)) {
    anchors.add(m[1]);
  }
  return anchors;
}

function localTargetsOf(file: string): string[] {
  const text = stripFencedCode(readFileSync(file, "utf8"));
  const targets: string[] = [];
  const pushTarget = (raw: string) => {
    const clean = raw.trim().replace(/^<|>$/g, "").split(/\s+/)[0];
    if (!clean || /^(https?:|mailto:|#?$)/.test(clean)) return;
    targets.push(clean);
  };

  for (const m of text.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    pushTarget(m[1]);
  }
  for (const line of text.split(/\r?\n/)) {
    const refDef = line.match(/^\s*\[[^\]]+\]:\s*(\S+)/);
    if (refDef) pushTarget(refDef[1]);
  }
  for (const m of text.matchAll(/\b(?:src|href)="([^"]+)"/g)) {
    pushTarget(m[1]);
  }
  return targets;
}

test("docs: every local link and anchor across root docs and docs/*.md resolves", () => {
  const files = markdownFiles();
  assert.ok(files.length >= 8, "expected README, MAINTAINING, SECURITY, acceptance-matrix and the 5 guides");

  const anchorCache = new Map<string, Set<string>>();
  const getAnchors = (p: string): Set<string> => {
    let a = anchorCache.get(p);
    if (!a) {
      a = anchorsOf(p);
      anchorCache.set(p, a);
    }
    return a;
  };

  const broken: string[] = [];
  for (const file of files) {
    const relSrc = relative(ROOT, file);
    for (const target of localTargetsOf(file)) {
      const hashIdx = target.indexOf("#");
      const filePart = hashIdx === -1 ? target : target.slice(0, hashIdx);
      const anchorPart = hashIdx === -1 ? "" : target.slice(hashIdx + 1);
      const dest = filePart ? resolve(dirname(file), filePart) : file;

      if (!existsSync(dest)) {
        broken.push(`${relSrc}: missing file for ${target}`);
        continue;
      }
      if (anchorPart) {
        const valid = getAnchors(dest);
        if (!valid.has(anchorPart)) {
          broken.push(`${relSrc}: missing anchor #${anchorPart} in ${relative(ROOT, dest)}`);
        }
      }
    }
  }
  assert.deepEqual(broken, [], `broken local doc links:\n${broken.join("\n")}`);
});

test("docs: README keeps externally and code-referenced anchors", () => {
  const anchors = anchorsOf(join(ROOT, "README.md"));
  for (const required of [
    "quick-start",
    "setup",
    "with-flakes",
    "not-a-flake-yet",
    "without-flakes",
    "home-manager",
    "other-distributions",
    "packages",
    "the-nixos-module",
    "fonts-programsartcraftfonts",
    "figcraft-server-servicesfigcraft-server",
    "studios-analytics-hostfileblockanalytics",
    "updating",
    "package-provenance-and-graphics",
    "when-something-isnt-working-artcraft-nix-doctor",
  ]) {
    assert.ok(anchors.has(required), `README.md missing required anchor #${required}`);
  }
});

test("docs: docs/privacy.md audited Studio host table matches shared/studio-hosts.json", () => {
  const json = JSON.parse(readFileSync(join(ROOT, "shared", "studio-hosts.json"), "utf8")) as {
    hosts: Array<{ host: string; status: "blocked" | "disclosed" }>;
  };
  const expected = new Map<string, string>(
    json.hosts.map((h) => [h.host, h.status === "blocked" ? "blocked by the option" : "disclosed"]),
  );

  const md = stripFencedCode(readFileSync(join(ROOT, "docs", "privacy.md"), "utf8"));
  const start = md.indexOf("### Audited Studio host list");
  assert.notEqual(start, -1, "docs/privacy.md missing Audited Studio host list heading");
  const nextHeading = md.indexOf("\n### ", start + 1);
  const section = nextHeading === -1 ? md.slice(start) : md.slice(start, nextHeading);

  const documented = new Map<string, string>();
  for (const rawLine of section.split(/\r?\n/)) {
    const line = rawLine.trim();
    const m = line.match(/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/);
    if (!m) continue;
    const hostCell = m[1].trim();
    const statusCell = m[2].trim();
    if (hostCell === "Host" || /^-+$/.test(hostCell)) continue;
    assert.match(
      hostCell,
      /^`[^`]+`(?:\s*,\s*`[^`]+`)*$/,
      `host cell must contain only comma-separated backticked hostnames: ${line}`,
    );
    const hosts = [...hostCell.matchAll(/`([^`]+)`/g)].map((x) => x[1]);
    for (const h of hosts) {
      assert.ok(!documented.has(h), `duplicate host entry in docs/privacy.md: ${h}`);
      documented.set(h, statusCell);
    }
  }

  assert.deepEqual(
    [...documented.entries()].sort(([a], [b]) => a.localeCompare(b)),
    [...expected.entries()].sort(([a], [b]) => a.localeCompare(b)),
  );
});
