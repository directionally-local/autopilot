import { readdirSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { legacyProjectDir, projectDir } from "../util/app-dirs.js";
import { isPathOutside } from "../util/paths.js";
import { readProjectFile, type ProjectFileRead } from "../util/project-trust.js";

export const MAX_COMMAND_FILE_BYTES = 256 * 1024;

/** Read once for parsing and trust; never accept a file outside this workspace. */
export function readProjectCommandFile(file: string, cwd: string): ProjectFileRead | null {
  try {
    if (isPathOutside(relative(realpathSync(cwd), realpathSync(file)))) return null;
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_COMMAND_FILE_BYTES) return null;
    const read = readProjectFile(file);
    return read && Buffer.byteLength(read.content, "utf8") <= MAX_COMMAND_FILE_BYTES ? read : null;
  } catch {
    return null;
  }
}

/** Discovery for /trust. Does not follow symlinks or execute command contents. */
export function projectCommandFiles(cwd: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: import("node:fs").Dirent[];
    try {
      if (isPathOutside(relative(realpathSync(cwd), realpathSync(dir)))) return;
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && entry.name.endsWith(".md")) out.push(file);
    }
  };
  for (const dir of [legacyProjectDir(cwd), projectDir(cwd)]) walk(join(dir, "commands"));
  return out;
}
