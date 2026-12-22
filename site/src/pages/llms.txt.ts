import type { APIContext } from 'astro';
import toolsData from '../data/tools.json';

// https://mcp.toolsnap.app/llms.txt (format: llmstxt.org). Static: built with
// the site, so the counts come from the live registry like every other page,
// and served as an asset without running the Worker. SKILL.md (src/index.ts)
// is the file with instructions; this one is the map.
const REPO = 'https://github.com/ToolSnap-app/toolsnap-mcp';

export function GET(context: APIContext) {
  const url = (path: string) => new URL(path, context.site).href;

  const body = `# ToolSnap MCP

> ${toolsData.total} tools for AI agents through one MCP connection: web extraction, SEO, documents, data and images. ${toolsData.free} are free, with no account. Tools return the answer, not the page or the file, so the raw content stays out of the agent's context.

There are two ways to connect. Use one or the other, not both:

- Remote (nothing to install): Streamable HTTP at ${url('/mcp')}
- Local companion (for files on your machine): \`npx -y toolsnap\`, an MCP server over stdio that needs Node.js 20 or later. PDF, CSV, JSON, HTML and document search tools read local files on that machine, and every other tool is forwarded to the remote server.

The companion has two modes. Online is the default: an agent that reads local files and can also ask the server to fetch a URL can put what it read into that URL. With \`--offline\` there are only local tools and no network connection of any kind: use it for sensitive data.

## Start here

- [SKILL.md](${url('/SKILL.md')}): instructions for agents: connect, find a tool, check its price, run it
- [Docs](${url('/docs')}): setup for each client, sign-in, API keys and payments
- [Local companion](${REPO}/blob/main/local/README.md): install, the two modes, which folders it may read and what leaves your machine
- [npm package](https://www.npmjs.com/package/toolsnap): \`toolsnap\`, published with provenance

## Tools and prices

- [Tools](${url('/tools')}): the full catalog with the price of each tool
- [Recipes](${url('/recipes')}): multi-tool plans, such as cloning a site or an SEO audit
- [Pricing](${url('/pricing')}): how paid tools are charged
- [Pricing JSON](${url('/.well-known/pricing.json')}): prices for machines
- [Server card](${url('/.well-known/mcp.json')}): every tool, for machines

## Policies

- [Security](${url('/security')})
- [Privacy](${url('/privacy')})
- [Terms](${url('/terms')})

## Optional

- [Source code](${REPO})
- [Wallet guide](${url('/wallet-guide')}): how an agent pays with USDC over x402
- [Blog](${url('/blog')})
`;

  return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}
