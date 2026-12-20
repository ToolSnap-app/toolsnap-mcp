# toolsnap (local companion)

An MCP server over stdio that runs ToolSnap's file tools on your machine, so a
document never has to pass through your agent's context to be read.

**Status: not published yet.** This release works offline only: nothing leaves
the machine, and it makes no network connection.

```bash
node local/dist/toolsnap.mjs --offline [--root <folder>]... [--allow-hidden]
```

## What it does

| Tool | Does |
|---|---|
| `pdf_text_extract`, `csv_query`, `json_query`, `html_to_markdown`, `html_table_extract` | The same tools as the remote server, with `path` instead of `url` or inline data. CSV is read as a stream (no size cap; one field or row stops at 10 MB). PDF up to 200 MB; JSON, HTML and text up to 50 MB. |
| `doc_outline` | Type, size, pages and headings (or columns and types for CSV, shape for JSON), about 200 tokens. |
| `doc_search` | BM25 or regex over a file or a folder: file, page or line, score and a short snippet. Reads at most 100 MB per search; a regex that takes over 2 s on one passage is stopped. |
| `doc_read` | A page range, a section by heading, or a character window. |
| `output_path` (on every tool) | Write the result to a file and return a receipt (path, bytes, sha256, first lines). Only `.md`, `.txt`, `.csv`, `.tsv`, `.json`, `.jsonl`. Never `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `SKILL.md`, `README.md`, manifests (`package.json`, `package-lock.json`, `tsconfig.json`, `composer.json`, `*.config.json`) or anything under `node_modules/`. No overwrite without `overwrite: true`; a replaced file keeps its mode. No hidden files. |

## Where it may read and write

- **With `--root`:** only those folders. The folders the MCP client shares are ignored.
- **Without `--root`:** only the folders the client shares (`roots`), except `/`, a drive root and your home folder. If the client shares none, or does not answer, every tool answers with an error that says to pass `--root`. The working directory is never used on its own.
- Paths are checked as text first: UNC (`\\host\share`), `\\?\` and `\\.\` paths are refused, so Windows never opens a network connection to resolve one. Then they are resolved with `realpath`: `..` and symbolic links that lead out are refused.
- Only regular files are opened (no pipes, devices or folders), without following a final link where the system allows it.
- Hidden files and folders (`.env`, `.git/`…) and key files (`*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`) are not read unless you start it with `--allow-hidden`. They are never written.
- Read-only, except `output_path`.

**Known limit:** between the checks and the moment a file is opened, another
program on the machine could swap it for a link (a check-then-open race). The
agent cannot do this with these tools alone; opening with `O_NOFOLLOW` narrows
the window.

## Build and test

```bash
npm run build:local   # local/dist/toolsnap.mjs, one file, no runtime dependencies
npm run test:local    # builds, then runs local/test/*.ts
```
