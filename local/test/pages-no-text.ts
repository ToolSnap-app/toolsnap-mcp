// doc_find, doc_ask and doc_extract with a local document that has no text.
// The server charges a call that finds nothing, so a scan has to stop on this
// machine, before a single request leaves (not even the handshake), and the
// error has to give the way on. A PDF that lacks text on some pages only is
// sent without them, and the line that counts what was sent names them.
import { copyFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { check, done, initialized, onlineEnv, repo, startClient, tmpDir } from "./_support.js";
import { pdfWithPages, startRemote } from "./_remote.js";

const remote = await startRemote();
const dir = await tmpDir();
const file = (name: string) => path.join(dir, name);
await copyFile(path.join(repo, "test/fixtures/pdf/no-text.pdf"), file("scan.pdf"));
await writeFile(file("blank.md"), " \n\n");
await writeFile(file("blank.html"), "<html><body><script>var a = 1;</script></body></html>");
await writeFile(file("mixed.pdf"), pdfWithPages(["Alpha terms", "", "Gamma terms", "", "", "Zeta terms"]));
await writeFile(file("one.pdf"), pdfWithPages(["Alpha terms", ""]));
await writeFile(file("sparse.pdf"), pdfWithPages(Array.from({ length: 60 }, (_, i) => (i % 2 ? "" : `Clause ${i + 1}`))));
await writeFile(file("full.pdf"), pdfWithPages(["Alpha terms", "Beta terms"]));

const c = startClient(["--root", dir], { env: onlineEnv(await tmpDir(), { TOOLSNAP_REMOTE: remote.url, TOOLSNAP_API_KEY: "sk_test_" + "Q".repeat(43) }) });
await initialized(c);

const ARGS: Record<string, Record<string, unknown>> = {
  doc_find: { about: "refunds" },
  doc_ask: { question: "what is the refund window?" },
  doc_extract: { schema: { total: "number" } },
};

// --- no text at all: nothing leaves this machine ---------------------------
for (const [tool, extra] of Object.entries(ARGS)) {
  for (const wrapped of [false, true]) {
    const args = { path: file("scan.pdf"), ...extra };
    const r = wrapped ? await c.tool("use_tool", { name: tool, args }) : await c.tool(tool, args);
    const label = wrapped ? `use_tool → ${tool}` : tool;
    check(r.isError && r.text.startsWith(`${tool}: no text could be read in this PDF`) && r.text.endsWith("Nothing was sent."), `${label} refuses a scan: ${r.text}`);
    check(/pdf_ocr reads it on this machine/.test(r.text) && r.text.includes("output_path") && r.text.includes(`call ${tool} with the copy it writes as path`), `${label}: the error gives the way on`);
    check(!r.text.includes("No readable text found"), `${label}: the extractor's own message is not taken for the document's text`);
  }
}
for (const name of ["blank.md", "blank.html"]) {
  const r = await c.tool("doc_ask", { path: file(name), ...ARGS.doc_ask });
  check(r.isError && /this file has no text/.test(r.text) && !/pdf_ocr/.test(r.text), `${name} is refused too, without naming pdf_ocr: ${r.text}`);
}
check(remote.seen.length === 0, `the server got no request at all, handshake included (${remote.seen.length})`);

// --- some pages without text: the rest is sent, and the line says so -------
const lastLine = (t: string) => t.trim().split("\n").at(-1)!;
const mixed = await c.tool("doc_ask", { path: file("mixed.pdf"), ...ARGS.doc_ask });
const sent = remote.calls().at(-1)?.args.pages as { page: number; text: string }[] | undefined;
check(!mixed.isError && JSON.stringify(sent) === JSON.stringify([{ page: 1, text: "Alpha terms" }, { page: 3, text: "Gamma terms" }, { page: 6, text: "Zeta terms" }]), `only the pages with text are sent, with their own numbers: ${JSON.stringify(sent)}`);
const line = lastLine(mixed.text);
check(/^Sent 3 passages \(0\.0 kB of text\) to ToolSnap\. File not uploaded\. 3 of 6 pages have no text and were not sent, so no answer covers them: 2, 4-5\. They may just be blank\. /.test(line), `the line names the pages left out: ${line}`);
check(/pdf_ocr reads it on this machine/.test(line) && line.includes("output_path"), "and says how to read them");
const one = lastLine((await c.tool("doc_ask", { path: file("one.pdf"), ...ARGS.doc_ask })).text);
check(/^Sent 1 passage .*File not uploaded\. 1 of 2 pages has no text and was not sent, so no answer covers it: 2\. It may just be blank\. /.test(one), `one page left out: ${one}`);
const sparse = lastLine((await c.tool("doc_extract", { path: file("sparse.pdf"), ...ARGS.doc_extract })).text);
check(/^Sent 30 passages .* 30 of 60 pages .*: 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24 and 18 more\. /.test(sparse), `a long list of pages is cut: ${sparse}`);
const full = lastLine((await c.tool("doc_ask", { path: file("full.pdf"), ...ARGS.doc_ask })).text);
check(/^Sent 2 passages \(0\.0 kB of text\) to ToolSnap\. File not uploaded\.$/.test(full), `a PDF with text on every page gets the usual line: ${full}`);

await c.close();
await remote.close();
done();
