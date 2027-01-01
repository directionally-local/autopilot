import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { builtinHandlerNames, dispatchSlashCommand, type SlashContext } from "./slash-commands.js";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatEvent } from "./view-types.js";
import { loadCustomCommands } from "../commands/loader.js";
import { TRUST_PROJECT_ENV } from "../util/project-trust.js";
import { BUILTIN_HANDLER_NAMES } from "../commands/builtins.js";

describe("project command trust dispatcher", () => {
  it("shows shell lines before trust and reloads commands after /trust yes", async () => {
    const root = mkdtempSync(join(tmpdir(), "slash-trust-"));
    const savedCwd = process.cwd();
    const savedXdg = process.env.XDG_CONFIG_HOME;
    const savedTrust = process.env[TRUST_PROJECT_ENV];
    let events: ChatEvent[] = [];
    let reloads = 0;
    const ctx = {
      setEvents: (update: ChatEvent[] | ((es: ChatEvent[]) => ChatEvent[])) => { events = typeof update === "function" ? update(events) : update; },
      mkKey: () => "trust-test",
      hooksManagerRef: { current: { reload: () => {} } },
      reloadCustomCommands: async () => {
        reloads++;
        assert.ok((await loadCustomCommands(root)).commands.some((c) => c.name === "test"));
      },
    } as unknown as SlashContext;
    try {
      process.env.XDG_CONFIG_HOME = join(root, "xdg");
      delete process.env[TRUST_PROJECT_ENV];
      mkdirSync(join(root, ".autopilot/commands"), { recursive: true });
      writeFileSync(join(root, ".autopilot/commands/test.md"), "---\nshell: true\n---\n!`echo reviewed`");
      process.chdir(root);
      assert.equal(await dispatchSlashCommand(ctx, "/trust"), true);
      assert.equal(reloads, 0);
      assert.ok(events.some((e) => e.kind === "info" && e.text.includes("Shell: echo reviewed")));
      assert.equal((await loadCustomCommands(root)).commands.length, 0);
      assert.equal(await dispatchSlashCommand(ctx, "/trust yes"), true);
      assert.equal(reloads, 1);
    } finally {
      process.chdir(savedCwd);
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
      if (savedTrust === undefined) delete process.env[TRUST_PROJECT_ENV];
      else process.env[TRUST_PROJECT_ENV] = savedTrust;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("built-in command names", () => {
  it("lists every command the dispatcher answers, so no skill can shadow one (ENG-520)", () => {
    const handled = new Set(builtinHandlerNames());
    for (const name of handled) {
      assert.ok(BUILTIN_HANDLER_NAMES.has(name), `/${name} is dispatched but missing from BUILTIN_HANDLER_NAMES`);
    }
    // The set may be larger: /now is answered by the input layer before dispatch.
    assert.deepEqual([...BUILTIN_HANDLER_NAMES].filter((name) => !handled.has(name)), ["now"]);
  });
});
