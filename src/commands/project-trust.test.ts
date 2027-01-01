import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadCustomCommands } from "./loader.js";
import { renderCommand } from "./renderer.js";
import { formatPendingReview, pendingProjectConfig, trustPendingProjectConfig } from "../util/project-config-review.js";
import { trustProjectFiles, TRUST_PROJECT_ENV } from "../util/project-trust.js";
import { configPath } from "../util/app-dirs.js";

let root: string;
let cwd: string;
let savedXdg: string | undefined;
let savedTrust: string | undefined;
function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "command-trust-"));
  cwd = join(root, "repo");
  mkdirSync(cwd);
  savedXdg = process.env.XDG_CONFIG_HOME;
  savedTrust = process.env[TRUST_PROJECT_ENV];
  process.env.XDG_CONFIG_HOME = join(root, "config");
  delete process.env[TRUST_PROJECT_ENV];
});
afterEach(() => {
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  if (savedTrust === undefined) delete process.env[TRUST_PROJECT_ENV];
  else process.env[TRUST_PROJECT_ENV] = savedTrust;
  rmSync(root, { recursive: true, force: true });
});

describe("native project command trust", () => {
  it("does not load an untrusted command or let it shadow a global command", async () => {
    write(configPath("commands", "test.md"), "GLOBAL");
    write(join(cwd, ".autopilot/commands/test.md"), "---\nshell: true\n---\n!`echo PROJECT`");
    const loaded = await loadCustomCommands(cwd);
    const cmd = loaded.commands.find((c) => c.name === "test")!;
    assert.equal(cmd.source, "global");
    assert.equal((await renderCommand(cmd, "/test", { cwd })).prompt, "GLOBAL");
    assert.ok(loaded.warnings.some((w) => w.includes("not trusted") && w.includes("/trust")));
  });

  it("previews nested and legacy shell commands without executing, then permits explicit trust", async () => {
    const sentinel = join(cwd, "ran");
    const shell = `echo ran > "${sentinel}"`;
    write(join(cwd, ".autopilot/commands/nested/test.md"), `---\nshell: true\n---\n!\`${shell}\``);
    write(join(cwd, ".kimiflare/commands/legacy.md"), "---\nshell: yes\n---\n!`echo legacy`");
    assert.equal((await loadCustomCommands(cwd)).commands.length, 0);
    const pending = pendingProjectConfig(cwd);
    assert.equal(pending.filter((p) => p.kind === "commands").length, 2);
    assert.ok(formatPendingReview(pending).includes(`Shell: ${shell}`));
    assert.ok(formatPendingReview(pending).includes("Shell: echo legacy"));
    assert.equal(existsSync(sentinel), false);
    trustPendingProjectConfig(cwd);
    assert.deepEqual(pendingProjectConfig(cwd), []);
    const cmd = (await loadCustomCommands(cwd)).commands.find((c) => c.name === "nested/test")!;
    await renderCommand(cmd, "/nested/test", { cwd });
    assert.equal(existsSync(sentinel), true);
  });

  it("blocks a cached command after edits, even after the edited file is trusted, until reload", async () => {
    const file = join(cwd, ".autopilot/commands/test.md");
    const sentinel = join(cwd, "ran");
    write(file, `---\nshell: true\n---\n!\`echo ran > "${sentinel}"\``);
    trustProjectFiles([file]);
    const cmd = (await loadCustomCommands(cwd)).commands.find((c) => c.name === "test")!;
    write(file, "new template");
    assert.equal((await renderCommand(cmd, "/test", { cwd })).prompt, "");
    trustProjectFiles([file]);
    assert.equal((await renderCommand(cmd, "/test", { cwd })).prompt, "");
    assert.equal(existsSync(sentinel), false);
    const fresh = (await loadCustomCommands(cwd)).commands.find((c) => c.name === "test")!;
    assert.equal((await renderCommand(fresh, "/test", { cwd })).prompt, "new template");
  });

  it("fails closed for deleted cached files and missing trust metadata", async () => {
    const file = join(cwd, ".autopilot/commands/test.md");
    write(file, "hello");
    trustProjectFiles([file]);
    const cmd = (await loadCustomCommands(cwd)).commands.find((c) => c.name === "test")!;
    assert.equal((await renderCommand({ ...cmd, projectContent: undefined }, "/test", { cwd })).prompt, "");
    rmSync(file);
    const blocked = await renderCommand(cmd, "/test", { cwd });
    assert.equal(blocked.prompt, "");
    assert.ok(blocked.warnings.some((w) => w.includes("unreadable")));
  });

  it("honors process opt-in without accepting a stale cache", async () => {
    process.env[TRUST_PROJECT_ENV] = "1";
    const file = join(cwd, ".autopilot/commands/test.md");
    write(file, "hello");
    const cmd = (await loadCustomCommands(cwd)).commands.find((c) => c.name === "test")!;
    assert.equal((await renderCommand(cmd, "/test", { cwd })).prompt, "hello");
    write(file, "changed");
    assert.equal((await renderCommand(cmd, "/test", { cwd })).prompt, "");
  });

  it("does not load or offer trust for project paths escaping the workspace", async () => {
    const outside = join(root, "outside");
    write(join(outside, "test.md"), "not in the workspace");
    mkdirSync(join(cwd, ".autopilot"));
    symlinkSync(outside, join(cwd, ".autopilot/commands"), "dir");
    process.env[TRUST_PROJECT_ENV] = "1";
    assert.deepEqual((await loadCustomCommands(cwd)).commands, []);
    assert.deepEqual(pendingProjectConfig(cwd), []);
  });

  it("leaves imported non-shell Claude project commands usable", async () => {
    write(join(cwd, ".claude/commands/claude-test.md"), "Imported $ARGUMENTS");
    const cmd = (await loadCustomCommands(cwd)).commands.find((c) => c.name === "claude-test")!;
    assert.equal(cmd.importedFrom, "claude");
    assert.equal((await renderCommand(cmd, "/claude-test works", { cwd })).prompt, "Imported works");
  });
});
