// Line-delimited JSON-RPC 2.0 ACP v1 client for Grok Build (`grok agent stdio`).

import {
  CapacityError,
  CleanupError,
  GrokError,
  ModelUnavailableError,
  SignedOutError,
  decidePermission,
  isRecord,
} from "./config.js";

export const SETUP_TIMEOUT_MS = 45_000;
export const TURN_TIMEOUT_MS = 30 * 60_000;
const CLOSE_SESSION_TIMEOUT_MS = 2_000;
const STOP_TIMEOUT_MS = 5_000;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_CHARS = 4_000;

const HOST_LIMIT_MESSAGES = new Set([
  "Too many plugin processes running",
  "Too many processes are running",
  "Too many MCP servers running",
]);

const ACP_CLIENT_INFO = Object.freeze({
  protocolVersion: 1,
  clientCapabilities: {},
  clientInfo: { name: "buzz-grok-build", version: "0.1.0" },
});

function isAuthFailure(code, message) {
  if (code === -32000) return true;
  return /\b(unauthenticated|authentication required|not signed in|no auth method|login required|expired token|requires a grok subscription)\b/i.test(
    String(message ?? ""),
  );
}

function isModelFailure(message) {
  return /\b(unknown model|model .* not found|unsupported model|model unavailable|invalid model)\b/i.test(
    String(message ?? ""),
  );
}

export class GrokAcpClient {
  constructor(host, handlers = {}) {
    this.host = host;
    this.handlers = handlers;
    this.process = null;
    this.exited = Promise.resolve(null);
    this.hasExited = false;
    this.failure = null;
    this.closing = null;
    this.buffer = "";
    this.stderr = "";
    this.nextId = 0;
    this.calls = new Map();
    this.promptId = undefined;
    this.promptEnded = undefined;
    this.endPrompt = undefined;
    this.capabilities = {};
    this.agentInfo = {};
    this.initResult = null;
  }

  get promptPending() {
    return this.promptId !== undefined && this.calls.has(this.promptId);
  }

  async spawnGrok(options, signal, envAgent) {
    try {
      return await this.host.spawn("grok", {
        ...options,
        secrets: ["agent-env"],
        ...(envAgent && { envAgent }),
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (
        error?.name === "AbortError" ||
        (error?.message ?? error) !== "That secret is not available to this process"
      ) {
        throw error;
      }
      // Buzz 1.0.21 compatibility: retry without agent-env secret grant.
      return this.host.spawn("grok", options);
    }
  }

  async open(cwd, args, signal, { envAgent, makeRoom } = {}) {
    signal?.throwIfAborted();
    try {
      const spawning = this.spawnGrok(
        {
          cwd,
          args,
          ...(makeRoom && { makeRoom }),
          onStdout: (chunk) => this.receive(chunk),
          onStderr: (chunk) => this.appendStderr(chunk),
        },
        signal,
        envAgent,
      );
      this.process = await new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          reject(signal.reason);
          void spawning.then((late) => late.kill().catch(() => {})).catch(() => {});
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        spawning.then(
          (proc) => {
            signal?.removeEventListener("abort", onAbort);
            if (settled) {
              void proc.kill().catch(() => {});
              return;
            }
            settled = true;
            resolve(proc);
          },
          (err) => {
            signal?.removeEventListener("abort", onAbort);
            if (settled) return;
            settled = true;
            reject(err);
          },
        );
      });
    } catch (error) {
      signal?.throwIfAborted();
      const msg = error?.message ?? String(error);
      if (HOST_LIMIT_MESSAGES.has(msg)) throw new CapacityError(msg);
      if (/os error [23]\b|no such file|not found|cannot find the path|enoent/i.test(msg)) {
        throw new GrokError(
          "Grok Build (`grok`) was not found on Buzz Desktop's PATH. Install Grok Build and restart Buzz.",
        );
      }
      throw new GrokError("Buzz could not start Grok Build (`grok agent stdio`). Check that `grok` works in a terminal.");
    }

    this.exited = this.process.exited;
    void this.exited.then(
      (code) => {
        this.hasExited = true;
        const hint = this.stderr.trim().split("\n").at(-1) || "";
        const text =
          code === 126 || code === 127
            ? "Grok Build (`grok`) was not found or could not be executed on Buzz Desktop's PATH."
            : /unrecognized subcommand|unexpected argument/i.test(hint)
              ? `Grok Build rejected a launch flag: ${hint.slice(0, 160)}`
              : /custom sandbox profile .* not found/i.test(this.stderr)
                ? "Grok Build could not find the selected sandbox profile."
                : "Grok Build exited before finishing the request. Check `grok --version` and `grok login` in a terminal.";
        this.fail(new GrokError(text));
      },
      () => this.fail(new GrokError("The Grok Build connection closed unexpectedly.")),
    );
  }

  appendStderr(chunk) {
    if (typeof chunk !== "string" || !chunk) return;
    this.stderr = (this.stderr + chunk).slice(-MAX_STDERR_CHARS);
  }

  fail(error) {
    if (this.failure) return;
    this.failure = error;
    for (const call of this.calls.values()) call.reject(error);
    this.calls.clear();
    this.endPrompt?.();
    this.handlers.onClose?.(error);
  }

  receive(chunk) {
    if (this.failure || typeof chunk !== "string") return;
    this.buffer += chunk;
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl > MAX_FRAME_BYTES || (nl < 0 && this.buffer.length > MAX_FRAME_BYTES)) {
        this.fail(new GrokError("Grok Build sent an ACP frame larger than Buzz can process."));
        return;
      }
      if (nl < 0) return;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(msg) || msg.jsonrpc !== "2.0") continue;
      this.dispatch(msg);
    }
  }

  dispatch(msg) {
    if (msg.method && msg.id != null) {
      if (msg.method === "session/request_permission") {
        this.handlePermission(msg.id, msg.params);
      } else {
        void this.write({
          id: msg.id,
          error: { code: -32601, message: `Unsupported ACP client method: ${String(msg.method)}` },
        }).catch((err) => this.fail(err));
      }
      return;
    }
    if (msg.method === "session/update") {
      this.handlers.onUpdate?.(msg.params);
      return;
    }
    if (typeof msg.method === "string" && msg.method.startsWith("_x.ai/")) {
      this.handlers.onExtension?.(msg.method, msg.params);
      return;
    }
    if (msg.id != null) {
      if (this.promptId === msg.id) this.endPrompt?.();
      const pending = this.calls.get(msg.id);
      this.calls.delete(msg.id);
      if (!pending) return;
      if (msg.error) {
        pending.reject(this.classifyRpcError(pending.method, msg.error, pending.meta));
      } else {
        pending.resolve(msg.result);
      }
    }
  }

  handlePermission(id, params) {
    const activePromptId = this.promptId;
    let outcome;
    if (!this.promptPending) {
      outcome = { outcome: "cancelled" };
    } else if (typeof this.handlers.onPermission === "function") {
      outcome = this.handlers.onPermission(params);
    } else {
      outcome = decidePermission(params, { readOnly: true });
    }
    if (this.failure || this.hasExited) return;
    if (this.promptId !== activePromptId || !this.promptPending) {
      outcome = { outcome: "cancelled" };
    }
    void this.write({ id, result: { outcome } }).catch((err) => this.fail(err));
  }

  classifyRpcError(method, error, meta = {}) {
    const code = typeof error?.code === "number" ? error.code : undefined;
    const rawMsg = [error?.message, typeof error?.data === "string" ? error.data : ""].filter(Boolean).join(": ");
    if (isAuthFailure(code, rawMsg)) {
      return new SignedOutError();
    }
    if (meta.model && isModelFailure(rawMsg)) {
      return new ModelUnavailableError(meta.model);
    }
    if (method === "session/load" || method === "session/resume") {
      return new GrokError("Grok Build could not resume the saved session.");
    }
    if (method === "session/set_config_option" || method === "session/set_model") {
      return new GrokError(`Grok Build could not apply the selected ${meta.label ?? "setting"}.`);
    }
    return new GrokError(`Grok Build could not complete ${method}. Check Grok Build in a terminal and retry.`);
  }

  async write(payload) {
    if (this.failure) throw this.failure;
    if (!this.process) throw new GrokError("Grok Build process is not running.");
    try {
      await this.process.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
    } catch {
      throw new GrokError("Buzz could not send a message to Grok Build.");
    }
  }

  async request(method, params, signal, timeoutMs = SETUP_TIMEOUT_MS, meta = {}) {
    signal?.throwIfAborted();
    if (this.failure) throw this.failure;
    const id = ++this.nextId;
    if (method === "session/prompt") {
      this.promptId = id;
      this.promptEnded = new Promise((resolve) => {
        this.endPrompt = () => {
          this.promptId = undefined;
          this.endPrompt = undefined;
          resolve();
        };
      });
    }
    let timer;
    let onAbort;
    try {
      return await new Promise((resolve, reject) => {
        this.calls.set(id, { method, resolve, reject, meta });
        onAbort = () => reject(signal.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            reject(new GrokError(`Grok Build timed out waiting for ${method}.`));
          }, timeoutMs);
        }
        void this.write({ id, method, params }).catch(reject);
      });
    } finally {
      this.calls.delete(id);
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  async initialize(signal) {
    const result = await this.request("initialize", ACP_CLIENT_INFO, signal, SETUP_TIMEOUT_MS);
    if (result?.protocolVersion !== 1) {
      throw new GrokError("Grok Build did not negotiate ACP v1. Update Grok Build and retry.");
    }
    if (result?.agentCapabilities?.mcpCapabilities?.http !== true) {
      throw new GrokError("This Grok Build version does not advertise HTTP MCP support required for Buzz tools.");
    }
    this.capabilities = isRecord(result.agentCapabilities) ? result.agentCapabilities : {};
    this.agentInfo = isRecord(result.agentInfo) ? result.agentInfo : {};
    this.initResult = result;
    return result;
  }

  newSession(cwd, mcpServers, signal, meta) {
    const params = { cwd, mcpServers, ...(meta ? { _meta: meta } : {}) };
    return this.request("session/new", params, signal, SETUP_TIMEOUT_MS);
  }

  resumeSession(sessionId, cwd, mcpServers, signal) {
    return this.request("session/resume", { sessionId, cwd, mcpServers }, signal, SETUP_TIMEOUT_MS);
  }

  loadSession(sessionId, cwd, mcpServers, signal) {
    return this.request("session/load", { sessionId, cwd, mcpServers }, signal, SETUP_TIMEOUT_MS);
  }

  async closeSession(sessionId) {
    if (!sessionId || this.failure || this.hasExited) return;
    if (!isRecord(this.capabilities?.sessionCapabilities?.close)) return;
    try {
      await this.request("session/close", { sessionId }, undefined, CLOSE_SESSION_TIMEOUT_MS);
    } catch {
      // Best-effort flush before killing the child process.
    }
  }

  setConfigOption(sessionId, configId, value, signal, meta = {}) {
    return this.request(
      "session/set_config_option",
      { sessionId, configId, value },
      signal,
      SETUP_TIMEOUT_MS,
      meta,
    );
  }

  prompt(sessionId, blocks, signal, meta = {}) {
    return this.request(
      "session/prompt",
      { sessionId, prompt: blocks },
      signal,
      TURN_TIMEOUT_MS,
      meta,
    );
  }

  async cancel(sessionId) {
    if (!sessionId || this.failure || this.hasExited) return;
    let timer;
    try {
      await Promise.race([
        this.write({ method: "session/cancel", params: { sessionId } }).then(() =>
          Promise.race([this.exited, this.promptEnded ?? this.exited]),
        ),
        new Promise((resolve) => {
          timer = setTimeout(resolve, STOP_TIMEOUT_MS);
        }),
      ]);
    } catch {
      // Ignore write failures during shutdown.
    } finally {
      clearTimeout(timer);
    }
  }

  async close() {
    if (!this.process || this.hasExited) return;
    this.closing ??= this.terminate().finally(() => {
      this.closing = null;
    });
    await this.closing;
  }

  async terminate() {
    this.fail(new GrokError("The Grok Build session was closed."));
    const err = new CleanupError();
    let timer;
    try {
      await Promise.race([
        this.exited,
        this.process.kill().then(() => this.exited),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(err), STOP_TIMEOUT_MS);
        }),
      ]);
    } catch {
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}
