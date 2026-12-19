import { after, before, describe, it } from "node:test";
import { EventEmitter } from "node:events";
import assert from "node:assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachLifecycle } from "./camouflage-lifecycle.test-support.js";
import type { AppActions } from "./ui/app-bridge.js";
import { configPath, loadConfig, patchPersistedConfig, readPersistedConfig } from "./config.js";
import { logoutPatch } from "./ui/slash-commands.js";
import { resolveActiveProvider } from "./providers/resolve.js";
import { llmAuthFromConfig } from "./agent/llm-auth.js";
import { DL_WAITING_LINE, dlWaitingText, envKeyLine, envKeyProvider, FIRST_RUN_QUESTION, firstRunChoices, OWN_KEY_BILLING_LINE, type KeySource } from "./providers/connect.js";
import { HIDDEN_WITHOUT_GATEWAY } from "./providers/connect-state.js";
import { DL_DISCLOSURE, DL_FREE_MODEL, DL_OTHER_AGENTS_LINE, dlDenialLine, DlError, type DlDenial, type DlMe } from "./providers/directionally-local.js";
import type { ProviderId } from "./providers/presets.js";
import { DL_STATUS_OPEN, type DlFreeStatus } from "./providers/dl-status.js";

type Sent = { type: string; payload: Record<string, unknown> };
type Option = { value: string; label: string; description?: string };

/** A View on a fake renderer: records what it sends and answers select prompts from a queue. */
async function fakeView(select: (string | null)[], keys: (string | null)[] = []) {
  process.env.AUTOPILOT_JOBS_DB = join(await mkdtemp(join(tmpdir(), "cam-first-run-")), "jobs.db");
  const { View } = await import("./camouflage-view.js");
  const sent: Sent[] = [];
  const prompts: Sent[] = [];
  const cam = attachLifecycle(
    { send: (type: string, payload: Record<string, unknown> = {}) => (sent.push({ type, payload }), true), on() { return this; }, close: async () => 0 },
    { permission: async () => ({ choice: "deny" as const }) },
  );
  const sdk = {
    mount: async () => cam,
    selectList: async (_c: unknown, spec: Record<string, unknown>) => {
      prompts.push({ type: "select", payload: spec });
      const value = select.shift();
      return value === null || value === undefined ? { id: "", cancelled: true } : { id: "", value, cancelled: false };
    },
    confirm: async () => ({ id: "", cancelled: true }),
    form: async (_c: unknown, spec: Record<string, unknown>) => {
      prompts.push({ type: "form", payload: spec });
      const key = keys.shift();
      return key == null ? { id: "", cancelled: true } : { id: "", cancelled: false, values: { key } };
    },
  };
  const view = new View(cam as never, sdk as never);
  view.connect(new Proxy({}, { get: () => () => undefined }) as AppActions);
  // No network in tests: the free tier reads as open unless a test says otherwise.
  view.freeStatus = async () => DL_STATUS_OPEN;
  const said = () => sent.filter((s) => s.type === "RuntimeError").map((s) => String(s.payload.message));
  const options = (i: number) => (prompts[i]?.payload.options as Option[]).map((o) => o.value);
  return { view, sent, prompts, said, options };
}

const me: DlMe = { login: "octo", allowance: { tokensPerWeek: 50_000_000, usedThisWeek: 0, remaining: 50_000_000, resetsAt: "2026-11-09T00:00:00.000Z" } };

describe("first run: one question", () => {
  // Every test gets its own empty config home under this temp dir; no config file is ever removed.
  let root: string;
  const ENV = ["XDG_CONFIG_HOME", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "AUTOPILOT_PROVIDER", "AUTOPILOT_BASE_URL", "KIMIFLARE_BASE_URL", "AUTOPILOT_DL_FREE_TOKEN", "AUTOPILOT_DL_FREE_URL"];
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "first-run-home-"));
  });
  const fresh = async () => {
    for (const k of ENV) delete process.env[k];
    process.env.XDG_CONFIG_HOME = await mkdtemp(join(root, "h-"));
  };
  after(async () => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    if (root?.startsWith(tmpdir())) await rm(root, { recursive: true, force: true });
  });

  it("asks how it should think: Free, your own key or your own GPUs, Free highlighted, nothing about billing", async () => {
    await fresh();
    const { view, prompts, options } = await fakeView([null]);
    assert.strictEqual(await view.firstRunSetup({ upgrading: false }), false, "Esc quits");
    assert.strictEqual(prompts[0]?.payload.prompt, FIRST_RUN_QUESTION);
    assert.strictEqual(FIRST_RUN_QUESTION, "How should it think?");
    assert.deepStrictEqual(options(0), ["free", "own-key", "gpus"]);
    assert.strictEqual(prompts[0]?.payload.default, undefined, "nothing is marked current before anything was chosen");
    assert.deepStrictEqual(
      firstRunChoices().map((c) => `${c.label} · ${c.description}`),
      [
        "Free — sign in with GitHub · DeepSeek V4.1 Flash, free to try, no credit card to start",
        "Use my own API key · dl (existing key), OpenRouter, Anthropic, OpenAI and more",
        "Use your own GPUs · a private model on this machine, a server of yours, or your vLLM",
      ],
    );
    assert.doesNotMatch(JSON.stringify(prompts[0]), /billed/);
    view.dispose();
  });

  it("says where API keys go only after \"Use my own API key\" is picked, once", async () => {
    await fresh();
    const { view, sent } = await fakeView(["own-key", null, "own-key", null, null]);
    const splash = () => sent.filter((s) => s.type === "Splash").map((s) => String(s.payload.text)).join("\n").replace(/\s+/g, " ");
    let before = "";
    const select = (view as unknown as { select: (...a: unknown[]) => Promise<string | null> }).select.bind(view);
    let n = 0;
    (view as unknown as { select: (...a: unknown[]) => Promise<string | null> }).select = (...a: unknown[]) => {
      if (n++ === 0) before = splash();
      return select(...a);
    };
    assert.strictEqual(await view.firstRunSetup({ upgrading: false }), false);
    assert.doesNotMatch(before, /API keys you enter|this question is skipped/, "nothing about keys above the question");
    const after = splash();
    assert.match(after, /API keys you enter are checked with the provider, then saved only in/);
    assert.match(after, /Tip: with a provider's API key in your environment \(e\.g\. OPENROUTER_API_KEY\), this question is skipped\./);
    assert.strictEqual(after.match(/API keys you enter/g)?.length, 1, "shown once, not on every return to the question");
    view.dispose();
  });

  it("own key offers dl keys with the billing line; Esc goes back to the question", async () => {
    await fresh();
    const { view, prompts, options } = await fakeView(["own-key", null, null]);
    assert.strictEqual(await view.firstRunSetup({ upgrading: false }), false);
    assert.ok(options(1).includes("directionally-local"), "existing dl keys are discoverable");
    assert.ok(options(1).includes("openrouter") && options(1).includes("anthropic"));
    assert.match(String(prompts[1]?.payload.subtitle), new RegExp(`^${OWN_KEY_BILLING_LINE.replace(/\./g, "\\.")}`));
    assert.strictEqual(prompts[2]?.payload.prompt, FIRST_RUN_QUESTION);
    assert.strictEqual(prompts[2]?.payload.default, undefined);
    view.dispose();
  });

  describe("existing dl key reconnect", () => {
    const key = "dl_sk_dummy_long_lived_key";
    const calls = () => ({
      dlSignIn: async () => { assert.fail("no device/admission request for an existing key"); },
      verify: async (id: ProviderId, token: string | undefined, source: KeySource) => ({ ok: true as const, connection: { id, key: token, source } }),
      dlMe: async () => me,
      dlFreeModels: async () => [],
    });

    it("logs out a saved OpenRouter key, restarts, and saves a pasted dl key without GitHub admission", async () => {
      await fresh();
      await patchPersistedConfig({ provider: "openrouter", openrouterApiKey: "sk-or-dummy-logged-out" });
      assert.strictEqual(resolveActiveProvider(await loadConfig(), {}).apiKey, "sk-or-dummy-logged-out");
      const loggedOut = logoutPatch(await readPersistedConfig());
      assert.deepStrictEqual(loggedOut.removed, ["OpenRouter key"]);
      await patchPersistedConfig(loggedOut.patch);
      assert.strictEqual(await loadConfig(), null, "restart has no usable credentials");
      const { view, prompts, options } = await fakeView(["own-key", "directionally-local", "key"], [key]);
      let verified = 0;
      view.providerCalls = { ...calls(), verify: async (id, token, source) => {
        verified++;
        assert.deepStrictEqual([id, token, source], ["directionally-local", key, "key"]);
        return { ok: true, connection: { id, key: token, source } };
      } };
      assert.strictEqual(await view.firstRunSetup({ upgrading: false }), true);
      assert.strictEqual(verified, 1);
      assert.ok(options(1).includes("directionally-local"));
      const form = prompts.find((p) => p.type === "form")!;
      assert.strictEqual((form.payload.fields as Array<{ kind: string }>)[0]?.kind, "password");
      assert.ok(JSON.stringify(form).includes("https://dl.new/keys"));
      const cfg = await loadConfig();
      assert.strictEqual(cfg?.providers?.["directionally-local"]?.apiKey, key);
      const active = resolveActiveProvider(cfg, {});
      assert.deepStrictEqual([active.baseUrl, active.apiKey], ["https://api.dl.new/v1", key]);
      assert.strictEqual(llmAuthFromConfig(cfg!).customEndpoint?.apiKey, key);
      view.dispose();
    });

    it("rejects pasted launch keys and arbitrary device tokens before verify and saves nothing", async () => {
      for (const token of ["dl_ak_dummy_ephemeral", "eyJhbGciOiJIUzI1NiJ9.dummy.signature", "arbitrary-device-token"]) {
        await fresh();
        const { view, said } = await fakeView(["own-key", "directionally-local", "key", null, null, null], [token, null]);
        let verified = 0;
        view.providerCalls = { ...calls(), verify: async () => { verified++; assert.fail("invalid paste reached verify"); } };
        assert.strictEqual(await view.firstRunSetup({ upgrading: false }), false);
        assert.strictEqual(verified, 0);
        assert.ok(said().some((s) => s.includes("long-lived dl_sk_")));
        assert.strictEqual(await readPersistedConfig(), null);
        view.dispose();
      }
    });

    it("retries a revoked pasted key, then accepts its replacement", async () => {
      await fresh();
      const { view, said } = await fakeView(["own-key", "directionally-local", "key"], ["dl_sk_dummy_revoked", key]);
      const seen: string[] = [];
      view.providerCalls = { ...calls(), verify: async (id, token, source) => {
        seen.push(token!);
        return seen.length === 1 ? { ok: false, message: "Key revoked" } : { ok: true, connection: { id, key: token, source } };
      } };
      assert.strictEqual(await view.firstRunSetup({ upgrading: false }), true);
      assert.deepStrictEqual(seen, ["dl_sk_dummy_revoked", key]);
      assert.ok(said().includes("Key revoked"));
      view.dispose();
    });

    it("a rejected dl key followed by backing out leaves no config file", async () => {
      await fresh();
      const { view, prompts, said } = await fakeView(["own-key", "directionally-local", "key", null, null, null], [key, null]);
      let verified = 0;
      view.providerCalls = { ...calls(), verify: async (id, token, source) => {
        verified++;
        assert.deepStrictEqual([id, token, source], ["directionally-local", key, "key"]);
        return { ok: false, message: "dl rejected this key" };
      } };
      assert.strictEqual(await view.firstRunSetup({ upgrading: false }), false);
      assert.strictEqual(verified, 1);
      assert.ok(said().includes("dl rejected this key"));
      assert.strictEqual(prompts.filter((p) => p.type === "form").length, 2, "retry form was cancelled");
      assert.strictEqual(await readPersistedConfig(), null);
      await assert.rejects(readFile(configPath(), "utf8"), { code: "ENOENT" });
      view.dispose();
    });

    it("Esc from the method chooser returns through the provider list to the first question", async () => {
      await fresh();
      const { view, prompts } = await fakeView(["own-key", "directionally-local", null, null, null]);
      view.providerCalls = calls();
      assert.strictEqual(await view.firstRunSetup({ upgrading: false }), false);
      assert.deepStrictEqual(prompts.filter((p) => p.type === "select").map((p) => p.payload.prompt),
        [FIRST_RUN_QUESTION, "Choose your provider", "Connect dl", "Choose your provider", FIRST_RUN_QUESTION]);
      view.dispose();
    });

    it("allows an existing dl key while Free is paused", async () => {
      await fresh();
      const { view } = await fakeView(["own-key", "directionally-local", "key"], [key]);
      view.freeStatus = async () => ({ ...DL_STATUS_OPEN, free: "paused" });
      view.providerCalls = calls();
      assert.strictEqual(await view.firstRunSetup({ upgrading: false }), true);
      assert.strictEqual((await readPersistedConfig())?.providers?.["directionally-local"]?.apiKey, key);
      view.dispose();
    });

    it("returns from a free device denial and connects an existing dl key instead", async () => {
      await fresh();
      const { view, said } = await fakeView(["free", "own-key", "directionally-local", "key"], [key]);
      let signIns = 0;
      view.providerCalls = { ...calls(), dlSignIn: async () => { signIns++; throw new DlError("not_invited", dlDenialLine("not_invited")); } };
      assert.strictEqual(await view.firstRunSetup({ upgrading: false }), true);
      assert.strictEqual(signIns, 1);
      assert.ok(said().some((s) => /existing dl key/.test(s)));
      assert.ok(!said().some((s) => /needs an invite code/.test(s)));
      view.dispose();
    });

    it("reuses saved or environment credentials without device login or persisting the environment", async () => {
      for (const env of [false, true]) {
        await fresh();
        if (env) process.env.AUTOPILOT_DL_FREE_TOKEN = key;
        const { view } = await fakeView(["saved"]);
        let verified = 0;
        view.providerCalls = { ...calls(), verify: async (id, token, source) => {
          verified++;
          assert.deepStrictEqual([token, source], [key, env ? "env" : "config"]);
          return { ok: true, connection: { id, key: token, source } };
        } };
        const connect = (view as unknown as { connectProvider: (id: ProviderId, cfg: unknown, say: (s: string) => void) => Promise<unknown> }).connectProvider.bind(view);
        assert.notStrictEqual(await connect("directionally-local", env ? null : { providers: { "directionally-local": { apiKey: key } } }, () => {}), "back");
        assert.strictEqual(verified, 1);
        assert.strictEqual(await readPersistedConfig(), null);
        view.dispose();
      }
    });

    it("a failed saved key returns to the chooser so it can be replaced", async () => {
      await fresh();
      const bad = "dl_sk_dummy_saved_revoked";
      const { view } = await fakeView(["saved", "key"], [key]);
      const seen: string[] = [];
      view.providerCalls = { ...calls(), verify: async (id, token, source) => {
        seen.push(token!);
        return token === bad ? { ok: false, message: "Revoked" } : { ok: true, connection: { id, key: token, source } };
      } };
      const connect = (view as unknown as { connectProvider: (id: ProviderId, cfg: unknown, say: (s: string) => void) => Promise<unknown> }).connectProvider.bind(view);
      assert.notStrictEqual(await connect("directionally-local", { providers: { "directionally-local": { apiKey: bad } } }, () => {}), "back");
      assert.deepStrictEqual(seen, [bad, key]);
      view.dispose();
    });

    it("still verifies signed-in device JWTs through the Free path", async () => {
      await fresh();
      const jwt = "eyJhbGciOiJIUzI1NiJ9.dummy.signature";
      const { view } = await fakeView(["free"]);
      let verified = 0;
      view.providerCalls = { ...calls(), dlSignIn: async () => ({ key: jwt }), verify: async (id, token, source) => {
        verified++;
        assert.deepStrictEqual([token, source], [jwt, "signin"]);
        return { ok: true, connection: { id, key: token, source } };
      } };
      assert.strictEqual(await view.firstRunSetup({ upgrading: false }), true);
      assert.strictEqual(verified, 1);
      view.dispose();
    });
  });

  it("puts the invite line right under the sign-in line on the free tier", async () => {
    await fresh();
    const { view, said } = await fakeView(["free"]);
    const referral = { link: "https://dl.new/r/octo42", joined: 0, activeThisWeek: 0, bonusTokensPerWeek: 0, bonusCapPerWeek: 50_000_000 };
    view.providerCalls = {
      dlSignIn: async () => ({ key: "at-1" }),
      verify: async (id: ProviderId, key: string | undefined, source) => ({ ok: true, connection: { id, ...(key ? { key } : {}), source } }),
      dlMe: async () => ({ ...me, referral }),
      dlFreeModels: async () => [],
    };
    assert.strictEqual(await view.firstRunSetup({ upgrading: false }), true);
    const lines = said();
    const at = lines.findIndex((l) => l.startsWith("✓ Signed in as @octo"));
    assert.ok(at >= 0);
    assert.strictEqual(lines[at + 1], "Your invite link: https://dl.new/r/octo42 (/invite)");
    view.dispose();
  });

  describe("the dl claude / dl opencode tip after a new sign-in", () => {
    const savedBy = process.env.AUTOPILOT_LAUNCHED_BY;
    after(() => {
      if (savedBy === undefined) delete process.env.AUTOPILOT_LAUNCHED_BY;
      else process.env.AUTOPILOT_LAUNCHED_BY = savedBy;
    });
    const calls = (onSignIn: () => void = () => {}) => ({
      dlSignIn: async () => (onSignIn(), { key: "at-1" }),
      verify: async (id: ProviderId, key: string | undefined, source: KeySource) => ({ ok: true as const, connection: { id, ...(key ? { key } : {}), source } }),
      dlMe: async () => me,
      dlFreeModels: async () => [],
    });

    it("started by dl: one line right after the sign-in line, once", async () => {
      process.env.AUTOPILOT_LAUNCHED_BY = "dl";
      await fresh();
      const { view, said } = await fakeView(["free"]);
      view.providerCalls = calls();
      assert.strictEqual(await view.firstRunSetup({ upgrading: false }), true);
      const lines = said();
      const at = lines.findIndex((l) => l.startsWith("✓ Signed in as @octo"));
      assert.ok(at >= 0);
      assert.strictEqual(lines[at + 1], DL_OTHER_AGENTS_LINE);
      assert.strictEqual(DL_OTHER_AGENTS_LINE, "Already use Claude Code or OpenCode? Run dl claude or dl opencode to use your free dl tokens there.");
      assert.strictEqual(lines.filter((l) => l === DL_OTHER_AGENTS_LINE).length, 1);
      view.dispose();
    });

    it("not when the saved sign-in is reused, and not without dl", async () => {
      process.env.AUTOPILOT_LAUNCHED_BY = "dl";
      await fresh();
      let signIns = 0;
      const reused = await fakeView(["use"]);
      reused.view.providerCalls = calls(() => signIns++);
      const say = (m: string) => void reused.sent.push({ type: "RuntimeError", payload: { message: m } });
      const signIn = (reused.view as unknown as { freeTierSignIn: (cfg: unknown, say: (m: string) => void) => Promise<{ kind: string }> }).freeTierSignIn.bind(reused.view);
      assert.strictEqual((await signIn({ providers: { "directionally-local": { apiKey: "at-saved" } } }, say)).kind, "connected");
      assert.strictEqual(signIns, 0, "the saved sign-in, no new one");
      assert.ok(reused.said().some((l) => l.startsWith("✓ Signed in as @octo")));
      assert.ok(!reused.said().includes(DL_OTHER_AGENTS_LINE));
      reused.view.dispose();

      delete process.env.AUTOPILOT_LAUNCHED_BY;
      await fresh();
      const plain = await fakeView(["free"]);
      plain.view.providerCalls = calls();
      assert.strictEqual(await plain.view.firstRunSetup({ upgrading: false }), true);
      assert.ok(plain.said().some((l) => l.startsWith("✓ Signed in as @octo")));
      assert.ok(!plain.said().includes(DL_OTHER_AGENTS_LINE), "plain autopilot: dl may not be installed");
      plain.view.dispose();
    });
  });

  it("Free goes straight into the sign-in, then saves the free model and says who signed in", async () => {
    await fresh();
    const { view, prompts, said } = await fakeView(["free"]);
    let signIns = 0;
    view.providerCalls = {
      dlSignIn: async () => (signIns++, { key: "at-1" }),
      verify: async (id: ProviderId, key: string | undefined, source) => ({ ok: true, connection: { id, ...(key ? { key } : {}), source } }),
      dlMe: async () => me,
      dlFreeModels: async () => [],
    };
    assert.strictEqual(await view.firstRunSetup({ upgrading: false }), true);
    assert.strictEqual(signIns, 1);
    assert.strictEqual(prompts.length, 1, "no provider list, no model picker");
    const lines = said();
    assert.ok(lines.some((l) => l.includes("Free tokens come with usage counts")), "the disclosure is on the sign-in screen");
    assert.ok(lines.some((l) => /^✓ Signed in as @octo · 50M free tokens a week · back every \w+day$/.test(l)));
    assert.ok(!lines.some((l) => /billed/.test(l)));
    assert.ok(!lines.some((l) => /^Invite friends/.test(l)), "no invite line without an invite link");
    const cfg = JSON.parse(await readFile(configPath(), "utf8"));
    assert.deepStrictEqual([cfg.provider, cfg.model, cfg.providers["directionally-local"].apiKey], ["directionally-local", DL_FREE_MODEL, "at-1"]);
    view.dispose();
  });

  const code = { deviceCode: "d", userCode: "WLZH-2682", verificationUri: "u", verificationUriComplete: "https://free.example/device?user_code=WLZH-2682", intervalSec: 5, expiresInSec: 600 };

  it("keeps the code and link on screen while it waits, even when the renderer draws late", async () => {
    const savedNoBrowser = process.env.AUTOPILOT_NO_BROWSER;
    process.env.AUTOPILOT_NO_BROWSER = "1";
    try {
      for (let attempt = 0; attempt < 10; attempt++) {
        await fresh();
        const { view, sent } = await fakeView(["free"]);
        // A renderer that draws what it is sent only after 200 ms, and clears its
        // live area (anything not drawn yet) when it lends the terminal.
        const drawn: string[] = [];
        let suspended = false;
        const flush = (upTo: number) => setTimeout(() => {
          if (!suspended) for (const s of sent.slice(0, upTo)) if (s.type === "RuntimeError") drawn.push(String(s.payload.message));
        }, 200);
        const sdk = (view as unknown as { sdk: Record<string, unknown> }).sdk;
        sdk.suspendTerminal = async () => ((suspended = true), { supported: true });
        sdk.resumeTerminal = () => void (suspended = false);
        const stdin = Object.assign(new EventEmitter(), { isTTY: true, isRaw: false, setRawMode(v: boolean) { this.isRaw = v; return this; }, resume() { return this; }, pause() { return this; } });
        const written: string[] = [];
        view.terminalIo = { stdin: stdin as never, stdout: { isTTY: true, columns: 60, write: (s: string) => (written.push(s), true) } as never };
        let onScreen = "";
        view.providerCalls = {
          dlSignIn: async (onCode) => {
            onCode(code);
            flush(sent.length);
            // However long the browser takes: look once the waiting text is up.
            for (let i = 0; i < 50 && written.length === 0; i++) await new Promise((r) => setImmediate(r));
            assert.ok(suspended, "the terminal is lent while waiting");
            onScreen = [...drawn, written.join("")].join("\n");
            return { key: "at-1" };
          },
          verify: async (id: ProviderId, key: string | undefined, source) => ({ ok: true, connection: { id, ...(key ? { key } : {}), source } }),
          dlMe: async () => me,
          dlFreeModels: async () => [],
        };
        assert.strictEqual(await view.firstRunSetup({ upgrading: false }), true);
        assert.match(onScreen, /Your code is WLZH-2682/, `attempt ${attempt}: the code is on screen`);
        assert.ok(onScreen.includes("https://free.example/device?user_code=WLZH-2682"), "and where to enter it");
        assert.ok(onScreen.includes(DL_WAITING_LINE));
        // Drawn wrapped at word boundaries to fit 60 columns; every row it took is erased.
        const rows = written[0]!.split("\r\n");
        assert.ok(rows.every((r) => r.replace("\r\x1b[2K", "").length < 60), JSON.stringify(rows));
        assert.ok(written.at(-1)!.includes(`\x1b[${rows.length - 1}A\x1b[J`), JSON.stringify(written.at(-1)));
        view.dispose();
      }
    } finally {
      if (savedNoBrowser === undefined) delete process.env.AUTOPILOT_NO_BROWSER;
      else process.env.AUTOPILOT_NO_BROWSER = savedNoBrowser;
    }
  });

  it("shows the whole sign-in paragraph on a retry too, not only the waiting line", async () => {
    await fresh();
    const savedNoBrowser = process.env.AUTOPILOT_NO_BROWSER;
    process.env.AUTOPILOT_NO_BROWSER = "1";
    try {
      const { view, said } = await fakeView(["free", "free"]);
      const sdk = (view as unknown as { sdk: Record<string, unknown> }).sdk;
      sdk.suspendTerminal = async () => ({ supported: true });
      sdk.resumeTerminal = () => {};
      const stdin = Object.assign(new EventEmitter(), { isTTY: true, isRaw: false, setRawMode(v: boolean) { this.isRaw = v; return this; }, resume() { return this; }, pause() { return this; } });
      let written = "";
      view.terminalIo = { stdin: stdin as never, stdout: { isTTY: true, columns: 120, write: (s: string) => ((written += s), true) } as never };
      const codes = [code, { ...code, userCode: "VZKH-0699", verificationUriComplete: "https://free.example/device?user_code=VZKH-0699" }];
      const paragraph = (c: typeof code) =>
        `Your code is ${c.userCode}. Open ${c.verificationUriComplete} in a browser on any device, sign in with GitHub and approve it (enter an invite code there if asked).`;
      const drawn: string[] = [];
      let attempt = 0;
      view.providerCalls = {
        dlSignIn: async (onCode) => {
          const c = codes[attempt++]!;
          written = "";
          onCode(c);
          for (let i = 0; i < 50 && written === ""; i++) await new Promise((r) => setImmediate(r));
          drawn.push(written.replace(/\r\n/g, " ").replace(/\r\x1b\[2K/, ""));
          if (attempt === 1) throw new DlError("expired_token", "The sign-in code expired before it was approved. Choose Free again for a new code.");
          return { key: "at-1" };
        },
        verify: async (id: ProviderId, key: string | undefined, source) => ({ ok: true, connection: { id, ...(key ? { key } : {}), source } }),
        dlMe: async () => me,
        dlFreeModels: async () => [],
      };
      assert.strictEqual(await view.firstRunSetup({ upgrading: false }), true);
      assert.strictEqual(drawn.length, 2);
      for (const [i, d] of drawn.entries()) {
        assert.ok(d.includes(paragraph(codes[i]!)), `attempt ${i + 1} shows the whole paragraph while it waits: ${d}`);
        assert.ok(d.endsWith(DL_WAITING_LINE));
      }
      // Once each wait ends the paragraph is said, so it stays in the scrollback (before the expiry line).
      const text = said();
      const first = text.indexOf(paragraph(codes[0]!));
      const expired = text.findIndex((l) => /expired before it was approved/.test(l));
      assert.ok(first >= 0 && expired > first, JSON.stringify(text));
      assert.ok(text.indexOf(paragraph(codes[1]!)) > expired);
      view.dispose();
    } finally {
      if (savedNoBrowser === undefined) delete process.env.AUTOPILOT_NO_BROWSER;
      else process.env.AUTOPILOT_NO_BROWSER = savedNoBrowser;
    }
  });

  it("shows the disclosure once, says where to approve without claiming a browser opened, and ignores typing while it waits", async () => {
    await fresh();
    const savedNoBrowser = process.env.AUTOPILOT_NO_BROWSER;
    process.env.AUTOPILOT_NO_BROWSER = "1";
    try {
      const { view, said } = await fakeView(["free"]);
      view.providerCalls = {
        dlSignIn: async (onCode) => {
          onCode(code);
          assert.strictEqual(view.signInWaiting, dlWaitingText(code), "typed input is answered with the waiting text meanwhile");
          return { key: "at-1" };
        },
        verify: async (id: ProviderId, key: string | undefined, source) => ({ ok: true, connection: { id, ...(key ? { key } : {}), source } }),
        dlMe: async () => me,
        dlFreeModels: async () => [],
      };
      assert.strictEqual(await view.firstRunSetup({ upgrading: false }), true);
      const text = said().join("\n");
      assert.strictEqual(text.split(DL_DISCLOSURE).length - 1, 1, "the disclosure is said once");
      assert.match(text, /Your code is WLZH-2682\. Open https:\/\/free\.example\/device\?user_code=WLZH-2682 in a browser on any device, sign in with GitHub and approve it \(enter an invite code there if asked\)\./);
      assert.doesNotMatch(text, /browser is open|Opened your browser/);
      assert.ok(said().includes(dlWaitingText(code)), "without a terminal to lend, the waiting text is said");
      assert.strictEqual(view.signInWaiting, null);
      view.dispose();
    } finally {
      if (savedNoBrowser === undefined) delete process.env.AUTOPILOT_NO_BROWSER;
      else process.env.AUTOPILOT_NO_BROWSER = savedNoBrowser;
    }
  });

  for (const denial of ["account_too_new", "not_invited", "cohort_full", "too_many_signups", "paused"] as DlDenial[]) {
    it(`a ${denial} denial says why and asks the question again`, async () => {
      await fresh();
      const { view, prompts, said } = await fakeView(["free", null]);
      const message = dlDenialLine(denial, { where: "signin" });
      view.providerCalls = {
        ...view.providerCalls,
        dlSignIn: async () => {
          throw new DlError(denial === "paused" ? "service_paused" : "access_denied", message, 400, { reason: denial });
        },
      };
      assert.strictEqual(await view.firstRunSetup({ upgrading: false }), false);
      assert.ok(said().includes(message));
      assert.ok(!said().some((l) => /choose it again/i.test(l)));
      assert.strictEqual(prompts[1]?.payload.prompt, FIRST_RUN_QUESTION);
      assert.strictEqual(prompts[1]?.payload.default, undefined);
      view.dispose();
    });
  }

  it("a cancelled sign-in asks again, with nothing marked current", async () => {
    await fresh();
    const { view, prompts } = await fakeView(["free", null]);
    view.providerCalls = {
      ...view.providerCalls,
      dlSignIn: async (_onCode, signal) => {
        view.signIn?.abort();
        throw Object.assign(new Error("aborted"), { name: "AbortError", signal });
      },
    };
    assert.strictEqual(await view.firstRunSetup({ upgrading: false }), false);
    assert.strictEqual(prompts[1]?.payload.prompt, FIRST_RUN_QUESTION);
    assert.strictEqual(prompts[1]?.payload.default, undefined);
    view.dispose();
  });

  it("uses a known provider's key from the environment without asking", async () => {
    await fresh();
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-key";
    const env = { ANTHROPIC_API_KEY: "sk-ant-test-key" };
    const envKey = envKeyProvider(env)!;
    assert.deepStrictEqual(envKey, { id: "anthropic", envVar: "ANTHROPIC_API_KEY" });
    assert.strictEqual(envKeyLine(envKey), "Using Anthropic with ANTHROPIC_API_KEY from your environment.");
    const { view, prompts } = await fakeView(["claude-test-model"]);
    let verified: unknown;
    view.providerCalls = {
      ...view.providerCalls,
      verify: async (id: ProviderId, key: string | undefined, source) => ((verified = [id, key, source]), { ok: true, connection: { id, ...(key ? { key } : {}), source } }),
    };
    assert.strictEqual(await view.firstRunSetup({ upgrading: false, envKey }), true);
    assert.deepStrictEqual(verified, ["anthropic", "sk-ant-test-key", "env"]);
    assert.ok(!prompts.some((p) => p.payload.prompt === FIRST_RUN_QUESTION), "the question isn't forced");
    assert.match(String(prompts[0]?.payload.prompt), /Anthropic model/);
    const cfg = JSON.parse(await readFile(configPath(), "utf8"));
    assert.deepStrictEqual([cfg.provider, cfg.model], ["anthropic", "claude-test-model"]);
    assert.strictEqual(cfg.providers?.anthropic?.apiKey, undefined, "a key from the environment is never written to disk");
    view.dispose();
  });

  it("detects no env key when none is set, and OpenRouter first when several are", () => {
    assert.strictEqual(envKeyProvider({}), undefined);
    assert.strictEqual(envKeyProvider({ ANTHROPIC_API_KEY: "a", OPENROUTER_API_KEY: "sk-or-x" })?.id, "openrouter");
    assert.strictEqual(envKeyProvider({ AUTOPILOT_DL_FREE_TOKEN: "t" }), undefined, "the free tier's token doesn't skip the question");
  });

  it("`autopilot connect --state-file` shows the provider list without the free tier, never the question", async () => {
    await fresh();
    const { view, prompts, options } = await fakeView([null]);
    assert.strictEqual(await view.connectSetup({ exclude: HIDDEN_WITHOUT_GATEWAY }), null);
    assert.strictEqual(prompts[0]?.payload.prompt, "Connect a model provider");
    assert.ok(!options(0).includes("directionally-local"));
    view.dispose();
  });

  it("`autopilot connect` without --state-file asks the same question", async () => {
    await fresh();
    const { view, prompts } = await fakeView([null]);
    assert.strictEqual(await view.connectSetup({}), null);
    assert.strictEqual(prompts[0]?.payload.prompt, FIRST_RUN_QUESTION);
    view.dispose();
  });
});

describe("first run and /provider: the free tier's status", () => {
  const ENV = ["XDG_CONFIG_HOME", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "AUTOPILOT_PROVIDER", "AUTOPILOT_DL_FREE_TOKEN"];
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  let root: string;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "free-status-home-"));
  });
  const fresh = async () => {
    for (const k of ENV) delete process.env[k];
    process.env.XDG_CONFIG_HOME = await mkdtemp(join(root, "h-"));
  };
  after(async () => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await rm(root, { recursive: true, force: true });
  });
  const waitlist: DlFreeStatus = { free: "waitlist", reason: "weekly_budget", message: "Free is full this week; sign in to join the queue.", opensAt: "2026-11-09T12:00:00.000Z" };
  const paused: DlFreeStatus = { free: "paused", reason: "credit_exhausted", message: "Free is paused for now; use your own key meanwhile.", opensAt: null };

  it("waitlist: Free says when it opens, the subtitle carries the message, and choosing it still signs in", async () => {
    await fresh();
    const { view, prompts } = await fakeView(["free"]);
    view.freeStatus = async () => waitlist;
    let signIns = 0;
    view.providerCalls = {
      dlSignIn: async () => (signIns++, { key: "at-1" }),
      verify: async (id: ProviderId, key: string | undefined, source) => ({ ok: true, connection: { id, ...(key ? { key } : {}), source } }),
      dlMe: async () => me,
      dlFreeModels: async () => [],
    };
    assert.strictEqual(await view.firstRunSetup({ upgrading: false }), true);
    const first = prompts[0]!.payload;
    const free = (first.options as Option[])[0]!;
    assert.strictEqual(free.value, "free");
    assert.match(String(free.description), /^waitlist, opens \w{3} \d{1,2} \w{3}$/);
    assert.strictEqual(first.subtitle, `${waitlist.message} · Esc to quit`);
    assert.strictEqual(signIns, 1);
    view.dispose();
  });

  it("paused: own key is first, choosing Free says the message and asks again", async () => {
    await fresh();
    const { view, prompts, said } = await fakeView(["free", null]);
    view.freeStatus = async () => paused;
    let signIns = 0;
    view.providerCalls = {
      dlSignIn: async () => (signIns++, { key: "at-1" }),
      verify: async () => ({ ok: false, message: "unexpected" }) as never,
      dlMe: async () => me,
      dlFreeModels: async () => [],
    };
    assert.strictEqual(await view.firstRunSetup({ upgrading: false }), false);
    const options = prompts[0]!.payload.options as Option[];
    assert.deepStrictEqual(options.map((o) => o.value), ["own-key", "gpus", "free"]);
    assert.strictEqual(options[2]!.label, "Free — paused");
    assert.strictEqual(prompts[0]!.payload.default, undefined, "no ✓ current: own key is selected by being first");
    assert.strictEqual(prompts[0]!.payload.subtitle, `${paused.message} · Esc to quit`);
    assert.ok(said().includes(paused.message));
    assert.strictEqual(prompts[1]?.payload.prompt, FIRST_RUN_QUESTION, "back to the question");
    assert.strictEqual(signIns, 0);
    view.dispose();
  });

  it("a status that can't be read leaves the question as it was", async () => {
    await fresh();
    const { view, prompts } = await fakeView([null]);
    view.freeStatus = async () => {
      throw new Error("boom");
    };
    assert.strictEqual(await view.firstRunSetup({ upgrading: false }), false);
    assert.deepStrictEqual(
      (prompts[0]!.payload.options as Option[]).map((o) => `${o.value} · ${o.description}`),
      firstRunChoices().map((c) => `${c.value} · ${c.description}`),
    );
    view.dispose();
  });

  it("/provider paused: dl keys stay available but device admission is blocked", async () => {
    await fresh();
    const { view, prompts, said } = await fakeView(["directionally-local", "signin", null, null]);
    view.providerCalls = { ...view.providerCalls, dlSignIn: async () => { assert.fail("paused device sign-in must not start"); } };
    view.freeStatus = async () => paused;
    await (view as unknown as { providerSetup(): Promise<void> }).providerSetup();
    const options = prompts[0]!.payload.options as Option[];
    const dl = options.find((o) => o.value === "directionally-local");
    assert.ok(dl && !dl.label.includes("paused"));
    assert.strictEqual(prompts[1]?.payload.prompt, "Connect dl");
    assert.ok((prompts[1]?.payload.options as Option[]).some((o) => o.value === "key"));
    assert.strictEqual(prompts[2]?.payload.prompt, "Connect dl");
    assert.ok(said().includes(paused.message));
    assert.strictEqual(prompts[3]?.payload.prompt, prompts[0]!.payload.prompt, "the provider list again");
    view.dispose();
  });

  it("/provider when signed in: no change", async () => {
    await fresh();
    process.env.AUTOPILOT_DL_FREE_TOKEN = "at-1";
    const { view, prompts } = await fakeView([null]);
    view.freeStatus = async () => paused;
    await (view as unknown as { providerSetup(): Promise<void> }).providerSetup();
    const free = (prompts[0]!.payload.options as Option[]).find((o) => o.value === "directionally-local");
    assert.ok(free && !/paused/.test(free.label));
    view.dispose();
  });
});

