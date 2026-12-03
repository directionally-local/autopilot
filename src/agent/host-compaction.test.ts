import { describe, it } from "node:test";
import assert from "node:assert";
import { sessionFileCompactionTarget, type CompactionTarget } from "./context-budget.js";
import { hostCompactionThreshold, hostIterationCompaction } from "./host-compaction.js";
import type { ChatMessage } from "./messages.js";
import type { SerializedArtifact, SessionState } from "./session-state.js";
import type { CompactResult } from "./llm-summarize.js";

/** Enough content that 6 turns estimate far above the 1,000-token cap below. */
function history(turns: number): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: "system", content: "sys" }];
  for (let i = 0; i < turns; i++) {
    messages.push(
      { role: "user", content: `question ${i} ${"x".repeat(1_000)}` },
      { role: "assistant", content: `answer ${i} ${"y".repeat(1_000)}` },
      { role: "tool", content: `result ${i} ${"z".repeat(1_000)}`, tool_call_id: `call-${i}`, name: "bash" },
    );
  }
  return messages;
}

function harness(over: { compiledContext?: boolean; summarize?: () => Promise<CompactResult>; cap?: number } = {}) {
  const file: { sessionState?: SessionState; artifactStore?: SerializedArtifact[] } = {};
  const target: CompactionTarget = sessionFileCompactionTarget(file);
  const notices: string[] = [];
  let saves = 0;
  let summarized = 0;
  const hook = hostIterationCompaction({
    model: "test/model",
    target,
    absoluteCapTokens: over.cap ?? 1_000,
    deps: {
      compiledContext: over.compiledContext ?? true,
      summarize: async () => {
        summarized++;
        return (
          over.summarize?.() ??
          Promise.resolve({ summary: "s", newMessages: [{ role: "system", content: "sys" }], replacedCount: 3 } as CompactResult)
        );
      },
      cwd: "/tmp",
      notify: (_kind, text) => notices.push(text),
      save: () => {
        saves++;
      },
    },
  });
  return { hook, file, notices, saves: () => saves, summarized: () => summarized };
}

describe("host compaction thresholds", () => {
  it("uses the soft threshold, capped by the absolute cap", () => {
    const uncapped = hostCompactionThreshold("test/model");
    assert.ok(uncapped > 1_000);
    assert.equal(hostCompactionThreshold("test/model", 1_000), 1_000);
  });
});

describe("hostIterationCompaction (print mode and the session server)", () => {
  it("leaves a small history untouched", async () => {
    const h = harness();
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
    ];
    const out = await h.hook(messages, new AbortController().signal);
    assert.equal(out, messages);
    assert.equal(h.saves(), 0);
    assert.equal(h.summarized(), 0);
  });

  it("compacts a compiled-context session above the threshold and keeps artifacts", async () => {
    const h = harness();
    const messages = history(6);
    const before = messages.length;
    const out = await h.hook(messages, new AbortController().signal);
    assert.ok(out.length < before, "older turns are archived");
    assert.equal(out[0]!.role, "system");
    assert.ok(h.saves() >= 1, "the host saves after compaction");
    assert.ok(h.notices.some((n) => n.includes("auto-compacted")), "the host is told");
    assert.ok((h.file.artifactStore?.length ?? 0) > 0, "archived turns are on the session file");
    assert.ok(h.file.sessionState?.task, "compaction state is persisted");
    assert.equal(h.summarized(), 0, "compiled context never calls the LLM");
  });

  it("summarizes the older turns for a plain-context session", async () => {
    const h = harness({ compiledContext: false });
    const messages = history(6);
    const out = await h.hook(messages, new AbortController().signal);
    assert.equal(h.summarized(), 1);
    assert.deepEqual(out, [{ role: "system", content: "sys" }]);
    assert.ok(h.saves() >= 1);
  });

  it("does nothing once the run is aborted", async () => {
    const h = harness();
    const messages = history(6);
    const controller = new AbortController();
    controller.abort();
    const out = await h.hook(messages, controller.signal);
    assert.equal(out, messages);
    assert.equal(h.saves(), 0);
  });
});
