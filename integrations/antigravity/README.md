# ToolSnap × Google Antigravity

[Antigravity](https://antigravity.google) is Google's successor to Gemini CLI —
Gemini CLI stopped serving individual/free/Pro/Ultra accounts on 2026-06-18;
Antigravity (Antigravity 2.0, Antigravity IDE, Antigravity CLI `agy`) is where
that traffic moved. It speaks MCP, with its own config format.

## Connect (free tools, no account)

Antigravity uses **`serverUrl`**, not `url`/`httpUrl` (those are the legacy
Gemini CLI field names and are rejected here). Add to the MCP config:

```json
{
  "mcpServers": {
    "toolsnap": {
      "serverUrl": "https://mcp.toolsnap.app/mcp"
    }
  }
}
```

- **Antigravity CLI** — global: `~/.gemini/config/mcp_config.json`, or per-project: `.agents/mcp_config.json`.
- **Antigravity 2.0 / IDE** — same file, editable via Settings → Customizations → Installed MCP Servers → *View raw config*, or the MCP Store's *Add Custom* flow.

## Authenticated (paid tools)

```json
{
  "mcpServers": {
    "toolsnap": {
      "serverUrl": "https://mcp.toolsnap.app/mcp",
      "headers": { "Authorization": "Bearer sk_live_..." }
    }
  }
}
```

Buy a key at <https://mcp.toolsnap.app/checkout>. For x402 (USDC on Base), use
`command`/`args` to point at the local
[pay-proxy](../../README.md#paid-tools--connect-through-the-pay-proxy) instead
of `serverUrl`.

## Or install the plugin

The official ToolSnap plugin bundles the same config as a one-step install:

```bash
git clone https://github.com/ToolSnap-app/toolsnap-antigravity-plugin ~/.gemini/antigravity-cli/plugins/toolsnap
agy plugin install ~/.gemini/antigravity-cli/plugins/toolsnap
```

Source: <https://github.com/ToolSnap-app/toolsnap-antigravity-plugin>.

## Files on your machine

The remote server cannot see your disk. To work with local PDFs, CSVs and
documents, run the local companion instead: the
[`toolsnap`](https://www.npmjs.com/package/toolsnap) package on npm (Node.js 20
or later). It reads files by path on your machine and forwards every other tool
to the server, so it takes the place of the remote connection.

**If you added ToolSnap to `mcp_config.json`**, replace that `toolsnap` entry,
with one `--root` per folder it may read, and restart Antigravity:

```json
{
  "mcpServers": {
    "toolsnap": {
      "command": "npx",
      "args": ["-y", "toolsnap", "--root", "/Users/you/Documents/contracts"]
    }
  }
}
```

**If you installed the plugin**, add the companion as `toolsnap_toolsnap`, the
name Antigravity gives the plugin's server, so that it replaces the remote
connection instead of running next to it:

```bash
agy mcp add toolsnap_toolsnap -- npx -y toolsnap --root ~/Documents/contracts
```

Or write the entry above under that name in `~/.gemini/config/mcp_config.json`.
The plugin's rule stays active. To go back to the remote connection, run
`agy mcp remove toolsnap_toolsnap` and restart. **Disable** in `/mcp` is not
enough: in Antigravity CLI 1.6.2 it leaves a plugin's server connected.

Online is the companion's default mode: an agent that can read local files and
also ask the server to fetch a URL could put what it read into that URL, and
`doc_find`, `doc_ask` and `doc_extract` with a local `path` send the document's
text to the server (never the file). For sensitive data, add `"--offline"` to
`args`: only the local tools, with no network connection of any kind. Folders,
limits, where your API key goes, Windows and other options:
[`local/README.md`](../../local/README.md).

## Migrating from Gemini CLI

If you already had the [ToolSnap Gemini CLI extension](../gemini-cli/README.md)
installed, Antigravity's first-launch onboarding detects it and offers to
auto-convert it to a native plugin — no action needed. Manual conversion is
also available via the CLI's extension-import command if onboarding was
skipped.
