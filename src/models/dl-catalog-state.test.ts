import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureCatalogForProvider } from "./catalog.js";
import { ensureProviderCatalog } from "./provider-catalog.js";
import { getProviderCatalogStatus, listModels, registerProviderModels } from "./registry.js";
import { setDlProvidersCache } from "../providers/dl-free-providers.js";

const KEY = `dl_sk_abc_aaaaaaaaaaaa_${"A".repeat(43)}`;
const KEY2 = `dl_sk_abc_aaaaaaaaaaaa_${"B".repeat(43)}`;
const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1017";
const resolver = async () => [{ address: "203.0.113.9", family: 4 }];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const providersBody = {
  updatedAt: "2026-12-20T00:00:00.000Z",
  providers: [
    {
      id: "luminal",
      name: "Luminal",
      models: [
        {
          id: DEEPSEEK,
          name: "DeepSeek V4.1 Flash",
          family: "deepseek",
          contextWindow: 1_048_576,
          access: "free",
          status: "on",
        },
      ],
    },
  ],
};

const modelsBody = (ids: string[]) => ({ object: "list", data: ids.map((id) => ({ id })) });

type ModelsHandler = (url: string) => Response | Promise<Response>;

function mockFetch(handler: () => ModelsHandler): typeof fetch {
  return (async (url: string | URL) => {
    const u = String(url);
    if (u.endsWith("/v1/providers")) return json(providersBody);
    return handler()(u);
  }) as unknown as typeof fetch;
}

const ids = () => listModels().map((m) => m.id);

describe("dl catalog state: ensureProviderCatalog keeps or replaces the list explicitly", () => {
  const savedUrl = process.env.AUTOPILOT_DL_FREE_URL;

  beforeEach(() => {
    process.env.AUTOPILOT_DL_FREE_URL = "https://free.test";
    registerProviderModels("directionally-local", []);
    setDlProvidersCache(null);
  });

  after(() => {
    if (savedUrl === undefined) delete process.env.AUTOPILOT_DL_FREE_URL;
    else process.env.AUTOPILOT_DL_FREE_URL = savedUrl;
    registerProviderModels("openrouter", []);
  });

  const load = (apiKey: string, fetchImpl: typeof fetch) =>
    ensureProviderCatalog("directionally-local", { apiKey }, fetchImpl, resolver);

  it("1. multi-model success registers all four models and state ok", async () => {
    const four = [DEEPSEEK, "moonshotai/kimi-k3.1-pro", "gpt-6.1-sol", "gpt-6-astra"];
    const n = await load(KEY, mockFetch(() => () => json(modelsBody(four))));
    assert.equal(n, 4);
    assert.deepEqual(ids(), four);
    const st = getProviderCatalogStatus();
    assert.equal(st?.state, "ok");
    assert.equal(st?.providerId, "directionally-local");
    assert.ok(st && "fetchedAt" in st && Number.isFinite(st.fetchedAt));
  });

  it("2. a network failure after success keeps the four models as stale with the original fetchedAt", async () => {
    const four = [DEEPSEEK, "moonshotai/kimi-k3.1-pro", "gpt-6.1-sol", "gpt-6-astra"];
    await load(KEY, mockFetch(() => () => json(modelsBody(four))));
    const first = getProviderCatalogStatus();
    assert.equal(first?.state, "ok");
    const firstAt = first && "fetchedAt" in first ? first.fetchedAt : -1;

    const n = await load(
      KEY,
      mockFetch(() => () => {
        throw new Error("offline");
      }),
    );
    assert.equal(n, 4);
    assert.deepEqual(ids(), four);
    const st = getProviderCatalogStatus();
    assert.equal(st?.state, "stale");
    assert.equal(st && "problem" in st && st.problem.kind === "unavailable" ? st.problem.reason : undefined, "network");
    assert.equal(st && "fetchedAt" in st ? st.fetchedAt : -1, firstAt);
  });

  it("3. a 503 after success keeps the four models as stale with reason http and status 503", async () => {
    const four = [DEEPSEEK, "moonshotai/kimi-k3.1-pro", "gpt-6.1-sol", "gpt-6-astra"];
    await load(KEY, mockFetch(() => () => json(modelsBody(four))));
    await load(KEY, mockFetch(() => () => json({ error: { code: "overloaded" } }, 503)));
    assert.deepEqual(ids(), four);
    const st = getProviderCatalogStatus();
    assert.equal(st?.state, "stale");
    assert.equal(st && "problem" in st && st.problem.kind === "unavailable" ? st.problem.reason : undefined, "http");
    assert.equal(st && "problem" in st && st.problem.kind === "unavailable" ? st.problem.status : undefined, 503);
  });

  it("4. recovery 200 returns to ok with four models and no duplicates", async () => {
    const four = [DEEPSEEK, "moonshotai/kimi-k3.1-pro", "gpt-6.1-sol", "gpt-6-astra"];
    await load(KEY, mockFetch(() => () => json(modelsBody(four))));
    await load(KEY, mockFetch(() => () => json({ error: {} }, 503)));
    await load(KEY, mockFetch(() => () => json(modelsBody(four))));
    assert.equal(getProviderCatalogStatus()?.state, "ok");
    assert.deepEqual(ids(), four);
    assert.equal(new Set(ids()).size, 4);
  });

  it("5. malformed 200 after ok is stale; from a fresh state it is unavailable with only DeepSeek", async () => {
    const four = [DEEPSEEK, "moonshotai/kimi-k3.1-pro", "gpt-6.1-sol", "gpt-6-astra"];
    await load(KEY, mockFetch(() => () => json(modelsBody(four))));
    await load(KEY, mockFetch(() => () => json({ data: "junk" })));
    assert.equal(getProviderCatalogStatus()?.state, "stale");
    assert.deepEqual(ids(), four);

    registerProviderModels("directionally-local", []);
    await load(KEY, mockFetch(() => () => json({ data: "junk" })));
    assert.equal(getProviderCatalogStatus()?.state, "unavailable");
    assert.deepEqual(ids(), [DEEPSEEK]);
  });

  it("6. a 401 after success is auth and drops the old list; a later success restores ok", async () => {
    const four = [DEEPSEEK, "moonshotai/kimi-k3.1-pro", "gpt-6.1-sol", "gpt-6-astra"];
    await load(KEY, mockFetch(() => () => json(modelsBody(four))));
    await load(KEY, mockFetch(() => () => json({ error: { code: "invalid_token" } }, 401)));
    const st = getProviderCatalogStatus();
    assert.equal(st?.state, "auth");
    assert.equal(st && "problem" in st && st.problem.kind === "auth" ? st.problem.code : undefined, "invalid_token");
    assert.equal(st && "problem" in st && st.problem.kind === "auth" ? st.problem.status : undefined, 401);
    assert.deepEqual(ids(), [DEEPSEEK]);

    const two = [DEEPSEEK, "gpt-6-luna"];
    await load(KEY, mockFetch(() => () => json(modelsBody(two))));
    assert.equal(getProviderCatalogStatus()?.state, "ok");
    assert.deepEqual(ids(), two);
  });

  it("7. a credential change never reuses the previous key's list", async () => {
    const four = [DEEPSEEK, "moonshotai/kimi-k3.1-pro", "gpt-6.1-sol", "gpt-6-astra"];
    await load(KEY, mockFetch(() => () => json(modelsBody(four))));
    await load(
      KEY2,
      mockFetch(() => () => {
        throw new Error("offline");
      }),
    );
    assert.equal(getProviderCatalogStatus()?.state, "unavailable");
    assert.deepEqual(ids(), [DEEPSEEK]);

    const two = [DEEPSEEK, "gpt-6-luna"];
    await load(KEY2, mockFetch(() => () => json(modelsBody(two))));
    assert.equal(getProviderCatalogStatus()?.state, "ok");
    assert.deepEqual(ids(), two);
  });

  it("8. a restart (registry reset) with a failing load is unavailable, not stale", async () => {
    const four = [DEEPSEEK, "moonshotai/kimi-k3.1-pro", "gpt-6.1-sol", "gpt-6-astra"];
    await load(KEY, mockFetch(() => () => json(modelsBody(four))));
    registerProviderModels("directionally-local", []);
    await load(
      KEY,
      mockFetch(() => () => {
        throw new Error("offline");
      }),
    );
    assert.equal(getProviderCatalogStatus()?.state, "unavailable");
    assert.deepEqual(ids(), [DEEPSEEK]);
  });

  it("9. an authoritative one-model 200 replaces the four-model list", async () => {
    const four = [DEEPSEEK, "moonshotai/kimi-k3.1-pro", "gpt-6.1-sol", "gpt-6-astra"];
    await load(KEY, mockFetch(() => () => json(modelsBody(four))));
    await load(KEY, mockFetch(() => () => json(modelsBody([DEEPSEEK, "gpt-6-luna"]))));
    assert.equal(getProviderCatalogStatus()?.state, "ok");
    assert.deepEqual(ids(), [DEEPSEEK, "gpt-6-luna"]);
  });

  it("10. an authoritative empty 200 leaves only DeepSeek", async () => {
    const four = [DEEPSEEK, "moonshotai/kimi-k3.1-pro", "gpt-6.1-sol", "gpt-6-astra"];
    await load(KEY, mockFetch(() => () => json(modelsBody(four))));
    await load(KEY, mockFetch(() => () => json({ data: [] })));
    assert.equal(getProviderCatalogStatus()?.state, "ok");
    assert.deepEqual(ids(), [DEEPSEEK]);
  });

  it("11. switching to another provider clears the dl catalog status", async () => {
    const four = [DEEPSEEK, "moonshotai/kimi-k3.1-pro", "gpt-6.1-sol", "gpt-6-astra"];
    await load(KEY, mockFetch(() => () => json(modelsBody(four))));
    assert.equal(getProviderCatalogStatus()?.state, "ok");
    registerProviderModels("openrouter", []);
    assert.equal(getProviderCatalogStatus(), undefined);
  });

  it("12. a dl_ak_ catalog load uses the current key from the key file", async () => {
    const savedToken = process.env.AUTOPILOT_DL_FREE_TOKEN;
    const savedTokenFile = process.env.AUTOPILOT_DL_FREE_TOKEN_FILE;
    const savedUrl = process.env.AUTOPILOT_DL_FREE_URL;
    const OLD_AK = `dl_ak_abc_aaaaaaaaaaaa_${"A".repeat(43)}`;
    const NEW_AK = `dl_ak_abc_bbbbbbbbbbbb_${"B".repeat(43)}`;
    const dir = await mkdtemp(join(tmpdir(), "dl-catalog-"));
    const keyFile = join(dir, "key");
    await writeFile(keyFile, `${NEW_AK}\n`, "utf8");
    try {
      process.env.AUTOPILOT_DL_FREE_TOKEN = OLD_AK;
      process.env.AUTOPILOT_DL_FREE_TOKEN_FILE = keyFile;
      process.env.AUTOPILOT_DL_FREE_URL = "https://free.test";
      const seen: Array<{ url: string; authorization: string | null }> = [];
      const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        const headers = new Headers(init?.headers);
        seen.push({ url: u, authorization: headers.get("authorization") });
        if (u.endsWith("/v1/models")) {
          return json({ data: [{ id: DEEPSEEK }, { id: "moonshotai/kimi-k3.1-pro" }] });
        }
        if (u.endsWith("/v1/providers")) return json(providersBody);
        return json({}, 404);
      }) as unknown as typeof fetch;
      await ensureCatalogForProvider(
        {
          providerId: "directionally-local",
          customEndpoint: { baseUrl: "https://api.dl.new/v1", apiKey: OLD_AK, providerId: "directionally-local" },
        },
        fetchImpl,
      );
      const modelsReq = seen.find((r) => r.url.endsWith("/v1/models"));
      const providersReq = seen.find((r) => r.url.endsWith("/v1/providers"));
      assert.equal(modelsReq?.authorization, `Bearer ${NEW_AK}`);
      assert.equal(providersReq?.authorization, null);
      assert.equal(getProviderCatalogStatus()?.state, "ok");
      assert.ok(ids().includes("moonshotai/kimi-k3.1-pro"));
    } finally {
      if (savedToken === undefined) delete process.env.AUTOPILOT_DL_FREE_TOKEN;
      else process.env.AUTOPILOT_DL_FREE_TOKEN = savedToken;
      if (savedTokenFile === undefined) delete process.env.AUTOPILOT_DL_FREE_TOKEN_FILE;
      else process.env.AUTOPILOT_DL_FREE_TOKEN_FILE = savedTokenFile;
      if (savedUrl === undefined) delete process.env.AUTOPILOT_DL_FREE_URL;
      else process.env.AUTOPILOT_DL_FREE_URL = savedUrl;
      registerProviderModels("directionally-local", []);
      setDlProvidersCache(null);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("13. a rotated dl_ak_ key for the same account keeps the list; another account never reuses it", async () => {
    const AK1 = `dl_ak_abc_aaaaaaaaaaaa_${"A".repeat(43)}`;
    const AK2 = `dl_ak_abc_bbbbbbbbbbbb_${"B".repeat(43)}`;
    const AK3 = `dl_ak_def_cccccccccccc_${"C".repeat(43)}`;
    const four = [DEEPSEEK, "moonshotai/kimi-k3.1-pro", "gpt-6.1-sol", "gpt-6-astra"];
    await load(AK1, mockFetch(() => () => json(modelsBody(four))));
    const first = getProviderCatalogStatus();
    assert.equal(first?.state, "ok");
    assert.deepEqual(ids(), four);
    const firstAt = first && "fetchedAt" in first ? first.fetchedAt : -1;

    await load(AK2, mockFetch(() => () => json({ error: { code: "overloaded" } }, 503)));
    const stale = getProviderCatalogStatus();
    assert.equal(stale?.state, "stale");
    assert.deepEqual(ids(), four);
    assert.equal(stale && "fetchedAt" in stale ? stale.fetchedAt : -1, firstAt);

    await load(
      AK3,
      mockFetch(() => () => {
        throw new Error("offline");
      }),
    );
    assert.equal(getProviderCatalogStatus()?.state, "unavailable");
    assert.deepEqual(ids(), [DEEPSEEK]);

    const two = [DEEPSEEK, "gpt-6-luna"];
    await load(AK3, mockFetch(() => () => json(modelsBody(two))));
    assert.equal(getProviderCatalogStatus()?.state, "ok");
    assert.deepEqual(ids(), two);
  });
});
