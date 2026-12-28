# vscode-browser-copilot

A VS Code extension that adds a **Browser Copilot** chat tab to the bottom panel (alongside Terminal), forwarding prompts over SSH to a remote [ACP (Agent Client Protocol)](https://agentclientprotocol.com) agent while exposing VS Code's Integrated Browser to the agent via a reverse-tunneled MCP server.

## Problem It Solves

Driving VS Code's Integrated Browser from an AI agent hits three practical walls with existing MCP bridges (such as `thimo.integrated-browser-mcp` and `theozhao.vscode-browser-bridge`):

1. **Cross-host split & multi-window discovery:** When VS Code runs on a local machine (Host A) and the agent runs on a remote host (Host B) over plain SSH — without relying on VS Code Remote-SSH — local localhost/stdio bridges like `thimo.integrated-browser-mcp` are unreachable from Host B, while workspace-side bridges like `theozhao.vscode-browser-bridge` depend on VS Code Remote-SSH RPC and still leave multiple windows needing manual routing.
2. **Copilot / `lm.tools` lock-in:** Bridges built on VS Code's built-in browser chat tools (`vscode.lm.tools`, e.g. `theozhao.vscode-browser-bridge`) stop working when GitHub Copilot / AI features are disabled, require manual tab sharing, and trigger modal confirmation dialogs.
3. **No built-in chat UI:** Both are MCP bridges only; they still require a separate chat client wired up manually.

**How `vscode-browser-copilot` solves this:**
- **Inverts control over a single SSH connection:** Each VS Code window starts an ephemeral loopback HTTP MCP server (with a per-session Bearer token), opens `ssh -T -R 127.0.0.1:<R>:127.0.0.1:<L> <remoteHost> ... <acp-agent-cmd>`, and passes `http://127.0.0.1:<R>/mcp` directly into ACP `session/new`. Multiple windows stay isolated with zero global MCP config, no stdio shim, and no Remote-SSH dependency.
- **Uses VS Code's native proposed `browser` API directly:** Wraps `vscode.window.browserTabs`, `activeBrowserTab`, `openBrowserTab`, `tab.close()`, and `tab.startCDPSession()` into MCP tools — works on already-open tabs with Copilot disabled and no confirmation popups.

## Architecture

```text
Integrated Browser ──(native proposed browser API)──► Browser Copilot (UI host)
                                                        │                     ▲
                                           SSH stdio    │                     │ SSH reverse tunnel (-R)
                                       (ACP JSON-RPC)   ▼                     │ (remote 127.0.0.1:R → local 127.0.0.1:L)
                                                  Remote host (e.g. nas)      │
                                                  ACP agent ──(HTTP POST /mcp)┘
```

### Exposed Browser MCP Tools (`vscode-browser`)
- `list_browser_tabs`, `open_browser_tab`, `close_browser_tab`, `navigate_browser_tab`
- `read_browser_tab`, `eval_in_browser_tab`, `click_in_browser_tab`, `type_in_browser_tab`
- `screenshot_browser_tab`, `cdp_send`

## Setup

### Prerequisites
- VS Code `>= 1.112.0` (with Integrated Browser support) on the local host.
- Non-interactive SSH access (`BatchMode=yes`, key-based auth) to your remote host, with `AllowTcpForwarding` enabled on `sshd`.
- An ACP-compatible agent installed and authenticated on the remote host (checked on `$PATH` and `$HOME/.local/bin`).

### 1. Build & Install
```bash
npm install
npm run compile
npm run package
code --install-extension vscode-browser-copilot-*.vsix --force
```

### 2. Enable the Proposed `browser` API
Open `Preferences: Configure Runtime Arguments` (`~/.vscode/argv.json`), add the extension ID, and **fully restart VS Code**:

```json
{
  "enable-proposed-api": [
    "siling.vscode-browser-copilot"
  ]
}
```

### 3. Use
- Open the **Browser Copilot** tab in the bottom panel (next to Terminal).
- Click `+` in the panel header or the top **Sessions** tab bar (or run `/new`) to open multiple independent chat tabs; switching between tabs keeps ongoing turns running in the background (with live spinner, unread, and permission-needed indicators). Use `Cmd+Shift+[` / `Cmd+Shift+]` (macOS) or `Ctrl+PageUp` / `Ctrl+PageDown` (Windows/Linux) while focused in Browser Copilot, `Alt+1`–`Alt+9`, or the **Next/Previous Chat Tab** commands to switch tabs, and `Cmd+W` (macOS) or `Ctrl+W` (Windows/Linux) to close the current tab.
- Type a prompt to chat with your remote ACP agent, or type `/` to open the slash command menu:
  - `/new` — open a new session tab
  - `/provider` — switch between ACP backend providers configured in `browserCopilot.remoteAcpCommands` (per tab)
  - `/model` — switch ACP model
  - `/effort` — adjust thinking / reasoning effort for the active model
  - `/resume` — pull and resume a remote session for the active ACP provider via ACP `session/list` + `session/load` / `session/resume` (sessions open in another tab jump straight to that tab; sessions open in another VS Code window are locked)
  - `/clear` — reset the current tab to a fresh session
- Press `/` while focus is in the chat history to jump back to the prompt input.

## Settings

Configure under VS Code Settings (`browserCopilot.*`):

| Setting | Default | Description |
| --- | --- | --- |
| `browserCopilot.remoteHost` | `"nas"` | SSH host destination (from `~/.ssh/config` or `user@host`) where the remote ACP agent runs. |
| `browserCopilot.remoteAcpCommands` | *(see Settings)* | Named remote ACP agent commands as `name`: `command` key-value pairs (executed verbatim without appending flags; `$HOME/.local/bin` is auto-prepended to `PATH`). The first entry is used by default; switch between entries with `/provider`. |
| `browserCopilot.remoteCwd` | `""` | Working directory on the remote host. Empty uses the active Remote-SSH workspace folder (if matching `remoteHost`) or remote `$HOME`. |
| `browserCopilot.remoteMcpPort` | `0` | Remote loopback port for the SSH reverse tunnel (`0` lets `sshd` auto-allocate a free port). |
| `browserCopilot.sshArgs` | `[]` | Extra arguments passed to `ssh` (e.g. `["-p", "2222"]`). |
| `browserCopilot.model` | `""` | Optional default ACP model ID for new sessions (leave empty for server default). |
| `browserCopilot.expandThinkingByDefault` | `true` | Expand Thinking blocks by default in the Browser Copilot chat panel. |
