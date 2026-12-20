# toolsnap (local companion)

An MCP server over stdio that runs ToolSnap's file tools on your machine, so a
document never has to pass through your agent's context to be read.

**Status: not published yet.** This release works offline only: nothing leaves
the machine, and it makes no network connection.

```bash
node local/dist/toolsnap.mjs --offline [--root <folder>]... [--out-dir <folder>] [--allow-hidden]
```

## What it does

| Tool | Does |
|---|---|
| `pdf_text_extract`, `csv_query`, `json_query`, `html_to_markdown`, `html_table_extract` | The same tools as the remote server, with `path` instead of `url` or inline data. CSV is read as a stream (no size cap; one field or row stops at 10 MB). PDF up to 200 MB; JSON, HTML and text up to 50 MB. |
| `doc_outline` | Type, size, pages and headings (or columns and types for CSV, shape for JSON), about 200 tokens. |
| `doc_search` | BM25 or regex over a file or a folder: file, page or line, score and a short snippet. Reads at most 100 MB per search. A regex that takes over 2 s on one passage is stopped with an error; a regex search as a whole stops at 10 s and returns the hits found so far. |
| `doc_read` | A page range, a section by heading, or a character window. |
| `output_path` (on every tool) | Write the result to a file and return a receipt (absolute path, bytes, sha256, first lines). See below. |

## Where it may read

- **With `--root`:** only those folders. The folders the MCP client shares are ignored.
- **Without `--root`:** only the folders the client shares (`roots`), except a folder that holds your home folder and anything one level or less below `/` or a drive root (`/Users`, `/private`, `C:\Users`). If the client shares none, or does not answer, every tool answers with an error that says to pass `--root`; if it shared folders and they were all refused, the error names each one and why. The working directory is never used on its own.
- A relative path is looked up in the shared folders, never in the working directory: with one folder, against it; with several, in the first that has the file (if none has it, the error lists them).
- Paths are checked as text first: anything that starts with two separators in any mix (`\\host\share`, `//host/share`, `/\host\share`, `\\?\`, `\\.\`) is refused, before and after resolving it, so Windows never opens a network connection to resolve one. Then they are resolved with `realpath`: `..` and symbolic links that lead out are refused.
- Only regular files are opened (no pipes, devices or folders), without following a final link where the system allows it.
- Hidden files and folders (`.env`, `.git/`…) and key files (`id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.ppk`, `*.jks`, `*.keystore`, `*.kdbx`) are not read unless you start it with `--allow-hidden`.

## Where it may write

Only `output_path` writes, and only inside one output folder: `toolsnap-out/` in the first shared folder, or the folder you give with `--out-dir` (inside a shared folder, and not the shared folder itself). The folder is created when first needed, one level at a time.

- Every folder from the shared folder down to the output folder, and every subfolder of `output_path`, must be a real folder: a symbolic link anywhere on that way is refused, so a repository cannot redirect the output by shipping its own `toolsnap-out` link. Nothing is created before the folder above it has been checked.
- At most 1,000 files or 1 GB per session.

- `output_path` is a name **relative to that folder**, such as `results/rows.csv`. Absolute paths and `..` are refused: the agent cannot choose where the folder is.
- Each part of the name uses only ASCII letters, digits, `.`, `_` and `-`, does not start or end with a dot and has at most 100 characters; Windows device names (`CON`, `NUL.txt`…) are refused.
- Only `.md`, `.txt`, `.csv`, `.tsv`, `.json`, `.jsonl`, and never an agent instruction file (`CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENT.md`, `GEMINI.md`, `SKILL.md`, `README.md`, in any case), because agents also load those from subfolders.
- No overwrite without `overwrite: true`, and only of a file inside the output folder; a replaced file keeps its mode. Never through a symbolic link.

**Known limit:** between the checks and the moment a file is opened, another
program on the machine could swap it for a link (a check-then-open race). The
agent cannot do this with these tools alone; opening with `O_NOFOLLOW` narrows
the window.

## Build and test

```bash
npm run build:local   # local/dist/toolsnap.mjs, one file, no runtime dependencies
npm run test:local    # builds, then runs local/test/*.ts
```
