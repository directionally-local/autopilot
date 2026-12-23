import { describe, it } from "node:test";
import assert from "node:assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliRuntimeAdvisory, warnRuntimeAdvisoryOncePerDay } from "./runtime-advisory.js";

const node = (version: string) => ({ ...process.versions, node: version }) as NodeJS.ProcessVersions;

async function tmpDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "autopilot-advisory-"));
}

describe("brotliRuntimeAdvisory (CVE-2026-111497)", () => {
  it("flags Node lines before their fix and lines that get none", () => {
    for (const v of ["20.19.5", "22.23.3", "22.22.0", "23.11.1", "24.22.0", "25.9.0", "26.12.0", "26.12.1", "26.15.0", "18.20.8"]) {
      assert.match(brotliRuntimeAdvisory(node(v)) ?? "", /CVE-2026-111497/, v);
    }
    assert.match(brotliRuntimeAdvisory(node("20.19.5")) ?? "", /gets no fix/);
    assert.match(brotliRuntimeAdvisory(node("24.22.0")) ?? "", /24\.22\.1/);
    const advisory2615 = brotliRuntimeAdvisory(node("26.15.0")) ?? "";
    assert.match(advisory2615, /CVE-2026-143945/);
    assert.match(advisory2615, /26\.15\.1/);
  });

  it("passes fixed and newer Node versions", () => {
    for (const v of ["22.23.4", "22.24.0", "24.22.1", "24.23.0", "26.15.1", "26.16.0", "27.0.0"]) {
      assert.equal(brotliRuntimeAdvisory(node(v)), null, v);
    }
  });

  it("package.json engines require Node 26.15.1 or later", async () => {
    const raw = await readFile(new URL("../../package.json", import.meta.url), "utf8");
    const pkg = JSON.parse(raw) as { engines?: { node?: string } };
    assert.equal(pkg.engines?.node, "^22.23.4 || ^24.22.1 || >=26.15.1");
  });

  it("checks Bun by its own version", () => {
    const bun = (version: string) => ({ ...node("24.3.0"), bun: version }) as NodeJS.ProcessVersions;
    assert.match(brotliRuntimeAdvisory(bun("1.4.3")) ?? "", /Bun 1\.4\.4/);
    assert.equal(brotliRuntimeAdvisory(bun("1.4.4")), null);
    assert.equal(brotliRuntimeAdvisory(bun("1.5.0")), null);
  });
});

describe("warnRuntimeAdvisoryOncePerDay", () => {
  it("warns once per day and again after the cache expires", async () => {
    const dir = await tmpDir();
    try {
      const cachePath = join(dir, "advisory.json");
      const lines: string[] = [];
      const write = (text: string) => lines.push(text);
      const advisory = "Node 22.0.0 is vulnerable";

      await warnRuntimeAdvisoryOncePerDay(advisory, { cachePath, now: 1_000, write });
      await warnRuntimeAdvisoryOncePerDay(advisory, { cachePath, now: 2_000, write });
      assert.equal(lines.length, 1);

      await warnRuntimeAdvisoryOncePerDay(advisory, { cachePath, now: 1_000 + 24 * 60 * 60 * 1000 + 1, write });
      assert.equal(lines.length, 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does nothing when the runtime is safe", async () => {
    const dir = await tmpDir();
    try {
      const lines: string[] = [];
      await warnRuntimeAdvisoryOncePerDay(null, { cachePath: join(dir, "advisory.json"), write: (text) => lines.push(text) });
      assert.equal(lines.length, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
