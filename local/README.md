# toolsnap (local companion)

An MCP server over stdio that is your single ToolSnap connector: the tools
that read your files run on your machine, so a document never has to pass
through your agent's context to be read, and everything else is forwarded to
ToolSnap's server with your credentials.

Needs Node.js 20 or later. Nothing to install by hand: your MCP client runs
it with `npx`.

```bash
npx -y toolsnap [--offline] [--root <folder>]... [--out-dir <folder>] [--allow-hidden]
```

## Install

**Claude Code.** It shares the project folder with the companion (MCP
roots), so no `--root` is needed; if no folder is shared, every tool says to
pass `--root`:

```bash
claude mcp add toolsnap -- npx -y toolsnap
```

**API key (any client, for paid tools).** Keep it in a file only you can read,
and the companion finds it on its own:

```bash
mkdir -p ~/.config/toolsnap && touch ~/.config/toolsnap/api-key && chmod 600 ~/.config/toolsnap/api-key
# then paste the key into that file with your editor
```

`TOOLSNAP_API_KEY` also works (`claude mcp add -e TOOLSNAP_API_KEY=...`), but
it leaves the key in your shell history and in plain text in the client's
configuration. Free tools need no key.

**Claude Desktop.** Settings, Developer, Edit Config, then add to
`claude_desktop_config.json` and restart Claude Desktop. Name the folders it
may read with `--root` (one per folder):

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

On Windows, use `"command": "cmd"` and
`"args": ["/c", "npx", "-y", "toolsnap", "--root", "C:\\Users\\you\\Documents\\contracts"]`.

**Cursor.** In `.cursor/mcp.json` (this project) or `~/.cursor/mcp.json` (every
project), the same `mcpServers` block as Claude Desktop, with
`"type": "stdio"`. In a project file, `"--root", "${workspaceFolder}"` gives it
the open project.

**Any other MCP client:** command `npx`, arguments `-y toolsnap` plus your
options, transport stdio. To keep everything on your machine, add `--offline`.

Check it from a terminal: `npx -y toolsnap --version`.

`npx -y toolsnap` takes the latest version each time it starts. To stay on one
version (it can sign payments if you give it a wallet), write `toolsnap@0.5.1`
instead and update on purpose. Every version is published from this
repository's workflow with npm provenance: `npm audit signatures` checks it.

## Two modes

- **Online (the default).** `tools/list` has the local tools and the server's
  tools. It connects to `TOOLSNAP_REMOTE` (default `https://mcp.toolsnap.app/mcp`;
  plain `http` only to `localhost`) as `toolsnap-local/<version>`. That is only
  an address: with an API key in it, the companion does not start and says
  where the key goes (below). If the server cannot be reached, the local tools
  still work.
- **`--offline`.** Only the local tools. No network connection of any kind;
  a tool given a URL fails.

In both modes the tools that run here have no network access: a URL is
fetched by the server, behind its own SSRF guard, not from your IP. Requests
to the server never follow a redirect, and a server that does not answer the
handshake or `tools/list` within 5 s leaves only the local tools listed
(with a note); local tools never wait for it. A connection that fails at once
is tried one more time before that list is sent. After it, the companion
keeps trying in the background (after 1 s, 2 s, 4 s, up to every 5 minutes)
and, when the server answers, sends `notifications/tools/list_changed` so
that your client asks for the full list. If your client ignores that notice,
restart it. The note and stderr say why the connection failed, never your key.

**Online, the session as a whole can move local content out.** An agent
that can both read local files and ask the server to fetch a URL can put what
it read into that URL. The table below is about what each tool sends, not
about what an agent may do across calls. For sensitive data, use `--offline`.

## Credentials and spending

In this order:

1. **API key:** `TOOLSNAP_API_KEY`, or the file `~/.config/toolsnap/api-key`
   (you get a warning on stderr if the file is readable by other users; use
   `chmod 600`). It is sent only as `Authorization: Bearer` to the server, and
   never printed or logged: messages name where it came from, never the value.
   Those are its only two places: an address with the key in it
   (`https://mcp.toolsnap.app/mcp/sk_...`, for other clients) is refused here.
   Paid tools are charged to your balance; if the tool fails, the server
   refunds it (later, if its database is down at that moment).
2. **x402 wallet, optional:** `TOOLSNAP_WALLET_KEY`, `~/.toolsnap/wallet.key`
   or, on macOS, the `toolsnap-agent-wallet` keychain entry (skip it with
   `TOOLSNAP_NO_KEYCHAIN=1`). The first of these that holds something
   decides: if it is not 64 hex digits, or the file cannot be read, stderr says
   where it is, without showing it, and no other is tried. The wallet is used
   only without an API key, only with the default server (it is off when
   `TOOLSNAP_REMOTE` points elsewhere), and only when a tool asks to be paid. It signs only USDC on Base, valid for
   at most 600 s, and only to a payment address this version recognises
   (`ALLOWED_PAY_TO` in `x402-fixed.ts`; `TOOLSNAP_PAY_TO`, comma-separated,
   replaces the list; the server cannot). Any other address is not signed,
   and the answer says to update with `npx -y toolsnap@latest`: the server
   chooses only the amount. The signing
   code is a separate file (`dist/wallet.mjs`) loaded only then: a start
   without a wallet loads no crypto code at all. `TOOLSNAP_PREPAID=1` signs a
   spending authorization for paid tools instead; `TOOLSNAP_AUTO_DEPOSIT_USDC`
   (an amount you choose, non-refundable) deposits at most once per run, to
   that wallet's own balance, when the balance does not cover a call or when
   `account_deposit` is called by name.
3. **None:** free tools work; a paid tool returns the server's payment notice
   as is.

Limits, with the API key and with the wallet alike:

- `TOOLSNAP_MAX_PRICE_USDC` (default 0.10): a paid call that costs more is
  refused here, before anything is sent.
- `TOOLSNAP_MAX_SESSION_USDC` (default 1.00): once a session has spent that,
  paid calls are refused here until you raise it or restart the companion.
  Paying from a balance (an API key, or a prepaid wallet balance), each call
  first reserves its list price (from the server's free `pricing` tool)
  against this limit, before anything is sent, so calls made at once cannot
  pass it together. The reservation is then replaced by what the server
  reports it charged, and given back whole when the server answers that it
  charged nothing, or never got the call. A call that failed and could not be
  refunded yet counts what it was charged, even if the refund comes later.
  When a call was sent and it is not known whether it was charged (a timeout,
  a cut connection, an error of the server that does not say it, or that says
  it cannot tell), the reservation stays counted until you restart the
  companion. A tool the list does not price reserves nothing; if the server
  charges it after all, its price is reserved from the next call on. While
  the list cannot be read, every call reserves the per-call limit. A payment
  the wallet signs for one call counts from the moment it is signed, even if
  the server then turns it down; if its answer is lost, the error says that it
  may have been charged. An automatic deposit counts the same way; of the call it
  was made for, only what it costs above the deposit counts on top.
- If the client cancels a call (`notifications/cancelled`, which clients also
  send when they give up on one), the companion signs nothing more for it, and
  does not send it, or send it again. If nothing was signed or sent for it, it
  counts nothing. What was already signed stays counted, even if it was then
  not sent. A call already sent runs to its end and counts like any other: the
  server may charge it, although the client no longer gets its answer.
- If the client closes the connection while macOS is asking you for the wallet's
  keychain entry, you have one more second to accept. After it the companion
  withdraws the question and does not ask again, signs nothing, and the call gets
  the server's payment notice. macOS may leave its window open, and it keeps the
  keyboard until you answer it: press Deny. Nobody reads that answer any more, so
  nothing is paid either way. The other calls run to their end. If the first
  question only comes once the connection is closed, it waits for you as always:
  `printf ... | npx -y toolsnap` pays that way. If an answer cannot be written because nobody reads them any
  more, the calls not sent yet are cancelled.
- With an API key, each call also carries the most the server may charge for
  it (`_meta["toolsnap/max-charge"]`): exactly what the call reserved, so 0
  for a tool the list does not price. The server refuses a call that costs
  more before it runs or charges anything. The companion sends it only to a
  server that announces that it enforces it; with an older server, the price
  list is all there is to go by. The companion does not take that key from its
  own client: a call that carries it is refused (except with `--offline`), and
  the two limits above are the ones to set.
- The media tools priced by their arguments (`image_generate`,
  `image_upscale`, `audio_transcribe`, `text_to_speech`, `video_generate`)
  reserve, and carry as their maximum, the per-call limit: their list price is
  only a default quote. This holds with an API key and with a prepaid wallet
  balance (`TOOLSNAP_PREPAID=1`). With an API key they are refused here if the
  server does not announce that it enforces the maximum (it is asked again
  every five minutes) and, until a restart, if it ever charges a call without
  confirming it. Some calls cost more than the default 0.10, such as
  `video_generate` with `kling-pro`, a long `text_to_speech` or several images
  at once: the answer says the price, and raising `TOOLSNAP_MAX_PRICE_USDC`
  (and the session limit) allows them.

ToolSnap's credential files are never read by the tools, with any option
(`--allow-hidden` included): `~/.toolsnap/` and `~/.config/toolsnap/`. They are
recognised by what they are on the disk as well as by their path, so the same
goes for another path to those folders, a hard link to one of the files, or the
file that a link in them leads to. A `--root` or `--out-dir` that is one of
those folders, or inside one, is refused at start; a folder the client shares
there is refused too.

## What runs where, and what leaves your machine

| Call | Runs | What leaves your machine |
|---|---|---|
| A file tool with `path` or inline data (`csv`, `json`, `html`, `data`) | here | nothing |
| `doc_outline`, `doc_search`, `doc_read` | here | nothing |
| `pdf_ocr` | here | nothing (the engine is downloaded once, by you, with `toolsnap ocr install`). Like the text of any tool here, what it returns goes to your assistant: with `page_images: true`, that is **pictures of the pages asked for** |
| A file tool with `url` | server | the call (the server downloads the URL) |
| `doc_find`, `doc_ask`, `doc_extract` with `path` | server | **the document's text**, as `pages`, never the file |
| `remove_background`, `image_upscale`, `audio_transcribe`, `video_generate`, `csv_query_xl`, `json_query_xl` with `path` | refused | nothing (pass a URL) |
| Any other tool, `tool_catalog`, `use_tool` | server | the call as the agent wrote it |

This table is about each tool on its own (see the note on sessions above).
`use_tool` is routed by its inner tool, with the same table; `use_tool`
inside `use_tool` is refused. A local path is never sent to the server: a
`file:` URL anywhere in the arguments, or a value shaped like a local path
under a key whose name contains `path`, `file` or `dir` (`filePath`,
`files`, `outDir`…) or is `src`, at any depth and in arrays, makes the call
fail here. `output_path` works only with the tools that run here. The table is
`routing.ts`.

For `doc_find`, `doc_ask` and `doc_extract`, the companion extracts the text
here and sends `pages: [{page, text}]`: one entry per PDF page, or chunks of
about 3,000 characters for text, markdown, HTML, Word (with its footnotes,
comments and page headers) and Excel. At most 2 MB of text: above
that, the 60 pages or chunks that best match the question (`about` or
`question`, by BM25) are picked here and sent with their original numbers;
`doc_extract`, which has no question, refuses. Every answer for which local
text was handed to the network ends with a line such as the one below, also
when the server then failed or did not answer, and it says so when the text
went more than once (a payment retry):

    Sent 14 passages (9.2 kB of text) to ToolSnap. File not uploaded.

A document with no text, such as a scanned PDF, is refused here and nothing is
sent: the server charges for a call that finds nothing. The error gives the way
on: `pdf_ocr` with an `output_path`, then the same question with the copy as
`path`. When only some pages of a PDF have no text, the others are sent, and
the line says which ones were left out.

If the server answers that this companion is too old, you see the version it
needs and `npx -y toolsnap@latest`.

## The local tools

| Tool | Does |
|---|---|
| `pdf_text_extract`, `csv_query`, `json_query`, `html_to_markdown`, `html_table_extract` | The same tools as the remote server, with `path` instead of `url` or inline data. CSV is read as a stream (no size cap; one field or row stops at 10 MB). PDF up to 200 MB; JSON, HTML and text up to 50 MB. `csv_query` also takes an Excel workbook: `sheet` picks one by name or number (needed when several have data), `header_row` says which row names the columns, and the answer says which ones were used. |
| `doc_outline` | Type, size, pages and headings (or columns and types for CSV, the same for each sheet of an Excel workbook, shape for JSON), about 200 tokens. For a folder: how many files of each type, its subfolders and the names of its files (the first 30 and the last 10 when there are more than 40), without opening any; the types that are not read are counted apart. |
| `doc_search` | BM25 or regex over a file or a folder: file, page, line or sheet and row, score and a short snippet. Reads at most 100 MB per search. `mode: "term"` and `mode: "refers_to"` are exhaustive: every section, in the files it can read, that contain a literal term, or that cite a given section (`§ N`, `section N`, `artículo N`, or your own `ref_pattern`), in document order, paged with `limit` (max 200) and `offset`, with `total_hits`, `next_offset` and `complete`. No model is involved. A regex that takes over 2 s on one passage is stopped with an error; a regex search as a whole stops at 10 s and returns the hits found so far. PDFs without text (scans) are listed in `no_text`, because their pages were not searched, and an exhaustive list with one of them is not `complete`: read them with `pdf_ocr`. Files of other types in the folder (PowerPoint, mail, images, old `.doc` and `.xls`) are not searched either: they come back in `not_read`, counted by type, and the list is not `complete`. Symbolic links and subfolders that cannot be opened are named in `skipped`. |
| `doc_read` | A page range, a section by heading, a sheet by its name, or a character window. |
| `pdf_ocr` | OCR for a **scanned** PDF (a photocopy, fax or phone scan with no text layer): the text of each page, and with `output_path` a searchable copy (`.pdf`) in the output folder. See below. |
| `output_path` (on every tool) | Write the result to a file and return a receipt (absolute path, bytes, sha256, first lines). See below. |

### Word and Excel files

`doc_outline`, `doc_search`, `doc_read` and `csv_query` read `.docx`, `.docm`, `.xlsx` and `.xlsm` with no other program and no extra package. They only read: nothing is written back and no macro runs.

- **Word:** the text in order, a table row per line, the headings, and the numbers that Word draws and does not keep in the text ("4.2", "Article 5."). Footnotes, comments and page headers come after the text. Text deleted with tracked changes and hidden text are left out, and a `note` says so. Pictures are counted, not read. There are no page numbers: Word works them out when it prints.
- **Excel:** every sheet, hidden ones included and marked. Dates come as `2026-03-01`, percentages as `21%`, and codes with leading zeros keep them. A formula gives the result saved in the file; when there is none, the formula itself, and the answer says how many. Charts and pictures are not read.
- **Not read:** `.doc`, `.xls`, `.xlsb`, PowerPoint, OpenDocument, and files with a password. The error says to save a copy as `.docx` or `.xlsx`.
- **Limits:** 50 MB per file, 200 MB once unpacked, 5 million cells and 100 million characters per workbook. A workbook at that limit takes about 4 seconds and 900 MB of memory.

### OCR of scanned PDFs (`pdf_ocr`)

Tesseract 5 and PDFium, both in WebAssembly, run in a worker thread of the companion, one per call: no native code, the same on macOS, Linux and Windows, and the document is not uploaded: your assistant gets the text of the pages and, only if it asks for them, pictures of some pages (`page_images`, below). English and Spanish.

**The engine is an optional download that you run yourself, once:**

    npx -y toolsnap ocr install            # English and Spanish
    npx -y toolsnap ocr install --langs eng
    npx -y toolsnap ocr status             # what is installed, every file checked
    npx -y toolsnap ocr remove

It is never downloaded when the package is installed, and never by a tool call: without it, `pdf_ocr` answers with the command above. `ocr install` takes four npm tarballs at pinned versions from `registry.npmjs.org` (`tesseract.js-core@7.0.0`, `@hyzyla/pdfium@3.0.1`, `@tesseract.js-data/eng@1.0.0`, `@tesseract.js-data/spa@1.0.0`; about 47 MB downloaded), checks each one against its sha512 integrity and every file it keeps against a sha256 fixed in the code, and keeps about 13 MB: the Tesseract core (`tesseract-core-simd-lstm.js` and `.wasm`), `pdfium.wasm`, the `tessdata_best_int` language models and their licences. The hashes are checked again on every call, and what runs is the bytes that were checked (the files are not read a second time). After that, `pdf_ocr` uses no network.

Where it is kept: `TOOLSNAP_OCR_DIR` if set, otherwise `~/Library/Caches/toolsnap/ocr/v1` (macOS), `%LOCALAPPDATA%\toolsnap\ocr\v1` (Windows), `$XDG_CACHE_HOME/toolsnap/ocr/v1` or `~/.cache/toolsnap/ocr/v1` (Linux). `ocr remove` deletes the engine's own files, and the folder if nothing else is in it.

What it does with a page:

- Pages whose own text covers them are skipped (`has_text`): use `pdf_text_extract` or `doc_read`. A scan that carries only a line of text (a fax header, a scanner stamp, a Bates number) is still read: the decision compares the page's text with the ink on the page, and the answer gives `existing_text_chars` and `existing_text_coverage`. `force_ocr: true` reads those pages too, for a bad earlier OCR layer. A page with nothing printed on it, or only specks, is `blank`; grain, shadows and the other side of the sheet showing through do not count as print. If the page holds marks fainter than print, or a picture that shows nothing at all (white, or damaged), a `note` says so; `force_ocr: true` reads it anyway.
- The page is rendered at 300 dpi, cleaned up (speckle, grey background, the dots of a photocopied or faxed shade, even grey under the text, a tilt of up to 6°), turned the right way up if it was scanned sideways or upside down (decided on a small sample of its text), and read with automatic layout (columns). When the sample does not settle it and the page reads badly, it is read again turned by 90, 180 and 270°. A page with little text is read in three layouts and the one that reads best is kept.
- Text on a shade made of dots (the shadow of a photocopy, a shaded box in a fax) is read: the dots are taken out where there are any, and nowhere else. On 108 test pages with such a shade, at 200 and 300 dpi, 98.5 % of the words are found; without this step 85 %, and in the worst cases half of a page was missing at a confidence of 95. Clean pages come out exactly as without it. White print on a dark shade is not treated.
- Text on an even grey (a shaded or coloured box, the grey rows of a table, a grey form, the shadow a scanner leaves along the spine) is read: when the engine would take that ground for ink, it is made white first. On 163 test pages with such a ground, 99.2 % of the words are found; without this step 72 %, at a confidence of about 95. Other pages come out exactly as without it. Not treated: a ground darker than about a quarter of the light of the paper, very coarse grain, and text printed over a photograph.
- An open book on one sheet: when its two pages lie at different angles, each is straightened on its own, and the page's `note` says so. Not when the sheet was scanned sideways.
- A high confidence does not mean that the whole page was read: words the engine never saw do not lower it. When an area with print has no words on it, or most words of an area read badly, the page's `note` says where, in percentages of the page. It can also be a picture. Areas smaller than about four lines of text are not reported.
- Tables and columns of figures: the digits usually come out right, but a minus sign or a few decimals can be missing, and the numbers can come out apart from their row, even on a page with a confidence over 90. Check figures against the page before using them.
- A page whose mean confidence is under 50 is returned as `illegible`, **with no text**, rather than as guessed text. Every other page comes back as `ocr` with its confidence (0 to 100) and `low_confidence_words`; under 94 some words are probably misread or missing, and under about 80 many are.
- `pages_to_check` lists the pages whose text probably has misread or missing words: those with a confidence under 94, those whose `note` points at an area, and those nobody could read (`illegible`, `timeout`). On 155 test pages of known text, 28 are listed: they hold 20 of the 22 pages with less than 95 % of their words, and none of the 24 clean ones. The other two had 94 %.
- `page_images: true` returns pictures of the pages in `pages` instead of their text, so that an assistant that sees images can read them itself: at most 3 pages per call, about 4,300 tokens each. A call may return fewer, because a photocopy with a lot of grain is heavy: follow `next_pages`. Each page is straightened, turned the right way up and cut into about four strips across it, never through a line if there is a gap near; an open book comes one page after the other. The strips are grey PNG files, 1,568 pixels wide, or 1,120 when the page does not fit otherwise, and an answer stays under 1 MB, because some clients refuse larger ones. Measured on those 28 pages (24 made-up scans and 4 real ones), read by a mid-size Claude model that knew nothing about them: from 93.8 % of the words found to 99.7 %, and from 199 missing figures to 5 of 1,141; no page came out worse. It can still misread a figure in small, worn print. **These pictures go to your assistant, and so to the company that runs its model**: nothing sends them unless the assistant asks for those pages, and the tool tells it to ask you first when the document is confidential. A page whose position could not be told is shown as it was scanned.
- At most 10 pages per call, about 3 to 8 seconds each on a recent laptop, depending on how much print they carry (a page that reads badly can take 15 to 30 seconds, because of the extra turns). Pass `pages` (`"11-20"`) and follow `next_pages`: a call may return fewer pages than asked for.
- Time limits: a page not read in 30 seconds is stopped (the worker is terminated, mid-page) and comes back as `timeout`, with no text. A call reads for at most 45 seconds, opening the file included; the pages it did not get to come back as `not_processed` and in `next_pages`. Making the searchable copy has up to 10 seconds more. So a call answers within 60 seconds, where many MCP clients give up. Local tools run one at a time, and the 45 seconds count from the moment the call arrives: with two `pdf_ocr` calls sent together, the second one reads fewer pages, or none and asks to be sent again. Send them one by one. If your client waits longer, `TOOLSNAP_OCR_PAGE_SECONDS` and `TOOLSNAP_OCR_CALL_SECONDS` raise the limits (5 to 600 s).
- If the client cancels the call (`notifications/cancelled`, which clients also send when they give up on one), the reading stops at once and nothing is written.
- Size limits, checked before anything parses the file: PDFs up to 100 MB, and up to 50 MB and 2,000 pages with `output_path`. A page with an embedded image over 150 megapixels is not decoded (`too_large`), as long as the image sits directly on the page. With `output_path`, a PDF whose compressed structure takes more than 256 MB once inflated gets no copy. A PDF that crashes the engine or runs it out of memory ends only the worker: the page comes back as `failed`. The answer carries at most 60,000 characters of text; `include_text: false` returns only statuses.
- With `output_path` (a `.pdf` name in the output folder), it writes a copy of the **whole** document with an invisible text layer on the pages read in this call: the original pages are kept as they are, and each word is placed over the printed word, so search and selection work. The original file is never modified. To cover more pages, call again with the written copy as `path`, the next pages, the same `output_path` and `overwrite: true`. A name that cannot be written (it exists, or it is not allowed) is refused before anything is read. If the copy cannot be made afterwards (an encrypted PDF, a damaged one where PDFium and pdf-lib disagree on the pages, no page read in the call), the text read is still returned, with `searchable_pdf_error`.
- Measured on 28 test pages (HALLAZGOS of the project, «Fase OCR»): 98 % of the words found on clean printed pages, 97 % on degraded ones, 94 % on real English typewritten and book pages; handwriting is not supported (it comes back as `illegible`). Memory peak, measured by `local/test/ocr-memory.ts` (it runs in the CI): up to 530 MB for 10 pages with `output_path`, 690 MB for a 44 MB PDF with `output_path`, and 890 MB for a PDF whose structure inflates to 24 GB (Node 20, 22 and 26, macOS). A PDF built to exhaust memory in other ways can reach about 2 GB before the page is given up.

## Where it may read

- **With `--root`:** only those folders. The folders the MCP client shares are ignored.
- **Without `--root`:** only the folders the client shares (`roots`), except a folder that holds your home folder and anything one level or less below `/` or a drive root (`/Users`, `/private`, `C:\Users`). If the client shares none, or does not answer, every tool answers with an error that says to pass `--root`; if it shared folders and they were all refused, the error names each one and why. The working directory is never used on its own.
- **`/proc`, `/sys` and `/dev` are never read or written**, with any option, not even with `--root /` (macOS and Linux): they hold processes and devices, not documents. On Linux this includes `/dev/shm`, and `proc` and `sysfs` mounted somewhere else (`/host/proc` in a container). As a `--root` or `--out-dir` they are refused at start; a search over a folder that contains them goes past them.
- **A shared folder that is reached through a link:** your own links work as before (`~/work` to another disk, `/tmp` on macOS), and stderr says once which folder is in use. A link that is inside a repository (a folder with `.git`, `.hg`, `.svn` or `.jj`) came with the repository, so it is followed only while it stays inside it: if it leads out, or to a hidden folder such as `.git` (without `--allow-hidden`), the shared folder is refused, and the message names the real one so that you can pass it with `--root` if it is the one you want. A home folder that is itself a repository, or is kept inside one, counts as yours. The rule goes by those four folders: a folder with none of them, such as an unpacked archive, is not taken for a repository, and the links in it are followed like your own.
- **A shared folder has to stay where it was** when the companion first used it. If its path leads somewhere else later (a link that changed), it is refused until you restart the companion.
- A relative path is looked up in the shared folders, never in the working directory: with one folder, against it; with several, in the first that has the file (if none has it, the error lists them).
- Paths are checked as text first: anything that starts with two separators in any mix (`\\host\share`, `//host/share`, `/\host\share`, `\\?\`, `\\.\`) is refused, before and after resolving it, so Windows never opens a network connection to resolve one. Then they are resolved with `realpath`: `..` and symbolic links that lead out are refused.
- Only regular files are opened (no pipes, devices or folders), without following a final link where the system allows it.
- Hidden files and folders (`.env`, `.git/`…) and key files (`id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.ppk`, `*.jks`, `*.keystore`, `*.kdbx`) are not read unless you start it with `--allow-hidden`.

## Where it may write

Only `output_path` writes, and only inside one output folder: `toolsnap-out/` in the first shared folder, or the folder you give with `--out-dir` (inside a shared folder, and not the shared folder itself). The folder is created when first needed, one level at a time.

- Every folder from the shared folder down to the output folder, and every subfolder of `output_path`, must be a real folder: a symbolic link anywhere on that way is refused, so a repository cannot redirect the output by shipping its own `toolsnap-out` link. Nothing is created before the folder above it has been checked. The folders that are never read are never written either.
- At most 1,000 files or 1 GB per session.

- `output_path` is a name **relative to that folder**, such as `results/rows.csv`. Absolute paths and `..` are refused: the agent cannot choose where the folder is.
- Each part of the name uses only ASCII letters, digits, `.`, `_` and `-`, does not start or end with a dot and has at most 100 characters; Windows device names (`CON`, `NUL.txt`…) are refused.
- Only `.md`, `.txt`, `.csv`, `.tsv`, `.json`, `.jsonl` (and `.pdf`, only for `pdf_ocr`'s searchable copy), and never an agent instruction file (`CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENT.md`, `GEMINI.md`, `SKILL.md`, `README.md`, in any case), because agents also load those from subfolders.
- No overwrite without `overwrite: true`, and only of a file inside the output folder; a replaced file keeps its mode. Never through a symbolic link.

**Known limit:** between the checks and the moment a file is opened, another
program on the machine could swap it for a link (a check-then-open race). The
agent cannot do this with these tools alone; opening with `O_NOFOLLOW` narrows
the window.

## Build and test

```bash
npm run build:local   # local/dist/toolsnap.mjs (no runtime dependencies) and local/dist/wallet.mjs
npm run test:local    # builds, then runs local/test/*.ts (online tests use a simulated server)
```

The tests delete their temporary folders (`toolsnap-local-*`) when they end,
also if they fail or are interrupted. `TOOLSNAP_TEST_KEEP_TMP=1` keeps them,
to look at them while debugging, and prints where they are.

`npm run build:local` also writes `dist/THIRD_PARTY_LICENSES.txt` with the
licences of the packages bundled inside (`local/licenses.mjs`).
`npm run build:local:release` (and `prepublishOnly`) also runs
`local/release-check.mjs`, which fails while `ALLOWED_PAY_TO` is empty or the
bundle was built before it changed, and `local/version-check.mjs`, which fails
unless `package.json`, `version.ts` and the npm entry of `server.json` agree.

Releases are staged on npm by `.github/workflows/publish-local.yml` when a
`local-v<version>` tag is pushed (Trusted Publishing, no token, with
provenance), and go public only when a maintainer approves them with 2FA after
rebuilding the tarball from the tag and comparing its shasum. The workflow
builds without install scripts in one job and stages that tarball from another,
the only one that can ask for an OIDC token. Never publish by hand: `npm
publish --ignore-scripts` skips `prepublishOnly`, and with it the
`ALLOWED_PAY_TO`, version and licence checks.

`local/test/e2e/billing.ts` runs against the real Worker under `wrangler dev`
with a throwaway key and balance in the local D1; see its header.
