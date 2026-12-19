import { homedir } from "node:os";
import { isAbsolute, join, normalize, posix, resolve } from "node:path";

/** Where a shell command runs: locally in a directory we may know, or on an ssh host. */
export type ShellScope =
  | { kind: "local"; cwd: string | null }
  | { kind: "remote"; host: string; cwd: string | null };

export interface GitInvocation {
  subcommand: string;
  args: string[];
  /** Effective scope after preceding `cd` and this command's `git -C` options. */
  scope: ShellScope;
  /** `git switch -c`, `git checkout -b`, etc.: lands on a fresh branch. */
  branchCreate: boolean;
}

type Token = { type: "word"; value: string } | { type: "op"; value: string };

const REDIRECTION_OPS = new Set([
  ">", ">>", "<", "<<", "<<<", "<<-", ">&", "<&", "&>", "&>>", "<>", ">|",
]);

const SHELL_KEYWORDS = new Set([
  "if", "then", "elif", "else", "fi", "do", "done", "while", "until",
  "for", "in", "case", "esac", "select", "time", "!", "{", "}",
]);

const SHELL_NAMES = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

/** ssh short options that consume the next argument (or an attached value). */
const SSH_ARG_OPTIONS = new Set([
  "-B", "-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L",
  "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w",
]);

/** sudo short options that consume the next argument. */
const SUDO_ARG_OPTIONS = new Set([
  "-C", "-D", "-g", "-h", "-p", "-R", "-r", "-T", "-t", "-U", "-u",
]);

const GIT_OPTIONS_WITH_ARG = new Set([
  "-c", "--config-env", "--git-dir", "--work-tree", "--namespace",
  "--exec-path", "--super-prefix", "--attr-source", "--list-cmds",
]);

const GIT_OPTIONS_WITH_ARG_PREFIXES = [
  "--git-dir=", "--work-tree=", "--config-env=", "--namespace=",
  "--exec-path=", "--super-prefix=", "--attr-source=", "--list-cmds=",
];

function pushWord(tokens: Token[], word: string, inWord: boolean): void {
  // Helper kept tiny so the scanner can stay linear; callers track inWord.
  if (inWord) tokens.push({ type: "word", value: word });
}

/**
 * Split a shell command into words and control operators, respecting quotes,
 * backslash escapes and comments. Quotes are removed from word values, the
 * same way the shell would present argv to the command. Operators let callers
 * tell a real `git commit` command apart from the words "git commit" inside an
 * argument or quoted prompt.
 */
export function tokenizeShell(input: string): Token[] {
  const tokens: Token[] = [];
  const pendingHeredocs: { delimiter: string; stripTabs: boolean }[] = [];
  let heredocOp: { stripTabs: boolean } | null = null;
  let word = "";
  let inWord = false;
  const flush = (): void => {
    if (inWord) {
      pushWord(tokens, word, inWord);
      if (heredocOp) {
        pendingHeredocs.push({ delimiter: word, stripTabs: heredocOp.stripTabs });
        heredocOp = null;
      }
      word = "";
      inWord = false;
    }
  };
  const skipHeredocBodies = (): void => {
    for (const h of pendingHeredocs) {
      while (i < input.length) {
        let end = input.indexOf("\n", i);
        if (end === -1) end = input.length;
        let line = input.slice(i, end);
        i = end < input.length ? end + 1 : end;
        if (line.endsWith("\r")) line = line.slice(0, -1);
        const candidate = h.stripTabs ? line.replace(/^\t+/, "") : line;
        if (candidate === h.delimiter) break;
      }
    }
    pendingHeredocs.length = 0;
  };
  let i = 0;
  while (i < input.length) {
    const ch = input.charAt(i);
    if (ch === "'") {
      inWord = true;
      i++;
      while (i < input.length && input.charAt(i) !== "'") {
        word += input.charAt(i);
        i++;
      }
      if (i < input.length) i++;
      continue;
    }
    if (ch === '"') {
      inWord = true;
      i++;
      while (i < input.length && input.charAt(i) !== '"') {
        const c = input.charAt(i);
        if (c === "\\") {
          const next = input.charAt(i + 1);
          if (next === "\n") {
            i += 2;
            continue;
          }
          if ("$`\"\\".includes(next)) {
            word += next;
            i += 2;
            continue;
          }
          word += "\\";
          i++;
          continue;
        }
        word += c;
        i++;
      }
      if (i < input.length) i++;
      continue;
    }
    if (ch === "\\") {
      const next = input.charAt(i + 1);
      if (next === "\n") {
        i += 2;
        continue;
      }
      inWord = true;
      if (next !== "") {
        word += next;
        i += 2;
      } else {
        word += "\\";
        i++;
      }
      continue;
    }
    if (ch === "#" && !inWord) {
      while (i < input.length && input.charAt(i) !== "\n") i++;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flush();
      i++;
      continue;
    }
    if (ch === "\n") {
      flush();
      tokens.push({ type: "op", value: "\n" });
      i++;
      if (pendingHeredocs.length > 0) skipHeredocBodies();
      continue;
    }
    if (";&|()<>".includes(ch)) {
      // A file-descriptor number before a redirection (`2>&1`) is not a word.
      if (inWord && /^\d+$/.test(word) && (ch === ">" || ch === "<")) {
        word = "";
        inWord = false;
      } else {
        flush();
      }
      const three = input.slice(i, i + 3);
      if (three === "&>>" || three === "<<<") {
        tokens.push({ type: "op", value: three });
        i += 3;
        continue;
      }
      if (three === "<<-") {
        tokens.push({ type: "op", value: three });
        heredocOp = { stripTabs: true };
        i += 3;
        continue;
      }
      const two = input.slice(i, i + 2);
      if (["&&", "||", ";;", "|&", "<<", ">>", "<&", ">&", "&>", "<>", ">|"].includes(two)) {
        tokens.push({ type: "op", value: two });
        if (two === "<<") heredocOp = { stripTabs: false };
        i += 2;
        continue;
      }
      tokens.push({ type: "op", value: ch });
      i++;
      continue;
    }
    inWord = true;
    word += ch;
    i++;
  }
  flush();
  return tokens;
}

function cloneScope(scope: ShellScope): ShellScope {
  return scope.kind === "local"
    ? { kind: "local", cwd: scope.cwd }
    : { kind: "remote", host: scope.host, cwd: scope.cwd };
}

function baseName(word: string): string {
  const parts = word.split(/[\\/]/);
  return parts[parts.length - 1] || word;
}

function expandLocalPath(word: string): string | null {
  if (!word || word === "-" || word.includes("`")) return null;
  const home = process.env.HOME || homedir();
  if (word === "~") return home;
  if (word.startsWith("~/")) return join(home, word.slice(2));
  if (word === "$HOME" || word === "${HOME}") return home;
  if (word.startsWith("$HOME/")) return join(home, word.slice(6));
  if (word.startsWith("${HOME}/")) return join(home, word.slice(8));
  if (word.includes("$") || word.startsWith("~")) return null;
  return word;
}

function resolveLocalDir(word: string, base: string | null): string | null {
  const expanded = expandLocalPath(word);
  if (expanded === null) return null;
  if (isAbsolute(expanded)) return normalize(expanded);
  if (!base) return null;
  return resolve(base, expanded);
}

function resolveRemoteDir(word: string, base: string | null): string | null {
  if (!word || word === "-" || word.includes("$") || word.includes("`")) return null;
  if (word === "~" || word.startsWith("~/")) return posix.normalize(word);
  if (word.startsWith("/")) return posix.normalize(word);
  if (base === null || base === "~") return base === "~" ? posix.join("~", word) : posix.normalize(word);
  return posix.normalize(posix.join(base, word));
}

function changeDir(scope: ShellScope, dir: string): ShellScope {
  return scope.kind === "local"
    ? { kind: "local", cwd: resolveLocalDir(dir, scope.cwd) }
    : { kind: "remote", host: scope.host, cwd: resolveRemoteDir(dir, scope.cwd) };
}

function isBranchCreate(subcommand: string, args: string[]): boolean {
  if (subcommand === "switch") {
    return args.some(
      (a) => a === "-c" || a === "-C" || a === "--create" || a === "--force-create" ||
        /^-c\S/.test(a) || /^-C\S/.test(a),
    );
  }
  if (subcommand === "checkout") {
    return args.some(
      (a) => a === "-b" || a === "-B" || a === "--orphan" ||
        /^-b\S/.test(a) || /^-B\S/.test(a),
    );
  }
  return false;
}

/** Stable key for "the same working context" (used to pair branch creation with a commit). */
export function scopeKey(scope: ShellScope): string {
  return scope.kind === "local"
    ? `local:${scope.cwd ?? ""}`
    : `remote:${scope.host}:${scope.cwd ?? ""}`;
}

interface ParserState {
  scope: ShellScope;
}

function processCommand(argv: string[], state: ParserState, out: GitInvocation[]): void {
  let i = 0;
  while (i < argv.length) {
    let word = argv[i]!;
    if (SHELL_KEYWORDS.has(word) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      i++;
      continue;
    }
    const name = baseName(word);

    if (name === "env") {
      i++;
      while (i < argv.length) {
        word = argv[i]!;
        if (word === "--") {
          i++;
          break;
        }
        if (word === "-C" || word === "--chdir") {
          const dir = argv[i + 1];
          if (dir !== undefined) state.scope = changeDir(state.scope, dir);
          i += 2;
          continue;
        }
        if (word.startsWith("--chdir=")) {
          state.scope = changeDir(state.scope, word.slice(8));
          i++;
          continue;
        }
        if (word === "-u" || word === "--unset" || word === "-S" || word === "--split-string") {
          i += 2;
          continue;
        }
        if (word.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
          i++;
          continue;
        }
        break;
      }
      continue;
    }

    if (name === "sudo") {
      i++;
      while (i < argv.length) {
        word = argv[i]!;
        if (word === "--") {
          i++;
          break;
        }
        if (!word.startsWith("-")) break;
        if (SUDO_ARG_OPTIONS.has(word)) {
          i += 2;
          continue;
        }
        i++;
      }
      continue;
    }

    if (name === "command" || name === "builtin") {
      i++;
      while (i < argv.length) {
        word = argv[i]!;
        if (word === "--") {
          i++;
          break;
        }
        if (word === "-v" || word === "-V") return;
        if (word.startsWith("-")) {
          i++;
          continue;
        }
        break;
      }
      continue;
    }

    if (name === "eval") {
      const script = argv.slice(i + 1).join(" ");
      if (script) out.push(...parseTokens(tokenizeShell(script), cloneScope(state.scope)));
      return;
    }

    if (name === "exec" || name === "doas" || name === "setsid" || name === "unbuffer") {
      i++;
      while (i < argv.length) {
        word = argv[i]!;
        if (word === "--") {
          i++;
          break;
        }
        if (!word.startsWith("-")) break;
        if (name === "exec" && word === "-a") {
          i += 2;
          continue;
        }
        if (name === "doas" && (word === "-u" || word === "-C")) {
          i += 2;
          continue;
        }
        i++;
      }
      continue;
    }

    if (name === "nohup" || name === "time" || name === "nice" || name === "timeout" || name === "stdbuf") {
      i++;
      while (i < argv.length) {
        word = argv[i]!;
        if (word === "--") {
          i++;
          break;
        }
        if (!word.startsWith("-")) break;
        if (name === "nice" && (word === "-n" || word === "--adjustment")) {
          i += 2;
          continue;
        }
        if (name === "timeout" && word === "-s") {
          i += 2;
          continue;
        }
        if (name === "stdbuf" && (word === "-i" || word === "-o" || word === "-e")) {
          i += 2;
          continue;
        }
        i++;
      }
      if (name === "timeout") i++; // duration positional
      continue;
    }

    if (SHELL_NAMES.has(name)) {
      let j = i + 1;
      let script: string | undefined;
      while (j < argv.length) {
        const opt = argv[j]!;
        if (opt === "--") {
          j++;
          break;
        }
        if (opt.startsWith("-") && opt !== "-") {
          if (opt === "-o" || opt === "+o") {
            j += 2;
            continue;
          }
          if (opt.slice(1).includes("c")) {
            script = argv[j + 1];
            break;
          }
          j++;
          continue;
        }
        break;
      }
      if (script !== undefined) {
        out.push(...parseTokens(tokenizeShell(script), cloneScope(state.scope)));
      }
      return;
    }

    if (name === "ssh") {
      let j = i + 1;
      while (j < argv.length) {
        const opt = argv[j]!;
        if (opt === "--") {
          j++;
          break;
        }
        if (!opt.startsWith("-") || opt === "-") break;
        if (opt.length > 2 && SSH_ARG_OPTIONS.has(opt.slice(0, 2))) {
          j++;
          continue;
        }
        if (SSH_ARG_OPTIONS.has(opt)) {
          j += 2;
          continue;
        }
        j++;
      }
      const destination = argv[j];
      j++;
      if (!destination || j >= argv.length) return;
      const remoteScript = argv.slice(j).join(" ");
      const remoteScope: ShellScope = { kind: "remote", host: destination, cwd: null };
      out.push(...parseTokens(tokenizeShell(remoteScript), remoteScope));
      return;
    }

    if (name === "cd" || name === "pushd") {
      let j = i + 1;
      while (j < argv.length) {
        const opt = argv[j]!;
        if (opt === "--") {
          j++;
          break;
        }
        if (opt === "-L" || opt === "-P" || opt === "-e" || opt === "-n") {
          j++;
          continue;
        }
        break;
      }
      const target = argv[j];
      if (name === "pushd" && target === undefined) return;
      state.scope = changeDir(state.scope, target ?? "~");
      return;
    }

    if (name === "popd") {
      state.scope = state.scope.kind === "local"
        ? { kind: "local", cwd: null }
        : { kind: "remote", host: state.scope.host, cwd: null };
      return;
    }

    if (name === "git") {
      let j = i + 1;
      let target = cloneScope(state.scope);
      while (j < argv.length) {
        const opt = argv[j]!;
        if (opt === "-C") {
          const dir = argv[j + 1];
          if (dir !== undefined) target = changeDir(target, dir);
          j += 2;
          continue;
        }
        if (opt.startsWith("-C") && opt.length > 2) {
          target = changeDir(target, opt.slice(2));
          j++;
          continue;
        }
        if (GIT_OPTIONS_WITH_ARG.has(opt)) {
          j += 2;
          continue;
        }
        if (GIT_OPTIONS_WITH_ARG_PREFIXES.some((prefix) => opt.startsWith(prefix))) {
          j++;
          continue;
        }
        if (opt === "--") {
          j++;
          break;
        }
        if (opt.startsWith("-")) {
          j++;
          continue;
        }
        break;
      }
      const subcommand = argv[j];
      if (!subcommand) return;
      const args = argv.slice(j + 1);
      out.push({ subcommand, args, scope: target, branchCreate: isBranchCreate(subcommand, args) });
      return;
    }

    return;
  }
}

function parseTokens(tokens: Token[], initialScope: ShellScope): GitInvocation[] {
  const out: GitInvocation[] = [];
  const state: ParserState = { scope: cloneScope(initialScope) };
  const parenStack: ShellScope[] = [];
  let commandStart = cloneScope(state.scope);
  let pipelineBase: ShellScope | null = null;
  let argv: string[] = [];
  let skipNextWord = false;

  const finish = (): void => {
    if (argv.length > 0) processCommand(argv, state, out);
    argv = [];
    skipNextWord = false;
  };

  for (const token of tokens) {
    if (token.type === "word") {
      if (skipNextWord) {
        skipNextWord = false;
        continue;
      }
      argv.push(token.value);
      continue;
    }
    const op = token.value;
    if (REDIRECTION_OPS.has(op)) {
      skipNextWord = true;
      continue;
    }
    if (op === "(") {
      finish();
      parenStack.push(cloneScope(state.scope));
      commandStart = cloneScope(state.scope);
      continue;
    }
    if (op === ")") {
      finish();
      const restored = parenStack.pop();
      if (restored) state.scope = restored;
      commandStart = cloneScope(state.scope);
      continue;
    }
    if (op === "|" || op === "|&") {
      finish();
      if (!pipelineBase) pipelineBase = cloneScope(commandStart);
      state.scope = cloneScope(pipelineBase);
      commandStart = cloneScope(state.scope);
      continue;
    }
    if (op === "&") {
      finish();
      const base = pipelineBase ?? commandStart;
      state.scope = cloneScope(base);
      pipelineBase = null;
      commandStart = cloneScope(state.scope);
      continue;
    }
    if (op === ";" || op === ";;" || op === "&&" || op === "||" || op === "\n") {
      finish();
      if (pipelineBase) state.scope = cloneScope(pipelineBase);
      pipelineBase = null;
      commandStart = cloneScope(state.scope);
      continue;
    }
    // Any other operator cannot separate commands we track.
  }
  finish();
  return out;
}

/**
 * Every `git` invocation in a shell command, in execution order, with the
 * directory or ssh context each one runs in. Quoted text and arguments that
 * merely mention git are ignored. Nested `bash -c` and `ssh` scripts are
 * inspected recursively.
 */
export function collectGitInvocations(command: string, initialScope: ShellScope): GitInvocation[] {
  return parseTokens(tokenizeShell(command), initialScope);
}
