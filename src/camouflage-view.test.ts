import { describe, it } from "node:test";
import assert from "node:assert";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catchDlAuth, helpFooter, helpOptions, listMentionDir, modelOptions, modelPickerSubtitle, noticeSeverity, queuePlanOptions, rendererExitIsUserQuit, selectAllowsFilter, shouldSendSubagentPolicyNotice, splitBangResult, statusSegments, syncSlashCommands, toolOutputWithCommand, toolRow, permissionDetail, toolSummary, validateCommandName, View, walkFiles } from "./camouflage-view.js";
import { PENDING_CONFIRMATION_TITLE } from "./ui/terminal-title.js";
import { attachLifecycle } from "./camouflage-lifecycle.test-support.js";
import type { AppActions, AppSnapshot } from "./ui/app-bridge.js";
import type { ChatEvent } from "./ui/view-types.js";
import { listModels, registerProviderModels } from "./models/registry.js";
import { DL_PROVIDER_ID, DlError, dlFreeModelEntries, normalizeDlMe, setLastKnownDlMe } from "./providers/directionally-local.js";
import { DL_FALLBACK_PROVIDERS, parseDlProviders, setDlProvidersCache, type DlUsableModel } from "./providers/dl-free-providers.js";
import { bashTool } from "./tools/bash.js";
import { jobStartTool } from "./tools/jobs.js";

describe("Camouflage event sync helpers", () => {
  it("registers slash commands only when the complete payload changes", () => {
    const sent: { name: string; description?: string; args_hint?: string }[][] = [];
    const send = (commands: { name: string; description?: string; args_hint?: string }[]) => sent.push(commands);
    let key = syncSlashCommands([], [], undefined, send);
    key = syncSlashCommands([], [], key, send);
    key = syncSlashCommands([{ name: "review", description: "Review changes" }], [], key, send);
    key = syncSlashCommands([{ name: "review", description: "Review changes" }], [], key, send);
    key = syncSlashCommands([{ name: "review", description: "Review carefully" }], [], key, send);
    assert.equal(sent.length, 3, "startup sends once, then only the add and edit changes");
    assert.ok(sent[0]!.some((command) => command.args_hint), "built-in argument hints are in the registered payload");
    assert.deepEqual(sent[2]!.at(-1), { name: "review", description: "Review carefully (custom)" });
  });

  it("registers skills as completions that insert /<name> instead of running bare", () => {
    const sent: { name: string; description?: string; args_hint?: string }[][] = [];
    const send = (commands: { name: string; description?: string; args_hint?: string }[]) => sent.push(commands);
    syncSlashCommands(
      [{ name: "deploy", description: "Ship it" }],
      [
        { name: "review", description: "Review the current diff" },
        { name: "help", description: "Shadowed by the built-in" },
        { name: "deploy", description: "A custom command owns this name" },
      ],
      undefined,
      send,
    );
    const commands = sent[0]!;
    const review = commands.find((command) => command.name === "review");
    assert.deepEqual(review, { name: "review", description: "skill: Review the current diff", args_hint: "<prompt>" });
    // A bracketed hint would make Enter run the command bare; a bare one inserts "/name ".
    assert.ok(!review!.args_hint!.trimStart().startsWith("["), "picking a skill inserts /name, it does not run it");
    assert.equal(commands.filter((command) => command.name === "help").length, 1, "a built-in name is never registered twice");
    assert.equal(commands.filter((command) => command.name === "deploy").length, 1, "a custom command keeps its name");
    assert.ok(!commands.some((command) => command.description?.startsWith("skill:") && command.name === "deploy"));
  });

  it("deduplicates repeated policy notices but keeps user-directed decisions", () => {
    const sent = new Set<string>();
    const automatic = "Subagent policy: auto will assess this substantial task for independent work; worker calls remain permission-gated.";
    assert.equal(shouldSendSubagentPolicyNotice(automatic, sent), true);
    assert.equal(shouldSendSubagentPolicyNotice(automatic, sent), false);
    assert.equal(shouldSendSubagentPolicyNotice("Subagent policy: auto policy changed.", sent), true);
    const explicit = "Subagent policy: respecting your explicit request to delegate. Worker calls still require permission.";
    assert.equal(shouldSendSubagentPolicyNotice(explicit, sent), true);
    assert.equal(shouldSendSubagentPolicyNotice(explicit, sent), true);
  });

  it("strips bang status from output and preserves ordinary tool output", () => {
    assert.deepEqual(splitBangResult("! false", "exit=7\nfailed\n"), { output: "failed\n", status: "exit=7", exitCode: 7 });
    assert.deepEqual(splitBangResult("! kill", "signal=SIGTERM\npartial output"), { output: "partial output", status: "signal=SIGTERM" });
    assert.deepEqual(splitBangResult("Bash", "exit=1\nnot a bang command"), { output: "exit=1\nnot a bang command" });
  });
});
describe("rendererExitIsUserQuit", () => {
  it("treats a clean exit and SIGINT as the user quitting", () => {
    assert.equal(rendererExitIsUserQuit(0, null), true, "Ctrl+C twice exits cleanly");
    assert.equal(rendererExitIsUserQuit(null, "SIGINT"), true, "Ctrl+C delivered as SIGINT is a quit, not a crash");
  });

  it("treats other signals and non-zero exits as crashes", () => {
    assert.equal(rendererExitIsUserQuit(null, "SIGSEGV"), false);
    assert.equal(rendererExitIsUserQuit(null, "SIGTERM"), false);
    assert.equal(rendererExitIsUserQuit(1, null), false);
    assert.equal(rendererExitIsUserQuit(0, "SIGKILL"), false);
  });
});

describe("noticeSeverity (#889)", () => {
  it("shows warning-toned info events, such as a failed hook, as warnings", () => {
    assert.strictEqual(noticeSeverity({ kind: "info", key: "k", text: "hook x (PreToolUse) failed: …", tone: "warn" }), "warn");
    assert.strictEqual(noticeSeverity({ kind: "info", key: "k", text: "plain" }), "info");
  });
});

describe("listMentionDir", () => {
  it("lists the folder being typed, folders first, prefixed as typed", async () => {
    const root = await mkdtemp(join(tmpdir(), "mention-"));
    await mkdir(join(root, "proj"));
    await mkdir(join(root, "zeta"));
    await writeFile(join(root, "a.md"), "");
    await writeFile(join(root, ".hidden"), "");
    const cwd = join(root, "proj");
    assert.deepEqual(await listMentionDir(cwd, "../"), { dir: "../", entries: ["../proj/", "../zeta/", "../a.md"] });
    assert.deepEqual((await listMentionDir(cwd, "..")).dir, "../");
    assert.deepEqual((await listMentionDir(cwd, "../ze")).entries[0], "../proj/");
    assert.deepEqual(await listMentionDir(cwd, "../nope/x"), { dir: "../nope/", entries: [] });
  });
});

describe("walkFiles: @ mentions outside a git repo", () => {
  it("walks a plain folder, skipping dot-folders and dependency trees", async () => {
    const root = await mkdtemp(join(tmpdir(), "walk-"));
    await mkdir(join(root, "src"));
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(root, ".git"));
    await writeFile(join(root, "README.md"), "");
    await writeFile(join(root, "src", "a.ts"), "");
    await writeFile(join(root, "node_modules", "pkg", "index.js"), "");
    await writeFile(join(root, ".git", "config"), "");
    assert.deepEqual(walkFiles(root), ["README.md", "src/a.ts"]);
  });

  it("stops at the file cap and the time budget", async () => {
    const root = await mkdtemp(join(tmpdir(), "walk-"));
    for (let i = 0; i < 10; i++) await writeFile(join(root, `f${i}.txt`), "");
    assert.equal(walkFiles(root, { maxFiles: 3 }).length, 3);
    let t = 0;
    const files = walkFiles(root, { maxMs: 15, now: () => (t += 10) });
    assert.ok(files.length < 10, "the time budget stops the walk");
  });
});

describe("tool rows", () => {
  it("splits a render title into name and arguments", () => {
    assert.deepEqual(toolRow("read", "read src/a.ts", "{}"), { label: "Read", args: "src/a.ts" });
    assert.deepEqual(toolRow("mcp_x_y", undefined, '{"q":1}'), { label: "mcp_x_y", args: '{"q":1}' });
  });
  it("describes execute_code by its reasoning or first code line instead of raw JSON", () => {
    assert.deepEqual(toolRow("execute_code", undefined, '{"code":"const p = 1;\\nconsole.log(p);","reasoning":"Check the  worktree state"}'), { label: "Code", args: "Check the worktree state" });
    assert.deepEqual(toolRow("execute_code", undefined, '{"code":"// read files\\nconst r = await api.read({path:\\"a\\"});"}'), { label: "Code", args: 'const r = await api.read({path:"a"});' });
    assert.deepEqual(toolRow("execute_code", undefined, "not json"), { label: "Code", args: "running a code batch" });
  });
  it("collapses a long shell command to a short preview with +N lines", () => {
    const script = ["for r in 1 2 3; do", '  echo "=== rep $r"', ...Array.from({ length: 12 }, (_, i) => `  echo ${i}`), "done"].join("\n");
    const raw = JSON.stringify({ command: script });
    const title = bashTool.render!({ command: script }).title;
    assert.equal(title, "$ for r in 1 2 3; do … +14 lines");
    assert.deepEqual(toolRow("bash", title, raw), { label: "Bash", args: "$ for r in 1 2 3; do … +14 lines" });
    assert.deepEqual(toolRow("bash", title, raw, 80), { label: "Bash", args: "$ for r in 1 2 3; do … +14 lines" });
    const job = jobStartTool.render!({ command: script }).title;
    assert.equal(job, "job_start: for r in 1 2 3; do … +14 lines");
    assert.deepEqual(toolRow("job_start", job, raw, 80), { label: "Job_start", args: "job_start: for r in 1 2 3; do … +14 lines" });
  });
  it("keeps short shell commands unchanged and fits long lines to the terminal", () => {
    const raw = JSON.stringify({ command: "npm test" });
    assert.deepEqual(toolRow("bash", bashTool.render!({ command: "npm test" }).title, raw, 80), { label: "Bash", args: "$ npm test" });
    const long = `echo ${"x".repeat(300)}`;
    const row = toolRow("bash", bashTool.render!({ command: long }).title, JSON.stringify({ command: long }), 60);
    assert.equal(Array.from(row.args).length, 60 - "Bash".length - 12);
    assert.match(row.args, /^\$ echo x+…$/);
    assert.equal(Array.from(toolRow("bash", bashTool.render!({ command: long }).title, JSON.stringify({ command: long })).args).length, 120);
  });
  it("puts a collapsed command in the expandable output, after the result", () => {
    assert.equal(toolOutputWithCommand("ok\n", "npm test"), "ok\n");
    assert.equal(toolOutputWithCommand("ok\n", "make\nmake test"), "ok\n\nFull command:\nmake\nmake test");
    assert.equal(toolOutputWithCommand("", "make\nmake test"), "Full command:\nmake\nmake test");
    assert.equal(toolOutputWithCommand("ok", undefined), "ok");
  });
  it("summarizes results", () => {
    assert.equal(toolSummary("read", true, false, "a\nb\nc\n"), "3 lines");
    assert.equal(toolSummary("grep", true, false, ""), "No matches");
    assert.equal(toolSummary("bash", false, false, "\nboom: failed\n"), "boom: failed");
    assert.match(toolSummary("edit", false, true, "Permission denied"), /declined/);
  });
});

describe("modelOptions", () => {
  it("matches the Ink picker: current, then best & latest, then the rest, with columns", () => {
    const models = listModels().filter((m) => m.supports.tools);
    const current = models[models.length - 1]!.id;
    const opts = modelOptions(models, current);
    assert.equal(opts.length, models.length, "every model is reachable");
    assert.ok(opts.every((o) => o.columns?.length === 2), "context and price columns");
    const sections = [...new Set(opts.map((o) => o.section))];
    assert.ok(sections.some((x) => x?.startsWith("Best & latest")));
    if (sections[0] === "Current") assert.equal(opts[0]!.value, current);
  });

  it("locks GPT-6 on Starter and leaves DeepSeek active, with the Starter allowance", () => {
    const me = normalizeDlMe({
      login: "starter",
      level: "starter",
      levelReason: "account_too_new",
      thresholds: { minAccountAgeDays: 90, minPublicRepos: 3, minContributions: 50 },
      allowance: { tokensPerWeek: 5_000_000, usedThisWeek: 0, remaining: 5_000_000, resetsAt: "2026-11-09T00:00:00.000Z" },
      pools: { luna: { tokensPerWeek: 5_000_000, usedThisWeek: 0, remaining: 5_000_000, models: ["gpt-6-luna", "deepseek/deepseek-v4.1-flash-1017"] } },
    })!;
    setLastKnownDlMe(me);
    const models = dlFreeModelEntries();
    registerProviderModels(DL_PROVIDER_ID, models);
    try {
      const opts = modelOptions(models, "gpt-6-luna");
      const luna = opts.find((o) => o.value === "gpt-6-luna")!;
      assert.equal(luna.state, "off");
      assert.match(luna.description ?? "", /locked on Starter — DeepSeek only/);
      const deepseek = opts.find((o) => o.value === "deepseek/deepseek-v4.1-flash-1017")!;
      assert.equal(deepseek.state, undefined);
      assert.ok(deepseek.columns?.some((c) => /5M of 5M left this week/.test(c)));
    } finally {
      setLastKnownDlMe(null);
      registerProviderModels("openrouter", []);
    }
  });
});

describe("modelOptions while GPT-6 is paused on the free tier", () => {
  it("still lists GPT-6 models, marked (paused), and leaves DeepSeek active", () => {
    const me = normalizeDlMe({
      login: "octo",
      allowance: { tokensPerWeek: 50_000_000, usedThisWeek: 0, remaining: 50_000_000, resetsAt: "2026-11-23T00:00:00.000Z" },
      budgets: { gpt6: { usdPerWeek: 0, spentUsd: 0 }, deepseek: { usdPerWeek: 2, spentUsd: 0 } },
    })!;
    setLastKnownDlMe(me);
    const models = dlFreeModelEntries();
    registerProviderModels(DL_PROVIDER_ID, models);
    try {
      const opts = modelOptions(models, "deepseek/deepseek-v4.1-flash-1017");
      for (const id of ["gpt-6-luna", "gpt-6.1-sol", "gpt-6-astra"]) {
        const row = opts.find((o) => o.value === id)!;
        assert.ok(row, `${id} is still listed`);
        assert.equal(row.description, "(paused)");
        assert.equal(row.state, "off");
      }
      const deepseek = opts.find((o) => o.value === "deepseek/deepseek-v4.1-flash-1017")!;
      assert.equal(deepseek.state, undefined);
      assert.equal(deepseek.description, undefined);
      // A GPT-6 budget above $0: nothing is marked.
      setLastKnownDlMe(normalizeDlMe({ ...me, budgets: { gpt6: { usdPerWeek: 2, spentUsd: 0 }, deepseek: { usdPerWeek: 2, spentUsd: 0 } } })!);
      assert.equal(modelOptions(models, "gpt-6-luna").find((o) => o.value === "gpt-6-luna")!.description, undefined);
    } finally {
      setLastKnownDlMe(null);
      registerProviderModels("openrouter", []);
    }
  });
});

describe("modelOptions on the free tier: speed, never who serves it", () => {
  it("shows each free model's measured tok/s from the cached /v1/providers, never its provider", () => {
    const m = (id: string, name: string, tps: number | null) => ({ id, name, family: "gpt6", contextWindow: 1, access: "free", status: "on", tokensPerSecond: tps, ttftMs: null, successRate24h: null, measuredAt: null });
    setDlProvidersCache(
      parseDlProviders({
        updatedAt: "2026-11-23T08:00:00.000Z",
        providers: [
          { id: "luminal", name: "Luminal", models: [m("deepseek/deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash", 85.4)] },
          { id: "openai", name: "OpenAI", models: [m("gpt-6-luna", "GPT-6 Luna", null)] },
        ],
      }),
    );
    const models = dlFreeModelEntries();
    registerProviderModels(DL_PROVIDER_ID, models);
    try {
      const opts = modelOptions(models, "deepseek/deepseek-v4.1-flash-1017");
      assert.ok(opts.find((o) => o.value === "deepseek/deepseek-v4.1-flash-1017")!.columns!.includes("~85 tok/s"));
      assert.ok(!opts.some((o) => o.columns!.some((c) => /Luminal|OpenAI/.test(c))), "no provider names");
      assert.equal(opts.find((o) => o.value === "gpt-6-luna")!.columns!.length, 2, "nothing added when not measured");
      assert.equal(opts.find((o) => o.value === "gpt-6.1-sol")!.columns!.length, 2, "nothing added for a model no provider lists");
    } finally {
      setDlProvidersCache(null);
      registerProviderModels("openrouter", []);
    }
  });
});

describe("Camouflage first run: Pick a free model", () => {
  const usable: DlUsableModel[] = [
    { id: "deepseek/deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash", provider: "Luminal", tokensPerSecond: 85 },
    { id: "gpt-6-luna", name: "GPT-6 Luna", provider: "OpenAI", tokensPerSecond: null },
  ];
  type Pick = { pickFreeModel: (c: unknown) => Promise<string> };

  it("lists each model with its tok/s (never who serves it), DeepSeek preselected, and returns the choice", async () => {
    const { view, prompts } = await fakeView({ select: ["gpt-6-luna"] });
    let token: string | undefined;
    view.providerCalls = { ...view.providerCalls, dlFreeModels: async (t) => ((token = t), usable) };
    const model = await (view as unknown as Pick).pickFreeModel({ id: "directionally-local", source: "signin", key: "tok" });
    assert.equal(model, "gpt-6-luna");
    assert.equal(token, "tok");
    const spec = prompts[0]!.payload as { prompt: string; default: string; options: { label: string; columns: string[] }[] };
    assert.equal(spec.prompt, "Pick a free model");
    assert.equal(spec.default, "deepseek/deepseek-v4.1-flash-1017");
    assert.deepEqual(spec.options.map((o) => [o.label, o.columns[0]]), [["DeepSeek V4.1 Flash", "~85 tok/s"], ["GPT-6 Luna", ""]]);
    view.dispose();
  });

  it("Esc keeps DeepSeek; one model (or a failed read) asks nothing", async () => {
    const { view, prompts } = await fakeView({ select: [null] });
    view.providerCalls = { ...view.providerCalls, dlFreeModels: async () => usable };
    const pick = view as unknown as Pick;
    assert.equal(await pick.pickFreeModel({ id: "directionally-local", source: "signin", key: "tok" }), "deepseek/deepseek-v4.1-flash-1017");
    view.providerCalls = { ...view.providerCalls, dlFreeModels: async () => usable.slice(0, 1) };
    assert.equal(await pick.pickFreeModel({ id: "directionally-local", source: "signin", key: "tok" }), "deepseek/deepseek-v4.1-flash-1017");
    view.providerCalls = { ...view.providerCalls, dlFreeModels: () => Promise.reject(new Error("offline")) };
    assert.equal(await pick.pickFreeModel({ id: "directionally-local", source: "signin", key: "tok" }), "deepseek/deepseek-v4.1-flash-1017");
    assert.equal(prompts.length, 1);
    view.dispose();
  });
});

describe("helpOptions", () => {
  it("lists the Ink help pages as sections, with custom commands last", () => {
    const opts = helpOptions([{ name: "ship", description: "Ship it" }]);
    const sections = [...new Set(opts.map((o) => o.section))];
    assert.deepEqual(sections.slice(0, 3), ["Mode", "Session", "Memory"]);
    assert.ok(opts.some((o) => o.value === "/memory search <query>"), "argument templates are pickable");
    assert.deepEqual(opts[opts.length - 1], { value: "/ship", label: "/ship", description: "Ship it", section: "Custom commands" });
  });

  it("names dl, not autopilot, when dl started it", () => {
    const dl = helpOptions([], { AUTOPILOT_LAUNCHED_BY: "dl" });
    assert.equal(dl.find((o) => o.value === "/exit")?.description, "exit dl; typing exit on its own also works");
    assert.equal(dl.find((o) => o.value === "/update")?.description, "check for a newer dl");
    assert.ok(dl.every((o) => !/autopilot/i.test(o.description ?? "")), "no option mentions autopilot");
    assert.match(helpOptions([], {}).find((o) => o.value === "/exit")?.description ?? "", /^exit Autopilot;/);
    assert.ok(helpOptions([], {}).every((o) => !/kimiflare/i.test(o.description ?? "")), "no option names the old brand");
  });

  it("lists /bug, and ends with where to report a bug", () => {
    assert.ok(helpOptions([], {}).some((o) => o.value === "/bug"));
    assert.equal(helpFooter(), "Report a bug: https://github.com/directionally-local/autopilot/issues/new · or email contact@directionallylocal.com · Feedback: /feedback");
  });
});

describe("validateCommandName", () => {
  it("applies the Ink wizard's rules", () => {
    assert.equal(validateCommandName("review", []), null);
    assert.equal(validateCommandName("ops/deploy-check", []), null);
    assert.match(validateCommandName("1bad", [])!, /start with a letter/);
    assert.match(validateCommandName("Model", [])!, /built-in/);
    assert.match(validateCommandName("review", ["review"])!, /already exists/);
  });
});

describe("rendererInfo (#862)", () => {
  it("reports the package's own binary and version, and CAMOUFLAGE_BIN when set", async () => {
    const { rendererInfo } = await import("./camouflage-view.js");
    const info = rendererInfo({});
    assert.strictEqual(info.source, "package");
    assert.match(String(info.packageVersion), /^\d+\.\d+\.\d+/);
    assert.match(info.binary, /node_modules\/camouflage-tui\/bin\/camouflage-tui$/);
    assert.deepStrictEqual(
      (({ source, binary }) => ({ source, binary }))(rendererInfo({ CAMOUFLAGE_BIN: "/opt/custom/camouflage-tui" })),
      { source: "CAMOUFLAGE_BIN", binary: "/opt/custom/camouflage-tui" },
    );
  });
});

// ----- driving App through the bridge ---------------------------------------

type Sent = { type: string; payload: Record<string, unknown> };

function baseSnapshot(over: Partial<AppSnapshot> = {}): AppSnapshot {
  return {
    events: [], busy: false, turnRunning: false, sessionId: null, workers: [], mode: "auto", modesEnabled: false,
    model: "vendor/model-x", usage: null, sessionUsage: null, contextLimit: 100_000, turnPhase: "waiting", currentTool: null,
    kimiMdStale: false, codeMode: false, intentTier: null, tasks: [], permission: null, modals: [], providerSetup: null,
    resumeSessions: null, checkpoints: null, planOptions: null, queuePlan: null, customCommands: [], skills: [],
    currentShell: "auto", memoryEnabled: false, memoryCount: 0, memoryLastWrite: null, customCommandDefs: [], commandWizard: null, commandPickerMode: null,
    changelogImageRepo: null, hooks: [], lsp: { servers: {}, scope: "global", hasProjectDir: false },
    ...over,
  };
}

/** A View on a fake renderer: records what it sends and answers prompts from queues. */
async function fakeView(answers: { permission?: { choice: "allow_once" | "allow_session" | "deny"; feedback?: string }[]; form?: { values?: Record<string, string>; cancelled: boolean }[]; select?: (string | null)[] }, opts: { attention?: (title: string) => void } = {}) {
  process.env.AUTOPILOT_JOBS_DB = join(await mkdtemp(join(tmpdir(), "cam-view-")), "jobs.db");
  const { View } = await import("./camouflage-view.js");
  const sent: Sent[] = [];
  const prompts: Sent[] = [];
  const cam = attachLifecycle(
    { send: (type: string, payload: Record<string, unknown> = {}) => (sent.push({ type, payload }), true), on() { return this; }, close: async () => 0 },
    { permission: async (spec) => (prompts.push({ type: "permission", payload: spec }), answers.permission!.shift()!) },
  );
  const sdk = {
    mount: async () => cam,
    selectList: async (_c: unknown, spec: Record<string, unknown>) => {
      prompts.push({ type: "select", payload: spec });
      const value = answers.select!.shift();
      return value === null || value === undefined ? { id: "", cancelled: true } : { id: "", value, cancelled: false };
    },
    confirm: async () => ({ id: "", cancelled: true }),
    form: async (_c: unknown, spec: Record<string, unknown>) => (prompts.push({ type: "form", payload: spec }), { id: "", ...answers.form!.shift()! }),
  };
  const view = new View(cam as never, sdk as never, opts);
  const calls: [string, unknown][] = [];
  const record = (name: string) => (arg?: unknown) => void calls.push([name, arg]);
  view.connect(new Proxy({}, { get: (_t, name) => record(String(name)) }) as AppActions);
  return { view, sent, prompts, calls, cam };
}

describe("Camouflage: an expired sign-in is a prompt, not a rejection", () => {
  it("catchDlAuth: a detached DlError at the feedbackCalls.token/dlMe sites is caught, not an unhandled rejection", async () => {
    // The crash log named the error and the exit, not the caller; this pins
    // the two detached provider-token sites the spec names and reproduces the class.
    const said: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const p = catchDlAuth(() => Promise.reject(new DlError("invalid_grant", "sign-in expired")), (m) => said.push(m));
      await p;
      await new Promise((r) => setTimeout(r, 10));
      assert.deepStrictEqual(unhandled, []);
      assert.deepStrictEqual(said, ["sign-in expired"]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("feedbackCalls.token: shows the sign-in prompt instead of rejecting", async () => {
    const { view, sent } = await fakeView({ form: [{ values: { email: "a@b.co" }, cancelled: false }] });
    view.feedbackCalls = {
      token: () => Promise.reject(new DlError("invalid_grant", "Your Directionally Local sign-in expired; sign in again.")),
      fetchImpl: (async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
    };
    const line = await view.feedback({ inline: "hello", providerId: "directionally-local" });
    assert.match(String(sent.find((s) => s.type === "RuntimeError")?.payload.message), /sign-in expired/);
    assert.strictEqual(line.severity, "info");
    view.dispose();
  });

  it("dlMe: shows the sign-in prompt instead of rejecting", async () => {
    const { view } = await fakeView({ select: ["use"] });
    view.providerCalls = {
      ...view.providerCalls,
      verify: (async () => ({ ok: true, connection: { id: "directionally-local", source: "config" } })) as never,
      dlMe: () => Promise.reject(new DlError("invalid_grant", "Your Directionally Local sign-in expired; sign in again.")),
    };
    const said: string[] = [];
    const result = await (view as unknown as { freeTierSignIn: (cfg: unknown, say: (m: string) => void) => Promise<{ kind: string }> }).freeTierSignIn(
      { provider: "directionally-local", providers: { "directionally-local": { apiKey: "tok" } } },
      (m) => said.push(m),
    );
    assert.match(said.join("\n"), /sign-in expired/);
    assert.strictEqual(result.kind, "connected");
    view.dispose();
  });
});

const settle = () => new Promise((r) => setTimeout(r, 120));
const permission = { tool: { name: "bash", description: "", parameters: {}, needsPermission: true, run: async () => "" } as never, args: { command: "rm -rf build" } };

describe("modelPickerSubtitle", () => {
  it("uses the usual strings when ok or absent", () => {
    assert.equal(modelPickerSubtitle({ freeOnly: true }), "The free tier has this one model. For any other, use your own key: /provider");
    assert.equal(modelPickerSubtitle({ freeOnly: false }), "Context · price per Mtok (input / output / cached) · type to search all models");
    assert.equal(
      modelPickerSubtitle({ freeOnly: true, catalog: { state: "ok", providerId: "directionally-local", fetchedAt: 1 } }),
      "The free tier has this one model. For any other, use your own key: /provider",
    );
  });

  it("includes the status line when stale, unavailable or auth", () => {
    const stale = modelPickerSubtitle({
      freeOnly: true,
      catalog: { state: "stale", providerId: "directionally-local", fetchedAt: Date.parse("2026-12-21T07:02:00Z"), problem: { kind: "unavailable", reason: "network", message: "offline" } },
    });
    assert.match(stale, /last known list/);
    assert.match(stale, /reopening \/model retries/);
    const unavailable = modelPickerSubtitle({
      freeOnly: false,
      catalog: { state: "unavailable", providerId: "directionally-local", problem: { kind: "unavailable", reason: "http", status: 503, message: "dl answered HTTP 503" } },
    });
    assert.match(unavailable, /HTTP 503/);
    assert.match(unavailable, /built-in/);
    const auth = modelPickerSubtitle({
      freeOnly: true,
      catalog: { state: "auth", providerId: "directionally-local", problem: { kind: "auth", status: 401, code: "invalid_token", message: "dl answered HTTP 401" } },
      env: { AUTOPILOT_DL_FREE_TOKEN: `dl_sk_abc_aaaaaaaaaaaa_${"A".repeat(43)}`, AUTOPILOT_LAUNCHED_BY: "dl" } as NodeJS.ProcessEnv,
    });
    assert.match(auth, /Your model list is unavailable/);
  });

  it("the model picker subtitle carries the dl catalog status line when non-ok", async () => {
    const keys = ["OPENROUTER_API_KEY", "OPENROUTER_KEY", "REQUESTY_API_KEY", "BASE_URL", "API_KEY", "AUTOPILOT_PROVIDER", "AUTOPILOT_DL_FREE_TOKEN", "AUTOPILOT_LAUNCHED_BY", "XDG_CONFIG_HOME"];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) delete process.env[k];
    process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), "cam-view-cfg-"));
    try {
      registerProviderModels(DL_PROVIDER_ID, dlFreeModelEntries(), {
        status: { state: "unavailable", providerId: DL_PROVIDER_ID, problem: { kind: "unavailable", reason: "http", status: 503, message: "dl answered HTTP 503" } },
      });
      setDlProvidersCache(DL_FALLBACK_PROVIDERS);
      const { view, prompts } = await fakeView({ select: [null] });
      view.sync(baseSnapshot({ modals: ["model"] }));
      await settle();
      const spec = prompts.find((p) => p.type === "select")?.payload as { subtitle?: string } | undefined;
      assert.match(String(spec?.subtitle), /HTTP 503/);
      assert.match(String(spec?.subtitle), /reopening \/model retries/);
      view.dispose();
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k]!;
      }
      registerProviderModels(DL_PROVIDER_ID, []);
      setDlProvidersCache(null);
    }
  });
});

describe("Camouflage /queue plan", () => {
  it("shows the queued follow-ups and answers the picker, so the queue can drain", async () => {
    const { view, sent, prompts, calls } = await fakeView({ select: ["group"] });
    view.sync(baseSnapshot({ queuePlan: { prompts: ["fix the tests", "then update the docs"] } }));
    await settle();
    assert.deepStrictEqual(calls, [["pickQueuePlan", "group"]]);
    const splash = sent.find((s) => s.type === "Splash");
    assert.match(String(splash?.payload.text), /1\..*fix the tests[\s\S]*2\..*then update the docs/);
    assert.strictEqual((prompts[0]?.payload.options as { value: string }[]).map((o) => o.value).join(), "group,separate,cancel");
    view.dispose();
  });

  it("cancelling (Esc or the cancel option) clears the plan with null", async () => {
    for (const answer of [null, "cancel"]) {
      const { view, calls } = await fakeView({ select: [answer] });
      view.sync(baseSnapshot({ queuePlan: { prompts: ["a", "b"] } }));
      await settle();
      assert.deepStrictEqual(calls, [["pickQueuePlan", null]]);
      view.dispose();
    }
  });

  it("queuePlanOptions counts the follow-ups", () => {
    assert.match(queuePlanOptions(3)[0]!.label, /Group 3 follow-ups/);
  });
});

describe("Camouflage permission: deny with feedback", () => {
  it("asks what to do instead and sends it to the model", async () => {
    const { view, prompts, calls } = await fakeView({ permission: [{ choice: "deny" }], form: [{ values: { feedback: "  use git clean instead " }, cancelled: false }] });
    view.sync(baseSnapshot({ permission }));
    await settle();
    assert.strictEqual(prompts[1]?.type, "form");
    assert.deepStrictEqual(calls, [["denyWithFeedback", "use git clean instead"]]);
    view.dispose();
  });

  it("an empty or cancelled form is a plain deny", async () => {
    for (const form of [{ values: { feedback: "" }, cancelled: false }, { cancelled: true }]) {
      const { view, calls } = await fakeView({ permission: [{ choice: "deny" }], form: [form] });
      view.sync(baseSnapshot({ permission }));
      await settle();
      assert.deepStrictEqual(calls, [["decidePermission", "deny"]]);
      view.dispose();
    }
  });

  it("Esc (deny + cancelRequested) denies without asking", async () => {
    const { view, prompts, calls } = await fakeView({ permission: [{ choice: "deny" }], form: [] });
    view.sync(baseSnapshot({ permission }));
    view.cancels++; // what the cancelRequested handler does
    await settle();
    assert.deepStrictEqual(calls, [["decidePermission", "deny"]]);
    assert.ok(!prompts.some((p) => p.type === "form"));
    view.dispose();
  });

  it("uses feedback the renderer collected itself, and still allows", async () => {
    const a = await fakeView({ permission: [{ choice: "deny", feedback: "try the dry run" }] });
    a.view.sync(baseSnapshot({ permission }));
    await settle();
    assert.deepStrictEqual(a.calls, [["denyWithFeedback", "try the dry run"]]);
    a.view.dispose();
    const b = await fakeView({ permission: [{ choice: "allow_session" }] });
    b.view.sync(baseSnapshot({ permission }));
    await settle();
    assert.deepStrictEqual(b.calls, [["decidePermission", "allow_session"]]);
    b.view.dispose();
  });

  it("shows a collapsed command in full as the prompt's detail", async () => {
    const command = "for f in a b; do\n  echo $f\ndone";
    const { view, prompts } = await fakeView({ permission: [{ choice: "allow_once" }] });
    view.sync(baseSnapshot({ permission: { tool: bashTool as never, args: { command } } }));
    await settle();
    assert.strictEqual(prompts[0]?.payload.action, "$ for f in a b; do … +2 lines");
    assert.strictEqual(prompts[0]?.payload.detail, command);
    view.dispose();
    const short = await fakeView({ permission: [{ choice: "allow_once" }] });
    short.view.sync(baseSnapshot({ permission: { tool: bashTool as never, args: { command: "npm test" } } }));
    await settle();
    assert.strictEqual(short.prompts[0]?.payload.detail, undefined);
    short.view.dispose();
  });

  it("keeps a leading cd in the prompt title, so the approved text is the text that runs (T2-06)", async () => {
    const { view, prompts } = await fakeView({ permission: [{ choice: "allow_once" }] });
    view.sync(baseSnapshot({ permission: { tool: bashTool as never, args: { command: "cd /tmp && rm -rf build" } } }));
    await settle();
    assert.strictEqual(prompts[0]?.payload.action, "$ cd /tmp && rm -rf build");
    view.dispose();
  });

  it("shows the reason a credentials write needs approval", async () => {
    const { view, prompts } = await fakeView({ permission: [{ choice: "allow_once" }] });
    view.sync(baseSnapshot({ permission: { tool: bashTool as never, args: { command: "true" }, sensitiveReason: "writes credentials location /h/.ssh" } }));
    await settle();
    assert.strictEqual(prompts[0]?.payload.detail, "⚠ This call writes credentials location /h/.ssh.");
    view.dispose();
  });
});

describe("confirmation prompts: number keys pick, typing filters only long lists", () => {
  it("a short confirmation disables filtering so 1 and 2 select Run it or Don't", async () => {
    const destructive = { title: "This can't be undone: deletes `tmp/run`.", subtitle: "No recovery", recovery: "No recovery", actions: ["rm -rf tmp/run"] };
    const { view, prompts, calls } = await fakeView({ select: ["deny"] });
    view.sync(baseSnapshot({ permission: { ...permission, args: { command: "rm -rf tmp/run" }, destructive } }));
    await settle();
    const spec = prompts.find((p) => p.type === "select")!.payload;
    assert.strictEqual(spec.allow_filter, false);
    assert.deepStrictEqual((spec.options as { value: string }[]).map((o) => o.value), ["run", "deny"]);
    assert.deepStrictEqual(calls, [["decidePermission", "deny"]]);
    view.dispose();
  });

  it("only lists longer than nine options stay searchable", () => {
    assert.strictEqual(selectAllowsFilter(2), false);
    assert.strictEqual(selectAllowsFilter(9), false);
    assert.strictEqual(selectAllowsFilter(10), true);
    assert.strictEqual(selectAllowsFilter(100), true);
  });

  it("rings and titles the terminal while a confirmation is pending, then restores the session title", async () => {
    const attention: string[] = [];
    const restored: string[] = [];
    const notify = (title: string) => (attention.push(title), () => restored.push(title));
    const destructive = { title: "This can't be undone: deletes `tmp/run`.", subtitle: "No recovery", recovery: "No recovery", actions: ["rm -rf tmp/run"] };
    const a = await fakeView({ select: ["deny"] }, { attention: notify });
    a.view.sync(baseSnapshot({ permission: { ...permission, args: { command: "rm -rf tmp/run" }, destructive } }));
    await settle();
    a.view.dispose();
    const b = await fakeView({ permission: [{ choice: "allow_once" }] }, { attention: notify });
    b.view.sync(baseSnapshot({ permission }));
    await settle();
    b.view.dispose();
    const c = await fakeView({ form: [{ cancelled: true }] }, { attention: notify });
    // A form-based confirmation (a production target) restores on cancel too.
    c.view.sync(baseSnapshot({ permission: { ...permission, args: { command: "terraform destroy" }, destructive: { ...destructive, confirmName: "production" } } }));
    await settle();
    c.view.dispose();
    assert.deepStrictEqual(attention, [PENDING_CONFIRMATION_TITLE, PENDING_CONFIRMATION_TITLE, PENDING_CONFIRMATION_TITLE]);
    assert.deepStrictEqual(restored, [PENDING_CONFIRMATION_TITLE, PENDING_CONFIRMATION_TITLE, PENDING_CONFIRMATION_TITLE]);
  });
});

describe("permissionDetail", () => {
  it("shows the full command whenever the row would cut it at this width (T2-06)", () => {
    const command = `echo ${"x".repeat(73)}`; // 78 chars: fits 120, not an 80-column row
    assert.strictEqual(permissionDetail("bash", { command }, undefined, 80), command);
    assert.strictEqual(permissionDetail("bash", { command }, undefined, 200), undefined);
    assert.strictEqual(permissionDetail("job_start", { command }, undefined, 80), command);
    assert.strictEqual(permissionDetail("read", { path: "a" }, undefined, 80), undefined);
  });

  it("puts the credentials reason first, then the command", () => {
    assert.strictEqual(
      permissionDetail("bash", { command: "a\nb" }, "reads an SSH private key", 80),
      "⚠ This call reads an SSH private key.\na\nb",
    );
  });
});

describe("statusSegments", () => {
  const usage = { prompt_tokens: 85_000, completion_tokens: 10, total_tokens: 85_010 };
  it("shows context used, and warns near the limit", () => {
    const low = statusSegments(baseSnapshot({ usage: { ...usage, prompt_tokens: 42_000 } }));
    assert.strictEqual(low.context, "ctx 42%");
    assert.strictEqual(low.warn, "");
    assert.match(statusSegments(baseSnapshot({ usage })).warn!, /ctx 85% · \/compact recommended/);
  });

  it("always shows the active mode, auto included, with the modes flag off (ENG-418)", () => {
    assert.strictEqual(statusSegments(baseSnapshot()).mode, "auto");
    assert.strictEqual(statusSegments(baseSnapshot({ mode: "edit", modesEnabled: false })).mode, "edit");
    assert.strictEqual(statusSegments(baseSnapshot({ mode: "plan", modesEnabled: false })).mode, "plan");
  });

  it("names the running tool and the turn's intent", () => {
    const seg = statusSegments(baseSnapshot({ busy: true, turnPhase: "executing", currentTool: "bash", intentTier: "light" }));
    assert.strictEqual(seg.phase, "tool");
    assert.strictEqual(seg.activity, "Running bash");
    assert.strictEqual(seg.intent, "light task");
    const thinking = statusSegments(baseSnapshot({ busy: true, turnPhase: "generating", intentTier: "medium" }));
    assert.strictEqual(thinking.phase, "thinking");
    assert.strictEqual(thinking.activity, "");
    const idle = statusSegments(baseSnapshot({ intentTier: "heavy" }));
    assert.strictEqual(idle.phase, "idle");
    assert.strictEqual(idle.intent, "");
  });

  it("badges code mode and a stale project context file", () => {
    const seg = statusSegments(baseSnapshot({ codeMode: true, kimiMdStale: true }));
    assert.strictEqual(seg.code, "code mode");
    assert.match(seg.warn!, /stale · run \/init/);
    assert.strictEqual(statusSegments(baseSnapshot()).code, "");
  });

  it("shows the provider destination host", () => {
    assert.strictEqual(statusSegments(baseSnapshot({ providerHost: "api.example.com" })).provider, "api.example.com");
    assert.strictEqual(statusSegments(baseSnapshot()).provider, "");
  });

  it("shows the memory state: on/off, count, and last write (#1077)", () => {
    assert.strictEqual(statusSegments(baseSnapshot()).memory, "memory off");
    const empty = statusSegments(baseSnapshot({ memoryEnabled: true }));
    assert.strictEqual(empty.memory, "memory on · no memories yet");
    const written = statusSegments(
      baseSnapshot({ memoryEnabled: true, memoryCount: 12, memoryLastWrite: Date.now() - 2 * 60 * 60 * 1000 }),
    );
    assert.match(written.memory!, /^memory on · 12 · last 2 h ago$/);
  });
});

describe("Camouflage jobs database unavailable", () => {
  function bareView(openJobs?: () => never) {
    const sent: Sent[] = [];
    const cam = attachLifecycle({ send: (type: string, payload: Record<string, unknown> = {}) => (sent.push({ type, payload }), true), on() { return this; }, close: async () => 0 });
    const view = new View(cam as never, {} as never, openJobs ? { openJobs } : {});
    view.connect(new Proxy({}, { get: () => () => undefined }) as AppActions);
    return { view, sent };
  }
  const offNotices = (sent: Sent[]) => sent.filter((s) => s.type === "RuntimeError" && /Background job activity is off/.test(String(s.payload.message)));

  it("keeps the UI up with one dim notice when the jobs DB can't open", () => {
    let opens = 0;
    const { view, sent } = bareView(() => {
      opens++;
      throw new Error("Could not locate the bindings file.\nTried: …");
    });
    // Constructing the View no longer touches the database.
    assert.strictEqual(opens, 0);
    view.sync(baseSnapshot({ sessionId: "s1" }));
    view.sync(baseSnapshot({ sessionId: "s1" }));
    view.activityViewChanged({ view: "detail", id: "job-1" });
    view.stopActivity("job-1");
    assert.strictEqual(opens, 1);
    const notices = offNotices(sent);
    assert.strictEqual(notices.length, 1);
    assert.strictEqual(notices[0]!.payload.severity, "info");
    assert.match(String(notices[0]!.payload.message), /\(Could not locate the bindings file\.\)\.$/);
    view.dispose();
  });

  it("degrades when the real JobManager fails to open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cam-view-jobs-"));
    const blocker = join(dir, "not-a-dir");
    await writeFile(blocker, "");
    const previous = process.env.AUTOPILOT_JOBS_DB;
    process.env.AUTOPILOT_JOBS_DB = join(blocker, "jobs.db");
    try {
      const { view, sent } = bareView();
      assert.doesNotThrow(() => view.sync(baseSnapshot({ sessionId: "s1" })));
      assert.strictEqual(offNotices(sent).length, 1);
      view.dispose();
    } finally {
      if (previous === undefined) delete process.env.AUTOPILOT_JOBS_DB;
      else process.env.AUTOPILOT_JOBS_DB = previous;
    }
  });
});

describe("Camouflage history replay at launch (dl -c)", () => {
  const notice: ChatEvent = { kind: "info", key: "n1", text: "Using your CLAUDE.md" };
  const history: ChatEvent[] = [
    { kind: "user", key: "u1", text: "Run the tests" },
    { kind: "assistant", key: "a1", id: 1, text: "npm test passes.", reasoning: "", streaming: false },
    { kind: "info", key: "c1", text: "Continuing “Run the tests…” from today at 03:35" },
  ];

  it("prints the replayed history below the startup notices without clearing the screen", async () => {
    const { view, sent } = await fakeView({});
    view.sync(baseSnapshot({ events: [notice] }));
    view.sync(baseSnapshot({ events: history }));
    const types = sent.map((s) => s.type);
    assert.ok(!types.includes("TranscriptCleared"), "no clear: it would push the input box into the scrollback above the history");
    assert.strictEqual(sent.filter((s) => s.type === "UserMessageCreated").length, 1);
    assert.strictEqual(sent.filter((s) => s.type === "RuntimeError" && s.payload.message === "Using your CLAUDE.md").length, 1, "the notice isn't repeated");
    // Later, /clear in the conversation still clears the screen.
    view.sync(baseSnapshot({ events: [{ kind: "info", key: "n2", text: "Cleared." }] }));
    assert.ok(sent.some((s) => s.type === "TranscriptCleared"));
    view.dispose();
  });
});

describe("Camouflage model-call retry", () => {
  it("replaces the cut-off answer with nothing, prints the retry line dim, and the final failure with its detail", async () => {
    const { view, sent } = await fakeView({});
    const cut: ChatEvent = { kind: "assistant", key: "a1", id: 1, text: "Half an ans", reasoning: "", streaming: true };
    view.sync(baseSnapshot({ turnRunning: true, busy: true, events: [cut] }));
    view.sync(baseSnapshot({
      turnRunning: true,
      busy: true,
      events: [
        { ...cut, text: "", streaming: false },
        { kind: "info", key: "i1", text: "↻ The model's host had a hiccup; retrying (1/2)… The cut-off reply is discarded.", tone: "dim" },
        { kind: "error", key: "e1", text: 'The model\'s host failed 3 times. Type "continue" to try again.', detail: "Upstream error from Morph: error decoding response body" },
      ],
    }));
    const completed = sent.find((s) => s.type === "AssistantMessageCompleted");
    assert.strictEqual(completed?.payload.text, "", "the final text replaces what streamed");
    const splashes = sent.filter((s) => s.type === "Splash").map((s) => String(s.payload.text));
    assert.deepStrictEqual(splashes, [
      "\x1b[2m↻ The model's host had a hiccup; retrying (1/2)… The cut-off reply is discarded.\x1b[0m",
      "\x1b[2mUpstream error from Morph: error decoding response body\x1b[0m",
    ]);
    const errors = sent.filter((s) => s.type === "RuntimeError").map((s) => s.payload);
    assert.deepStrictEqual(errors, [{ message: 'The model\'s host failed 3 times. Type "continue" to try again.', severity: "error" }]);
    view.dispose();
  });
});

describe("Camouflage lifecycle auto-settle", () => {
  const openTurn: ChatEvent[] = [
    { kind: "assistant", key: "a1", id: 1, text: "half a reply", reasoning: "", streaming: true },
    { kind: "tool", key: "t1", id: "t1", name: "bash", args: "{}", status: "running" },
  ];

  it("settles a stream and a tool the run left open when the turn ends", async () => {
    const { view, sent } = await fakeView({});
    const types = () => sent.map((s) => s.type);

    view.sync(baseSnapshot({ turnRunning: true, busy: true, events: openTurn }));
    assert.ok(types().includes("AssistantStreamStarted"), "the stream is announced");
    assert.ok(types().includes("ToolExecutionStarted"), "the tool is announced");
    assert.ok(!types().includes("AssistantMessageCompleted"), "still streaming");

    // The run ends without ever finishing them — the forgotten-finish bug
    // that used to leave the renderer's spinner running forever.
    view.sync(baseSnapshot({ turnRunning: false, busy: false, events: openTurn }));
    assert.ok(types().includes("AssistantMessageCompleted"), "open stream settles when the turn ends");
    assert.ok(types().includes("ToolExecutionFinished"), "open tool settles when the turn ends");

    // Settling is once-only: another idle snapshot doesn't repeat it.
    const before = types().filter((t) => t === "AssistantMessageCompleted").length;
    view.sync(baseSnapshot({ turnRunning: false, busy: false, events: openTurn }));
    assert.equal(types().filter((t) => t === "AssistantMessageCompleted").length, before, "no duplicate settle");
    view.dispose();
  });

  it("leaves a permission prompt alone while the app is idle", async () => {
    const { view, prompts, calls } = await fakeView({ permission: [{ choice: "allow_once" }] });
    view.sync(baseSnapshot({ permission }));
    await settle();
    assert.strictEqual(prompts[0]?.type, "permission", "the prompt is up");
    assert.deepStrictEqual(calls, [["decidePermission", "allow"]], "the answer still lands");
    view.dispose();
  });

  const liveAssistant: ChatEvent = { kind: "assistant", key: "a1", id: 1, text: "", reasoning: "", streaming: true };

  it("forwards streamed tool-call args to the spinner counter, never as a stream", async () => {
    const { view, sent } = await fakeView({});
    // The view opens its turn when it syncs the streaming assistant.
    view.sync(baseSnapshot({ turnRunning: true, busy: true, events: [liveAssistant] }));
    const streamsBefore = sent.filter((s) => s.type === "AssistantStreamStarted").length;
    view.toolCallArgs('{"path":"src/a.ts"');
    view.toolCallArgs("}");
    const args = sent.filter((s) => s.type === "AssistantToolCallArgsDelta");
    assert.deepStrictEqual(args.map((s) => s.payload.token), ['{"path":"src/a.ts"', "}"]);
    assert.strictEqual(sent.filter((s) => s.type === "AssistantStreamStarted").length, streamsBefore, "the arguments must not open a transcript stream");
    assert.ok(!sent.some((s) => s.type === "AssistantTokenDelta"), "the arguments must not be assistant text");
    view.dispose();
  });

  it("does not open a turn for a late delta after the turn ended", async () => {
    const sent: Sent[] = [];
    let turns = 0;
    const cam = attachLifecycle({ send: (type: string, payload: Record<string, unknown> = {}) => (sent.push({ type, payload }), true), on() { return this; }, close: async () => 0 });
    const open = cam.turn.bind(cam);
    cam.turn = (opts?: { id?: string }) => {
      turns += 1;
      return open(opts);
    };
    const view = new View(cam as never, {} as never);
    view.sync(baseSnapshot({ turnRunning: true, busy: true, events: [liveAssistant] }));
    assert.strictEqual(turns, 1);
    view.sync(baseSnapshot({ turnRunning: false, busy: false, events: [liveAssistant] }));
    const sentBefore = sent.length;
    view.toolCallArgs('{"path":"late"');
    assert.strictEqual(turns, 1, "a late delta must not open a turn");
    assert.strictEqual(sent.length, sentBefore, "and must not send anything");
    view.dispose();
  });

  it("no-ops when the open turn's SDK predates toolCallArgs", () => {
    const sent: Sent[] = [];
    const cam = attachLifecycle({ send: (type: string, payload: Record<string, unknown> = {}) => (sent.push({ type, payload }), true), on() { return this; }, close: async () => 0 });
    const open = cam.turn.bind(cam);
    cam.turn = (opts?: { id?: string }) => {
      const turn = open(opts);
      delete (turn as { toolCallArgs?: unknown }).toolCallArgs;
      return turn;
    };
    const view = new View(cam as never, {} as never);
    view.sync(baseSnapshot({ turnRunning: true, busy: true, events: [liveAssistant] }));
    assert.doesNotThrow(() => view.toolCallArgs('{"path":"src/a.ts"'));
    assert.ok(!sent.some((s) => s.type === "AssistantToolCallArgsDelta"));
    view.dispose();
  });

  it("counts reasoning once, through its own delta, never a token count", async () => {
    const { view, sent } = await fakeView({});
    const thinking: ChatEvent = { kind: "assistant", key: "a1", id: 1, text: "", reasoning: "weighing the options", streaming: true };
    view.sync(baseSnapshot({ turnRunning: true, busy: true, events: [thinking] }));
    assert.ok(
      sent.some((s) => s.type === "AssistantReasoningDelta" && s.payload.token === "weighing the options"),
      "reasoning reaches the renderer as AssistantReasoningDelta",
    );
    assert.ok(
      !sent.some((s) => s.type === "AssistantTokenCountDelta"),
      "no count for reasoning the renderer already streams (it would double-count)",
    );
    view.dispose();
  });
});

describe("Camouflage free-tier limit screen", () => {
  const offers = { pro: { priceUsdMonthly: 10, tokensPerWeek: 100_000_000 }, topup: { priceUsd: 3, tokens: 50_000_000 } };
  const me = (plan?: "pro") => ({
    login: "octo",
    allowance: { tokensPerWeek: 50_000_000, usedThisWeek: 50_000_000, remaining: 0, resetsAt: "2026-11-09T00:00:00Z" },
    ...(plan ? { plan } : {}),
  });

  it("shows the choice on quota_exceeded, buys Pro, and tells App to retry", async () => {
    const { view, sent, prompts, calls } = await fakeView({ select: ["pro"] });
    let polls = 0;
    const checkouts: string[] = [];
    view.dlScreenCalls = {
      checkout: async (p) => (checkouts.push(p), "https://pay.example/pro"),
      fetchMe: async () => (++polls > 2 ? me("pro") : me()),
      openBrowser: () => false,
      copy: () => false,
      sleep: async () => {},
      now: () => Date.now(),
    };
    view.sync(baseSnapshot({ dlScreen: { kind: "quota", resetsAt: "2026-11-09T00:00:00Z", offers, referralLink: "https://dl.new/r/x" } }));
    await settle();
    const pick = prompts.find((p) => p.type === "select")!.payload;
    assert.match(String(pick.prompt), /^You've used this week's free usage\. It's back \w{3} \d\d:\d\d\.$/);
    assert.deepStrictEqual((pick.options as { label: string }[]).map((o) => o.label), [
      "Get dl Pro: $10/month",
      "Ask for more free usage",
      "Use your own key",
      "Run it on your own GPUs",
    ]);
    assert.deepStrictEqual(checkouts, ["pro"]);
    const said = sent.filter((s) => s.type === "RuntimeError").map((s) => String(s.payload.message));
    assert.ok(said.some((m) => m.startsWith("Open https://pay.example/pro in a browser on any device to start Pro.")), said.join("\n"));
    assert.ok(said.includes("✓ Pro active. Continuing."));
    assert.deepStrictEqual(calls, [["dlScreenDone", "retry"]]);
    assert.strictEqual(view.signIn, null, "Esc goes back to the session once the wait is over");
    view.dispose();
  });

  it("Esc closes it and App shows the usual line; own key opens the provider picker", async () => {
    for (const [answer, outcome] of [[null, "dismissed"], ["own-key", "own-key"]] as const) {
      const { view, calls } = await fakeView({ select: [answer] });
      view.sync(baseSnapshot({ dlScreen: { kind: "queued", position: 214, referralLink: "https://dl.new/r/x" } }));
      await settle();
      assert.deepStrictEqual(calls, [["dlScreenDone", outcome]]);
      view.dispose();
    }
  });
});

describe("Camouflage /feedback", () => {
  it("asks for the message (multi-line), then the reply address prefilled from GitHub, sends, and hands App the line", async () => {
    const { view, prompts, calls } = await fakeView({
      form: [{ values: { message: "line one\nline two" }, cancelled: false }, { values: { email: "ana@example.com" }, cancelled: false }],
    });
    const posted: unknown[] = [];
    view.feedbackCalls = {
      token: async () => "tok",
      fetchImpl: (async (url: string, init: RequestInit = {}) => {
        if (String(url).endsWith("/v1/feedback/reply-address")) return new Response(JSON.stringify({ email: "ana@example.com" }));
        posted.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ok: true, replyTo: "ana@example.com" }));
      }) as typeof fetch,
    };
    view.sync(baseSnapshot({ feedback: { providerId: "directionally-local" } }));
    await settle();
    const [message, email] = prompts.map((p) => (p.payload.fields as Record<string, string>[])[0]!);
    assert.strictEqual(message!.label, "What's on your mind? (Tab to send, Esc to cancel)");
    assert.strictEqual(message!.kind, "multiline");
    assert.strictEqual(email!.label, "Replies go to ana@example.com · Enter to keep, or type another");
    assert.strictEqual(email!.default, "ana@example.com");
    assert.strictEqual((posted[0] as { message: string }).message, "line one\nline two");
    assert.deepStrictEqual(calls, [["feedbackDone", { text: "✓ Sent. Thanks — replies go to ana@example.com.", severity: "info" }]]);
    view.dispose();
  });

  it("text after /feedback skips the message input; without a sign-in the address is optional", async () => {
    const { view, prompts, calls } = await fakeView({ form: [{ values: { email: "" }, cancelled: false }] });
    const seen: string[] = [];
    view.feedbackCalls = {
      token: async () => undefined,
      fetchImpl: (async (url: string) => (seen.push(String(url)), new Response(JSON.stringify({ ok: true, replyTo: null })))) as typeof fetch,
    };
    view.sync(baseSnapshot({ feedback: { providerId: "openrouter", inline: "nice" } }));
    await settle();
    assert.strictEqual(prompts.length, 1);
    assert.strictEqual((prompts[0]!.payload.fields as Record<string, string>[])[0]!.label, "Email for a reply (optional) · Enter to skip");
    assert.deepStrictEqual(seen.map((u) => new URL(u).pathname), ["/v1/feedback"]);
    assert.deepStrictEqual(calls, [["feedbackDone", { text: "✓ Sent. Thanks — (no reply address, so we can't answer by email)", severity: "info" }]]);
    view.dispose();
  });
});

describe("Camouflage /request", () => {
  it("checks the status, asks the two questions inline on one line each, sends, and hands App the line", async () => {
    const { view, prompts, calls } = await fakeView({
      form: [{ values: { building: "a local-first notes app" }, cancelled: false }, { values: { link: "" }, cancelled: false }],
    });
    const seen: { method: string; body?: unknown }[] = [];
    view.accessRequestCalls = {
      token: async () => "tok",
      fetchImpl: (async (_url: string, init: RequestInit = {}) => {
        seen.push({ method: init.method ?? "GET", ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
        return init.method === "POST" ? new Response(JSON.stringify({ status: "pending" }), { status: 201 }) : new Response(JSON.stringify({ status: "none" }));
      }) as typeof fetch,
    };
    view.sync(baseSnapshot({ accessRequest: { providerId: "directionally-local" } }));
    await settle();
    const [building, link] = prompts.map((p) => (p.payload.fields as Record<string, unknown>[])[0]!);
    assert.strictEqual(building!.label, "what are you building with dl?");
    assert.strictEqual(building!.kind, undefined);
    assert.strictEqual(link!.label, "a link that shows your work (github, site, anything), optional, enter to skip");
    assert.deepStrictEqual(seen, [{ method: "GET" }, { method: "POST", body: { building: "a local-first notes app" } }]);
    assert.deepStrictEqual(calls, [
      ["accessRequestDone", { text: "sent. sina reviews these by hand, usually within a day. you'll get an email when it's done.", severity: "info" }],
    ]);
    view.dispose();
  });

  it("Esc cancels without sending", async () => {
    const { view, calls } = await fakeView({ form: [{ cancelled: true }] });
    const methods: string[] = [];
    view.accessRequestCalls = {
      token: async () => "tok",
      fetchImpl: (async (_url: string, init: RequestInit = {}) => (methods.push(init.method ?? "GET"), new Response(JSON.stringify({ status: "none" })))) as typeof fetch,
    };
    view.sync(baseSnapshot({ accessRequest: { providerId: "directionally-local" } }));
    await settle();
    assert.deepStrictEqual(methods, ["GET"]);
    assert.deepStrictEqual(calls, [["accessRequestDone", { text: "request not sent.", severity: "info" }]]);
    view.dispose();
  });
});

describe("Camouflage GitHub star ask", () => {
  const line = "⭐ Enjoying dl? Star it on GitHub: https://github.com/directionally-local/autopilot  (press s to star · any other key to dismiss)";

  it("waits for the turn to end, then asks; starring with gh thanks and tells App it's done", async () => {
    // No TTY here: the two-choice list stands in for the key press.
    const { view, sent, prompts, calls } = await fakeView({ select: ["star"] });
    const ghCalls: string[] = [];
    view.githubCalls = {
      gh: async (args) => (ghCalls.push(args.join(" ")), { code: 0, stdout: args[0] === "auth" ? "gho_x" : "", stderr: "" }),
      login: async () => ({ ok: false }),
      openBrowser: () => false,
    };
    view.sync(baseSnapshot({ starAsk: line, turnRunning: true }));
    await settle();
    assert.strictEqual(prompts.length, 0, "not while a turn runs");
    view.sync(baseSnapshot({ starAsk: line }));
    await settle();
    assert.strictEqual(String(prompts[0]?.payload.prompt), "⭐ Enjoying dl? Star it on GitHub: https://github.com/directionally-local/autopilot");
    assert.ok(ghCalls.includes("api -X PUT /user/starred/directionally-local/autopilot"));
    const said = sent.filter((s) => s.type === "RuntimeError").map((s) => String(s.payload.message));
    assert.ok(said.includes("✓ Starred. Thank you!"));
    assert.deepStrictEqual(calls, [["starAskDone", undefined]]);
    view.dispose();
  });

  it("dismissed: nothing is called", async () => {
    const { view, calls } = await fakeView({ select: [null] });
    let ghRuns = 0;
    view.githubCalls = { gh: async () => (ghRuns++, { code: 0, stdout: "", stderr: "" }), login: async () => ({ ok: false }), openBrowser: () => false };
    view.sync(baseSnapshot({ starAsk: line }));
    await settle();
    assert.strictEqual(ghRuns, 0);
    assert.deepStrictEqual(calls, [["starAskDone", undefined]]);
    view.dispose();
  });
});

describe("Camouflage GitHub access at the first pull request", () => {
  it("asks, and Not now tells App so the tool call goes on", async () => {
    const { view, prompts, calls } = await fakeView({ select: ["not-now"] });
    view.githubCalls = { gh: async () => ({ code: 1, stdout: "", stderr: "" }), login: async () => ({ ok: false }), openBrowser: () => false };
    view.sync(baseSnapshot({ githubAccess: { op: "pr" }, turnRunning: true, busy: true }));
    await settle();
    assert.match(String(prompts[0]?.payload.prompt), /^To push a branch and open a pull request, (dl|Autopilot) needs GitHub access\.$/);
    assert.deepStrictEqual((prompts[0]?.payload.options as { label: string }[]).map((o) => o.label), [
      "Sign in with GitHub in the browser",
      "I'll set GITHUB_TOKEN myself",
      "Not now (keep the changes on a local branch)",
    ]);
    assert.deepStrictEqual(calls, [["githubAccessDone", "not-now"]]);
    view.dispose();
  });

  it("signs in with gh, showing the one-time code, then tells App to try again", async () => {
    const { view, sent, calls } = await fakeView({ select: ["signin"] });
    const ghCalls: string[] = [];
    view.githubCalls = {
      gh: async (args) => (ghCalls.push(args.join(" ")), { code: args.join(" ") === "auth setup-git" ? 0 : 1, stdout: "", stderr: "" }),
      login: async ({ onCode }) => (onCode({ code: "WXYZ-1234", url: "https://github.com/login/device" }), { ok: true }),
      openBrowser: () => false,
    };
    view.sync(baseSnapshot({ githubAccess: { op: "push" }, turnRunning: true, busy: true }));
    await settle();
    const said = sent.filter((s) => s.type === "RuntimeError").map((s) => String(s.payload.message));
    assert.ok(said.some((m) => m.includes("one-time code: WXYZ-1234") && m.includes("https://github.com/login/device")), said.join("\n"));
    assert.ok(said.includes("✓ Signed in to GitHub. Trying again…"));
    assert.ok(ghCalls.includes("auth setup-git"));
    assert.deepStrictEqual(calls, [["githubAccessDone", "signed-in"]]);
    assert.strictEqual(view.signIn, null);
    view.dispose();
  });
});

describe("Camouflage /tour", () => {
  it("waits for the turn, steps through lists where the terminal can't be lent, closes quietly and remembers it was opened", async () => {
    const { productTourSeen } = await import("./ui/product-tour.js");
    const { view, sent, prompts, calls } = await fakeView({ select: ["next", "back", null] });
    view.sync(baseSnapshot({ productTour: true, turnRunning: true }));
    await settle();
    assert.strictEqual(prompts.length, 0, "not while a turn runs");
    view.sync(baseSnapshot({ productTour: true }));
    await settle();
    const titles = prompts.map((p) => String(p.payload.prompt));
    assert.strictEqual(titles.length, 3);
    assert.match(titles[0]!, /^what autopilot is · 1 of 7$/);
    assert.match(titles[1]!, /^the free tier and models · 2 of 7$/);
    assert.match(titles[2]!, /· 1 of 7$/);
    assert.deepStrictEqual(calls, [["productTourDone", undefined]]);
    assert.ok(!sent.some((s) => s.type === "RuntimeError" || s.type === "Splash"), "nothing printed on close");
    assert.strictEqual(await productTourSeen(), true);
    view.dispose();
  });
});
