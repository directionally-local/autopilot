import { describe, it, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkProviderKey, looksLikeProviderKey, providerStatus, saveProviderKey, switchProvider } from "./keys.js";
import { PrivateHttpWarningTracker, resolveActiveProvider } from "./resolve.js";
import { logger } from "../util/logger.js";
import { loadConfig } from "../config.js";

const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("checkProviderKey", () => {
  it("validates with an authenticated GET /models", async () => {
    let seen: { url: string; auth: string | null } | null = null;
    const ok = await checkProviderKey("deepseek", "sk-deepseek-123", undefined, (async (url: string, init?: RequestInit) => {
      seen = { url, auth: new Headers(init?.headers).get("authorization") };
      return json(200, { data: [] });
    }) as unknown as typeof fetch);
    assert.deepStrictEqual(ok, { ok: true });
    assert.deepStrictEqual(seen, { url: "https://api.deepseek.com/models", auth: "Bearer sk-deepseek-123" });
  });

  it("reports a rejected key, an unreachable local runtime, and a missing key", async () => {
    const rejected = await checkProviderKey("openai", "sk-wrong-key", undefined, (async () => json(401)) as unknown as typeof fetch);
    assert.deepStrictEqual(rejected, { ok: false, reason: "invalid", message: "OpenAI rejected this key." });
    const down = await checkProviderKey("ollama", undefined, undefined, (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch);
    assert.ok(!down.ok && down.reason === "network" && /is it running/.test(down.message));
    const missing = await checkProviderKey("openai", undefined);
    assert.ok(!missing.ok && missing.reason === "invalid");
  });

  it("still validates a signed-in device JWT against the free account endpoint", async () => {
    const token = "eyJhbGciOiJIUzI1NiJ9.dummy.signature";
    const savedToken = process.env.AUTOPILOT_DL_FREE_TOKEN;
    const savedUrl = process.env.AUTOPILOT_DL_FREE_URL;
    delete process.env.AUTOPILOT_DL_FREE_TOKEN;
    delete process.env.AUTOPILOT_DL_FREE_URL;
    let requests = 0;
    try {
      const result = await checkProviderKey("directionally-local", token, undefined, (async (url, init) => {
        requests++;
        assert.strictEqual(String(url), "https://free.directionallylocal.com/v1/me");
        assert.strictEqual(new Headers(init?.headers).get("authorization"), "Bearer " + token);
        return json(200, { login: "dummy", allowance: { tokensPerWeek: 100, usedThisWeek: 0, remaining: 100, resetsAt: "2026-12-21T00:00:00Z" } });
      }) as typeof fetch);
      assert.strictEqual(result.ok, true);
      assert.strictEqual(requests, 1);
    } finally {
      if (savedToken === undefined) delete process.env.AUTOPILOT_DL_FREE_TOKEN; else process.env.AUTOPILOT_DL_FREE_TOKEN = savedToken;
      if (savedUrl === undefined) delete process.env.AUTOPILOT_DL_FREE_URL; else process.env.AUTOPILOT_DL_FREE_URL = savedUrl;
    }
  });

  it("checks the OpenRouter key format before any request", async () => {
    assert.strictEqual(looksLikeProviderKey("openrouter", "sk-proj-abc12345"), false);
    assert.strictEqual(looksLikeProviderKey("openai", "sk-proj-abc12345"), true);
    const res = await checkProviderKey("openrouter", "sk-proj-abc12345", undefined, (async () => { throw new Error("no request expected"); }) as unknown as typeof fetch);
    assert.ok(!res.ok && res.reason === "format");
  });

  it("refuses a cleartext setup base URL before any request", async () => {
    // The stub throws if called: reaching it would surface as a network error,
    // not the guard's refusal, so the assertion proves the guard fired first.
    const res = await checkProviderKey("custom", "sk-test-key-123", "http://example.com/v1", (async () => {
      throw new Error("no request expected");
    }) as unknown as typeof fetch, undefined, async () => [{ address: "203.0.113.9", family: 4 }]);
    assert.ok(!res.ok && res.reason === "http");
    assert.match(res.message, /base URL must use https \(got http:\/\/example\.com\)/);
  });

  it("refuses a setup base URL whose name resolves public, before any request", async () => {
    let called = false;
    const res = await checkProviderKey(
      "custom",
      "sk-test-key-123",
      "http://proxy:8080/v1",
      (async () => {
        called = true;
        return json(200, { data: [] });
      }) as unknown as typeof fetch,
      undefined,
      async () => [{ address: "203.0.113.9", family: 4 }],
    );
    assert.ok(!res.ok && res.reason === "http");
    assert.match(res.message, /base URL must use https \(got http:\/\/proxy:8080\)/);
    assert.strictEqual(called, false, "the key never left");
  });

  it("accepts a private setup base URL and warns on the caller's channel when a key travels", async () => {
    // A startup/display resolution must not consume the setup caller's warning.
    resolveActiveProvider({ provider: "custom", baseUrl: "http://192.168.1.5/v1", apiKey: "sk-test-key-123" }, {});
    const warnings: string[] = [];
    const tracker = new PrivateHttpWarningTracker((m) => warnings.push(m));
    const spy = mock.method(logger, "warn");
    let called = false;
    try {
      const res = await checkProviderKey("custom", "sk-test-key-123", "http://192.168.1.5/v1", (async () => {
        called = true;
        return json(200, { data: [] });
      }) as unknown as typeof fetch, tracker);
      assert.deepStrictEqual(res, { ok: true });
      assert.ok(called, "the request ran (the guard accepted the private host)");
      assert.strictEqual(warnings.length, 1);
      assert.match(warnings[0]!, /192\.168\.1\.5/);
      assert.strictEqual(spy.mock.calls.filter((c) => c.arguments[0] === "provider:http_key_travel").length, 1, "the logger record is secondary");
      await checkProviderKey("custom", "sk-test-key-123", "http://192.168.1.5/v1", (async () => {
        assert.strictEqual(warnings.length, 1, "warning is visible before the request and does not repeat");
        return json(200, { data: [] });
      }) as unknown as typeof fetch, tracker);
      assert.strictEqual(warnings.length, 1);
    } finally {
      spy.mock.restore();
    }
  });
});

describe("saving keys and switching providers", () => {
  let home: string;
  const ENV = ["XDG_CONFIG_HOME", "OPENROUTER_API_KEY", "KIMIFLARE_OPENROUTER_KEY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "AUTOPILOT_PROVIDER", "KIMIFLARE_BASE_URL", "KIMI_MODEL"];
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  const file = () => join(home, "kimiflare", "config.json");
  const read = async () => JSON.parse(await readFile(file(), "utf8")) as Record<string, unknown>;

  before(async () => {
    home = await mkdtemp(join(tmpdir(), "provider-keys-test-"));
  });
  beforeEach(async () => {
    for (const k of ENV) delete process.env[k];
    process.env.XDG_CONFIG_HOME = home;
    await mkdir(join(home, "kimiflare"), { recursive: true });
    await writeFile(file(), JSON.stringify({ openrouterApiKey: "sk-or-file", model: "moonshotai/kimi-k3", shell: "/bin/zsh" }));
  });
  after(async () => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await rm(home, { recursive: true, force: true });
  });

  it("switches to a new provider and back, restoring each provider's model and keeping other settings", async () => {
    await saveProviderKey("deepseek", "sk-ds-key");
    await switchProvider(await loadConfig(), "deepseek");
    let cfg = await loadConfig();
    assert.strictEqual(cfg?.provider, "deepseek");
    assert.strictEqual(cfg?.model, "deepseek-v4-pro");
    assert.strictEqual(cfg?.openrouterApiKey, "sk-or-file", "the OpenRouter key stays for switching back");
    assert.strictEqual((await read()).shell, "/bin/zsh");

    await switchProvider(cfg, "openrouter");
    cfg = await loadConfig();
    assert.strictEqual(cfg?.provider, "openrouter");
    assert.strictEqual(cfg?.model, "moonshotai/kimi-k3");
  });

  it("replacing device credentials with a long-lived dl key clears stale refresh, expiry and URL", async () => {
    const { patchPersistedConfig } = await import("../config.js");
    await patchPersistedConfig({ providers: { "directionally-local": {
      apiKey: "dummy-device-token", refreshToken: "dummy-refresh", expiresAt: 1,
      baseUrl: "https://free.example/v1", model: "deepseek/deepseek-v4.1-flash-1017",
    }, openai: { apiKey: "dummy-other-provider" } } });
    await saveProviderKey("directionally-local", "dl_sk_dummy_replacement");
    const cfg = await loadConfig();
    assert.deepStrictEqual(cfg?.providers?.["directionally-local"], {
      apiKey: "dl_sk_dummy_replacement", model: "deepseek/deepseek-v4.1-flash-1017",
    });
    assert.strictEqual(cfg?.providers?.openai?.apiKey, "dummy-other-provider");
    const active = resolveActiveProvider({ ...cfg, provider: "directionally-local" }, {});
    assert.deepStrictEqual([active.apiKey, active.baseUrl], ["dl_sk_dummy_replacement", "https://api.dl.new/v1"]);
  });

  it("stores keys where each provider reads them", async () => {
    await saveProviderKey("openai", "sk-oa-key", "https://eu.api.openai.example/v1");
    await saveProviderKey("custom", "gw-key", "http://localhost:4000/v1");
    const onDisk = await read();
    assert.deepStrictEqual(onDisk.providers, { openai: { apiKey: "sk-oa-key", baseUrl: "https://eu.api.openai.example/v1" } });
    assert.strictEqual(onDisk.apiKey, "gw-key");
    assert.strictEqual(onDisk.baseUrl, "http://localhost:4000/v1");
    await saveProviderKey("openai", undefined);
    assert.deepStrictEqual((await read()).providers, { openai: { baseUrl: "https://eu.api.openai.example/v1" } });
  });

  it("reports where each provider's key comes from", async () => {
    process.env.DEEPSEEK_API_KEY = "sk-ds-env";
    const rows = providerStatus(await loadConfig());
    const row = (id: string) => rows.find((r) => r.id === id)!;
    assert.strictEqual(row("openrouter").active, true);
    assert.strictEqual(row("openrouter").key, "config");
    assert.strictEqual(row("deepseek").key, "env");
    assert.strictEqual(row("openai").key, null);
    assert.strictEqual(row("ollama").key, "not needed");
  });
});
