# ToolSnap × Gemini CLI

[Gemini CLI](https://github.com/google-gemini/gemini-cli) speaks MCP over
streamable HTTP, so ToolSnap connects with no local install.

## Connect (free tools, no account)

Add to `~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "toolsnap": {
      "httpUrl": "https://mcp.toolsnap.app/mcp"
    }
  }
}
```

Gemini CLI uses `httpUrl` for streamable-HTTP servers (`url` is for SSE). Next
session, `/mcp` lists the ToolSnap tools; the full catalog is reachable through
`tool_catalog` + `use_tool`.

## Authenticated (paid tools)

Add a header — Gemini CLI expands `$VAR` from the environment, so the key never
sits in the file:

```json
{
  "mcpServers": {
    "toolsnap": {
      "httpUrl": "https://mcp.toolsnap.app/mcp",
      "headers": { "Authorization": "Bearer $TOOLSNAP_KEY" }
    }
  }
}
```

Buy a key at <https://mcp.toolsnap.app/checkout>. For x402 (USDC on Base), point
`command`/`args` at the local [pay-proxy](../../README.md#paid-tools--connect-through-the-pay-proxy)
instead of `httpUrl`.

Leave `trust` at its default (`false`) so tool calls still confirm; ToolSnap's
free tools are read-only, but the paid ones settle real money per call.

## Or install the extension (one command)

The official ToolSnap extension bundles this MCP config plus a usage context
file:

```bash
gemini extensions install https://github.com/ToolSnap-app/toolsnap-gemini-extension
```

Source: <https://github.com/ToolSnap-app/toolsnap-gemini-extension> — also
listed in the [Gemini CLI extension gallery](https://geminicli.com/extensions/browse/)
(auto-discovered via the `gemini-cli-extension` topic).

## Files on your machine

The remote server cannot see your disk. To work with local PDFs, CSVs and
documents, run the local companion instead: the
[`toolsnap`](https://www.npmjs.com/package/toolsnap) package on npm (Node.js 20
or later). It reads files by path on your machine and forwards every other tool
to the server, so it takes the place of the remote connection.

**If you added ToolSnap to `settings.json`**, replace that `toolsnap` entry, with
one `--root` per folder it may read, and restart Gemini CLI:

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

**If you installed the extension**, turn off its connection and add the companion
under another name:

```json
{
  "mcp": { "excluded": ["toolsnap"] },
  "mcpServers": {
    "toolsnap-local": {
      "command": "npx",
      "args": ["-y", "toolsnap", "--root", "/Users/you/Documents/contracts"]
    }
  }
}
```

A server called `toolsnap` would be merged with the extension's: Gemini CLI keeps
the remote URL and never starts the companion. The extension's context file stays
loaded.

Online is the companion's default mode: an agent that can read local files and
also ask the server to fetch a URL could put what it read into that URL, and
`doc_find`, `doc_ask` and `doc_extract` with a local `path` send the document's
text to the server (never the file). For sensitive data, add `"--offline"` to
`args`: only the local tools, with no network connection of any kind. Folders,
limits, where your API key goes, Windows and other options:
[`local/README.md`](../../local/README.md).
