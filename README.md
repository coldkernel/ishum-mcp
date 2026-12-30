# Ishum MCP

Ishum MCP is a local, read-only connector that lets an MCP client retrieve a fix brief you temporarily share from the Ishum owner dashboard. It supports Codex, Claude Code, Cursor, and Google Antigravity on macOS and Linux. It requires Node.js 22 or newer and the local Ishum service for brief retrieval.

## Install from an agent

Paste the following into your coding agent.

> Install Ishum MCP from https://github.com/coldkernel/ishum-mcp.git at tag v1.0.0. Use a persistent directory in my home folder outside any workspace, such as ~/.local/share/ishum-mcp. If the directory exists, verify that it is the requested checkout at v1.0.0 before using it. Leave a different or modified checkout intact and report what you found. Review the installer, server, and lockfile, then run `npm ci --ignore-scripts`. Run `node install.mjs --client auto --dry-run` to check the plan, then `node install.mjs --client auto` to configure the detected clients. Preserve my existing MCP servers. Report the client configuration results. Once this client reloads its MCP configuration, call `get_ishum_status` on the `ishum` server to verify the connection.

To target specific clients, replace `auto` with `codex`, `claude`, `cursor`, `antigravity`, or a comma-separated list such as `codex,claude`. Use `all` to configure all four explicitly. Auto-detection checks executable names, existing client configuration or state, and standard macOS app locations.

## Install from a terminal

These commands install from a fresh checkout. Review the installer, server, and lockfile before running the second block.

```sh
mkdir -p "$HOME/.local/share" &&
  git clone --branch v1.0.0 --depth 1 https://github.com/coldkernel/ishum-mcp.git "$HOME/.local/share/ishum-mcp"
```

```sh
cd "$HOME/.local/share/ishum-mcp" &&
  npm ci --ignore-scripts &&
  node install.mjs --client auto --dry-run &&
  node install.mjs --client auto
```

The installer registers `ishum` as a local stdio server with absolute paths to Node and `server.mjs`. Keep the checkout in place after registering it. Reload MCP configuration or restart the selected client after installation.

| Client | User configuration | Reference |
| --- | --- | --- |
| Codex | `~/.codex/config.toml`, or `$CODEX_HOME/config.toml` | [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli), [Codex environment variables](https://learn.chatgpt.com/docs/config-file/environment-variables) |
| Claude Code | `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json` | [Claude Code user scope](https://code.claude.com/docs/en/mcp#user-scope), [Claude Code SDK configuration](https://code.claude.com/docs/en/agent-sdk/claude-code-features#what-settingsources-does-not-control) |
| Cursor | `~/.cursor/mcp.json` | [Cursor MCP](https://cursor.com/guides/coding-agent-mcp) |
| Antigravity App, IDE, and CLI | `~/.gemini/config/mcp_config.json` | [Antigravity MCP](https://antigravity.google/docs/mcp/) |

Re-running the installer on the same checkout reports an existing matching entry. A conflicting `ishum` entry or malformed configuration stops installation before any selected config is written. Each file update is atomic and keeps the existing entries and settings. The installer refuses configuration files that are symbolic links and Codex files whose TOML layout cannot accept an appended MCP table. Review those configurations in the client before adding the entry.

## Share a fix brief

1. With the local Ishum service running, open an incident in the Ishum owner dashboard and select **Share with agent**.
2. In your MCP client, call `ishum` → `get_ishum_status` to check the connection and local share availability.
3. Call `ishum` → `get_fix_brief` to retrieve the current shared brief. Review the source and proposed changes before acting on them.
4. To withdraw access before the share expires, select **Stop sharing** in Ishum.

Registered MCP clients under your operating system user account share the same selection. Each registered client can retrieve it until it expires or you stop sharing. Use `--client` with a single client name if you only want that client set up for access.

`get_ishum_status` checks the local grant file. `get_fix_brief` calls the local Ishum service over loopback to enforce access and retrieve the brief.

## Tests

```sh
npm ci --ignore-scripts
npm test
```

Installer tests use temporary home directories.

[MIT license](LICENSE)
