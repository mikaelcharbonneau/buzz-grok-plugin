# Grok Build for Buzz

<p><img src="icon.png" alt="Grok Build for Buzz icon" width="96" height="96" /></p>

Run local [Grok Build](https://x.ai) agents in [Buzz](https://buzz.xyz) Desktop over native ACP v1 (`grok agent --no-leader stdio`) using your Grok login or `XAI_API_KEY`—with **no third-party ACP adapter** required.

> Independent community plugin (`io.github.mikaelcharbonneau.grok-build`). Not affiliated with, sponsored by, or endorsed by xAI/SpaceXAI or Block.

## Features

- **Native `grok agent --no-leader stdio` (zero extra adapters):** Talks directly to Grok Build over ACP v1 JSON-RPC 2.0, keeping each agent isolated in-process so OS sandboxing is enforced.
- **Grok login or `XAI_API_KEY`:** Uses your cached `grok login` / `grok login --device-code` session automatically, or forwards `XAI_API_KEY` from Buzz’s per-agent **Environment variables** (`agentEnv: true`).
- **Live model & per-model effort discovery:** Reads available models, context windows, and per-model allowed reasoning efforts directly from `grok`'s ACP `initialize` `_meta.modelState` (works even before signing in!) and updates both live via `session/set_config_option`.
- **Full Buzz MCP tools:** Passes Buzz’s loopback HTTP MCP server (`buzz__*`) to every Grok Build session so the agent can read threads, search channels, edit canvases, manage memory, and reply under its own Nostr identity (with duplicate-reply suppression for `send`, `reply_in_subthread`, etc.).
- **Inline images & text attachments:** Forwards Buzz chat images (`image/png`, `image/jpeg`, `image/webp`, `image/gif`, `image/bmp`) and small UTF-8 text attachments inline alongside saved disk paths.
- **Session controls, Activity & Usage:** Supports **Stop** (`session/cancel`), **Compact** (`/compact`), **New session**, persistent conversation resume (`session/resume` / `session/load` with graceful fallback and transcript notice), clean `session/close` teardown, Buzz **Attention** timers/watches, live + saved **Activity** transcripts (including plan entries and setup phases), and **Usage** tracking from Grok’s `_meta.usage` and `usage_update` telemetry.
- **Kernel-enforced OS sandbox & safety controls:** Passes Grok Build’s top-level flags **before** `agent --no-leader stdio`:
  - `--sandbox`: `workspace` (default, macOS Seatbelt / Linux Landlock), `read-only`, `strict`, `devbox`, or `off`.
  - `--permission-mode`: `default`, `acceptEdits`, `auto`, `dontAsk`, `bypassPermissions` (`--always-approve` + `_meta.yoloMode`), or `plan`.
  - Tool & feature guardrails: `--deny Edit` (read-only), `--deny Bash` (no shell), `--disable-web-search`, `--no-subagents`, and `--no-plan`.

## Requirements

- **Buzz Desktop** `1.0.21+` (`1.0.22+` recommended for full `agent-env` forwarding).
- **Grok Build CLI** on Buzz Desktop’s `PATH` (verified with `grok 1.0.78`):
  ```sh
  curl -fsSL https://x.ai/cli/install.sh | bash
  grok --version
  grok login          # or: grok login --device-code
  ```
  Alternatively, set `XAI_API_KEY` in the agent’s Buzz **Environment variables** tab.

## Installation

### From GitHub or the Community Marketplace

1. Open **Buzz Desktop** → **Settings → Plugins → Community Marketplace** and install **Grok Build** (or open **Settings → Plugins → Manage plugins → Add → Git repository**).
2. If adding directly from Git, enter `https://github.com/mikaelcharbonneau/buzz-grok-plugin`, branch `main`, Folder blank.
3. Click **Find**, review the requested process, file, and MCP access, and install + enable **Grok Build**.

### From a local checkout

1. Open **Buzz Desktop** → **Settings → Plugins → Manage plugins → Add → Browse**.
2. Select this repository root folder (contains `manifest.json` and built `plugin.js`).
3. Review the declared `grok` process, file, and MCP access, then install and enable **Grok Build**.

## Verifying & updating the marketplace listing

1. Run the local check suite:
   ```sh
   npm run check
   npm run test:live
   ```
2. Run the official [`block/buzz-plugins`](https://github.com/block/buzz-plugins) checker against your checkout:
   ```sh
   pnpm run check-plugin /path/to/buzz-grok-plugin
   ```
3. Listing line in `block/buzz-plugins/sources.txt`:
   ```text
   https://github.com/mikaelcharbonneau/buzz-grok-plugin main
   ```

## Security & permissions

- Buzz plugins run unsandboxed inside Buzz Desktop; this plugin declares only the minimum host surface (`processes: [{ id: "grok", program: "grok", agentEnv: true }]`, `files: true`, `mcp: true`) with zero network origins and zero arbitrary shell commands.
- `manifest.json` omits fixed leading `args` specifically so Grok Build’s top-level `--sandbox`, `--permission-mode`, `--deny`, `--disable-web-search`, `--no-subagents`, and `--no-plan` flags can be placed before `agent --no-leader stdio` (required by the `grok` CLI).
- Grok Build executes tools inside its own process on your computer, so Buzz’s **Protected agent** mode is not supported.
- **OS sandbox** defaults to **Workspace** (Seatbelt on macOS / Landlock on Linux), **Permission mode** defaults to **Ask**, and **Accept workspace edits** / **Allow shell commands** default to **off**.

## Development

Zero external runtime or build dependencies (Node.js 22+ only):

```sh
npm run build      # bundles src/*.js -> plugin.js
npm test           # runs unit tests + faithful ACP v1 protocol E2E tests
npm run test:live  # runs live checks against local `grok agent --no-leader stdio`
npm run check      # build + unit/protocol tests + Buzz static audit check
```

## License

MIT — see [LICENSE](./LICENSE).
