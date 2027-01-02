// New-tracker detection (scripts/studio-hosts.ts): the comparison with the
// committed list. (The extraction itself was settled against Studio 0.41.1
// on both systems; it needs the binary, so it runs in the studio-hosts job.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";
import { compare, embeddedAssets, hostsIn, listed } from "../scripts/studio-hosts.ts";

const list = JSON.parse(readFileSync(join(import.meta.dirname, "..", "shared", "studio-hosts.json"), "utf8")).hosts;

/** Build a minimal 64-bit LE ELF with one Brotli-compressed embedded asset. */
function fakeElf(path: string, html: string): Buffer {
  const pathBytes = Buffer.from(path, "latin1");
  const compressed = brotliCompressSync(Buffer.from(html, "utf8"));
  const baseAddr = 0x1000;
  // Layout: [0..64) ehdr, [64..64+rodata) .rodata, [slotOff..slotOff+32) .data, [relaOff..relaOff+48) .rela, [shOff..) shdrs
  const rodataOff = 64;
  const rodata = Buffer.concat([pathBytes, compressed]);
  const slotOff = rodataOff + rodata.length;
  const slotAddr = baseAddr + (slotOff - rodataOff);
  const pathAddr = baseAddr;
  const dataAddr = baseAddr + pathBytes.length;
  const slot = Buffer.alloc(32);
  slot.writeBigUInt64LE(BigInt(pathBytes.length), 8);
  slot.writeBigUInt64LE(BigInt(compressed.length), 24);
  const relaOff = slotOff + slot.length;
  const rela = Buffer.alloc(48);
  // Two R_X86_64_RELATIVE (8) relocations for slot+0 (path) and slot+16 (data).
  rela.writeBigUInt64LE(BigInt(slotAddr), 0);
  rela.writeBigUInt64LE(8n, 8);
  rela.writeBigInt64LE(BigInt(pathAddr), 16);
  rela.writeBigUInt64LE(BigInt(slotAddr + 16), 24);
  rela.writeBigUInt64LE(8n, 32);
  rela.writeBigInt64LE(BigInt(dataAddr), 40);
  const shOff = relaOff + rela.length;
  const shdr = (type: number, addr: number, off: number, size: number) => {
    const s = Buffer.alloc(64);
    s.writeUInt32LE(type, 4);
    s.writeBigUInt64LE(BigInt(addr), 16);
    s.writeBigUInt64LE(BigInt(off), 24);
    s.writeBigUInt64LE(BigInt(size), 32);
    return s;
  };
  const shdrs = Buffer.concat([
    shdr(1 /* PROGBITS */, baseAddr, rodataOff, rodata.length + slot.length),
    shdr(4 /* RELA */, 0, relaOff, rela.length),
  ]);
  const ehdr = Buffer.alloc(64);
  ehdr.writeUInt32BE(0x7f454c46, 0);
  ehdr[4] = 2;
  ehdr[5] = 1;
  ehdr.writeBigUInt64LE(BigInt(shOff), 0x28);
  ehdr.writeUInt16LE(64, 0x3a);
  ehdr.writeUInt16LE(2, 0x3c);
  return Buffer.concat([ehdr, rodata, slot, rela, shdrs]);
}

test("the committed list: blocked names only the two loaders; a wildcard is never blocked", () => {
  assert.deepEqual(list.filter((h: any) => h.status === "blocked").map((h: any) => h.host).sort(), ["www.clarity.ms", "www.googletagmanager.com"]);
  for (const h of list) {
    assert.ok(["blocked", "disclosed"].includes(h.status));
    if (h.host.includes("*")) assert.equal(h.status, "disclosed");
  }
});

test("hosts in a page; a wildcard entry covers subdomains", () => {
  assert.deepEqual(hostsIn('<script src="https://www.googletagmanager.com/gtag/js"></script><a href="http://Example.ORG/x">'), ["example.org", "www.googletagmanager.com"]);
  assert.ok(listed("x.clarity.ms", list));
  assert.ok(!listed("clarity.ms.evil.example", list));
  assert.ok(!listed("notclarity.ms", list));
});

test("a new host opens an unscoped finding with the pin's version; every listed host closes on the list alone", () => {
  const obs = compare(["www.clarity.ms", "tracker.example"], list, "", "0.41.1");
  const found = obs.filter((o) => o.kind === "studio-hosts");
  assert.deepEqual(found.map((o) => [o.repo, o.channel, o.version]), [["tracker.example", null, "0.41.1"]]);
  assert.match(found[0].detail, /not proof of use/);
  assert.doesNotMatch(found[0].detail, /pin\b/);
  const closed = obs.filter((o) => o.kind === "studio-hosts-ok");
  assert.ok(closed.every((o) => o.channel === null));
  const closedHosts = closed.map((o) => o.repo);
  assert.ok(closedHosts.includes("(extraction)"));
  // Recorded, even if this binary no longer names it.
  for (const h of list) assert.ok(closedHosts.includes(h.host));
});

test("a failed extraction is its own unscoped finding, and recorded hosts still close", () => {
  const obs = compare(null, list, "no index.html");
  const found = obs.filter((o) => o.kind === "studio-hosts");
  assert.deepEqual(found.map((o) => [o.repo, o.channel, o.version]), [["(extraction)", null, null]]);
  assert.doesNotMatch(found[0].detail, /pin\b/);
  const ok = obs.filter((o) => o.kind === "studio-hosts-ok");
  assert.equal(ok.length, list.length);
  assert.ok(ok.every((o) => o.channel === null));
  assert.throws(() => embeddedAssets(Buffer.from("not an elf file at all"), () => true), /not a 64-bit/);
});

test("CLI extracts unscoped observations (with and without version), handles failure, and rejects missing or excess args", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "studio-hosts-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(import.meta.dirname, "..", "scripts", "studio-hosts.ts");

  const binDir = join(dir, "pkg", "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(binDir, "artcraft"),
    fakeElf("/index.html", '<html><script src="https://www.clarity.ms/a"></script><script src="https://new.tracker.example/b"></script></html>'),
  );
  const goodTar = join(dir, "good.tar.gz");
  execFileSync("tar", ["-czf", goodTar, "-C", dir, "pkg/bin/artcraft"]);

  // Extraction success with version.
  const okOut = JSON.parse(execFileSync(process.execPath, [script, goodTar, "0.41.1"], { encoding: "utf8" }));
  assert.ok(okOut.observations.every((o: any) => o.channel === null));
  assert.deepEqual(
    okOut.observations.filter((o: any) => o.kind === "studio-hosts").map((o: any) => [o.repo, o.channel, o.version]),
    [["new.tracker.example", null, "0.41.1"]],
  );
  const closed = okOut.observations.filter((o: any) => o.kind === "studio-hosts-ok").map((o: any) => o.repo);
  assert.ok(closed.includes("(extraction)"));
  for (const h of list) assert.ok(closed.includes(h.host), h.host);

  // Extraction success without version.
  const noVerOut = JSON.parse(execFileSync(process.execPath, [script, goodTar], { encoding: "utf8" }));
  assert.deepEqual(
    noVerOut.observations.filter((o: any) => o.kind === "studio-hosts").map((o: any) => [o.repo, o.channel, o.version]),
    [["new.tracker.example", null, null]],
  );

  // Extraction failure.
  const badTar = join(dir, "bad.tar.gz");
  writeFileSync(badTar, "not a tarball");
  const failOut = JSON.parse(execFileSync(process.execPath, [script, badTar, "0.41.1"], { encoding: "utf8" }));
  assert.ok(failOut.observations.every((o: any) => o.channel === null));
  assert.deepEqual(
    failOut.observations.filter((o: any) => o.kind === "studio-hosts").map((o: any) => [o.repo, o.channel, o.version]),
    [["(extraction)", null, "0.41.1"]],
  );
  assert.equal(failOut.observations.filter((o: any) => o.kind === "studio-hosts-ok").length, list.length);

  // Missing or excess positional args exit 2.
  assert.equal(spawnSync(process.execPath, [script], { encoding: "utf8" }).status, 2);
  assert.equal(spawnSync(process.execPath, [script, goodTar, "default", "0.41.1"], { encoding: "utf8" }).status, 2);
});
