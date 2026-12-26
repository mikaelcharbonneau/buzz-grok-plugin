// Full end-to-end ACP v1 protocol integration test simulating the exact
// `grok 1.0.78` `grok agent --no-leader stdio` wire protocol against a real
// loopback HTTP MCP server, inline image/text blocks, configOptions switching,
// `/compact`, `session/cancel`, `session/close`, `session/resume`, and
// reply_in_subthread deduplication.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn as nodeSpawn } from "node:child_process";
import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

import { ActivityAndUsageStore, PluginStore } from "../src/activity.js";
import { GrokRuntime } from "../src/runtime.js";

const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const MOCK_GROK_SCRIPT = `
const http = require("node:http");
const readline = require("node:readline");

const argv = process.argv.slice(1);
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");

let model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : "grok-4.5";
let effort = argv.includes("--reasoning-effort") ? argv[argv.indexOf("--reasoning-effort") + 1] : "high";
const sessions = new Map();
let closedSessions = [];
let seenMeta = null;
let promptCalls = 0;

function configOptions() {
  return [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        { value: "grok-4.6", name: "Grok 4.6" },
        { value: "grok-4.5", name: "Grok 4.5" },
      ],
    },
    {
      id: "reasoning_effort",
      category: "thought_level",
      type: "select",
      currentValue: effort,
      options: [
        { value: "xhigh", name: "Extra High Effort" },
        { value: "high", name: "High Effort" },
        { value: "medium", name: "Medium Effort" },
        { value: "low", name: "Low Effort" },
      ],
    },
  ];
}

function mcpPost(urlStr, headers, bodyObj) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const data = JSON.stringify(bodyObj);
    const hdrs = { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) };
    for (const h of headers || []) hdrs[h.name] = h.value;
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: hdrs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: true, sse: true },
          sessionCapabilities: { list: {}, resume: {}, close: {} },
        },
        authMethods: [{ id: "grok.com", name: "Grok" }],
        _meta: {
          agentVersion: "1.0.78",
          availableCommands: [{ name: "compact", description: "Compact context" }],
          modelState: {
            currentModelId: "grok-4.5",
            availableModels: [
              {
                modelId: "grok-4.6",
                name: "Grok 4.6",
                _meta: {
                  totalContextTokens: 500000,
                  supportsReasoningEffort: true,
                  reasoningEffort: "high",
                  reasoningEfforts: [
                    { id: "xhigh", value: "xhigh", label: "Extra High Effort", default: false },
                    { id: "high", value: "high", label: "High Effort", default: true },
                    { id: "medium", value: "medium", label: "Medium Effort", default: false },
                    { id: "low", value: "low", label: "Low Effort", default: false },
                  ],
                },
              },
              {
                modelId: "grok-4.5",
                name: "Grok 4.5",
                _meta: {
                  totalContextTokens: 500000,
                  supportsReasoningEffort: true,
                  reasoningEffort: "high",
                  reasoningEfforts: [
                    { id: "high", value: "high", label: "High Effort", default: true },
                    { id: "medium", value: "medium", label: "Medium Effort", default: false },
                    { id: "low", value: "low", label: "Low Effort", default: false },
                  ],
                },
              },
            ],
          },
        },
      },
    });
    send({ method: "_x.ai/mcp/servers_updated", params: { mcpServers: [] } });
    return;
  }

  if (msg.method === "session/new") {
    const sid = "sess-grok-001";
    seenMeta = msg.params?._meta || null;
    send({ method: "_x.ai/session/setup", params: { method: "session/new", phase: "resolve_workspace", sessionId: null } });
    send({ method: "_x.ai/session/setup", params: { method: "session/new", phase: "mcp_merge", sessionId: null } });
    const mcp = (msg.params?.mcpServers || [])[0];
    if (mcp?.type === "http") {
      await mcpPost(mcp.url, mcp.headers, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
      await mcpPost(mcp.url, mcp.headers, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    }
    sessions.set(sid, { mcp });
    send({ id: msg.id, result: { sessionId: sid, configOptions: configOptions() } });
    return;
  }

  if (msg.method === "session/resume") {
    const sid = msg.params?.sessionId;
    if (sid !== "sess-grok-001") {
      send({ id: msg.id, error: { code: -32602, message: "session not found" } });
      return;
    }
    const mcp = (msg.params?.mcpServers || [])[0];
    sessions.set(sid, { mcp });
    send({ id: msg.id, result: { sessionId: sid, configOptions: configOptions() } });
    return;
  }

  if (msg.method === "session/set_config_option") {
    if (typeof msg.params?.value !== "string") {
      send({ id: msg.id, error: { code: -32602, message: msg.params.configId + " requires a string value" } });
      return;
    }
    if (msg.params.configId === "model") model = msg.params.value;
    if (msg.params.configId === "reasoning_effort") effort = msg.params.value;
    send({ id: msg.id, result: { configOptions: configOptions() } });
    return;
  }

  if (msg.method === "session/prompt") {
    promptCalls++;
    const sid = msg.params.sessionId;
    const blocks = msg.params.prompt || [];
    const text = blocks.find((b) => b.type === "text")?.text || "";
    const hasImage = blocks.some((b) => b.type === "image");
    const hasResource = blocks.some((b) => b.type === "resource");
    const mcp = sessions.get(sid)?.mcp;

    if (text === "/compact") {
      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { text: "Compacted." } } } });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { text: "Inspecting Buzz context." } } } });
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "plan", entries: [{ content: "Answer user", status: "in_progress" }] } } });
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 1800, size: 500000, cost: { amount: 0.009 } } } });

    if (text.includes("Follow-up message") && mcp?.type === "http") {
      // Simulate calling Buzz's reply_in_subthread tool directly; fallback reply must be suppressed!
      await mcpPost(mcp.url, mcp.headers, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "reply_in_subthread", arguments: { text: "Direct tool reply" } },
      });
    }

    send({
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            text: "model=" + model + " effort=" + effort + " img=" + hasImage + " res=" + hasResource + " meta=" + JSON.stringify(seenMeta) + " argv=" + argv.join("|"),
          },
        },
      },
    });
    send({
      id: msg.id,
      result: {
        stopReason: "end_turn",
        _meta: {
          usage: {
            inputTokens: 900,
            outputTokens: 120,
            reasoningTokens: 40,
            totalTokens: 1020,
            costUsdTicks: 42_000_000,
          },
        },
      },
    });
    return;
  }

  if (msg.method === "session/close") {
    closedSessions.push(msg.params?.sessionId);
    send({ id: msg.id, result: { closed: closedSessions.length } });
    return;
  }

  if (msg.method === "session/cancel") {
    return;
  }

  send({ id: msg.id, error: { code: -32601, message: "Unhandled method" } });
});
`;

function createHarnessHost(mcpLog, spawnCalls) {
  return {
    resolveDirectory: async (dir) => {
      if (!fs.existsSync(dir)) throw new Error(`Missing dir: ${dir}`);
      return dir;
    },
    readFile: async (filePath) => new Uint8Array(fs.readFileSync(filePath)),
    spawn: async (programId, opts) => {
      assert.equal(programId, "grok");
      spawnCalls.push({ args: opts.args, secrets: opts.secrets, envAgent: opts.envAgent });
      const child = nodeSpawn(process.execPath, ["-e", MOCK_GROK_SCRIPT, "--", ...(opts.args ?? [])], {
        cwd: opts.cwd,
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => opts.onStdout?.(chunk));
      child.stderr.on("data", (chunk) => opts.onStderr?.(chunk));
      const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
      return {
        write: (data) =>
          new Promise((resolve, reject) => {
            child.stdin.write(data, (err) => (err ? reject(err) : resolve()));
          }),
        kill: async () => {
          if (!child.killed) child.kill("SIGTERM");
        },
        exited,
      };
    },
    serveMcp: async (handler) => {
      let resolveClosed;
      const closed = new Promise((r) => {
        resolveClosed = r;
      });
      const server = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", async () => {
          const msg = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          mcpLog.push({ method: msg.method, name: msg.params?.name, auth: req.headers.authorization });
          const reply = await handler(msg);
          const payload = JSON.stringify(reply);
          res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
          res.end(payload);
        });
      });
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address();
      return {
        url: `http://127.0.0.1:${port}/mcp`,
        headers: [{ name: "Authorization", value: "Bearer buzz-loopback-secret" }],
        closed,
        close: async () => {
          await new Promise((r) => server.close(() => r()));
          resolveClosed();
        },
      };
    },
  };
}

test("Grok Build ACP v1 protocol E2E: catalog, launch flags, MCP, attachments, effort switch, compact, resume, reply dedup, usage", async () => {
  const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-grok-proto-"));
  const imgPath = path.join(tmpWorkspace, "shot.png");
  const txtPath = path.join(tmpWorkspace, "note.md");
  fs.writeFileSync(imgPath, Buffer.from(PNG_1X1_B64, "base64"));
  fs.writeFileSync(txtPath, "# Note\nGrok Build E2E");

  const mcpLog = [];
  const spawnCalls = [];
  const replies = [];
  const steps = [];
  const host = createHarnessHost(mcpLog, spawnCalls);
  const store = new PluginStore();
  const activityStore = new ActivityAndUsageStore(store);

  const kit = {
    conversation: async () => ({
      key: "chan-grok/thread-1",
      channel: "chan-grok",
      root: "thread-1",
      topLevel: false,
      where: "#grok",
    }),
    systemPrompt: async () => "You are a Grok Build Buzz agent.",
    turnPrompt: async (_d, _c, { cursor } = {}) => ({
      text: cursor ? "Follow-up message" : "First message with image and note",
      cursor: cursor ? "c2" : "c1",
      restore: () => {},
    }),
    standalonePrompt: (_a, text) => text,
    tools: () => async (msg) => {
      if (msg.method === "initialize") {
        return { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "buzz", version: "1" } } };
      }
      if (msg.method === "tools/list") {
        return { jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "reply_in_subthread", inputSchema: { type: "object" } }] } };
      }
      if (msg.method === "tools/call") {
        return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "sent" }] } };
      }
      return { jsonrpc: "2.0", id: msg.id, result: {} };
    },
    reply: async (_a, _c, text) => replies.push(text),
  };

  const runtime = new GrokRuntime(host, kit, activityStore);
  const agent = {
    key: "agent-grok-1",
    pubkey: "c".repeat(64),
    owner: "d".repeat(64),
    name: "Grok",
    media: async (url) =>
      url.endsWith(".png")
        ? { path: imgPath, size: fs.statSync(imgPath).size, type: "image/png", data: PNG_1X1_B64 }
        : { path: txtPath, size: fs.statSync(txtPath).size, type: "text/markdown" },
  };

  try {
    // 1. Catalog discovery straight from initialize._meta.modelState
    const catalog = await runtime.catalog(tmpWorkspace, agent);
    assert.equal(catalog.version, "1.0.78");
    assert.equal(catalog.models.length, 2);
    assert.equal(catalog.models[0].id, "grok-4.6");
    assert.equal(catalog.models[0].efforts[0].id, "xhigh");
    assert.deepEqual(catalog.commands, ["compact"]);

    // 2. Turn 1: sandbox + permissionMode + safety flags + inline image + inline text + MCP auth header
    const cfg = {
      workspace: tmpWorkspace,
      scope: "thread",
      model: "grok-4.6",
      effort: "xhigh",
      permissionMode: "auto",
      sandboxMode: "workspace",
      disableWebSearch: true,
    };
    const t1 = await runtime.run({
      agent,
      config: cfg,
      signal: new AbortController().signal,
      trigger: {
        type: "mention",
        event: {
          id: "ev-1",
          tags: [
            ["imeta", "url https://media.example/shot.png", "m image/png", "filename shot.png", "size 68"],
            ["imeta", "url https://media.example/note.md", "m text/markdown", "filename note.md", "size 21"],
          ],
        },
      },
      step: (s) => steps.push(s),
    });
    assert.equal(t1.ok, true);
    assert.equal(t1.sessionId, "sess-grok-001");
    assert.equal(replies.length, 1);
    assert.match(replies[0], /model=grok-4\.6/);
    assert.match(replies[0], /effort=xhigh/);
    assert.match(replies[0], /img=true/);
    assert.match(replies[0], /res=true/);
    assert.match(replies[0], /"autoMode":true/);
    assert.match(replies[0], /--sandbox\|workspace\|--permission-mode\|auto\|--disable-web-search\|agent\|--no-leader/);

    // Verify setup phase step emitted and loopback MCP received auth header
    assert.ok(steps.some((s) => s.tool === "Resolving workspace"));
    assert.ok(mcpLog.some((m) => m.method === "initialize" && m.auth === "Bearer buzz-loopback-secret"));
    assert.ok(mcpLog.some((m) => m.method === "tools/list"));

    // Verify agent-env secret grant forwarded
    assert.deepEqual(spawnCalls.at(-1).secrets, ["agent-env"]);
    assert.equal(spawnCalls.at(-1).envAgent, agent.pubkey);

    // 3. Usage recorded accurately from _meta.usage without double counting usage_update
    const usage = await activityStore.readUsageSnapshots(agent, { since: 0 });
    assert.equal(usage.length, 1);
    assert.equal(usage[0].observations.length, 1);
    assert.equal(usage[0].observations[0].tokens.input, 900);
    assert.equal(usage[0].observations[0].tokens.output, 120);
    assert.equal(usage[0].observations[0].tokens.reasoning, 40);
    assert.equal(usage[0].observations[0].costUsd, 0.0042);

    // 4. Compact turn
    await runtime.sessionControl({ ...agent, config: cfg }, { channelId: "chan-grok", root: "thread-1" }, "compact");
    assert.equal(runtime.liveTranscript(agent.key, "chan-grok/thread-1").turns.length, 2);

    // 5. Evict warm worker (stopIdle returns true, then false when empty)
    assert.equal(await runtime.stopIdle(), true);
    assert.equal(await runtime.stopIdle(), false);

    // 6. Follow-up turn resumes session and suppresses fallback reply because reply_in_subthread was called
    const t2 = await runtime.run({
      agent,
      config: { ...cfg, effort: "low" },
      model: "grok-4.5",
      signal: new AbortController().signal,
      trigger: { type: "mention", event: { id: "ev-2", tags: [] } },
    });
    assert.equal(t2.ok, true);
    assert.equal(t2.sessionId, "sess-grok-001");
    assert.equal(replies.length, 1, "Fallback reply must be suppressed when reply_in_subthread succeeds");
    assert.match(t2.replyText, /model=grok-4\.5/);
    assert.match(t2.replyText, /effort=low/);
  } finally {
    await runtime.dispose();
    fs.rmSync(tmpWorkspace, { recursive: true, force: true });
  }
});
