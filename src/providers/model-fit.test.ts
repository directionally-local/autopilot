import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { modelProviderMismatch, modelProviderMismatchMessage } from "./model-fit.js";

describe("model/provider mismatch (ENG-829)", () => {
  it("flags a dl.new model id on a native provider and names the inherited env provider and the fix", () => {
    const mismatch = modelProviderMismatch("openai", "deepseek/deepseek-v4.1-flash-1017");
    assert.deepEqual(mismatch, { provider: "openai", owner: { provider: "directionally-local", name: "dl.new (directionally-local)" } });
    const message = modelProviderMismatchMessage(mismatch!, "deepseek/deepseek-v4.1-flash-1017", { AUTOPILOT_PROVIDER: "openai" });
    assert.match(message, /deepseek\/deepseek-v4\.1-flash-1017/);
    assert.match(message, /dl\.new/);
    assert.match(message, /OpenAI is the active provider \(from AUTOPILOT_PROVIDER=openai in the environment\)/);
    assert.match(message, /unset AUTOPILOT_PROVIDER \(or set AUTOPILOT_PROVIDER=directionally-local\)/);
    assert.match(message, /-m gpt-6\.1-sol/);
    const native = modelProviderMismatchMessage(mismatch!, "deepseek/deepseek-v4.1-flash-1017", {});
    assert.match(native, /run with AUTOPILOT_PROVIDER=directionally-local/);
    assert.doesNotMatch(native, /unset AUTOPILOT_PROVIDER/);
  });

  it("does not flag ids the active provider can serve, or providers with no fixed id style", () => {
    assert.equal(modelProviderMismatch("openai", "gpt-6.1-sol"), undefined);
    assert.equal(modelProviderMismatch("deepseek", "deepseek-v4-pro"), undefined);
    assert.equal(modelProviderMismatch("openai", undefined), undefined);
    assert.equal(modelProviderMismatch("openrouter", "deepseek/deepseek-v4.1-flash-1017"), undefined);
    assert.equal(modelProviderMismatch("directionally-local", "deepseek/deepseek-v4.1-flash-1017"), undefined);
    assert.equal(modelProviderMismatch("custom", "deepseek/deepseek-v4.1-flash-1017"), undefined);
    assert.equal(modelProviderMismatch("ollama", "Qwen/Qwen3-Coder"), undefined);
    assert.equal(modelProviderMismatch("fireworks", "accounts/fireworks/models/deepseek-v4p1-flash"), undefined);
  });

  it("flags a vendor/model id on another native provider with a generic message", () => {
    const mismatch = modelProviderMismatch("deepseek", "moonshotai/kimi-k2.6");
    assert.equal(mismatch?.provider, "deepseek");
    assert.equal(mismatch?.owner, undefined);
    const message = modelProviderMismatchMessage(mismatch!, "moonshotai/kimi-k2.6", {});
    assert.match(message, /DeepSeek is the active provider/);
    assert.match(message, /-m deepseek-v4-pro/);
    assert.match(message, /choose another provider with autopilot auth/);
  });
});
