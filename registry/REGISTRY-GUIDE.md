# Registry guide: toolsnap-mcp

Updated: 2026-12-22. How to publish to the official MCP registry, and how the
other directories get their data. What each listing is checked for lives in
`registry/listings.json` and runs with `npx tsx scripts/listings-check.mts`.

The repository is public: `https://github.com/ToolSnap-app/toolsnap-mcp`.

---

## 1. Official MCP Registry

Entry: `app.toolsnap/toolsnap-mcp`. It feeds PulseMCP, the Glama connector and
many MCP clients. It declares the remote server (`remotes`) and the local
companion (`packages`, npm `toolsnap`), both from `server.json` at the root of
this repository.

### Before publishing

- Raise the top-level `version` of `server.json`: the registry refuses a
  version it already has. No script checks this one.
- If the npm package has a new version, `packages[0].version` must name one that
  is already public on npm. `local/version-check.mjs` checks that it agrees with
  `local/package.json` and `local/version.ts`.
- The npm package must carry `"mcpName": "app.toolsnap/toolsnap-mcp"`
  (`local/package.json`): the registry looks for it.
- `mcp-publisher validate` checks `server.json` without publishing.

### Publish

`registry-key.pem` is an Ed25519 private key. It is in `.gitignore`: never
commit it, print it or paste it anywhere. Only the person who holds it runs
these commands, from the folder that has both `registry-key.pem` and
`server.json`:

```bash
mcp-publisher login http --domain toolsnap.app --private-key "$(openssl pkey -in registry-key.pem -outform DER | tail -c 32 | xxd -p -c 64)"
```

```bash
mcp-publisher publish
```

The key is the last 32 bytes of the DER file, as 64 hexadecimal characters. An
older version of this guide cut it out of `openssl pkey -text` with `grep -A3`.
That breaks with OpenSSL 4, which prints 16 bytes per line instead of 15, so
the `pub:` line got into the key.

### Check

```bash
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=app.toolsnap/toolsnap-mcp"
```

### Install `mcp-publisher`

```bash
curl -L "https://github.com/modelcontextprotocol/registry/releases/latest/download/mcp-publisher_$(uname -s | tr '[:upper:]' '[:lower:]')_$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/').tar.gz" | tar xz mcp-publisher && sudo mv mcp-publisher /usr/local/bin/
```

### Only to replace the key

The registry trusts the public key served at
`https://toolsnap.app/.well-known/mcp-registry-auth`, a file of the
`utility-websites` repository (`public/.well-known/mcp-registry-auth`).

```bash
openssl genpkey -algorithm Ed25519 -out registry-key.pem
echo "v=MCPv1; k=ed25519; p=$(openssl pkey -in registry-key.pem -pubout -outform DER | tail -c 32 | base64)"
```

Put that line in the file, deploy it, and then log in again.

---

## 2. Glama

Two separate listings:

- [Server](https://glama.ai/mcp/servers/ToolSnap-app/toolsnap-mcp): reads this
  repository (`README.md` and `glama.json`) and is edited in its `/admin` page.
  Reference texts in `registry/glama-submission.md`. Glama builds with
  `pnpm install` and `pnpm run start`; CI runs the same two commands.
- [Connector](https://glama.ai/mcp/connectors/app.toolsnap/toolsnap-mcp): fed by
  the official registry.

## 3. PulseMCP

Reads the official registry on its own. Nothing to send.

## 4. ClawHub

Publishes `skills/toolsnap/SKILL.md`. When its `version` changes:

```bash
npx clawhub publish skills/toolsnap --slug toolsnap --version X.Y.Z --source-repo ToolSnap-app/toolsnap-mcp --source-commit <sha>
```

## 5. Smithery: closed as a platform (2026-10-31)

Smithery shut down its MCP proxy (run.tools, server.smithery.ai), its API, its
accounts and its CLI on 2026-10-31 (https://smithery.ai/future). It is now a
public registry without a proxy, run by Arcade.dev, and listings can no longer
be created or edited. Ours (`icosaedro/toolsnap-mcp`) still announces the
run.tools endpoint; the correction to `https://mcp.toolsnap.app/mcp` was
requested by email.

## 6. x402 Bazaar (Coinbase CDP)

No form. A resource is listed after a payment settled through the CDP
facilitator with the `bazaar` extension
(https://docs.cdp.coinbase.com/x402/seller/get-discovered).

## 7. Pull requests in lists we do not own

awesome-x402, Docker MCP Catalog, Hermes, mcp.so and others: their pull requests
and issues are in `registry/listings.json`.
