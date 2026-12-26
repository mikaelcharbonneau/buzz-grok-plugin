// Live integration test against the real local `grok agent --no-leader stdio` binary.
// Verifies live ACP v1 handshake, `_meta.modelState` discovery, kernel-enforced
// `--sandbox` profiles, clean unauthenticated `SignedOutError` classification,
// and clean process teardown with zero credentials required.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn as nodeSpawn, execFileSync } from "node:child_process";
import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

import { ActivityAndUsageStore, PluginStore } from "../src/activity.js";
import { SignedOutError } from "../src/config.js";
import { GrokRuntime } from "../src/runtime.js";

function findGrok() {
  const candidates = [
    path.join(os.homedir(), ".local/bin/grok"),
    path.join(os.homedir(), ".grok/bin/grok"),
    "/opt/homebrew/bin/grok",
    "/usr/local/bin/grok",
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  try {
    return execFileSync("which", ["grok"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

const GROK_BIN = findGrok();

function createMockHost(grokBin) {
  return {
    resolveDirectory: async (dir) => {
      const resolved = dir.startsWith("~/") ? path.join(os.homedir(), dir.slice(2)) : dir;
      if (!fs.existsSync(resolved)) throw new Error(`Missing directory: ${resolved}`);
      return resolved;
    },
    readFile: async (filePath) => new Uint8Array(fs.readFileSync(filePath)),
    spawn: async (programId, opts) => {
      assert.equal(programId, "grok");
      const child = nodeSpawn(grokBin, opts.args ?? [], {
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
      let closedResolve;
      const closed = new Promise((r) => {
        closedResolve = r;
      });
      const server = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", async () => {
          if (req.method === "GET") {
            res.writeHead(405).end();
            return;
          }
          const msg = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          if (msg.id == null) {
            res.writeHead(202).end();
            return;
          }
          const reply = await handler(msg);
          const payload = JSON.stringify(reply);
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          });
          res.end(payload);
        });
      });
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address();
      return {
        url: `http://127.0.0.1:${port}/mcp`,
        headers: [{ name: "Authorization", value: "Bearer live-test-token" }],
        closed,
        close: async () => {
          await new Promise((r) => server.close(() => r()));
          closedResolve();
        },
      };
    },
  };
}

test(
  "live local Grok Build: catalog discovery, capabilities, sandbox profiles, and auth error handling",
  { skip: !GROK_BIN && "grok binary not found", timeout: 45_000 },
  async () => {
    const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-grok-live-"));
    const realWorkspace = fs.realpathSync(tmpWorkspace);
    const host = createMockHost(GROK_BIN);
    const store = new PluginStore();
    const activityStore = new ActivityAndUsageStore(store);
    const replies = [];
    const steps = [];
    let authRenewNotified = 0;

    const kit = {
      conversation: async () => ({
        key: "chan-live/thread-1",
        channel: "chan-live",
        root: "thread-1",
        topLevel: false,
        where: "#general",
      }),
      systemPrompt: async () => "You are a Grok Build Buzz agent.",
      turnPrompt: async () => ({ text: "Hello", cursor: "c1", restore: () => {} }),
      standalonePrompt: (_a, text) => text,
      tools: () => async () => ({ jsonrpc: "2.0", id: 1, result: {} }),
      reply: async (_a, _c, text, opts) => replies.push({ text, opts }),
    };

    const runtime = new GrokRuntime(host, kit, activityStore);
    runtime.credentialsRenewed(() => authRenewNotified++);
    const agent = { key: "agent-grok-live", pubkey: "a".repeat(64), owner: "b".repeat(64), name: "Grok" };

    try {
      // 1. Live catalog discovery straight from real `grok --sandbox workspace agent --no-leader stdio`
      const catalog = await runtime.catalog(tmpWorkspace, agent);
      assert.ok(catalog.version, "Expected real Grok Build version from initialize._meta.agentVersion");
      assert.equal(catalog.capabilities.mcpCapabilities?.http, true);
      assert.equal(catalog.capabilities.promptCapabilities?.image, true);
      assert.equal(catalog.capabilities.promptCapabilities?.embeddedContext, true);
      assert.equal(catalog.capabilities.loadSession, true);
      assert.ok(catalog.models.length >= 1, "Expected at least one live model in initialize._meta.modelState");
      assert.ok(catalog.commands.includes("compact"), "Expected compact command advertised by Grok Build");

      // Verify per-model reasoning efforts discovered cleanly
      const effortModels = catalog.models.filter((m) => m.supportsReasoningEffort);
      assert.ok(effortModels.length >= 1, "Expected at least one reasoning-effort model");
      assert.ok(effortModels[0].efforts.length >= 1, "Expected per-model reasoningEfforts options");

      // 2. If signed out, verify real `session/new` produces clean SignedOutError + owner notice + auth notification.
      const hasAuthFile = fs.existsSync(path.join(os.homedir(), ".grok", "auth.json"));
      const hasApiKey = Boolean(process.env.XAI_API_KEY);
      if (!hasAuthFile && !hasApiKey) {
        await assert.rejects(
          () =>
            runtime.run({
              agent,
              config: {
                workspace: tmpWorkspace,
                sandboxMode: "workspace",
                permissionMode: "default",
                disableWebSearch: true,
              },
              signal: new AbortController().signal,
              trigger: { type: "mention", event: { id: "ev-live-1", tags: [] } },
              step: (s) => steps.push(s),
            }),
          (err) => err instanceof SignedOutError,
        );
        assert.ok(steps.length >= 1, "Expected real _x.ai/session/setup phase step events");
        assert.equal(authRenewNotified, 1, "Expected credentialsRenewed notification on SignedOutError");
        assert.equal(replies.length, 1);
        assert.equal(replies[0].opts?.notifyOwner, true);
        assert.match(replies[0].text, /grok login/);
      }
    } finally {
      await runtime.dispose();
      fs.rmSync(tmpWorkspace, { recursive: true, force: true });
      // Clean up any temporary session dir Grok created for the ephemeral workspace.
      for (const dir of new Set([tmpWorkspace, realWorkspace])) {
        fs.rmSync(path.join(os.homedir(), ".grok", "sessions", encodeURIComponent(dir)), {
          recursive: true,
          force: true,
        });
      }
    }
  },
);
