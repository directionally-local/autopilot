/**
 * Attach mode: connect to a running autopilot serve instance
 * and stream the response to stdout.
 */

import type { PrintFormat } from "./print-mode.js";
import { PROMPT_BLOCKED_EXIT_CODE } from "./hooks/prompt-submit.js";
import { readEnv } from "./util/env.js";

export interface AttachModeOpts {
  attachUrl: string;
  prompt: string;
  model?: string;
  files?: string[];
  format?: PrintFormat;
  allowAll?: boolean;
  sessionId?: string;
}

/**
 * Basic auth for a password-protected `autopilot serve` (AUTOPILOT_SERVER_PASSWORD, #911/ENG-1246).
 * The server's legacy local API accepts username `autopilot` (or the pre-rename `kimiflare`) with
 * that password; the checks in src/server/index.ts require the exact header, so this is the only
 * credential mechanism. Returns {} when no password is configured, so an open local server works
 * exactly as before. Credentials go only in the Authorization header: never in the URL, never logged.
 */
export function attachAuthHeaders(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const password = readEnv("SERVER_PASSWORD", env);
  if (!password) return {};
  return { Authorization: "Basic " + Buffer.from(`autopilot:${password}`).toString("base64") };
}

/** One-line guidance for a 401 from the server, without ever echoing the password. */
export function unauthorizedMessage(authed: boolean): string {
  return authed
    ? "autopilot attach: 401 Unauthorized — the server rejected AUTOPILOT_SERVER_PASSWORD. Check the password the server was started with."
    : "autopilot attach: 401 Unauthorized — this server requires a password. Set AUTOPILOT_SERVER_PASSWORD to the password it was started with and retry.";
}

export async function runAttachMode(opts: AttachModeOpts): Promise<void> {
  const url = opts.attachUrl.replace(/\/$/, "");
  const format = opts.format ?? "text";
  const auth = attachAuthHeaders();
  const authed = "Authorization" in auth;

  // If we have a sessionId, send follow-up; otherwise start new session
  const endpoint = opts.sessionId
    ? `${url}/session/${opts.sessionId}/prompt`
    : `${url}/prompt`;

  const body: Record<string, unknown> = {
    prompt: opts.prompt,
    allowAll: opts.allowAll ?? false,
  };
  if (opts.model) body.model = opts.model;
  if (opts.files) body.files = opts.files;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "unknown error");
    if (response.status === 401) {
      console.error(unauthorizedMessage(authed));
    } else {
      console.error(`autopilot attach: ${response.status} ${text}`);
    }
    // 403 prompt_blocked: a UserPromptSubmit hook on the server blocked it.
    process.exit(response.status === 403 && text.includes('"prompt_blocked"') ? PROMPT_BLOCKED_EXIT_CODE : 1);
  }

  const result = (await response.json()) as { sessionId: string; status: string };
  const sessionId = result.sessionId;

  if (format === "json") {
    // For JSON format, we need to collect the full output.
    // Connect to SSE and accumulate.
    await streamSseJson(url, sessionId, auth);
  } else {
    // text or stream-json: stream directly
    await streamSse(url, sessionId, format, auth);
  }
}

async function streamSse(url: string, sessionId: string, format: PrintFormat, auth: Record<string, string>): Promise<void> {
  const eventSource = new EventSource(`${url}/event`, auth);
  let done = false;

  return new Promise((resolve, reject) => {
    eventSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.event === "server.connected") return;
        if (data.sessionId !== sessionId) return;

        switch (data.event) {
          case "assistant.delta":
            if (format === "text") {
              process.stdout.write(data.delta);
            } else if (format === "stream-json") {
              process.stdout.write(JSON.stringify({ event: "text_delta", delta: data.delta }) + "\n");
            }
            break;
          case "tool.call":
            if (format === "text") {
              process.stderr.write(`\x1b[2m[tool ${data.name}(${JSON.stringify(data.arguments)})]\x1b[0m\n`);
            } else if (format === "stream-json") {
              process.stdout.write(JSON.stringify({ event: "tool_call", id: data.id, name: data.name, arguments: data.arguments }) + "\n");
            }
            break;
          case "tool.result":
            if (format === "text") {
              const snippet = data.content.length > 400 ? data.content.slice(0, 400) + "..." : data.content;
              process.stderr.write(`\x1b[2m[result: ${snippet.replace(/\n/g, " ⏎ ")}]\x1b[0m\n`);
            } else if (format === "stream-json") {
              process.stdout.write(JSON.stringify({ event: "tool_result", toolCallId: data.toolCallId, name: data.name, content: data.content, ok: data.ok }) + "\n");
            }
            break;
          case "usage.update":
            if (format === "stream-json") {
              process.stdout.write(JSON.stringify({ event: "usage", promptTokens: data.promptTokens, completionTokens: data.completionTokens, totalTokens: data.totalTokens }) + "\n");
            }
            break;
          case "warning":
            if (format === "text") {
              process.stderr.write(`\x1b[33mautopilot: ${data.message}\x1b[0m\n`);
            } else if (format === "stream-json") {
              process.stdout.write(JSON.stringify({ event: "warning", message: data.message }) + "\n");
            }
            break;
          case "session.completed":
            done = true;
            clearTimeout(timer);
            eventSource.close();
            if (format === "text") process.stdout.write("\n");
            resolve(undefined);
            break;
          case "error":
            done = true;
            clearTimeout(timer);
            eventSource.close();
            if (format === "text") {
              process.stderr.write(`\n\x1b[31mError: ${data.message}\x1b[0m\n`);
            } else if (format === "stream-json") {
              process.stdout.write(JSON.stringify({ event: "error", message: data.message }) + "\n");
            }
            process.exitCode = 1;
            resolve(undefined);
            break;
        }
      } catch {
        // ignore malformed events
      }
    };

    eventSource.onerror = () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        eventSource.close();
        reject(new Error(eventSource.status === 401 ? unauthorizedMessage("Authorization" in auth) : "SSE connection failed"));
      }
    };

    // Timeout safety (unref'd: it must not keep the CLI alive after completion)
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        eventSource.close();
        reject(new Error("SSE stream timed out after 10 minutes"));
      }
    }, 600_000);
    timer.unref?.();
  });
}

async function streamSseJson(url: string, sessionId: string, auth: Record<string, string>): Promise<void> {
  // Accumulate events and output final JSON
  const text: string[] = [];
  const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
  const toolResults: Array<{ toolCallId: string; name: string; content: string; ok: boolean }> = [];
  let usage: { promptTokens: number; completionTokens: number; totalTokens: number } | undefined;

  const eventSource = new EventSource(`${url}/event`, auth);

  let settled = false;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      eventSource.close();
      reject(new Error("SSE stream timed out after 10 minutes"));
    }, 600_000);
    timer.unref?.();
    eventSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.event === "server.connected") return;
        if (data.sessionId !== sessionId) return;

        switch (data.event) {
          case "assistant.delta":
            text.push(data.delta);
            break;
          case "tool.call":
            toolCalls.push({ id: data.id, name: data.name, arguments: data.arguments });
            break;
          case "tool.result":
            toolResults.push({ toolCallId: data.toolCallId, name: data.name, content: data.content, ok: data.ok });
            break;
          case "usage.update":
            usage = {
              promptTokens: data.promptTokens,
              completionTokens: data.completionTokens,
              totalTokens: data.totalTokens,
            };
            break;
          case "session.completed":
            settled = true;
            clearTimeout(timer);
            eventSource.close();
            process.stdout.write(
              JSON.stringify(
                {
                  text: text.join(""),
                  toolCalls,
                  toolResults,
                  usage,
                  sessionId,
                },
                null,
                2,
              ) + "\n",
            );
            resolve(undefined);
            break;
          case "error":
            settled = true;
            clearTimeout(timer);
            eventSource.close();
            process.stdout.write(
              JSON.stringify({ error: data.message, sessionId }, null, 2) + "\n",
            );
            process.exitCode = 1;
            resolve(undefined);
            break;
        }
      } catch {
        // ignore
      }
    };

    eventSource.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      eventSource.close();
      reject(new Error(eventSource.status === 401 ? unauthorizedMessage("Authorization" in auth) : "SSE connection failed"));
    };
  });
}

// Minimal EventSource polyfill for Node.js
class EventSource {
  private url: string;
  private controller: AbortController;
  private auth: Record<string, string>;
  /** HTTP status of a refused connection (e.g. 401), for error guidance. */
  status = 0;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string, auth: Record<string, string> = {}) {
    this.url = url;
    this.auth = auth;
    this.controller = new AbortController();
    this.start();
  }

  private async start(): Promise<void> {
    try {
      const response = await fetch(this.url, {
        signal: this.controller.signal,
        headers: { Accept: "text/event-stream", ...this.auth },
      });
      if (!response.ok || !response.body) {
        this.status = response.status;
        this.onerror?.();
        return;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let currentEvent = "";
      let currentData = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (line.startsWith("event:")) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith("data: ")) {
            currentData = line.slice(6);
          } else if (line === "" && currentData) {
            // The server names each event on the SSE `event:` line and leaves it out of the
            // JSON payload (src/server/sse.ts), so put it back for the handlers.
            let payload = currentData;
            if (currentEvent) {
              try {
                const parsed = JSON.parse(currentData) as Record<string, unknown>;
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !("event" in parsed)) {
                  payload = JSON.stringify({ ...parsed, event: currentEvent });
                }
              } catch {
                // Not JSON: hand the raw data to the handler, which ignores malformed events.
              }
            }
            this.onmessage?.({ data: payload });
            currentData = "";
            currentEvent = "";
          }
        }
      }
    } catch {
      this.onerror?.();
    }
  }

  close(): void {
    this.controller.abort();
  }
}
