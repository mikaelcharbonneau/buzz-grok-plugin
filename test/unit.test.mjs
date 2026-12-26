import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CONFIG,
  adoptConfig,
  buildLaunchArgs,
  buildSessionMeta,
  carryConfig,
  decidePermission,
  normalizeConfig,
  parseModelState,
  parseSelectOption,
  processFingerprint,
  validateConfig,
  withSyncedSettings,
} from "../src/config.js";
import {
  buildAttachmentBlocks,
  bytesToBase64,
  decodeUtf8Text,
  parseImetaAttachments,
  sniffImageBase64,
  sniffImageBytes,
} from "../src/attachments.js";
import {
  ActivityAndUsageStore,
  ConversationTranscript,
  PluginStore,
  parsePromptUsage,
} from "../src/activity.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("normalizeConfig fills defaults and sanitizes invalid values", () => {
  const cfg = normalizeConfig({
    model: " grok-4.6 ",
    effort: "XHIGH",
    scope: "channel",
    workspace: "~/projects",
    permissionMode: "invalid-mode",
    sandboxMode: "unknown",
    allowEdits: true,
    allowShell: "yes",
    disableWebSearch: true,
    noSubagents: true,
    noPlan: true,
  });
  assert.equal(cfg.model, "grok-4.6");
  assert.equal(cfg.effort, "xhigh");
  assert.equal(cfg.scope, "channel");
  assert.equal(cfg.workspace, "~/projects");
  assert.equal(cfg.permissionMode, DEFAULT_CONFIG.permissionMode);
  assert.equal(cfg.sandboxMode, DEFAULT_CONFIG.sandboxMode);
  assert.equal(cfg.allowEdits, true);
  assert.equal(cfg.allowShell, false);
  assert.equal(cfg.disableWebSearch, true);
  assert.equal(cfg.noSubagents, true);
  assert.equal(cfg.noPlan, true);
});

test("validateConfig rejects empty, relative, and NUL-containing paths", () => {
  assert.equal(validateConfig(normalizeConfig({ workspace: "~/.buzz" })).length, 0);
  assert.equal(validateConfig(normalizeConfig({ workspace: "/Users/test/repo" })).length, 0);
  assert.ok(validateConfig(normalizeConfig({ workspace: "" })).length > 0);
  assert.ok(validateConfig(normalizeConfig({ workspace: "relative/dir" })).length > 0);
  assert.ok(validateConfig(normalizeConfig({ workspace: "/tmp/a\0b" })).length > 0);
});

test("withSyncedSettings preserves local safety toggles while applying synced fields", () => {
  const local = normalizeConfig({
    model: "grok-4.5",
    effort: "low",
    scope: "thread",
    workspace: "/custom/dir",
    allowShell: true,
    sandboxMode: "strict",
    permissionMode: "acceptEdits",
    disableWebSearch: true,
  });
  const merged = withSyncedSettings(local, { model: "grok-4.6", effort: "xhigh", scope: "channel" });
  assert.equal(merged.model, "grok-4.6");
  assert.equal(merged.effort, "xhigh");
  assert.equal(merged.scope, "channel");
  assert.equal(merged.workspace, "/custom/dir");
  assert.equal(merged.allowShell, true);
  assert.equal(merged.sandboxMode, "strict");
  assert.equal(merged.permissionMode, "acceptEdits");
  assert.equal(merged.disableWebSearch, true);
});

test("carryConfig and adoptConfig transfer workspace and instructions safely", () => {
  const carried = carryConfig({ workspace: " ~/work ", instructions: "Be brief", allowShell: true });
  assert.deepEqual(carried, { workspace: "~/work", instructions: "Be brief" });
  const adopted = adoptConfig(carried, DEFAULT_CONFIG);
  assert.equal(adopted.workspace, "~/work");
  assert.equal(adopted.instructions, "Be brief");
  assert.equal(adopted.allowShell, false);
});

test("buildLaunchArgs places top-level flags before agent and agent flags before stdio", () => {
  const args = buildLaunchArgs({
    model: "grok-4.6",
    effort: "xhigh",
    permissionMode: "bypassPermissions",
    sandboxMode: "strict",
    disableWrite: true,
    disableShell: true,
    disableWebSearch: true,
    noSubagents: true,
    noPlan: true,
  });
  assert.deepEqual(args, [
    "--sandbox",
    "strict",
    "--permission-mode",
    "bypassPermissions",
    "--deny",
    "Edit",
    "--deny",
    "Bash",
    "--disable-web-search",
    "--no-subagents",
    "--no-plan",
    "agent",
    "--no-leader",
    "--model",
    "grok-4.6",
    "--reasoning-effort",
    "xhigh",
    "--always-approve",
    "stdio",
  ]);

  const probeArgs = buildLaunchArgs({ sandboxMode: "workspace" }, { probe: true });
  assert.deepEqual(probeArgs, ["--sandbox", "workspace", "agent", "--no-leader", "stdio"]);
});

test("buildSessionMeta sets yoloMode and autoMode hints cleanly", () => {
  assert.deepEqual(buildSessionMeta({ permissionMode: "bypassPermissions" }), { yoloMode: true });
  assert.deepEqual(buildSessionMeta({ permissionMode: "auto" }), { autoMode: true });
  assert.equal(buildSessionMeta({ permissionMode: "default" }), undefined);
});

test("processFingerprint changes on host-lifetime flags but not dynamic model/effort", () => {
  const a = processFingerprint({ workspace: "~/.buzz", sandboxMode: "workspace", permissionMode: "default" });
  const b = processFingerprint({ workspace: "~/.buzz", sandboxMode: "strict", permissionMode: "default" });
  const c = processFingerprint({
    workspace: "~/.buzz",
    sandboxMode: "workspace",
    permissionMode: "default",
    model: "grok-4.6",
    effort: "xhigh",
  });
  const d = processFingerprint({
    workspace: "~/.buzz",
    sandboxMode: "workspace",
    permissionMode: "default",
    disableWebSearch: true,
  });
  assert.notEqual(a, b);
  assert.equal(a, c);
  assert.notEqual(a, d);
});

test("parseModelState extracts Grok Build initialize metadata", () => {
  const parsed = parseModelState({
    authMethods: [{ id: "grok.com", name: "Grok" }],
    _meta: {
      agentVersion: "1.0.78",
      availableCommands: [{ name: "compact" }, { name: "/context" }],
      modelState: {
        currentModelId: "grok-4.5",
        availableModels: [
          {
            modelId: "grok-4.6",
            name: "Grok 4.6",
            description: "Frontier model",
            _meta: {
              totalContextTokens: 500000,
              supportsReasoningEffort: true,
              reasoningEffort: "high",
              reasoningEfforts: [
                { id: "xhigh", value: "xhigh", label: "Extra High Effort", default: false },
                { id: "high", value: "high", label: "High Effort", default: true },
              ],
            },
          },
        ],
      },
    },
  });
  assert.equal(parsed.version, "1.0.78");
  assert.equal(parsed.currentModel, "grok-4.5");
  assert.deepEqual(parsed.availableCommands, ["compact", "context"]);
  assert.equal(parsed.models.length, 1);
  assert.equal(parsed.models[0].contextTokens, 500000);
  assert.equal(parsed.models[0].supportsReasoningEffort, true);
  assert.equal(parsed.models[0].efforts[0].id, "xhigh");
});

test("decidePermission enforces Buzz MCP allow, hard disables, permission modes, and fail-closed default", () => {
  const opts = [
    { optionId: "once", kind: "allow_once" },
    { optionId: "reject", kind: "reject_once" },
  ];

  // Buzz MCP tool (no mcp__ prefix in Grok) is always allowed during an active turn
  assert.deepEqual(
    decidePermission(
      { toolCall: { name: "buzz__send", title: "buzz: send" }, options: opts },
      { permissionMode: "dontAsk", disableWrite: true, disableShell: true },
    ),
    { outcome: "selected", optionId: "once" },
  );

  // Hard disables override even bypassPermissions
  assert.deepEqual(
    decidePermission(
      { toolCall: { name: "search_replace", kind: "edit" }, options: opts },
      { permissionMode: "bypassPermissions", disableWrite: true },
    ),
    { outcome: "cancelled" },
  );
  assert.deepEqual(
    decidePermission(
      { toolCall: { name: "run_terminal_cmd", kind: "execute" }, options: opts },
      { permissionMode: "bypassPermissions", disableShell: true },
    ),
    { outcome: "cancelled" },
  );

  // Default mode denies shell and edit unless toggled or mode permits
  assert.deepEqual(
    decidePermission({ toolCall: { name: "run_terminal_cmd", kind: "execute" }, options: opts }, { permissionMode: "default" }),
    { outcome: "cancelled" },
  );
  assert.deepEqual(
    decidePermission({ toolCall: { name: "run_terminal_cmd", kind: "execute" }, options: opts }, { permissionMode: "default", allowShell: true }),
    { outcome: "selected", optionId: "once" },
  );
  assert.deepEqual(
    decidePermission({ toolCall: { name: "search_replace", kind: "edit" }, options: opts }, { permissionMode: "acceptEdits" }),
    { outcome: "selected", optionId: "once" },
  );

  // Read-only probe always cancels
  assert.deepEqual(
    decidePermission({ toolCall: { name: "buzz__send" }, options: opts }, { readOnly: true }),
    { outcome: "cancelled" },
  );
});

test("parseSelectOption extracts choices from flat and grouped ACP configOptions", () => {
  const opt = parseSelectOption(
    [
      {
        id: "reasoning_effort",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { options: [{ value: "xhigh", name: "Extra High" }] },
        ],
      },
    ],
    "thought_level",
  );
  assert.equal(opt.current, "high");
  assert.deepEqual(opt.choices, [
    { id: "low", label: "Low" },
    { id: "xhigh", label: "Extra High" },
  ]);
});

test("attachment parsing, image sniffing, and ACP block building work end-to-end", async () => {
  const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const pngBytes = Buffer.from(pngB64, "base64");
  assert.equal(sniffImageBytes(new Uint8Array(pngBytes)), "image/png");
  assert.equal(sniffImageBase64(pngB64), "image/png");
  assert.equal(decodeUtf8Text(new TextEncoder().encode("hello\nworld")), "hello\nworld");
  assert.equal(decodeUtf8Text(new Uint8Array([0, 1, 2, 3])), undefined);

  const tags = [
    ["imeta", "url https://media.example/shot.png", "m image/png", "filename shot.png", "size 68"],
    ["imeta", "url https://media.example/notes.md", "m text/markdown", "filename notes.md", "size 12"],
  ];
  const parsed = parseImetaAttachments(tags, { image: true, embeddedContext: true });
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].kind, "image");
  assert.equal(parsed[1].kind, "text");

  const delivery = {
    trigger: { type: "mention", event: { tags } },
    agent: {
      media: async (url) =>
        url.endsWith(".png")
          ? { path: "/tmp/shot.png", size: pngBytes.length, type: "image/png", data: pngB64 }
          : { path: "/tmp/notes.md", size: 12, type: "text/markdown" },
    },
  };
  const { blocks, notes } = await buildAttachmentBlocks(
    delivery,
    { promptCapabilities: { image: true, embeddedContext: true } },
    "/tmp",
    async () => new TextEncoder().encode("# Hello note"),
    new AbortController().signal,
  );
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, "image");
  assert.equal(blocks[0].mimeType, "image/png");
  assert.equal(blocks[1].type, "resource");
  assert.equal(blocks[1].resource.text, "# Hello note");
  assert.equal(notes.length, 2);
  assert.ok(bytesToBase64(new Uint8Array(pngBytes)).startsWith("iVBORw0KGgo"));
});

test("parsePromptUsage, ConversationTranscript, and ActivityAndUsageStore track turns, plans, and usage", async () => {
  const promptUsage = parsePromptUsage({
    _meta: {
      usage: {
        inputTokens: 1200,
        outputTokens: 300,
        reasoningTokens: 150,
        totalTokens: 1500,
        costUsdTicks: 125_000_000,
      },
    },
  });
  assert.deepEqual(promptUsage, {
    inputTokens: 1200,
    outputTokens: 300,
    reasoningTokens: 150,
    totalTokens: 1500,
    costUsd: 0.0125,
  });

  const store = new PluginStore();
  const activity = new ActivityAndUsageStore(store);

  const tx = new ConversationTranscript("chan-1/root-9", "sess-1");
  tx.startTurn({ promptText: "Check status", eventIds: ["ev-1"], model: "grok-4.6" });
  tx.applyUpdate({ sessionUpdate: "agent_thought_chunk", content: { text: "Thinking..." } });
  tx.applyUpdate({
    sessionUpdate: "plan",
    entries: [
      { content: "Inspect repo", status: "completed" },
      { content: "Reply in Buzz", status: "in_progress" },
    ],
  });
  tx.applyUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-1", toolName: "buzz__channels_list", status: "in_progress" });
  tx.applyUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", content: [{ type: "text", text: "ok" }] });
  tx.applyUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "All " } });
  tx.applyUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "good." } });
  tx.finish("ended");

  const snap = tx.snapshot();
  assert.equal(snap.turns.length, 1);
  assert.equal(snap.turns[0].outcome, "ended");
  assert.equal(snap.turns[0].items.length, 5); // prompt, thought, plan notice, tool, merged message
  assert.equal(snap.turns[0].items[2].title, "Plan");
  assert.match(snap.turns[0].items[2].description, /\[x\] Inspect repo/);
  assert.equal(snap.turns[0].items[4].text, "All good.");

  await activity.saveBinding("agent-1", {
    key: "chan-1/root-9",
    channelId: "chan-1",
    root: "root-9",
    label: "#dev",
    sessionId: "sess-1",
    at: 1000,
  });
  await activity.saveTranscript("agent-1", "chan-1/root-9", snap);
  assert.equal(activity.listConversations("agent-1").length, 1);
  assert.equal(activity.readTranscript("agent-1", "chan-1/root-9").turns.length, 1);

  await activity.recordUsage("agent-1", {
    sessionId: "sess-1",
    model: "grok-4.6",
    promptUsage,
    usedTokens: 1500,
    windowTokens: 500000,
    place: { channelId: "chan-1", root: "root-9", label: "#dev" },
    at: Date.now(),
  });
  const usage = await activity.readUsageSnapshots({ key: "agent-1" }, { since: 0 });
  assert.equal(usage.length, 1);
  assert.equal(usage[0].observations[0].tokens.input, 1200);
  assert.equal(usage[0].observations[0].tokens.output, 300);
  assert.equal(usage[0].observations[0].tokens.reasoning, 150);
  assert.equal(usage[0].observations[0].tokens.total, 1500);
  assert.equal(usage[0].observations[0].costUsd, 0.0125);
  assert.match(usage[0].revision, /^[0-9a-f]{64}$/);
});

test("built plugin.js exports valid Buzz Plugin API v1 module and registers cleanly", async () => {
  const pluginPath = path.join(root, "plugin.js");
  assert.ok(fs.existsSync(pluginPath), "plugin.js must be built before running unit tests");
  const mod = await import(`file://${pluginPath}`);
  assert.deepEqual(mod.inject, ["agents", "host", "react", "settingsCards"]);

  let registered = null;
  let cleanup = null;
  const ctx = {
    react: {
      createElement: () => null,
      useEffect: () => {},
      useId: () => "id",
      useState: (v) => [v, () => {}],
      useSyncExternalStore: () => 0,
    },
    host: {
      spawn: async () => {},
      serveMcp: async () => {},
      resolveDirectory: async (p) => p,
      readFile: async () => new Uint8Array(),
      onProcessLimit: () => () => {},
    },
    agents: {
      harness: {
        conversation: async () => undefined,
        systemPrompt: async () => "",
        turnPrompt: async () => ({ text: "", cursor: "", restore: () => {} }),
        standalonePrompt: () => "",
        tools: () => async () => ({}),
        reply: async () => {},
      },
      register: (def) => {
        registered = def;
      },
      ui: {},
    },
    effect: (fn) => {
      cleanup = fn();
    },
  };

  mod.apply(ctx);
  assert.ok(registered);
  assert.equal(registered.id, "grok");
  assert.equal(registered.title, "Grok Build");
  assert.equal(registered.resumes, true);
  assert.equal(registered.supportsGuardedWake, true);
  assert.equal(typeof registered.sessionControls.run, "function");
  assert.equal(typeof registered.usage, "function");
  if (typeof cleanup === "function") await cleanup();
});
