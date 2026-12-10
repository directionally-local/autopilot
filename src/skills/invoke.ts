import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { BUILTIN_HANDLER_NAMES } from "../commands/builtins.js";
import { parseFrontmatter } from "../util/frontmatter.js";
import { loadSkillsFromDir } from "./loader.js";
import { getSkillDirs } from "./manager.js";

/** A skill the user can run directly by typing `/<name>` in the TUI. */
export interface InvocableSkill {
  name: string;
  description: string;
  scope: "project" | "global";
  filePath: string;
  enabled: boolean;
  /** Approximate size of the body (`chars / 4`): what a direct run spends. */
  estimatedTokens: number;
  /** A built-in slash command has the same name (lowercased): the built-in wins. */
  shadowedByBuiltin: boolean;
}

/** A skill name is one token: no slashes, no whitespace. */
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

interface SkillSource {
  dir: string;
  scope: "project" | "global";
}

/** Skill directories in precedence order: first wins on a name clash. */
function skillSources(cwd: string): SkillSource[] {
  const dirs = getSkillDirs(cwd);
  return [
    { dir: join(cwd, ".agents", "skills"), scope: "project" },
    { dir: join(cwd, ".github", "skills"), scope: "project" },
    { dir: dirs.projectDir, scope: "project" },
    { dir: dirs.legacyProjectDir, scope: "project" },
    { dir: dirs.globalDir, scope: "global" },
  ];
}

/**
 * List every skill the user can invoke with `/<name>`.
 *
 * Directories are read in precedence order (`.agents/skills`, `.github/skills`,
 * `.autopilot/skills`, `.kimiflare/skills`, then the global skills dir) and
 * deduped by lowercased name, keeping the first. Missing directories are
 * skipped, so this never throws for a project without skills.
 */
export async function listInvocableSkills(cwd: string): Promise<InvocableSkill[]> {
  const sources = skillSources(cwd);
  const loaded = await Promise.all(sources.map((source) => loadSkillsFromDir(source.dir)));
  const seen = new Set<string>();
  const skills: InvocableSkill[] = [];

  for (let i = 0; i < sources.length; i++) {
    const source = sources[i]!;
    for (const skill of loaded[i]!) {
      const key = skill.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      skills.push({
        name: skill.name,
        description: skill.description,
        scope: source.scope,
        filePath: skill.filePath,
        enabled: skill.enabled,
        estimatedTokens: skill.estimatedTokens,
        shadowedByBuiltin: BUILTIN_HANDLER_NAMES.has(key),
      });
    }
  }

  return skills;
}

/**
 * Parse a `/<name> [args]` line.
 *
 * Returns null unless the input starts with `/` and the first token is a
 * plausible skill name, so paths such as `/usr/bin/x` are left alone.
 */
export function parseSkillInvocation(input: string): { name: string; args: string } | null {
  if (!input.startsWith("/")) return null;

  const rest = input.slice(1);
  const ws = rest.search(/\s/);
  const name = ws === -1 ? rest : rest.slice(0, ws);
  const args = ws === -1 ? "" : rest.slice(ws).trim();

  if (!name || name.includes("/") || !SKILL_NAME_RE.test(name)) return null;
  return { name, args };
}

/** What typing a `/<name>` line should do, given the invocable skills. */
export type SkillInvocation =
  | { kind: "run"; skill: InvocableSkill; args: string }
  | { kind: "unknown"; name: string }
  | { kind: "disabled"; name: string }
  | null;

/**
 * Resolve a `/<name> [args]` line against the invocable skills.
 *
 * Built-in commands always win (case-insensitively), so a skill can never
 * shadow one. Returns null for anything that is not a skill line.
 */
export function resolveSkillInvocation(
  input: string,
  skills: InvocableSkill[],
): SkillInvocation {
  const parsed = parseSkillInvocation(input);
  if (!parsed) return null;

  const key = parsed.name.toLowerCase();
  if (BUILTIN_HANDLER_NAMES.has(key)) return null;

  const skill = skills.find((candidate) => candidate.name.toLowerCase() === key);
  if (!skill) return { kind: "unknown", name: parsed.name };
  if (skill.enabled === false) return { kind: "disabled", name: parsed.name };
  return { kind: "run", skill, args: parsed.args };
}

/** Read a skill file and return its markdown body without the frontmatter. */
export async function readSkillBody(filePath: string): Promise<string | null> {
  try {
    const raw = await readFile(filePath, "utf-8");
    return parseFrontmatter(raw).content.trim();
  } catch {
    return null;
  }
}

/** Build the prompt that runs `skill` for this turn with the user's `args`. */
export function buildSkillPrompt(skill: InvocableSkill, body: string, args: string): string {
  const trimmedArgs = args.trim();
  return [
    `The user ran /${skill.name}, which means: follow the skill below for this turn.`,
    "",
    `<skill name="${skill.name}">`,
    body.trim(),
    "</skill>",
    "",
    trimmedArgs || "Run this skill now.",
  ].join("\n");
}

/** The message shown when no skill matches the typed name. */
export function unknownSkillMessage(name: string): string {
  return `no skill named "${name}". /skills lists them.`;
}

/** The message shown when the matching skill is disabled. */
export function disabledSkillMessage(name: string): string {
  return `skill "${name}" is disabled. /skills enable ${name} turns it on.`;
}

function formatSkillLine(skill: InvocableSkill): string {
  const marker = skill.shadowedByBuiltin ? "!" : skill.enabled ? "✓" : "✗";
  const notes = [`~${skill.estimatedTokens} tokens`];
  if (!skill.enabled) notes.push("disabled");
  if (skill.shadowedByBuiltin) notes.push(`built-in /${skill.name} wins`);
  const description = skill.description ? ` — ${skill.description}` : "";
  return `  ${marker} ${skill.name}${description} (${notes.join(", ")})`;
}

/**
 * The skills the `/<name>` completion list offers: enabled, and not a name a
 * built-in command already owns (those can never run as skills).
 */
export function pickerSkills(skills: InvocableSkill[]): { name: string; description?: string }[] {
  return skills
    .filter((skill) => skill.enabled && !skill.shadowedByBuiltin)
    .map((skill) => ({ name: skill.name, ...(skill.description ? { description: skill.description } : {}) }));
}

/** What a typed `/<name>` line turns into for the turn (see expandSkillCommand). */
export interface SkillCommandResult {
  kind: "run" | "unknown" | "disabled";
  /** The turn's prompt: the skill body for a run, the line as typed otherwise. */
  prompt: string;
  /** One line for the user (unknown or disabled name, unreadable file). */
  notice?: string;
  skillName?: string;
}

/**
 * Turn a typed `/<name> [args]` line into the turn's prompt (ENG-520).
 *
 * Null when the line is not a skill invocation (not slash-led, path-like, or a
 * built-in command, which always wins). Skills are read from disk here, so an
 * edit to a skill file applies to the next run without a restart.
 */
export async function expandSkillCommand(input: string, cwd: string): Promise<SkillCommandResult | null> {
  const resolution = resolveSkillInvocation(input, await listInvocableSkills(cwd));
  if (!resolution) return null;

  if (resolution.kind === "unknown") {
    return { kind: "unknown", prompt: input, notice: unknownSkillMessage(resolution.name) };
  }
  if (resolution.kind === "disabled") {
    return { kind: "disabled", prompt: input, notice: disabledSkillMessage(resolution.name) };
  }

  const body = await readSkillBody(resolution.skill.filePath);
  if (body === null) {
    return {
      kind: "unknown",
      prompt: input,
      notice: `failed to read skill "${resolution.skill.name}" (${resolution.skill.filePath}).`,
    };
  }
  return {
    kind: "run",
    prompt: buildSkillPrompt(resolution.skill, body, resolution.args),
    skillName: resolution.skill.name,
  };
}

/** Format the `/skills` listing, grouped by scope. */
export function formatSkillsListing(skills: InvocableSkill[]): string {
  if (skills.length === 0) return "no skills found. /skills add <name> creates one.";

  const lines = ["skills (type /<name> [prompt] to run one):"];
  const project = skills.filter((skill) => skill.scope === "project");
  const global = skills.filter((skill) => skill.scope === "global");

  if (project.length > 0) lines.push("project:", ...project.map(formatSkillLine));
  if (global.length > 0) lines.push("global:", ...global.map(formatSkillLine));
  if (skills.some((skill) => skill.shadowedByBuiltin)) {
    lines.push("`!` = a built-in command has the same name; typing /<name> runs the built-in.");
  }

  return lines.join("\n");
}
