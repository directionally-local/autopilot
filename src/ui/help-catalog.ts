// The /help command catalog, shown by the Camouflage help menu.

export type Page =
  | "main"
  | "mode"
  | "session"
  | "memory"
  | "skills"
  | "cost"
  | "mcp"
  | "lsp"
  | "info"
  | "config"
  | "commands"
  | "custom";

export interface CommandItem {
  command: string;
  description: string;
  selectable?: boolean;
}

export interface Category {
  key: Page;
  label: string;
  commands: CommandItem[];
}

export const CATEGORIES: Category[] = [
  {
    key: "mode",
    label: "Mode",
    commands: [
      { command: "/settings modes on", description: "start sessions in edit mode (default: auto); Shift+Tab cycles modes any time" },
      { command: "/settings modes off", description: "start sessions in auto mode" },
      { command: "/mode edit", description: "switch to edit mode" },
      { command: "/mode plan", description: "switch to plan mode" },
      { command: "/mode auto", description: "switch to auto mode" },
      { command: "/subagents", description: "list or cancel running subagents; set delegation policy" },
      { command: "/now", description: "run your latest queued message now" },
      { command: "/subagents auto", description: "let the coordinator assess substantial tasks (default)" },
      { command: "/subagents suggest", description: "use conservative delegation suggestions" },
      { command: "/subagents off", description: "disable automatic delegation suggestions" },
    ],
  },
  {
    key: "session",
    label: "Session",
    commands: [
      { command: "/resume", description: "pick a past conversation" },
      { command: "/status", description: "where the current request stands: done, checks run, in progress, still to do" },
      { command: "/continue", description: "pick up a request that stopped mid-task" },
      { command: "/compact", description: "summarize old turns to free context" },
      { command: "/clear", description: "clear current conversation" },
      { command: "/undo", description: "put back what the last destructive file or git action deleted or overwrote" },
      { command: "/audit", description: "what the agent could destroy from here, and what saves you" },
      { command: "/fresh", description: "reset session and start fresh with the last plan" },
      { command: "/good", description: "rate the last turn good (local session trace)" },
      { command: "/bad [reason]", description: "rate the last turn bad (local session trace)", selectable: false },
    ],
  },
  {
    key: "memory",
    label: "Memory",
    commands: [
      { command: "/memory", description: "show memory stats for this repo" },
      { command: "/memory on", description: "enable memory (on by default)" },
      { command: "/memory off", description: "disable memory" },
      { command: "/memory menu", description: "open the memory menu" },
      { command: "/memory doctor", description: "health, recall hit rate, noise ratio, and orphaned repo rows" },
      { command: "/memory migrate-repo <old> <new> [--apply] [--merge]", description: "re-key memories after a repo move/rename", selectable: false },
      { command: "/memory clear", description: "wipe memories for this repo" },
      { command: "/memory delete <id>", description: "delete a single memory", selectable: false },
      { command: "/memory export [path]", description: "export the memory DB to JSON", selectable: false },
      { command: "/memory search <query>", description: "search stored memories", selectable: false },
    ],
  },
  {
    key: "skills",
    label: "Skills",
    commands: [
      { command: "/skills list", description: "list skills; run one with /<name> [prompt]" },
      { command: "/skills add <name>", description: "create a new skill", selectable: false },
      { command: "/skills edit <name>", description: "show path to a skill file", selectable: false },
      { command: "/skills delete <name>", description: "delete a skill", selectable: false },
      { command: "/skills enable <name>", description: "enable a skill", selectable: false },
      { command: "/skills disable <name>", description: "disable a skill", selectable: false },
    ],
  },
  {
    key: "cost",
    label: "Cost",
    commands: [
      { command: "/cost", description: "show cost report" },
      { command: "/cost on", description: "enable cost attribution by task type" },
      { command: "/cost off", description: "disable cost attribution by task type" },
      { command: "/usage", description: "Directionally Local: plan, tokens used and left this week, top-up, invite bonus, and when it resets" },
      { command: "/invite", description: "free tier: your invite link, who joined, and your bonus" },
      { command: "/request", description: "free tier: ask for more free tokens (tell us what you're building)" },
      { command: "/upgrade", description: "Directionally Local: a one-time top-up; on Pro, manage or cancel your plan" },
    ],
  },
  {
    key: "mcp",
    label: "MCP",
    commands: [
      { command: "/mcp list", description: "list connected MCP servers and tools" },
      { command: "/mcp reload", description: "reconnect all configured MCP servers" },
    ],
  },
  {
    key: "lsp",
    label: "LSP",
    commands: [
      { command: "/lsp config", description: "add, edit, or remove language servers" },
      { command: "/lsp list", description: "list active LSP servers" },
      { command: "/lsp reload", description: "restart all configured LSP servers" },
      { command: "/lsp scope", description: "show whether LSP config is project or global" },
    ],
  },
  {
    key: "info",
    label: "Info",
    commands: [
      { command: "/cost", description: "show cost report" },
      { command: "/model", description: "show current model" },
      { command: "/update", description: "check for updates" },
      { command: "/hello", description: "open a GitHub issue to reach the team" },
    ],
  },
  {
    key: "commands",
    label: "Commands",
    commands: [
      { command: "/command create", description: "create a new custom slash command" },
      { command: "/command edit", description: "edit an existing custom command" },
      { command: "/command delete", description: "delete a custom command" },
      { command: "/command list", description: "list all custom commands" },
    ],
  },
  {
    key: "config",
    label: "Config",
    commands: [
      { command: "/init", description: "scan this repo and write an AGENTS.md" },
      { command: "/tour", description: "a quick tour of what's different about dl" },
      { command: "/ideas", description: "summarize this project and suggest three tasks to start with" },
      { command: "/setup-import", description: "show what's used from your other coding agents (CLAUDE.md, MCP servers, …)" },
      { command: "/settings", description: "show feature settings" },
      { command: "/settings pr-footer off", description: "stop ending the agent's pull requests with \"Opened with dl\"" },
      { command: "/settings invite-tip off", description: "free tier: never show the invite tip after a first win" },
      { command: "/settings star-tip off", description: "never show the one-time GitHub star ask" },
      { command: "/provider", description: "list LLM providers and which has a key" },
      { command: "/provider <id> [key]", description: "switch provider (openrouter, openai, deepseek, ollama, …)", selectable: false },
      { command: "/key", description: "show the active provider's key status (and credit, on OpenRouter)" },
      { command: "/key set <key>", description: "replace the active provider's key", selectable: false },
      { command: "/logout", description: "clear credentials" },
      { command: "/shell", description: "show current shell" },
      { command: "/shell auto", description: "auto-detect shell (default)" },
      { command: "/shell bash", description: "force bash" },
      { command: "/shell cmd", description: "force cmd.exe (Windows)" },
      { command: "/shell powershell", description: "force PowerShell" },
      { command: "filePicker", description: "enabled by default; disable with AUTOPILOT_FILE_PICKER=0 or filePicker: false in config", selectable: false },
    ],
  },
];

export const SINGLE_COMMANDS: CommandItem[] = [
  { command: "/reasoning", description: "toggle show/hide model reasoning" },
  { command: "/help", description: "show this menu" },
  { command: "/bug", description: "how to report a bug: GitHub issues or email" },
  { command: "/feedback", description: "send feedback to the team by email; replies come back to you" },
  { command: "/exit", description: "exit Autopilot; typing exit on its own also works" },
];
