import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { attachAuthHeaders, unauthorizedMessage } from "./attach-mode.js";

const PASSWORD = "s3cr3t-attach-pw-7f2a";
const basic = (pw: string) => "Basic " + Buffer.from(`autopilot:${pw}`).toString("base64");

describe("attachAuthHeaders (ENG-1246)", () => {
  it("sends Basic auth for AUTOPILOT_SERVER_PASSWORD", () => {
    assert.deepEqual(attachAuthHeaders({ AUTOPILOT_SERVER_PASSWORD: PASSWORD }), {
      Authorization: basic(PASSWORD),
    });
  });

  it("falls back to the legacy KIMIFLARE_SERVER_PASSWORD", () => {
    assert.deepEqual(attachAuthHeaders({ KIMIFLARE_SERVER_PASSWORD: PASSWORD }), {
      Authorization: basic(PASSWORD),
    });
  });

  it("sends no header when neither is set or the value is empty", () => {
    assert.deepEqual(attachAuthHeaders({}), {});
    assert.deepEqual(attachAuthHeaders({ AUTOPILOT_SERVER_PASSWORD: "", KIMIFLARE_SERVER_PASSWORD: "" }), {});
  });

  it("never puts the password in the error guidance", () => {
    assert.match(unauthorizedMessage(false), /AUTOPILOT_SERVER_PASSWORD/);
    assert.doesNotMatch(unauthorizedMessage(false), new RegExp(PASSWORD));
    assert.match(unauthorizedMessage(true), /rejected AUTOPILOT_SERVER_PASSWORD/);
  });
});

interface Seen {
  method: string;
  url: string;
  authorization?: string;
}

/** A stub `autopilot serve` that enforces the same Basic rule as src/server/index.ts. */
async function withStubServer(password: string | undefined, fn: (url: string, seen: Seen[]) => Promise<void>) {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization });
    // The server refuses credentials in the URL: what attach mode sends must be header-only.
    if (password && req.headers.authorization !== basic(password) && req.headers.authorization !== "Basic " + Buffer.from(`kimiflare:${password}`).toString("base64")) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="autopilot"' });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    if (req.method === "POST" && req.url === "/prompt") {
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ sessionId: "s-1", status: "started" }));
      return;
    }
    if (req.method === "GET" && req.url === "/event") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      // Same wire format as src/server/sse.ts: the event name is on the SSE `event:` line only.
      res.write(`event: server.connected\ndata: {"timestamp":1}\n\n`);
      res.write(`event: assistant.delta\ndata: {"delta":"ok","sessionId":"s-1"}\n\n`);
      res.write(`event: session.completed\ndata: {"sessionId":"s-1"}\n\n`);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    await fn(`http://127.0.0.1:${port}`, seen);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Runs the CLI from source in a child process, like a user would. */
function runCli(env: Record<string, string | undefined>, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  // Always the source entry via tsx: a stale dist/ from an earlier build must not stand in for it.
  const entry = fileURLToPath(new URL("./index.tsx", import.meta.url));
  const loader = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));
  const cmd = process.execPath;
  const cmdArgs = ["--import", loader, entry, ...args];
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, {
      env: { ...process.env, ...env, HOME: env.HOME ?? mkdtempSync(join(tmpdir(), "attach-cli-")) },
      cwd: mkdtempSync(join(tmpdir(), "attach-cwd-")),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Feed exact read boundaries through fetch's real ReadableStream in an isolated child. */
function runAttachChunks(chunks: string[], format: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const moduleUrl = new URL("./attach-mode.ts", import.meta.url).href;
  const loader = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));
  const script = `
    import { runAttachMode } from ${JSON.stringify(moduleUrl)};
    const chunks = ${JSON.stringify(chunks)};
    const encoder = new TextEncoder();
    globalThis.fetch = async (url, init) => {
      if (init?.method === "POST") {
        return Response.json({ sessionId: "target", status: "started" });
      }
      if (new URL(url).pathname !== "/event") throw new Error("Unexpected URL");
      let index = 0;
      return new Response(new ReadableStream({
        pull(controller) {
          if (index < chunks.length) controller.enqueue(encoder.encode(chunks[index++]));
          else controller.close();
        }
      }), { headers: { "Content-Type": "text/event-stream" } });
    };
    await runAttachMode({ attachUrl: "http://127.0.0.1:1", prompt: "hello", format: ${JSON.stringify(format)} });
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", loader, "--input-type=module", "-e", script], {
      env: { ...process.env },
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error("attach did not finish on its own completion event"));
    }, 20_000);
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", (error) => { clearTimeout(timeout); reject(error); });
    child.on("close", (code) => { clearTimeout(timeout); resolve({ code, stdout, stderr }); });
  });
}

const frame = (event: string, data: Record<string, unknown>) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

describe("attach stream session isolation (ENG-1246)", () => {
  for (const format of ["text", "json", "stream-json"]) {
    it(`${format} ignores another session's output, errors and completion`, async () => {
      const chunks = [frame("server.connected", { timestamp: 1 })];
      // Untagged data is also refused: old/malformed events must not leak between sessions.
      for (const sessionId of [undefined, "other"]) {
        chunks.push(
          frame("assistant.delta", { sessionId, delta: "FOREIGN-TEXT" }),
          frame("tool.call", { sessionId, id: "FOREIGN-CALL", name: "foreign", arguments: "{}" }),
          frame("tool.result", { sessionId, toolCallId: "FOREIGN-CALL", name: "foreign", content: "FOREIGN-FILE", ok: true }),
          frame("usage.update", { sessionId, promptTokens: 999, completionTokens: 999, totalTokens: 1998 }),
          frame("warning", { sessionId, message: "FOREIGN-WARNING" }),
          frame("error", { sessionId, message: "FOREIGN-ERROR" }),
          frame("session.completed", { sessionId }),
        );
      }
      chunks.push(
        frame("assistant.delta", { sessionId: "target", delta: "own reply" }),
        frame("tool.call", { sessionId: "target", id: "own-call", name: "read", arguments: "{}" }),
        frame("tool.result", { sessionId: "target", toolCallId: "own-call", name: "read", content: "own file", ok: true }),
        frame("usage.update", { sessionId: "target", promptTokens: 5, completionTokens: 3, totalTokens: 8 }),
        frame("warning", { sessionId: "target", message: "own warning" }),
        frame("session.completed", { sessionId: "target" }),
      );
      const result = await runAttachChunks(chunks, format);
      assert.equal(result.code, 0, result.stderr);
      assert.doesNotMatch(result.stdout + result.stderr, /FOREIGN|foreign|1998/);
      if (format === "json") {
        assert.deepEqual(JSON.parse(result.stdout), {
          text: "own reply",
          toolCalls: [{ id: "own-call", name: "read", arguments: "{}" }],
          toolResults: [{ toolCallId: "own-call", name: "read", content: "own file", ok: true }],
          usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          sessionId: "target",
        });
      } else if (format === "stream-json") {
        assert.deepEqual(result.stdout.trim().split("\n").map((line) => JSON.parse(line)), [
          { event: "text_delta", delta: "own reply" },
          { event: "tool_call", id: "own-call", name: "read", arguments: "{}" },
          { event: "tool_result", toolCallId: "own-call", name: "read", content: "own file", ok: true },
          { event: "usage", promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          { event: "warning", message: "own warning" },
        ]);
      } else {
        assert.equal(result.stdout, "own reply\n");
        assert.match(result.stderr, /own file/);
        assert.match(result.stderr, /own warning/);
      }
    });
  }

  it("preserves event names and data when a frame is split across reads", async () => {
    const delta = frame("assistant.delta", { sessionId: "target", delta: "split reply" });
    const splits = [delta.indexOf("\n") + 1, delta.indexOf("split reply") + 3, delta.length - 1];
    for (const split of splits) {
      const result = await runAttachChunks([
        delta.slice(0, split), delta.slice(split), frame("session.completed", { sessionId: "target" }),
      ], "text");
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, "split reply\n", `split at ${split}`);
    }
  });
});

describe("autopilot --attach against a password-protected server (ENG-1246)", () => {
  it("authenticates the prompt and the event stream from AUTOPILOT_SERVER_PASSWORD, header only", async () => {
    await withStubServer(PASSWORD, async (url, seen) => {
      const r = await runCli({ AUTOPILOT_SERVER_PASSWORD: PASSWORD, OPENROUTER_API_KEY: "sk-or-v1-test" }, ["--attach", url, "-p", "hello"]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /ok/);
      const post = seen.find((s) => s.method === "POST");
      const event = seen.find((s) => s.method === "GET" && s.url === "/event");
      assert.ok(post, "prompt POST was sent");
      assert.ok(event, "event GET was sent");
      assert.equal(post.authorization, basic(PASSWORD));
      assert.equal(event.authorization, basic(PASSWORD));
      for (const s of seen) assert.doesNotMatch(s.url, /s3cr3t|@|autopilot:/, "no credentials in the URL");
      assert.ok(!r.stderr.includes(PASSWORD) && !r.stdout.includes(PASSWORD), "password never printed");
    });
  });

  it("accepts the legacy KIMIFLARE_SERVER_PASSWORD too", async () => {
    await withStubServer(PASSWORD, async (url, seen) => {
      const r = await runCli({ AUTOPILOT_SERVER_PASSWORD: undefined, KIMIFLARE_SERVER_PASSWORD: PASSWORD, OPENROUTER_API_KEY: "sk-or-v1-test" }, ["--attach", url, "-p", "hello"]);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(seen.find((s) => s.method === "POST")?.authorization, basic(PASSWORD));
    });
  });

  it("sends no Authorization header to an open server and still attaches", async () => {
    await withStubServer(undefined, async (url, seen) => {
      const r = await runCli({ AUTOPILOT_SERVER_PASSWORD: undefined, KIMIFLARE_SERVER_PASSWORD: undefined, OPENROUTER_API_KEY: "sk-or-v1-test" }, ["--attach", url, "-p", "hello"]);
      assert.equal(r.code, 0, r.stderr);
      for (const s of seen) assert.equal(s.authorization, undefined);
    });
  });

  it("explains a 401 and exits non-zero when no password is configured", async () => {
    await withStubServer(PASSWORD, async (url) => {
      const r = await runCli({ AUTOPILOT_SERVER_PASSWORD: undefined, KIMIFLARE_SERVER_PASSWORD: undefined, OPENROUTER_API_KEY: "sk-or-v1-test" }, ["--attach", url, "-p", "hello"]);
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /401/);
      assert.match(r.stderr, /AUTOPILOT_SERVER_PASSWORD/);
    });
  });

  it("does not print a wrong password when the server rejects it", async () => {
    const wrong = "wrong-pw-91b3c0";
    await withStubServer(PASSWORD, async (url) => {
      const r = await runCli({ AUTOPILOT_SERVER_PASSWORD: wrong, OPENROUTER_API_KEY: "sk-or-v1-test" }, ["--attach", url, "-p", "hello"]);
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /rejected AUTOPILOT_SERVER_PASSWORD/);
      assert.ok(!r.stderr.includes(wrong) && !r.stdout.includes(wrong));
    });
  });
});
