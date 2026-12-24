import { describe, it } from "node:test";
import assert from "node:assert";
import { freshSuggestion, handoffPingNotice, handoffWarningNotice, turnFill, turnNudges, type TurnNudgeInput } from "./turn-nudges.js";

const base: TurnNudgeInput = {
  turn: 1,
  hasContextFile: true,
  contextStale: false,
  mode: "edit",
  freshAfterTurns: 30,
  freshSuggested: false,
  estimatedTokens: 0,
  budgetTokens: 1_000,
  pingDelivered: false,
  warningDelivered: false,
};

describe("turnNudges", () => {
  it("shows the /init tip every 15th turn when there's a context file that isn't already flagged stale", () => {
    assert.strictEqual(turnNudges({ ...base, turn: 15 }).initTip, true);
    assert.strictEqual(turnNudges({ ...base, turn: 16 }).initTip, false);
    assert.strictEqual(turnNudges({ ...base, turn: 15, hasContextFile: false }).initTip, false);
    assert.strictEqual(turnNudges({ ...base, turn: 15, contextStale: true }).initTip, false);
  });

  it("criterion 7: a long session below 50% does not auto-fresh; a short session above 80% does", () => {
    // 40 turns at 30% fill: the turn count alone never triggers the handoff.
    assert.strictEqual(turnNudges({ ...base, turn: 40, estimatedTokens: 300 }).fresh, null);
    // 3 turns at 82% fill: the warning is the auto-fresh trigger.
    assert.strictEqual(turnNudges({ ...base, turn: 3, estimatedTokens: 820 }).fresh, "warning");
  });

  it("criterion 11: 49% gets no ping, 79% gets the ping and no transition", () => {
    assert.strictEqual(turnNudges({ ...base, estimatedTokens: 490 }).fresh, null);
    assert.strictEqual(turnNudges({ ...base, estimatedTokens: 790 }).fresh, "ping");
  });

  it("delivers each notice once, and the warning supersedes an undelivered ping", () => {
    assert.strictEqual(turnNudges({ ...base, estimatedTokens: 550, pingDelivered: true }).fresh, null);
    assert.strictEqual(turnNudges({ ...base, estimatedTokens: 850, warningDelivered: true }).fresh, null);
    assert.strictEqual(turnNudges({ ...base, estimatedTokens: 850, pingDelivered: true }).fresh, "warning");
  });

  it("only nudges auto/edit sessions, and only with a known budget", () => {
    assert.strictEqual(turnNudges({ ...base, estimatedTokens: 900, mode: "plan" }).fresh, null);
    assert.strictEqual(turnNudges({ ...base, estimatedTokens: 900, budgetTokens: 0 }).fresh, null);
    assert.strictEqual(turnNudges({ ...base, estimatedTokens: undefined }).fresh, null);
  });

  it("suppresses both handoff notices only on explicit opt-out", () => {
    for (const [estimatedTokens, fresh] of [[500, "ping"], [800, "warning"]] as const) {
      assert.deepStrictEqual(turnNudges({ ...base, turn: 15, estimatedTokens, autoFreshEnabled: false }), { initTip: true, fresh: null, suggestFresh: false });
      assert.strictEqual(turnNudges({ ...base, estimatedTokens }).fresh, fresh);
    }
  });

  it("suggests /fresh in a long session whose context has not filled, once", () => {
    // 32 turns at 10% fill: a suggestion only — the fill handoff is the sole
    // automatic transition, even when auto-fresh is on.
    const nudge = turnNudges({ ...base, turn: 32, estimatedTokens: 100 });
    assert.strictEqual(nudge.fresh, null);
    assert.strictEqual(nudge.suggestFresh, true);
    assert.strictEqual(turnNudges({ ...base, turn: 32, estimatedTokens: 100, autoFreshEnabled: true }).suggestFresh, true);
    assert.strictEqual(turnNudges({ ...base, turn: 32, estimatedTokens: 100, autoFreshEnabled: true }).fresh, null);
    assert.strictEqual(turnNudges({ ...base, turn: 29, estimatedTokens: 100 }).suggestFresh, false);
    assert.strictEqual(turnNudges({ ...base, turn: 32, estimatedTokens: 100, freshSuggested: true }).suggestFresh, false);
    assert.strictEqual(turnNudges({ ...base, turn: 32, estimatedTokens: 100, freshAfterTurns: 0 }).suggestFresh, false);
    assert.strictEqual(turnNudges({ ...base, turn: 32, estimatedTokens: 100, mode: "plan" }).suggestFresh, false);
  });

  it("suppresses the suggestion once a fill notice has been delivered", () => {
    assert.strictEqual(turnNudges({ ...base, turn: 32, estimatedTokens: 100, pingDelivered: true }).suggestFresh, false);
    assert.strictEqual(turnNudges({ ...base, turn: 32, estimatedTokens: 100, warningDelivered: true }).suggestFresh, false);
    // The fill notice delivered this turn counts as delivered too.
    const pingTurn = turnNudges({ ...base, turn: 32, estimatedTokens: 550 });
    assert.strictEqual(pingTurn.fresh, "ping");
    assert.strictEqual(pingTurn.suggestFresh, false);
  });

  it("autoFreshEnabled: false suppresses the suggestion along with the fill notices", () => {
    assert.deepStrictEqual(turnNudges({ ...base, turn: 32, estimatedTokens: 100, autoFreshEnabled: false }),
      { initTip: false, fresh: null, suggestFresh: false });
    assert.deepStrictEqual(turnNudges({ ...base, turn: 32, estimatedTokens: 850, autoFreshEnabled: false }),
      { initTip: false, fresh: null, suggestFresh: false });
  });

  it("honors tunable shares", () => {
    assert.strictEqual(turnNudges({ ...base, estimatedTokens: 600, shares: { ping: 0.7 } }).fresh, null);
    assert.strictEqual(turnNudges({ ...base, estimatedTokens: 700, shares: { ping: 0.7 } }).fresh, "ping");
  });

  it("phrases the ping and warning with the fill percentage", () => {
    assert.match(handoffPingNotice(0.55), /55% of the input budget.*natural break/);
    assert.match(handoffWarningNotice(0.82), /82% of the input budget.*final handoff/);
  });

  it("computes the fill fraction", () => {
    assert.strictEqual(turnFill({ estimatedTokens: 500, budgetTokens: 1_000 }), 0.5);
    assert.strictEqual(turnFill({ estimatedTokens: 500, budgetTokens: 0 }), 0);
    assert.strictEqual(turnFill({ estimatedTokens: undefined, budgetTokens: 1_000 }), 0);
  });

  it("phrases the suggestion with the turn count", () => {
    assert.match(freshSuggestion(31), /^Session has run for 31 turns\..*\/fresh.*\/compact/);
  });
});
