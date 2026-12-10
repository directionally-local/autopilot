import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSkillDirs } from "./manager.js";
import {
  buildSkillPrompt,
  disabledSkillMessage,
  expandSkillCommand,
  formatSkillsListing,
  listInvocableSkills,
  parseSkillInvocation,
  readSkillBody,
  resolveSkillInvocation,
  unknownSkillMessage,
} from "./invoke.js";
import type { InvocableSkill } from "./invoke.js";

async function setup(): Promise<{ cwd: string; cleanup: () => Promise<void> }> {
  const cwd = await mkdtemp(join(tmpdir(), "autopilot-skill-invoke-"));
  return {
    cwd,
    cleanup: async () => {
      await rm(cwd, { recursive: true, force: true });
    },
  };
}

interface SkillFixture {
  name: string;
  description?: string;
  enabled?: boolean;
  body?: string;
}

async function writeSkill(dir: string, file: string, fixture: SkillFixture): Promise<string> {
  const path = join(dir, file);
  await mkdir(dir, { recursive: true });
  const lines = ["---", `name: ${fixture.name}`];
  if (fixture.description !== undefined) lines.push(`description: ${fixture.description}`);
  if (fixture.enabled !== undefined) lines.push(`enabled: ${fixture.enabled}`);
  lines.push("---", "", fixture.body ?? "Do the thing.", "");
  await writeFile(path, lines.join("\n"), "utf8");
  return path;
}

function makeSkill(overrides: Partial<InvocableSkill> & { name: string }): InvocableSkill {
  return {
    description: "",
    scope: "project",
    filePath: `/skills/${overrides.name}.md`,
    enabled: true,
    estimatedTokens: 12,
    shadowedByBuiltin: false,
    ...overrides,
  };
}

describe("listInvocableSkills", () => {
  it("returns an empty list when no skill dirs exist", async () => {
    const { cwd, cleanup } = await setup();
    try {
      assert.deepEqual(await listInvocableSkills(cwd), []);
    } finally {
      await cleanup();
    }
  });

  it("reads dirs in precedence order and dedupes case-insensitively", async () => {
    const { cwd, cleanup } = await setup();
    const dirs = getSkillDirs(cwd);
    const agents = join(cwd, ".agents", "skills");
    try {
      await writeSkill(agents, "review.md", { name: "Review", description: "from agents" });
      await writeSkill(join(cwd, ".github", "skills"), "review.md", {
        name: "review",
        description: "from github",
      });
      await writeSkill(dirs.projectDir, "review.md", { name: "review", description: "from autopilot" });
      await writeSkill(dirs.projectDir, "deploy.md", { name: "deploy", description: "Ship it" });
      await writeSkill(dirs.legacyProjectDir, "legacy.md", { name: "legacy", description: "Old" });
      await writeSkill(dirs.globalDir, "global.md", { name: "global-one", description: "Everywhere" });

      const skills = await listInvocableSkills(cwd);

      assert.deepEqual(
        skills.map((skill) => skill.name),
        ["Review", "deploy", "legacy", "global-one"],
      );
      assert.equal(skills[0]!.filePath, join(agents, "review.md"));
      assert.equal(skills[0]!.description, "from agents");
      assert.deepEqual(
        skills.map((skill) => skill.scope),
        ["project", "project", "project", "global"],
      );
    } finally {
      await rm(dirs.globalDir, { recursive: true, force: true });
      await cleanup();
    }
  });

  it("prefers .github/skills over .autopilot/skills", async () => {
    const { cwd, cleanup } = await setup();
    const dirs = getSkillDirs(cwd);
    const github = join(cwd, ".github", "skills");
    try {
      await writeSkill(github, "shared.md", { name: "shared", description: "from github" });
      await writeSkill(dirs.projectDir, "shared.md", { name: "shared", description: "from autopilot" });

      const skills = await listInvocableSkills(cwd);

      assert.equal(skills.length, 1);
      assert.equal(skills[0]!.filePath, join(github, "shared.md"));
      assert.equal(skills[0]!.description, "from github");
    } finally {
      await cleanup();
    }
  });

  it("marks skills whose name is a built-in command", async () => {
    const { cwd, cleanup } = await setup();
    const agents = join(cwd, ".agents", "skills");
    try {
      // /undo runs without being in the `/` picker list, and still wins.
      await writeSkill(agents, "undo.md", { name: "undo", description: "Revert things" });
      await writeSkill(agents, "help.md", { name: "Help", description: "Help me" });
      await writeSkill(agents, "review.md", { name: "review", description: "Review" });

      const skills = await listInvocableSkills(cwd);
      const undo = skills.find((skill) => skill.name === "undo");
      const help = skills.find((skill) => skill.name === "Help");
      const review = skills.find((skill) => skill.name === "review");

      assert.equal(undo?.shadowedByBuiltin, true);
      assert.equal(help?.shadowedByBuiltin, true);
      assert.equal(review?.shadowedByBuiltin, false);
    } finally {
      await cleanup();
    }
  });
});

describe("parseSkillInvocation", () => {
  it("parses a plain skill line", () => {
    assert.deepEqual(parseSkillInvocation("/review"), { name: "review", args: "" });
  });

  it("parses args after the name", () => {
    assert.deepEqual(parseSkillInvocation("/review the current diff"), {
      name: "review",
      args: "the current diff",
    });
  });

  it("trims args and keeps inner spacing", () => {
    assert.deepEqual(parseSkillInvocation("/review   spaced   out  "), {
      name: "review",
      args: "spaced   out",
    });
  });

  it("accepts dots, underscores, colons and dashes in names", () => {
    assert.deepEqual(parseSkillInvocation("/review:fast"), { name: "review:fast", args: "" });
  });

  it("rejects path-like input", () => {
    assert.equal(parseSkillInvocation("/usr/bin/x is broken"), null);
  });

  it("rejects a bare slash", () => {
    assert.equal(parseSkillInvocation("/"), null);
  });

  it("rejects input that does not start with a slash", () => {
    assert.equal(parseSkillInvocation("review the diff"), null);
  });

  it("rejects names that start with punctuation", () => {
    assert.equal(parseSkillInvocation("/-review"), null);
  });
});

describe("resolveSkillInvocation", () => {
  const skills: InvocableSkill[] = [
    makeSkill({ name: "review", description: "Review the diff" }),
    makeSkill({ name: "slow", description: "Slow", scope: "global", enabled: false }),
    makeSkill({ name: "help", description: "Help", shadowedByBuiltin: true }),
  ];

  it("runs a matching skill with its args", () => {
    assert.deepEqual(resolveSkillInvocation("/review now", skills), {
      kind: "run",
      skill: skills[0],
      args: "now",
    });
  });

  it("matches names case-insensitively", () => {
    assert.deepEqual(resolveSkillInvocation("/REVIEW", skills), {
      kind: "run",
      skill: skills[0],
      args: "",
    });
  });

  it("reports an unknown skill", () => {
    assert.deepEqual(resolveSkillInvocation("/nope", skills), { kind: "unknown", name: "nope" });
  });

  it("reports a disabled skill", () => {
    assert.deepEqual(resolveSkillInvocation("/slow", skills), { kind: "disabled", name: "slow" });
  });

  it("lets a built-in command win", () => {
    assert.equal(resolveSkillInvocation("/help", skills), null);
  });

  it("returns null for a line that is not a skill invocation", () => {
    assert.equal(resolveSkillInvocation("review", skills), null);
    assert.equal(resolveSkillInvocation("/", skills), null);
  });
});

describe("buildSkillPrompt", () => {
  const skill = makeSkill({ name: "review", description: "Review the diff" });

  it("uses the default instruction when there are no args", () => {
    assert.equal(
      buildSkillPrompt(skill, "  Review the diff.\n", ""),
      [
        "The user ran /review, which means: follow the skill below for this turn.",
        "",
        '<skill name="review">',
        "Review the diff.",
        "</skill>",
        "",
        "Run this skill now.",
      ].join("\n"),
    );
  });

  it("uses the trimmed args when present", () => {
    assert.equal(
      buildSkillPrompt(skill, "Review the diff.", "  focus on src/  "),
      [
        "The user ran /review, which means: follow the skill below for this turn.",
        "",
        '<skill name="review">',
        "Review the diff.",
        "</skill>",
        "",
        "focus on src/",
      ].join("\n"),
    );
  });
});

describe("readSkillBody", () => {
  it("strips the frontmatter and trims the body", async () => {
    const { cwd, cleanup } = await setup();
    try {
      const path = await writeSkill(join(cwd, ".agents", "skills"), "review.md", {
        name: "review",
        description: "Review the diff",
        body: "  Review the diff.  ",
      });
      assert.equal(await readSkillBody(path), "Review the diff.");
    } finally {
      await cleanup();
    }
  });

  it("returns null when the file cannot be read", async () => {
    const { cwd, cleanup } = await setup();
    try {
      assert.equal(await readSkillBody(join(cwd, "missing.md")), null);
    } finally {
      await cleanup();
    }
  });
});

describe("skill messages", () => {
  it("names the unknown skill", () => {
    assert.equal(unknownSkillMessage("nope"), 'no skill named "nope". /skills lists them.');
  });

  it("explains how to enable a disabled skill", () => {
    assert.equal(
      disabledSkillMessage("slow"),
      'skill "slow" is disabled. /skills enable slow turns it on.',
    );
  });
});

describe("expandSkillCommand", () => {
  it("runs a project skill with the typed args", async () => {
    const { cwd, cleanup } = await setup();
    try {
      await writeSkill(join(cwd, ".autopilot", "skills"), "review.md", {
        name: "review",
        description: "Review the diff",
        body: "Check the diff for bugs.",
      });

      const result = await expandSkillCommand("/review focus on src/", cwd);

      assert.equal(result?.kind, "run");
      assert.equal(result?.skillName, "review");
      assert.match(result?.prompt ?? "", /Check the diff for bugs\./);
      assert.match(result?.prompt ?? "", /focus on src\/$/);
    } finally {
      await cleanup();
    }
  });

  it("reports an unknown name and keeps the line as the prompt", async () => {
    const { cwd, cleanup } = await setup();
    try {
      const result = await expandSkillCommand("/nope fix it", cwd);
      assert.deepEqual(result, {
        kind: "unknown",
        prompt: "/nope fix it",
        notice: 'no skill named "nope". /skills lists them.',
      });
    } finally {
      await cleanup();
    }
  });

  it("reports a disabled skill", async () => {
    const { cwd, cleanup } = await setup();
    try {
      await writeSkill(join(cwd, ".agents", "skills"), "slow.md", { name: "slow", enabled: false });
      const result = await expandSkillCommand("/slow", cwd);
      assert.equal(result?.kind, "disabled");
      assert.equal(result?.prompt, "/slow");
      assert.match(result?.notice ?? "", /is disabled/);
    } finally {
      await cleanup();
    }
  });

  it("lets a built-in command win", async () => {
    const { cwd, cleanup } = await setup();
    try {
      await writeSkill(join(cwd, ".agents", "skills"), "help.md", { name: "help" });
      assert.equal(await expandSkillCommand("/help", cwd), null);
    } finally {
      await cleanup();
    }
  });

  it("returns null for a path-like line", async () => {
    const { cwd, cleanup } = await setup();
    try {
      assert.equal(await expandSkillCommand("/usr/bin/x is broken", cwd), null);
      assert.equal(await expandSkillCommand("fix the test", cwd), null);
    } finally {
      await cleanup();
    }
  });
});

describe("formatSkillsListing", () => {
  it("explains how to create the first skill when there are none", () => {
    assert.equal(formatSkillsListing([]), "no skills found. /skills add <name> creates one.");
  });

  it("groups skills by scope with markers and suffixes", () => {
    const skills: InvocableSkill[] = [
      makeSkill({ name: "review", description: "Review the current diff" }),
      makeSkill({ name: "slow", description: "does a slow thing", enabled: false }),
      makeSkill({
        name: "help",
        description: "Revert things",
        scope: "global",
        shadowedByBuiltin: true,
      }),
    ];

    assert.equal(
      formatSkillsListing(skills),
      [
        "skills (type /<name> [prompt] to run one):",
        "project:",
        "  ✓ review — Review the current diff (~12 tokens)",
        "  ✗ slow — does a slow thing (~12 tokens, disabled)",
        "global:",
        "  ! help — Revert things (~12 tokens, built-in /help wins)",
        "`!` = a built-in command has the same name; typing /<name> runs the built-in.",
      ].join("\n"),
    );
  });

  it("omits the footer when no skill is shadowed", () => {
    const listing = formatSkillsListing([makeSkill({ name: "review", description: "Review" })]);
    assert.equal(
      listing,
      ["skills (type /<name> [prompt] to run one):", "project:", "  ✓ review — Review (~12 tokens)"].join("\n"),
    );
    assert.ok(!listing.includes("built-in command has the same name"));
  });

  it("omits a scope block when it has no entries", () => {
    const listing = formatSkillsListing([
      makeSkill({ name: "review", description: "Review", scope: "global" }),
    ]);
    assert.equal(
      listing,
      ["skills (type /<name> [prompt] to run one):", "global:", "  ✓ review — Review (~12 tokens)"].join("\n"),
    );
  });
});
