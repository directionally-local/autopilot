import { describe, it, type TestContext } from "node:test";
import assert from "node:assert";
import childProcess from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import ts from "typescript";
import { estimatePromptTokens } from "./agent/artifact-compaction.js";
import { BUDGET_SAFETY_MARGIN_TOKENS, DEFAULT_MAX_COMPLETION_TOKENS, effectiveInputBudget } from "./agent/context-budget.js";
import type { AgentTurnOpts } from "./agent/loop.js";
import type { ChatMessage } from "./agent/messages.js";
import { TurnSupervisor, type SupervisorCallbacks } from "./agent/supervisor.js";
import { resolveTurnCodeMode } from "./agent/turn-code-mode.js";
import { createQueueBatch } from "./agent/queue-batch.js";
import { renderAppWithBridge, type Cfg } from "./app.js";
import { projectCommandsDir } from "./commands/loader.js";
import { setSessionModelFallback } from "./config.js";
import { getModelOrInfer, registerUserModels } from "./models/registry.js";
import { listSessions, loadSession, saveSession, sessionsDir } from "./sessions.js";
import type { AppActions, AppSnapshot } from "./ui/app-bridge.js";
import { replaceQueuedPrompt, replaceUserPromptEvent } from "./ui/app-helpers.js";
import type { ChatEvent } from "./ui/view-types.js";

describe("interactive Code Mode wiring", () => {
  it("passes the configured decision to the turn and status state, not the raw tier", async () => {
    // Inspect the real app without mounting the renderer or running startup I/O.
    // assembleTurn's host options are the options consumed by runAgentTurn.
    const source = ts.createSourceFile("app.tsx", await readFile(new URL("./app.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const nodes: ts.Node[] = [];
    const visit = (node: ts.Node): void => {
      nodes.push(node);
      ts.forEachChild(node, visit);
    };
    visit(source);
    const isIdentifier = (node: ts.Node | undefined, name: string): node is ts.Identifier =>
      node !== undefined && ts.isIdentifier(node) && node.text === name;
    const imports = nodes.filter(ts.isImportDeclaration).filter((node) =>
      ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === "./agent/turn-code-mode.js");
    assert.strictEqual(imports.length, 1);
    const bindings = imports[0]!.importClause?.namedBindings;
    assert.ok(bindings && ts.isNamedImports(bindings));
    const policyImport = bindings.elements.find((node) => (node.propertyName ?? node.name).text === "resolveTurnCodeMode");
    assert.ok(policyImport);

    // Resolve identifiers to declarations, rather than pinning the local's spelling
    // (or accepting an unrelated same-named variable from another scope).
    const compilerHost = ts.createCompilerHost({ noResolve: true });
    compilerHost.getSourceFile = (fileName) => fileName === source.fileName ? source : undefined;
    const checker = ts.createProgram([source.fileName], { noResolve: true, noLib: true }, compilerHost).getTypeChecker();
    const policySymbol = checker.getSymbolAtLocation(policyImport.name);
    assert.ok(policySymbol);
    const decisions = nodes.filter(ts.isVariableDeclaration).filter((node) =>
      node.initializer && ts.isCallExpression(node.initializer) &&
      ts.isIdentifier(node.initializer.expression) &&
      checker.getSymbolAtLocation(node.initializer.expression) === policySymbol);
    assert.strictEqual(decisions.length, 1, "the app must compute its decision through resolveTurnCodeMode");
    const decision = decisions[0]!;
    assert.ok(ts.isIdentifier(decision.name));
    const decisionSymbol = checker.getSymbolAtLocation(decision.name);
    assert.ok(decisionSymbol);
    const call = decision.initializer;
    assert.ok(call && ts.isCallExpression(call));
    assert.strictEqual(call.arguments.length, 2);
    const [configured, tier] = call.arguments;
    assert.ok(configured && ts.isPropertyAccessExpression(configured));
    assert.ok(isIdentifier(configured.expression, "cfg"));
    assert.strictEqual(configured.name.text, "codeMode");
    assert.ok(configured.questionDotToken);
    assert.ok(tier && ts.isPropertyAccessExpression(tier));
    assert.ok(isIdentifier(tier.expression, "classification"));
    assert.strictEqual(tier.name.text, "tier");

    const starts = nodes.filter(ts.isCallExpression).filter((node) =>
      ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "startTurn");
    assert.strictEqual(starts.length, 1);
    const assembled = starts[0]!.arguments[0];
    assert.ok(assembled && ts.isCallExpression(assembled));
    assert.ok(isIdentifier(assembled.expression, "assembleTurn"));
    const options = assembled.arguments[0];
    assert.ok(options && ts.isObjectLiteralExpression(options));
    const property = (object: ts.ObjectLiteralExpression, name: string): ts.Expression => {
      const matches = object.properties.filter(ts.isPropertyAssignment).filter((node) =>
        (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === name);
      assert.strictEqual(matches.length, 1, `expected one ${name} option`);
      return matches[0]!.initializer;
    };
    const host = property(options, "host");
    assert.ok(ts.isObjectLiteralExpression(host));
    const codeMode = property(host, "codeMode");
    assert.ok(ts.isIdentifier(codeMode), "host codeMode must use the resolved decision, not the raw tier");
    assert.strictEqual(checker.getSymbolAtLocation(codeMode), decisionSymbol, "host codeMode must reference the policy-bound variable");
    // Ignore lifecycle resets in nested callbacks; check this turn's setter.
    const decisionBlock = decision.parent.parent.parent;
    const setters = nodes.filter(ts.isCallExpression).filter((node) =>
      isIdentifier(node.expression, "setCodeMode") && node.parent.parent === decisionBlock);
    assert.strictEqual(setters.length, 1);
    const status = setters[0]!.arguments[0];
    assert.ok(status && ts.isIdentifier(status));
    assert.strictEqual(checker.getSymbolAtLocation(status), decisionSymbol, "status must reference the same policy-bound variable");

    // The checked initializer consumes cfg.codeMode and classification.tier;
    // both option/state identifiers resolve to that declaration. Substitute the
    // configured-false heavy-turn inputs into the real policy, not a raw-tier rule.
    assert.strictEqual(resolveTurnCodeMode(false, "heavy"), false, "assembleTurn's policy-bound host option is false on a disabled heavy turn");
  });
});

describe("prompt editing", () => {
  it("replaces a queued prompt instead of adding another item", () => {
    const queue = [
      { key: "prompt-1", full: "original", display: "original" },
      { key: "prompt-2", full: "follow-up", display: "follow-up" },
    ];
    const edited = replaceQueuedPrompt(queue, "prompt-1", "amended", "amended");
    assert.deepStrictEqual(edited, [
      { key: "prompt-1", full: "amended", display: "amended" },
      { key: "prompt-2", full: "follow-up", display: "follow-up" },
    ]);
    assert.strictEqual(replaceQueuedPrompt(queue, "missing", "text", "text"), null);
  });

  it("rebuilds a grouped queue batch when one of its prompts is edited", () => {
    const batch = createQueueBatch([
      { key: "prompt-1", full: "first", display: "first" },
      { key: "prompt-2", full: "second", display: "second" },
    ])!;
    const edited = replaceQueuedPrompt([batch], "prompt-2", "amended second", "amended second");
    assert.deepStrictEqual(edited?.[0]?.batchPrompts, ["first", "amended second"]);
    assert.deepStrictEqual(edited?.[0]?.sourceKeys, ["prompt-1", "prompt-2"]);
  });

  it("replaces a submitted prompt and drops its old output while retaining queued follow-ups", () => {
    const events: ChatEvent[] = [
      { kind: "user", key: "prompt-1", text: "original" },
      { kind: "info", key: "turn-output", text: "old response metadata" },
      { kind: "user", key: "prompt-2", text: "follow-up", queued: true },
    ];
    const edited = replaceUserPromptEvent(events, "prompt-1", "amended", true);
    assert.deepStrictEqual(edited, [
      { kind: "user", key: "prompt-1", text: "amended", images: undefined },
      { kind: "user", key: "prompt-2", text: "follow-up", queued: true },
    ]);
  });
});

const WIDE_MODEL = "fixture/wide";
const NARROW_MODEL = "fixture/narrow";
const HANDOFF = "Goal: complete the fixture\nCompleted: setup\nRemaining: verify\nCurrent state: ready\nContext: use the fixture";

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await delay(10);
  }
}

async function startHandoffApp(t: TestContext, cfg: Partial<Cfg> = {}, commandModel?: string) {
  const cwd = process.cwd();
  const project = await mkdtemp(join(tmpdir(), "app-handoff-"));
  if (commandModel) {
    const commands = projectCommandsDir(project);
    await mkdir(commands, { recursive: true });
    await writeFile(join(commands, "handoff-fixture.md"), `---\nmodel: ${commandModel}\n---\n$ARGUMENTS\n`);
  }
  process.chdir(project);
  registerUserModels(([[WIDE_MODEL, 100_000], [NARROW_MODEL, 20_000]] as const).map(([id, budget]) => ({
    ...getModelOrInfer(id), contextWindow: budget + DEFAULT_MAX_COMPLETION_TOKENS + BUDGET_SAFETY_MARGIN_TOKENS,
  })));

  const clipboard: string[] = [];
  const execSync = childProcess.execSync;
  const clipboardMock = t.mock.method(childProcess, "execSync", (command: string, opts?: childProcess.ExecSyncOptions) => {
    if (/^(?:pbcopy$|clip$|xclip |xsel )/.test(command)) {
      clipboard.push(String(opts?.input));
      return Buffer.alloc(0);
    }
    return execSync(command, opts);
  });
  syncBuiltinESMExports();
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => assert.fail(`unexpected fetch: ${String(input)}`));

  let actions: AppActions;
  let snapshot: AppSnapshot;
  let revision = 0;
  const effects = new Map<string, string>();
  const turns: Array<{ revision: number; model: string; tokens: number; notice?: string; history: ChatMessage[] }> = [];
  // Stub the model turn, not the App's session manager, compaction, or handoff.
  t.mock.method(TurnSupervisor.prototype, "startTurn", (opts: AgentTurnOpts, callbacks?: SupervisorCallbacks) => {
    const { messages } = opts;
    const lastUser = messages.findLastIndex((m) => m.role === "user");
    const notice = messages.slice(lastUser + 1).find((m) => m.role === "system" &&
      typeof m.content === "string" && m.content.startsWith("[context handoff]"))?.content as string | undefined;
    const tokens = estimatePromptTokens(messages.slice(0, lastUser + 1));
    const reply = opts.mode === "plan" || notice?.includes("final handoff") ? HANDOFF : "ok";
    messages.push({ role: "assistant", content: reply });
    turns.push({ revision, model: opts.model, tokens, notice, history: [...messages] });
    void callbacks?.onDone?.();
  });

  const done = renderAppWithBridge({
    model: WIDE_MODEL, provider: "openrouter", compiledContext: true, memoryEnabled: false,
    // Startup's background skill indexing can outlive an individual fixture.
    memoryDbPath: ":memory:",
    codeMode: false, projectTour: false, subagentPolicy: "off", ...cfg,
  }, {
    connect: (a) => { actions = a; },
    sync: (s) => {
      snapshot = s;
      revision++;
      for (const event of s.events) {
        if (event.kind !== "info") continue;
        if (event.text.startsWith("auto-compacted")) effects.set(event.key, "auto-compacted");
        else if (event.text.startsWith("Handoff complete:")) effects.set(event.key, "Handoff complete");
        else if (event.text.startsWith("[context handoff]") && event.text.includes("final handoff")) effects.set(event.key, "warning");
      }
    },
  }, { hasUpdate: false, localVersion: null, latestVersion: null });
  t.after(async () => {
    try {
      actions?.exit();
      await done;
    } finally {
      clipboardMock.mock.restore();
      syncBuiltinESMExports();
      registerUserModels([]);
      setSessionModelFallback(null);
      process.chdir(cwd);
    }
  });
  await waitFor(() => !!snapshot && (!commandModel || snapshot.customCommands.some((c) => c.name === "handoff-fixture")), "App startup");

  const turn = async (prompt: string) => {
    const count = turns.length;
    actions.submit(prompt);
    await waitFor(() => turns.length === count + 1 && revision > turns[count]!.revision && !snapshot.turnRunning, "completed turn");
    return turns[count]!;
  };
  return {
    actions: () => actions,
    snapshot: () => snapshot,
    clipboard,
    effects,
    turn,
    turnAt(model: string, share: number, offset = 0) {
      const target = Math.ceil(effectiveInputBudget(model) * share) + offset;
      const existing = estimatePromptTokens(turns.at(-1)!.history);
      assert.ok(target > existing, "fixture must grow to the requested fill");
      const prompt = "x".repeat(Math.round((target - existing) * 3.5));
      return turn(commandModel ? `/handoff-fixture ${prompt}` : prompt);
    },
    async handoffFrom(oldId: string) {
      await waitFor(() => !!snapshot.sessionId && snapshot.sessionId !== oldId &&
        snapshot.events.some((e) => e.kind === "info" && e.text.startsWith("Handoff complete:")), "handoff to a new session");
      assert.match(clipboard.at(-1) ?? "", new RegExp(`^Continued from session: ${oldId}\\n`));
      return snapshot.sessionId!;
    },
  };
}

describe("interactive context handoff", () => {
  it("R2-2: delivers a fresh ping and warning and hands off twice in one App", async (t) => {
    const app = await startHandoffApp(t);
    await app.turn("Start the first session.");
    const first = app.snapshot().sessionId!;
    assert.match((await app.turnAt(WIDE_MODEL, 0.5)).notice ?? "", /50%.*natural break/);
    assert.match((await app.turnAt(WIDE_MODEL, 0.8)).notice ?? "", /80%.*final handoff/);
    const second = await app.handoffFrom(first);

    await app.turn("Continue in the second session.");
    const ping = await app.turnAt(WIDE_MODEL, 0.5);
    const warning = await app.turnAt(WIDE_MODEL, 0.8);
    assert.match(ping.notice ?? "", /50%.*natural break/, "the second session must get its own ping");
    assert.match(warning.notice ?? "", /80%.*final handoff/, "the second session must get its own warning");
    const third = await app.handoffFrom(second);
    assert.notEqual(third, first);
  });

  it("R2-1: /clear and resuming a saved session allow a new ping", async (t) => {
    const app = await startHandoffApp(t);
    const seed = await app.turn("Start a conversation.");
    const timestamp = new Date().toISOString();
    await saveSession({
      id: "resume-fixture", model: WIDE_MODEL, provider: "openrouter", cwd: process.cwd(),
      createdAt: timestamp, updatedAt: timestamp, messages: seed.history,
    });
    const resume = (await listSessions(200, process.cwd())).find((s) => s.id === "resume-fixture");
    assert.ok(resume);
    assert.match((await app.turnAt(WIDE_MODEL, 0.5)).notice ?? "", /50%.*natural break/);

    app.actions().runCommand("/clear");
    await waitFor(() => app.snapshot().sessionId === null, "cleared session");
    await app.turn("Start another conversation.");
    assert.match((await app.turnAt(WIDE_MODEL, 0.5)).notice ?? "", /50%.*natural break/);

    app.actions().pickResume(resume);
    await waitFor(() => app.snapshot().sessionId === resume.id, "resumed session");
    const turn = await app.turn("Resume this conversation.");
    assert.equal(turn.notice, undefined);
    assert.match((await app.turnAt(WIDE_MODEL, 0.5)).notice ?? "", /50%.*natural break/);
  });

  for (const source of ["/model", "custom command"] as const) {
    it(`R2-4: computes both thresholds from the model selected by ${source}`, async (t) => {
      const app = await startHandoffApp(t, {}, source === "custom command" ? NARROW_MODEL : undefined);
      if (source === "/model") {
        app.actions().runCommand(`/model ${NARROW_MODEL}`);
        await waitFor(() => app.snapshot().model === NARROW_MODEL, "session model override");
      }
      await app.turn("Start this session.");
      const first = app.snapshot().sessionId!;

      const justBelowPing = await app.turnAt(NARROW_MODEL, 0.5, -2);
      assert.equal(justBelowPing.tokens, 9_998);
      assert.equal(justBelowPing.notice, undefined);
      const ping = await app.turnAt(NARROW_MODEL, 0.5);
      assert.equal(ping.model, NARROW_MODEL);
      assert.equal(ping.tokens, 10_000);
      assert.match(ping.notice ?? "", /50%.*natural break/);

      const justBelowWarning = await app.turnAt(NARROW_MODEL, 0.8, -2);
      assert.equal(justBelowWarning.tokens, 15_998);
      assert.equal(justBelowWarning.notice, undefined);
      const warning = await app.turnAt(NARROW_MODEL, 0.8);
      assert.equal(warning.model, NARROW_MODEL);
      assert.equal(warning.tokens, 16_000);
      assert.match(warning.notice ?? "", /80%.*final handoff/);
      await app.handoffFrom(first);
    });
  }

  it("R2-5: hands off before post-turn compaction on the warning turn", async (t) => {
    const app = await startHandoffApp(t);
    // Enough older turns to compact, with a small footprint so the next
    // prompt still reaches the warning even if those turns are archived.
    for (let i = 0; i < 4; i++) await app.turn(`Warm up ${i}.`);
    const first = app.snapshot().sessionId!;
    const ping = await app.turnAt(WIDE_MODEL, 0.5);
    assert.equal(ping.tokens, 50_000);
    assert.match(ping.notice ?? "", /50%.*natural break/);
    const soft = await app.turnAt(WIDE_MODEL, 0.6);
    assert.equal(soft.tokens, 60_000);
    assert.equal(soft.notice, undefined);
    await waitFor(() => app.effects.size > 0, "60% turn's archive");
    assert.deepEqual([...app.effects.values()], ["auto-compacted"]);

    const warning = await app.turnAt(WIDE_MODEL, 0.8, 300);
    assert.match(warning.notice ?? "", /80%.*final handoff/);
    assert.ok(warning.tokens >= 80_000 && warning.tokens < 81_000);
    assert.equal(warning.history.filter((m) => m.role === "user").length, 5, "a normal pass would have another turn to archive");
    const second = await app.handoffFrom(first);
    // A follow-up waits for all warning-turn housekeeping before extending the new session.
    await app.turn("Verify the continuation.");
    assert.deepEqual([...app.effects.values()], ["auto-compacted", "warning", "Handoff complete"],
      `the warning turn must hand off without another post-turn archive (turn starts: ${ping.tokens}, ${soft.tokens}, ${warning.tokens} tokens)`);

    const cited = `Continued from session: ${first}\n\n${HANDOFF}`;
    assert.deepEqual(app.clipboard, [cited]);
    const saved = await loadSession(join(sessionsDir(), `${second}.json`));
    assert.equal(saved.continuedFrom, first);
    assert.equal(saved.messages.find((m) => m.role === "user")?.content, cited);
    const source = await loadSession(join(sessionsDir(), `${first}.json`));
    assert.ok(source.checkpoints?.some((c) => c.label === "pre-fresh auto-save" && c.turnIndex === warning.history.length),
      "the handoff checkpoints the warning turn's history before switching sessions");
  });

  it("R2-6: manual /fresh and plan-complete copy the original text without a citation", async (t) => {
    const app = await startHandoffApp(t, { modesEnabled: true });
    app.actions().pickMode("plan");
    await waitFor(() => app.snapshot().mode === "plan", "plan mode");
    await app.turn("Draft the first plan.");
    const first = app.snapshot().sessionId;
    assert.ok(first);
    app.actions().pickPlanComplete("continue");
    await waitFor(() => !app.snapshot().modals.includes("planComplete"), "plan picker dismissed");
    app.actions().runCommand("/fresh");
    await waitFor(() => !!app.snapshot().sessionId && app.snapshot().sessionId !== first, "manual fresh session");
    assert.deepEqual(app.clipboard, [HANDOFF]);

    const manual = await app.turn("Draft the next plan.");
    assert.equal(manual.history.find((m) => m.role === "user")?.content, HANDOFF, "manual /fresh seeds uncited text");
    assert.ok(app.snapshot().modals.includes("planComplete"));
    app.actions().pickPlanComplete("edit");
    assert.deepEqual(app.clipboard, [HANDOFF, HANDOFF]);
    await waitFor(() => app.snapshot().mode === "edit" && !app.snapshot().turnRunning, "plan execution session");
  });

  it("suggests /fresh in a long session below fill, once, and the fill ping still arrives", async (t) => {
    const app = await startHandoffApp(t, { autoFreshSuggestionTurns: 2 });
    const suggestions = () =>
      app.snapshot().events.flatMap((e) => (e.kind === "info" && e.text.startsWith("Session has run for") ? [e.text] : []));
    await app.turn("Start the session.");
    assert.deepEqual(suggestions(), [], "a short session gets no suggestion");
    await app.turn("Keep going.");
    assert.equal(suggestions().length, 1, "the long session suggests /fresh");
    assert.match(suggestions()[0]!, /^Session has run for 2 turns\./);
    await app.turn("Keep going again.");
    assert.equal(suggestions().length, 1, "the suggestion is shown once per session");
    // The suggestion fired first; the fill ping still fires when reached.
    assert.match((await app.turnAt(WIDE_MODEL, 0.5)).notice ?? "", /50%.*natural break/);
    assert.equal(suggestions().length, 1);
  });

  it("suppresses the suggestion once the fill ping has been delivered", async (t) => {
    const app = await startHandoffApp(t, { autoFreshSuggestionTurns: 3 });
    await app.turn("Start the session.");
    assert.match((await app.turnAt(WIDE_MODEL, 0.5)).notice ?? "", /50%.*natural break/);
    await app.turn("Keep going.");
    assert.deepEqual(app.snapshot().events.filter((e) => e.kind === "info" && e.text.startsWith("Session has run for")), [],
      "the delivered ping suppresses the turn-count suggestion");
  });

  it("autoFreshEnabled: false silences the suggestion and the fill notices", async (t) => {
    const app = await startHandoffApp(t, { autoFreshSuggestionTurns: 2, autoFreshEnabled: false });
    await app.turn("Start the session.");
    await app.turn("Keep going.");
    assert.deepEqual(app.snapshot().events.filter((e) => e.kind === "info" && e.text.startsWith("Session has run for")), [],
      "the opt-out suppresses the turn-count suggestion");
    assert.equal((await app.turnAt(WIDE_MODEL, 0.5)).notice, undefined, "no ping on the opt-out");
    assert.equal((await app.turnAt(WIDE_MODEL, 0.8)).notice, undefined, "no warning on the opt-out");
  });

  it("autoFreshEnabled: false suppresses the resume /fresh notice", async (t) => {
    const app = await startHandoffApp(t, { autoFreshSuggestionTurns: 2, autoFreshEnabled: false });
    const timestamp = new Date().toISOString();
    await saveSession({
      id: "resume-optout-fixture", model: WIDE_MODEL, provider: "openrouter", cwd: process.cwd(),
      createdAt: timestamp, updatedAt: timestamp,
      messages: [
        { role: "user", content: "first request" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "second request" },
        { role: "assistant", content: "done" },
      ],
    });
    const resume = (await listSessions(200, process.cwd())).find((s) => s.id === "resume-optout-fixture");
    assert.ok(resume);
    app.actions().pickResume(resume);
    await waitFor(() => app.snapshot().sessionId === resume.id, "resumed session");
    await waitFor(() => app.snapshot().sessionUsage != null, "resume flow finished");
    assert.deepEqual(
      app.snapshot().events.flatMap((e) => (e.kind === "info" && e.text.startsWith("This session has") ? [e.text] : [])),
      [], "the opt-out suppresses the resume /fresh notice");
  });

  it("shows the resume /fresh notice above threshold when the opt-out is not set", async (t) => {
    const app = await startHandoffApp(t, { autoFreshSuggestionTurns: 2 });
    const timestamp = new Date().toISOString();
    await saveSession({
      id: "resume-notice-fixture", model: WIDE_MODEL, provider: "openrouter", cwd: process.cwd(),
      createdAt: timestamp, updatedAt: timestamp,
      messages: [
        { role: "user", content: "first request" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "second request" },
        { role: "assistant", content: "done" },
      ],
    });
    const resume = (await listSessions(200, process.cwd())).find((s) => s.id === "resume-notice-fixture");
    assert.ok(resume);
    app.actions().pickResume(resume);
    await waitFor(() => app.snapshot().sessionId === resume.id, "resumed session");
    await waitFor(() => app.snapshot().sessionUsage != null, "resume flow finished");
    const notices = app.snapshot().events.flatMap((e) => (e.kind === "info" && e.text.startsWith("This session has") ? [e.text] : []));
    assert.equal(notices.length, 1, "the notice is shown when the opt-out is not set");
    assert.match(notices[0]!, /^This session has 4 turns\. .*Run \/fresh to continue with a summarized state/);
  });
});
