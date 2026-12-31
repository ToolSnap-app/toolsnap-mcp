# Claude connector directory: listing texts

Texts for the listing form of the ToolSnap connector (`POST /mcp/connector`,
`src/mcp/connector.ts`). Submitted by hand by the account owner. Tools, prices
and limits below must match the server: `test/connector-route.ts` checks the
list and the prices, and https://mcp.toolsnap.app/connector is built from the code.

## Fields

| Field | Text |
|---|---|
| Name | ToolSnap |
| One-liner | Read public web pages, feeds, PDF, CSV and JSON files by address, and take page screenshots. |
| Server URL | https://mcp.toolsnap.app/mcp/connector |
| Transport | Streamable HTTP |
| Documentation | https://mcp.toolsnap.app/connector |
| Privacy policy | https://mcp.toolsnap.app/privacy |
| Terms | https://mcp.toolsnap.app/terms |
| Support | support@toolsnap.app |
| Authentication | OAuth 2.0, required only when a tool asks for it |
| Company | Icosaedro Music & Human Development LLC |

## Description

ToolSnap reads public web pages and documents from their address and returns the
part you need: the text of a page, its links or tables, the pages of a PDF, the
rows of a CSV that match a condition.

Twelve tools are free and need no account. They fetch pages as text, Markdown or
HTML, read metadata, links, tables, sitemaps and feeds, check links, extract the
text of PDF files, and query CSV and JSON files.

Five more need a ToolSnap account with credit bought beforehand on the ToolSnap
website. Page screenshots and pages that need JavaScript cost $0.025 per call, and
Google Ads keyword data $0.25. Questions about a document and field extraction
cost $0.015 per call and use an AI model. The connector spends $2.00 at most per account and
day, and cannot buy credit.

It works with public addresses only. It does not open pages behind a login or
files on your computer, and it does not read scanned PDF files.

## Examples

1. **Compare plans on a page** (free). "Read https://example.com/pricing and put
   the plans, prices and limits in a table." Uses `fetch_extract`.
2. **Ask a data file** (free). "In the CSV at https://example.com/sales.csv, show
   the ten rows with the highest amount where country is Spain." Uses `csv_query`.
3. **Question a long PDF** (account, $0.015). "What notice period does the contract
   at https://example.com/contract.pdf set? Quote the clause and its page." Uses
   `doc_ask`.

Replace the example.com addresses with real public ones before recording or
testing them.

## Reads and writes

- Reads: public web pages and files at the addresses given.
- Writes: nothing in the user's accounts elsewhere. Paid tools deduct ToolSnap
  credit, and `screenshot_url` stores an image for about 24 hours at an address
  that anyone who has it can open. The five paid tools are annotated
  `readOnlyHint: false` and `destructiveHint: true`; the other thirteen are
  `readOnlyHint: true`.

## Data handling

- Fetched content is processed in memory and not stored. Usage metadata (tool,
  time, latency, charge, client name) is kept for 365 days.
- Third parties, only when their tool is called: ScreenshotOne or Microlink
  (`screenshot_url`), Cloudflare Browser Rendering (`fetch_rendered`), DataForSEO
  (`keyword_research`), Anthropic (`doc_ask`, `doc_extract`) and TypeSafe
  (`doc_ask`).
