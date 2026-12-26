// Configuration, validation, launch argument construction, model metadata parsing,
// and permission policy for the Grok Build Buzz plugin.

export const PLUGIN_NAME = "Grok Build";
export const TYPE_ID = "grok";
export const STORAGE_PREFIX = "io.github.mikaelcharbonneau.grok-build.v1";

export const DEFAULT_WORKSPACE = "~/.buzz";

export const EFFORT_LEVELS = [
  { id: "none", label: "None" },
  { id: "minimal", label: "Minimal" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra high" },
  { id: "max", label: "Max" },
];

export const EFFORT_IDS = new Set(EFFORT_LEVELS.map((e) => e.id));

export const PERMISSION_MODES = [
  {
    id: "default",
    label: "Ask (default)",
    description: "Read-only tools run freely; edits and shell commands request approval.",
  },
  {
    id: "acceptEdits",
    label: "Accept edits",
    description: "Allow file edits automatically while still asking before shell commands.",
  },
  {
    id: "auto",
    label: "Auto-review",
    description: "Let Grok's safety classifier approve routine actions and block risky ones.",
  },
  {
    id: "dontAsk",
    label: "Don't ask (allowlist only)",
    description: "Deny tool calls that would prompt unless pre-approved or Buzz MCP tools.",
  },
  {
    id: "bypassPermissions",
    label: "Always approve",
    description: "Pass `--always-approve` and `_meta.yoloMode`. Deny rules and hooks still apply.",
  },
  {
    id: "plan",
    label: "Plan mode",
    description: "Start sessions in plan mode (edits limited to the plan file).",
  },
];

export const PERMISSION_MODE_IDS = new Set(PERMISSION_MODES.map((m) => m.id));

export const SANDBOX_MODES = [
  {
    id: "workspace",
    label: "Workspace (default)",
    description: "Kernel-enforced (Seatbelt/Landlock): read everywhere, write only CWD, ~/.grok, and temp.",
  },
  {
    id: "read-only",
    label: "Read-only",
    description: "Read everywhere, write only ~/.grok and temp. Child network blocked on Linux.",
  },
  {
    id: "strict",
    label: "Strict",
    description: "Read CWD + system paths + ~/.grok; write CWD + ~/.grok/sessions + temp. Child network blocked on Linux.",
  },
  {
    id: "devbox",
    label: "Devbox",
    description: "Disposable VM profile: write everywhere except /data and virtual filesystems.",
  },
  {
    id: "off",
    label: "Sandbox disabled",
    description: "Disables Grok Build's OS-level filesystem and network sandbox.",
  },
];

export const SANDBOX_MODE_IDS = new Set(SANDBOX_MODES.map((m) => m.id));

export const DEFAULT_CONFIG = Object.freeze({
  model: "",
  effort: "",
  scope: "thread",
  workspace: DEFAULT_WORKSPACE,
  instructions: "",
  permissionMode: "default",
  sandboxMode: "workspace",
  allowEdits: false,
  allowShell: false,
  disableWrite: false,
  disableShell: false,
  disableWebSearch: false,
  noSubagents: false,
  noPlan: false,
});

export class GrokError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "GrokError";
  }
}

export class SignedOutError extends GrokError {
  constructor(
    message = "Grok Build is not signed in. Run `grok login` (or `grok login --device-code`) in a terminal, or set `XAI_API_KEY` in this agent's Environment variables, then retry.",
  ) {
    super(message);
    this.name = "SignedOutError";
  }
}

export class ModelUnavailableError extends GrokError {
  constructor(model) {
    super(`Grok Build could not select model "${model}". Pick an available model in Settings and retry.`);
    this.name = "ModelUnavailableError";
    this.modelUnavailable = String(model).slice(0, 200);
  }
}

export class CapacityError extends GrokError {
  constructor(message = "Buzz reached its process limit. Try again once another agent finishes.") {
    super(message);
    this.name = "CapacityError";
  }
}

export class CleanupError extends GrokError {
  constructor(message = "Buzz could not confirm that Grok Build stopped cleanly.") {
    super(message);
    this.name = "CleanupError";
  }
}

export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const VALID_DIRECTORY = /^(\/|[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+|~$|~[\\/])/;

export function normalizeConfig(raw) {
  const saved = isRecord(raw) ? raw : {};
  const str = (key) => (typeof saved[key] === "string" ? saved[key] : DEFAULT_CONFIG[key]);
  const bool = (key) => (typeof saved[key] === "boolean" ? saved[key] : DEFAULT_CONFIG[key]);
  const effort = str("effort").trim().toLowerCase();
  const permissionMode = str("permissionMode").trim();
  const sandboxMode = str("sandboxMode").trim();
  return {
    model: str("model").trim(),
    effort: EFFORT_IDS.has(effort) ? effort : "",
    scope: saved.scope === "channel" ? "channel" : "thread",
    workspace: str("workspace"),
    instructions: str("instructions"),
    permissionMode: PERMISSION_MODE_IDS.has(permissionMode) ? permissionMode : DEFAULT_CONFIG.permissionMode,
    sandboxMode: SANDBOX_MODE_IDS.has(sandboxMode) ? sandboxMode : DEFAULT_CONFIG.sandboxMode,
    allowEdits: bool("allowEdits"),
    allowShell: bool("allowShell"),
    disableWrite: bool("disableWrite"),
    disableShell: bool("disableShell"),
    disableWebSearch: bool("disableWebSearch"),
    noSubagents: bool("noSubagents"),
    noPlan: bool("noPlan"),
  };
}

export function validateConfig(value) {
  const problems = [];
  const ws = (value.workspace ?? "").trim();
  if (!ws) problems.push("Enter a workspace directory.");
  else if (!VALID_DIRECTORY.test(ws)) problems.push("Workspace must be an absolute path or start with `~/`.");
  else if (ws.includes("\0")) problems.push("Workspace cannot contain NUL characters.");
  if (value.model && value.model.includes("\0")) problems.push("Model cannot contain NUL characters.");
  if (value.instructions && value.instructions.includes("\0")) problems.push("Instructions cannot contain NUL characters.");
  return problems;
}

export const SYNCED_SETTINGS_SCHEMA = Object.freeze({
  model: "string",
  effort: "string",
  scope: ["thread", "channel"],
});

export function withSyncedSettings(local, synced) {
  const base = normalizeConfig(local);
  const incoming = normalizeConfig(synced);
  return {
    ...base,
    model: incoming.model,
    effort: incoming.effort,
    scope: incoming.scope,
  };
}

export function carryConfig(saved) {
  const { workspace, instructions } = normalizeConfig(saved);
  return {
    ...(workspace.trim() && { workspace: workspace.trim() }),
    ...(instructions.trim() && { instructions }),
  };
}

export function adoptConfig(carried, saved) {
  return normalizeConfig({ ...normalizeConfig(saved), ...(isRecord(carried) ? carried : {}) });
}

/**
 * Builds the full argv passed to `grok` (since `manifest.json` omits fixed
 * leading args). Top-level flags (`--sandbox`, `--permission-mode`, `--deny`,
 * `--disable-web-search`, `--no-subagents`, `--no-plan`) MUST appear before
 * `agent`, while `--no-leader`, `--model`, `--reasoning-effort`, and
 * `--always-approve` appear between `agent` and `stdio`.
 */
export function buildLaunchArgs(rawConfig, options = {}) {
  const cfg = normalizeConfig(rawConfig);
  const args = [];

  if (cfg.sandboxMode) {
    args.push("--sandbox", cfg.sandboxMode);
  }
  if (options.probe) {
    args.push("agent", "--no-leader", "stdio");
    return args;
  }

  args.push("--permission-mode", cfg.permissionMode);
  if (cfg.disableWrite) args.push("--deny", "Edit");
  if (cfg.disableShell) args.push("--deny", "Bash");
  if (cfg.disableWebSearch) args.push("--disable-web-search");
  if (cfg.noSubagents) args.push("--no-subagents");
  if (cfg.noPlan) args.push("--no-plan");

  args.push("agent", "--no-leader");
  if (cfg.model) args.push("--model", cfg.model);
  if (cfg.effort) args.push("--reasoning-effort", cfg.effort);
  if (cfg.permissionMode === "bypassPermissions") args.push("--always-approve");
  args.push("stdio");
  return args;
}

/**
 * Builds optional `session/new` `_meta` hints supported by Grok Build ACP v1.
 */
export function buildSessionMeta(rawConfig) {
  const cfg = normalizeConfig(rawConfig);
  const meta = {};
  if (cfg.permissionMode === "bypassPermissions") {
    meta.yoloMode = true;
  } else if (cfg.permissionMode === "auto") {
    meta.autoMode = true;
  }
  return Object.keys(meta).length ? meta : undefined;
}

/**
 * Fingerprint of settings that require restarting the underlying `grok`
 * host process. Model and reasoning effort switch live via
 * `session/set_config_option`, so they are intentionally excluded here.
 */
export function processFingerprint(rawConfig) {
  const cfg = normalizeConfig(rawConfig);
  return JSON.stringify([
    cfg.workspace.trim(),
    cfg.sandboxMode,
    cfg.permissionMode,
    cfg.disableWrite,
    cfg.disableShell,
    cfg.disableWebSearch,
    cfg.noSubagents,
    cfg.noPlan,
  ]);
}

/**
 * Extracts live models, per-model reasoning efforts, context windows, version,
 * and advertised slash commands from Grok Build's ACP `initialize` response.
 */
export function parseModelState(initResult) {
  const meta = isRecord(initResult?._meta) ? initResult._meta : {};
  const modelState = isRecord(meta.modelState) ? meta.modelState : {};
  const rawModels = Array.isArray(modelState.availableModels) ? modelState.availableModels : [];
  const models = rawModels
    .filter((m) => isRecord(m) && typeof m.modelId === "string" && m.modelId.trim())
    .map((m) => {
      const mMeta = isRecord(m._meta) ? m._meta : {};
      const efforts = Array.isArray(mMeta.reasoningEfforts)
        ? mMeta.reasoningEfforts
            .filter((e) => isRecord(e) && typeof (e.value ?? e.id) === "string")
            .map((e) => ({
              id: String(e.value ?? e.id).trim(),
              label: typeof e.label === "string" && e.label.trim() ? e.label.trim() : String(e.value ?? e.id).trim(),
              description: typeof e.description === "string" ? e.description : "",
              default: e.default === true,
            }))
        : [];
      return {
        id: m.modelId.trim(),
        label: typeof m.name === "string" && m.name.trim() ? m.name.trim() : m.modelId.trim(),
        description: typeof m.description === "string" ? m.description : "",
        contextTokens:
          typeof mMeta.totalContextTokens === "number" && Number.isFinite(mMeta.totalContextTokens)
            ? mMeta.totalContextTokens
            : undefined,
        supportsReasoningEffort: mMeta.supportsReasoningEffort === true,
        defaultEffort: typeof mMeta.reasoningEffort === "string" ? mMeta.reasoningEffort.trim() : "",
        efforts,
      };
    });

  const availableCommands = Array.isArray(meta.availableCommands)
    ? meta.availableCommands
        .map((c) => (typeof c?.name === "string" ? c.name.replace(/^\/+/, "").toLowerCase() : ""))
        .filter(Boolean)
    : [];

  return {
    version:
      (typeof meta.agentVersion === "string" && meta.agentVersion.trim()) ||
      (typeof initResult?.agentInfo?.version === "string" ? initResult.agentInfo.version.trim() : ""),
    currentModel: typeof modelState.currentModelId === "string" ? modelState.currentModelId.trim() : "",
    models,
    availableCommands,
    authMethods: Array.isArray(initResult?.authMethods) ? initResult.authMethods : [],
  };
}

export function parseSelectOption(configOptions, category) {
  if (!Array.isArray(configOptions)) return undefined;
  const select = configOptions.find(
    (opt) => isRecord(opt) && (opt.category === category || opt.id === category) && opt.type === "select",
  );
  if (!select || typeof select.id !== "string" || !Array.isArray(select.options)) return undefined;
  const flatten = (items) =>
    items.flatMap((entry) => {
      if (!isRecord(entry)) return [];
      if (Array.isArray(entry.options)) return flatten(entry.options);
      if (typeof entry.value !== "string" || !entry.value) return [];
      return [{ id: entry.value, label: typeof entry.name === "string" && entry.name ? entry.name : entry.value }];
    });
  return {
    id: select.id,
    category,
    current: typeof select.currentValue === "string" ? select.currentValue : "",
    choices: flatten(select.options),
  };
}

export function pickAllowOption(options, preferOnce = true) {
  if (!Array.isArray(options)) return undefined;
  const order = preferOnce ? ["allow_once", "allow_always"] : ["allow_always", "allow_once"];
  for (const kind of order) {
    const match = options.find((item) => isRecord(item) && item.kind === kind && typeof item.optionId === "string");
    if (match) return { outcome: "selected", optionId: match.optionId };
  }
  return undefined;
}

const EDIT_TOOL_RE = /\b(edit|write|patch|apply_patch|search_replace|strreplace|create_file|delete_file|delete|rename_file|editnotebook|notebook|fs_write)\b/i;
const SHELL_TOOL_RE = /\b(bash|shell|exec|execute|terminal|command|run_terminal_cmd|run_command)\b/i;
const READ_TOOL_RE = /\b(read|read_file|grep|glob|find|list|list_dir|ls|search|view|inspect|stat|readlints|web_search)\b/i;

/**
 * Decides how to answer an ACP `session/request_permission` prompt from Grok Build.
 * Buzz's own loopback MCP server tools (`buzz__*`) are always approved during an
 * active turn; hard disable toggles (`disableWrite`, `disableShell`) always deny;
 * edits and shell commands honor the agent's permission mode and local safety
 * toggles. Anything else fails closed (`cancelled`).
 */
export function decidePermission(params, policy) {
  if (!policy || policy.readOnly) return { outcome: "cancelled" };
  const allow = pickAllowOption(params?.options, true);
  if (!allow) return { outcome: "cancelled" };

  const toolCall = isRecord(params?.toolCall) ? params.toolCall : {};
  const title = typeof toolCall.title === "string" ? toolCall.title : "";
  const name = typeof toolCall.name === "string" ? toolCall.name : "";
  const kind = typeof toolCall.kind === "string" ? toolCall.kind.toLowerCase() : "";
  const label = `${name} ${title}`.trim();
  const buzzPrefix = policy.buzzServerName || "buzz";

  // Always allow calls to this session's Buzz MCP server.
  if (
    name.startsWith(`${buzzPrefix}__`) ||
    name.startsWith(`mcp__${buzzPrefix}__`) ||
    title.startsWith(`${buzzPrefix}: `) ||
    title.startsWith(`${buzzPrefix}__`)
  ) {
    return allow;
  }

  const isEdit = kind === "edit" || kind === "delete" || kind === "move" || EDIT_TOOL_RE.test(label);
  const isShell = kind === "execute" || SHELL_TOOL_RE.test(label);
  if (policy.disableWrite && isEdit) return { outcome: "cancelled" };
  if (policy.disableShell && isShell) return { outcome: "cancelled" };

  if (policy.permissionMode === "bypassPermissions") return allow;

  if (kind === "read" || (READ_TOOL_RE.test(label) && !isEdit && !isShell)) {
    return allow;
  }
  if (policy.permissionMode === "dontAsk") return { outcome: "cancelled" };
  if ((policy.permissionMode === "acceptEdits" || policy.allowEdits) && isEdit) {
    return allow;
  }
  if (policy.allowShell && isShell) {
    return allow;
  }
  return { outcome: "cancelled" };
}
