// Word and Excel files: what the reader gets out of them, what it refuses, and
// what the tools of the companion do with them.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { formatKind, formatNumber, readExcel, readWord } from "../office.js";
import { docx, num, p, text, xlsx, zip } from "./_office.js";
import { check, done, initialized, startClient, tmpDir } from "./_support.js";

const word = (body: string, parts?: Record<string, string>) => readWord(docx(body, parts));
const same = (got: unknown, want: unknown, msg: string) => check(JSON.stringify(got) === JSON.stringify(want), `${msg}: ${JSON.stringify(got)}`);
const fails = (f: () => unknown, re: RegExp, msg: string) => {
  let said = "(no error)";
  try {
    f();
  } catch (err) {
    said = (err as Error).message;
  }
  check(re.test(said), `${msg}: ${said.slice(0, 160)}`);
};

// --- Word: text ------------------------------------------------------------------
same(word(p("Uno &amp; dos &lt;tres&gt; &#241; &#x20AC;") + p("") + p("fin")).text, "Uno & dos <tres> ñ €\n\nfin", "entities, and an empty paragraph");
same(word("<w:p><w:r><w:t>a</w:t></w:r><!-- <w:t>no</w:t> --><w:r><w:t><![CDATA[<b>]]></w:t><w:tab/><w:t>c</w:t><w:br/><w:t>d</w:t><w:noBreakHyphen/><w:t>e</w:t></w:r></w:p>").text, "a<b>\tc\nd-e", "comments, CDATA, tabs and breaks");
same(word("<w:p w:x='a>b'><w:hyperlink><w:r><w:t>link</w:t></w:r></w:hyperlink><w:r><w:instrText> PAGEREF x </w:instrText></w:r><w:sdt><w:sdtPr><w:t>no</w:t></w:sdtPr><w:sdtContent><w:r><w:t> field</w:t></w:r></w:sdtContent></w:sdt></w:p>").text, "link field", "links and content controls are text, field codes are not");
same(readWord(docx("x").length ? zip([{ name: "word/document.xml", data: Buffer.from('\ufeff<?xml version="1.0" encoding="UTF-16"?><ns0:document><ns0:body><ns0:p><ns0:r><ns0:t>año</ns0:t></ns0:r></ns0:p></ns0:body></ns0:document>', "utf16le"), store: true }]) : new Uint8Array()).text, "año", "UTF-16, another prefix, stored and without relations");
same(word("<w:p><w:r><w:t>out </w:t><mc:AlternateContent><mc:Choice><w:txbxContent><w:p><w:r><w:t>in the box</w:t></w:r></w:p></w:txbxContent></mc:Choice><mc:Fallback><w:p><w:r><w:t>in the box</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent><w:t>side</w:t></w:r></w:p>").text, "in the box\nout side", "a text box is a paragraph of its own, once");
const cell = (s: string) => `<w:tc>${s}</w:tc>`;
same(word(`<w:tbl><w:tr>${cell(p("A"))}${cell(p("B1") + p("B2"))}</w:tr><w:tr>${cell("<w:p/>")}${cell(`<w:tbl><w:tr>${cell(p("x"))}${cell(p("y"))}</w:tr></w:tbl><w:p/>`)}</w:tr></w:tbl>`).text, "A | B1 B2\n | x | y", "a table row per line, one inside another too");
same(word('<w:p><w:r><w:sym w:font="Wingdings" w:char="F0FE"/><w:t> yes </w:t><w:sym w:font="Wingdings" w:char="F0A8"/><w:t> no</w:t></w:r></w:p>').text, "☑ yes ☐ no", "checkboxes drawn with a symbol font");
const frac = "<m:oMath><m:f><m:num><m:r><m:t>a+b</m:t></m:r></m:num><m:den><m:r><m:t>2c</m:t></m:r></m:den></m:f></m:oMath>";
same(word(`<w:p>${frac}</w:p>`).text, "(a+b)/(2c)", "a fraction keeps its bar");
same(word("<w:p><m:nary><m:naryPr><m:chr m:val='∑'/></m:naryPr><m:sub/><m:sup/><m:e><m:d><m:e><m:r><m:t>x</m:t></m:r></m:e></m:d></m:e></m:nary></w:p>").text, "∑(x)", "and a sum its sign and its brackets");

// --- Word: headings and numbers ------------------------------------------------------
const styles = '<w:style w:styleId="Ttulo1"><w:name w:val="heading 1"/></w:style><w:style w:styleId="Mio"><w:name w:val="Mi título"/><w:basedOn w:val="Ttulo2"/></w:style><w:style w:styleId="Ttulo2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr></w:style><w:style w:styleId="TDC1"><w:name w:val="toc 1"/></w:style><w:style w:styleId="Loop"><w:name w:val="loop"/><w:basedOn w:val="Loop"/></w:style>';
const lvl = (i: number, fmt: string, t: string, more = "") => `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${t}"/>${more}</w:lvl>`;
const numbering = `<w:abstractNum w:abstractNumId="0">${lvl(0, "upperRoman", "Capítulo %1.")}${lvl(1, "decimal", "Artículo %2.", '<w:lvlRestart w:val="0"/>')}${lvl(2, "lowerLetter", "%3)")}</w:abstractNum>
<w:abstractNum w:abstractNumId="1">${lvl(0, "decimal", "%1.")}${lvl(1, "decimal", "%1.%2")}${lvl(2, "bullet", "")}</w:abstractNum>
<w:abstractNum w:abstractNumId="2"><w:styleLink w:val="Lista"/>${lvl(0, "decimalZero", "%1")}</w:abstractNum><w:abstractNum w:abstractNumId="3"><w:numStyleLink w:val="Lista"/></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num><w:num w:numId="3"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="7"/></w:lvlOverride></w:num><w:num w:numId="4"><w:abstractNumId w:val="3"/></w:num><w:num w:numId="5"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0">${lvl(0, "upperLetter", "Anexo %1")}</w:lvlOverride></w:num>`;
const n = (id: number, l: number) => `<w:numPr><w:ilvl w:val="${l}"/><w:numId w:val="${id}"/></w:numPr>`;
const st = (s: string, more = "") => `<w:pStyle w:val="${s}"/>${more}`;
const legal = word(
  p("Índice ... 3", st("TDC1")) + p("Objeto", st("Ttulo1", n(1, 0))) + p("Partes", st("Mio")) + p("una", n(1, 2)) + p("otra", n(1, 2)) + p("Precio", st("Ttulo2")) + p("Final", st("Ttulo1", n(1, 0))) + p("Fuero", st("Ttulo2")) + p("sin número", st("Ttulo2", '<w:numPr><w:numId w:val="0"/></w:numPr>')) + p("dentro", "<w:outlineLvl w:val='2'/>") + p("bucle", st("Loop")),
  { styles, numbering },
).text.split("\n");
same(legal, ["# Capítulo I. Objeto", "## Artículo 1. Partes", "a) una", "b) otra", "## Artículo 2. Precio", "# Capítulo II. Final", "## Artículo 3. Fuero", "## sin número", "### dentro", "bucle"], "headings by style, by the style it is based on and by level; numbers worked out, articles that go on across chapters, and no table of contents");
same(word([n(2, 0), n(2, 1), n(2, 1), n(2, 2), n(2, 0), n(2, 1), n(3, 0), n(3, 0), n(4, 0), n(5, 0), n(99, 0), n(2, 999999999)].map((x) => p("·", x)).join(""), { numbering }).text.split("\n"), ["1. ·", "1.1 ·", "1.2 ·", "- ·", "2. ·", "2.1 ·", "7. ·", "8. ·", "01 ·", "Anexo I ·", "·", "·"], "lists of several levels, started again, taken from a list style, redefined, and that do not exist");

// --- Word: what is not in the text --------------------------------------------------------
const tracked = word(
  `<w:p><w:r><w:t>Paga </w:t></w:r><w:del w:author="x"><w:r><w:delText>100</w:delText><w:t>100</w:t></w:r></w:del><w:ins w:author="x"><w:r><w:t>200</w:t></w:r></w:ins><w:r><w:rPr><w:vanish/></w:rPr><w:t>secreto</w:t></w:r><w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t> euros</w:t></w:r><w:r><w:footnoteReference w:id="7"/></w:r></w:p><w:moveFrom w:author="x">${p("de aquí")}</w:moveFrom><w:p><w:r><w:drawing><a:blip/><a:moveTo><a:pt/></a:moveTo></w:drawing></w:r></w:p>`,
  { footnotes: `<w:footnote w:id="-1">${p("---")}</w:footnote><w:footnote w:id="7">${p("Más IVA.")}</w:footnote>`, comments: `<w:comment w:id="0" w:author="Ana">${p("¿Seguro?")}</w:comment>`, header: p("Borrador"), footer: p("Página 1") },
);
same(tracked.text, "Paga 200 euros[^1]", "deleted, moved and hidden text is left out");
same(tracked.more, [{ name: "footnotes", text: "[^1]: Más IVA." }, { name: "comments", text: "[Comment by Ana] ¿Seguro?" }, { name: "page headers and footers", text: "[Page header] Borrador\n[Page footer] Página 1" }], "notes, comments and page headers come apart");
check(tracked.notes.length === 3 && /tracked changes/.test(tracked.notes[0]) && /hidden text \(1 piece\)/.test(tracked.notes[1]) && /1 image:/.test(tracked.notes[2]), `and the notes say what was left out: ${tracked.notes.join(" ")}`);
same(word("<w:p><w:r><w:drawing><a:moveTo><a:pt/></a:moveTo></w:drawing><w:t>x</w:t></w:r></w:p>").notes, [], "the stroke of a drawing is not a tracked change");

// --- Damaged and hostile files -----------------------------------------------------------
const good = docx(p("hola"));
fails(() => readWord(Buffer.from("not a zip at all")), /damaged or is not a real Office file/, "not a zip");
fails(() => readWord(Buffer.alloc(0)), /damaged/, "empty");
for (const cut of [30, 200, good.length - 30]) fails(() => readWord(good.subarray(0, cut)), /damaged/, `cut at ${cut} bytes`);
fails(() => readWord(Buffer.concat([Buffer.from("d0cf11e0a1b11ae1", "hex"), Buffer.alloc(600)])), /password, or is in the old Office format/, "old or encrypted");
fails(() => readWord(zip([{ name: "word/document.xml", data: "<w:document/>", flags: 1 }])), /protected with a password/, "zip with a password");
fails(() => readWord(xlsx([{ name: "a", rows: "" }])), /damaged|no Word document/, "a workbook with a Word name");
fails(() => readExcel(good), /damaged|no sheets|no workbook/, "a Word document with an Excel name");
fails(() => readWord(zip([{ name: "word/document.xml", data: '<!DOCTYPE x [<!ENTITY a "aaaa">]><w:document/>' }])), /declares its own types/, "a DOCTYPE, where entity bombs live");
fails(() => word('<w:p w:a="'), /cut short/, "XML cut inside an attribute");
{
  // Every byte changed in turn: an error or a text, never a crash of another kind.
  let other = "";
  for (let i = 0; i < good.length; i += 3) {
    const b = Buffer.from(good);
    b[i] ^= 0xff;
    try {
      readWord(b);
    } catch (err) {
      if (!/^(The file |It )/.test((err as Error).message)) other = `${i}: ${(err as Error).message}`;
    }
  }
  check(!other, `a file with one byte wrong gives its text or a clear error: ${other}`);
}
const quick = (f: () => unknown, ms: number, msg: string) => {
  const t = performance.now();
  try {
    f();
  } catch {
    /* only the time matters here */
  }
  const took = Math.round(performance.now() - t);
  check(took < ms, `${msg}: ${took} ms`);
};
const bomb = zip([{ name: "word/document.xml", data: Buffer.alloc(210_000_000, 32) }]);
check(bomb.length < 1_000_000, `the bomb is small: ${bomb.length}`);
fails(() => readWord(bomb), /unpacks to more than 200 MB/, "a zip bomb");
quick(() => word(p(" ".repeat(3_000_000) + "x")), 3000, "a paragraph of three million spaces");
quick(() => word(`<w:p ${"a='b' ".repeat(200_000)}/>`.repeat(3)), 3000, "a tag with 200,000 attributes");
quick(() => word("<w:tbl><w:tr><w:tc>".repeat(100_000)), 3000, "100,000 tables one inside another");
quick(() => word(p("·", n(1, 0)).repeat(50_000), { numbering: `<w:abstractNum w:abstractNumId="0">${lvl(0, "decimal", "%1".repeat(100_000))}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>` }), 5000, "50,000 paragraphs with an endless number");
fails(() => readExcel(xlsx([{ name: "a", rows: `<row>${'<c t="s"><v>0</v></c>'.repeat(3000)}</row>` }], { strings: `<si><t>${"x".repeat(50_000)}</t></si>` })), /million characters/, "one long text repeated in thousands of cells");
const letters = (i: number): string => (i < 0 ? "" : letters(Math.floor(i / 26) - 1) + String.fromCharCode(65 + (i % 26)));
fails(() => readExcel(xlsx([{ name: "a", rows: Array.from({ length: 4000 }, (_, i) => `<row r="${i + 1}">${num(`${letters(i)}${i + 1}`, 1)}</row>`).join("") }])), /more than 5,000,000 cells/, "a diagonal, which fills a square of 16 million cells");

// --- Excel -------------------------------------------------------------------------------
const fmt = (code: string, v: string, d1904 = false) => formatNumber(v, formatKind(code), d1904);
for (const [code, v, want] of [
  ["dd/mm/yyyy", "46082", "2026-03-01"], ["yyyy-mm-dd hh:mm", "46082.75", "2026-03-01 18:00:00"], ["[$-C0A]d \"de\" mmmm;@", "46082", "2026-03-01"], ["mmm-yy", "46082", "2026-03-01"],
  ["h:mm", "0.5", "12:00:00"], ["mm:ss.0", "0.5", "12:00:00"], ["[h]:mm", "1.5", "36:00:00"], ["dd/mm/yyyy", "59", "1900-02-28"], ["dd/mm/yyyy", "60", "1900-02-29"], ["dd/mm/yyyy", "61", "1900-03-01"], ["dd/mm/yyyy", "1", "1900-01-01"],
  ["0.0%", "0.21", "21%"], ["00000", "8001", "08001"], ["#,##0.00 \"días\"", "3.5", "3.5"], ["0.00 \"h\"", "3.5", "3.5"], ["General", "0.30000000000000004", "0.3"], ["General", "1234567.891", "1234567.891"], ["[Red]-0.00", "-2", "-2"], ["dd/mm/yyyy", "-5", "-5"], ["dd/mm/yyyy", "1e30", "1e+30"], ["0.00E+00", "12345", "12345"], ["dd/mm/yyyy", "abc", "abc"],
]) same(fmt(code, v), want, `${v} as ${code}`);
same(fmt("dd/mm/yyyy", "44620", true), "2026-03-01", "dates counted from 1904");

const stylesX = '<numFmts><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts><cellStyleXfs><xf numFmtId="9"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="14"/></cellXfs>';
const book = readExcel(
  xlsx(
    [
      { name: "Datos &amp; más", rows: `<row r="2"><c r="B2" t="s"><v>0</v></c><c r="D2" t="s"><v>1</v></c></row><row r="5" hidden="1">${num("A5", 46082, 1)}<c r="B5" t="b"><v>1</v></c><c r="C5" t="e"><v>#N/A</v></c><c r="D5" t="str"><f>A1&amp;"x"</f><v>x_x000A_y</v></c><c r="E5"><f>SUM(A1)</f></c><c r="F5"><f>1+1</f><v>2</v></c></row><row/><row><c><v>9</v></c><c t="inlineStr"><is><r><t>ri</t></r><r><t>co</t></r></is></c></row>`, after: '<mergeCells><mergeCell ref="A1:B1"/></mergeCells>' },
      { name: "Oculta", rows: `<row r="1">${text("A1", "z")}</row>`, state: "veryHidden" },
      { name: "Gráfico", rows: "", type: "chartsheet" },
    ],
    { strings: "<si><t>uno</t><rPh><t>no</t></rPh></si><si><r><t>do</t></r><r><t xml:space='preserve'>s </t></r></si>", styles: stylesX },
  ),
);
same(book[0].rows, [{ row: 2, cells: ["", "uno", "", "dos "] }, { row: 5, cells: ["2026-03-01", "TRUE", "#N/A", "x\ny", "=SUM(A1)", "2"] }, { row: 7, cells: ["9", "rico"] }], "shared, rich and inline text, dates, booleans, errors, formulas and empty cells");
same([book[0].name, book[0].hidden_rows, book[0].merged, book[0].no_result, book[1].hidden, book[2].chart], ["Datos & más", 1, 1, 1, true, true], "name, hidden rows, merged cells, formulas without a result, hidden and chart sheets");

// --- The tools -----------------------------------------------------------------------------
const dir = await tmpDir();
const at = (...x: string[]) => path.join(dir, ...x);
await mkdir(at("mix"));
const contract = docx(p("CONTRATO", st("Ttulo1")) + p("Artículo 5. Permanencia. El cliente se obliga a seis meses, según el artículo 7, y a pagar la renta que se fija en el anexo, sin que quepa prórroga alguna salvo pacto escrito.") + p("Artículo 7. Fianza") + p("Dos mensualidades."), { styles, footnotes: "" });
await writeFile(at("mix", "contrato.docx"), contract);
await writeFile(at("mix", "nota.md"), "# Nota\n\n```sh\n# no es un título\n```\n\n## Artículo 12\n\nVer artículo 5.\n\n**Artículo 13.** Otro.\n");
const sales = [`<row r="1">${text("A1", "Informe de ventas")}</row>`, `<row r="3">${text("A3", "Cliente")}${text("B3", "Importe")}${text("C3", "Importe")}</row>`, ...["Ana|120|1", "Beñat|80|2", "Ana|40|3"].map((r, i) => { const [a, b, c] = r.split("|"); return `<row r="${i + 4}">${text(`A${i + 4}`, a)}${num(`B${i + 4}`, b)}${num(`C${i + 4}`, c)}${i ? "" : num("D4", 9)}</row>`; })].join("");
await writeFile(at("mix", "ventas.xlsx"), xlsx([{ name: "Ventas", rows: sales }, { name: "Vacía", rows: "" }]));
await writeFile(at("dos.xlsx"), xlsx([{ name: "Uno", rows: sales }, { name: "2", rows: `<row r="1">${text("A1", "k")}</row><row r="2">${text("A2", "v")}</row>`, state: "hidden" }]));
await writeFile(at("roto.docx"), good.subarray(0, 100));
await mkdir(at("scan"));
await writeFile(at("scan", "scan.docx"), docx("<w:p><w:r><w:drawing><a:blip/></w:drawing></w:r></w:p>"));
await writeFile(at("scan", "bad.docx"), good.subarray(0, 100));
await writeFile(at("viejo.doc"), "x");

const c = startClient(["--offline", "--root", dir]);
await initialized(c);
const call = async (name: string, args: Record<string, unknown>) => {
  const r = await c.tool(name, args);
  let json: any = null;
  try {
    json = JSON.parse(r.text);
  } catch {
    /* an error, or CSV */
  }
  return { ...r, json };
};
const find = async (query: string, mode: string, where = "mix") => call("doc_search", { path: at(where), query, mode });

const o = await call("doc_outline", { path: at("mix", "contrato.docx") });
check(o.json?.type === "word" && o.json.headings?.length === 3 && o.json.headings[0].title === "CONTRATO" && o.json.headings[1].title.startsWith("Artículo 5. Permanencia"), `outline of a Word file: ${JSON.stringify(o.json?.headings)}`);
await writeFile(at("clausulas.docx"), docx(["REUNIDOS", "De una parte, Ana.", "PRIMERA.- Objeto. Se arrienda el local.", "Primera línea de un párrafo normal", "SEGUNDA: Plazo. Un año.", "Cláusula 3ª Renta. Mil euros.", "Décima segunda.- Fuero. Bilbao.", "La segunda parte no cuenta."].map((t) => p(t)).join("")));
const cl = await call("doc_outline", { path: at("clausulas.docx") });
same(cl.json?.headings?.map((h: any) => h.line), [1, 3, 5, 6, 7], "the clauses of a contract without heading styles");
const two2 = await call("doc_read", { path: at("clausulas.docx"), section: "plazo" });
same(two2.json?.text, "SEGUNDA: Plazo. Un año.", "and one of them read on its own");
const long = "Condiciones " + "muy ".repeat(40) + "largas";
await writeFile(at("largo.docx"), docx(p(long, st("Ttulo1")) + p("texto"), { styles }));
const lo = await call("doc_outline", { path: at("largo.docx") });
check(lo.json?.headings?.length === 1, `a long heading is still one: ${lo.text}`);
const ox = await call("doc_outline", { path: at("mix", "ventas.xlsx") });
same(ox.json?.sheets, [{ name: "Ventas", rows: 3, header_row: 3, above_header: ["Informe de ventas"], columns: [{ name: "Cliente", type: "text" }, { name: "Importe", type: "integer" }, { name: "Importe (2)", type: "integer" }, { name: "column_D", type: "integer" }] }, { name: "Vacía", rows: 0 }], "outline of a workbook: the header is not the title above it");
const om = await call("doc_outline", { path: at("mix", "nota.md") });
check(!/no es un título/.test(om.text) && /Artículo 12/.test(om.text), `a comment in a block of code is not a heading: ${om.text.slice(0, 200)}`);

for (const [mode, q] of [["bm25", "permanencia"], ["term", "seis meses"], ["regex", "seis\\s+meses"]]) {
  const r = await find(q, mode);
  check(r.json?.results?.[0]?.file.endsWith("contrato.docx") && r.json.searched.files === 3 && r.json.not_read === undefined && (mode !== "term" || r.json.complete === true), `${mode} finds it in the Word file: ${r.text.slice(0, 200)}`);
}
const ana = await find("Ana", "term");
same(ana.json?.results?.map((x: any) => [x.sheet, x.row]), [["Ventas", 4], ["Ventas", 6]], "a search in a workbook gives the sheet and the row");
const refs = await find("Artículo 7", "refers_to");
check(refs.json?.results?.length === 1 && refs.json.results[0].file.endsWith("contrato.docx"), `a citation in the paragraph that opens the article counts: ${refs.text.slice(0, 300)}`);
const five = await find("Artículo 5", "refers_to");
check(five.json?.results?.length === 1 && five.json.results[0].file.endsWith("nota.md") && /12/.test(JSON.stringify(five.json.results[0])), `and "## Artículo 12" is a section: ${five.text.slice(0, 400)}`);
const scan = await find("hola", "term", "scan");
check(scan.json?.complete === false && scan.json.skipped?.length === 2 && /images and no text/.test(scan.text) && /damaged/.test(scan.text), `a Word file that is a picture, and a broken one, leave the list incomplete: ${scan.text.slice(0, 400)}`);

const sec = await call("doc_read", { path: at("mix", "ventas.xlsx"), section: "ventas" });
check(/3: Cliente \| Importe \| Importe\n4: Ana \| 120 \| 1 \| 9/.test(sec.json?.text ?? ""), `a sheet read by its name: ${sec.text.slice(0, 200)}`);
const bad = await call("doc_read", { path: at("mix", "ventas.xlsx"), section: "nada" });
check(bad.isError && /Sheets: Ventas, Vacía/.test(bad.text), `a sheet that does not exist: ${bad.text}`);
const broken = await call("doc_read", { path: at("roto.docx") });
check(broken.isError && /damaged/.test(broken.text), `a broken file: ${broken.text}`);
const old = await call("doc_read", { path: at("viejo.doc") });
check(old.isError && /Save a copy as \.docx/.test(old.text), `an old .doc says what to do: ${old.text.slice(-60)}`);

const q = await call("csv_query", { path: at("mix", "ventas.xlsx"), filter: "Cliente = Ana", sort_by: "Importe" });
same([q.json?.meta?.sheet, q.json?.meta?.header_row, q.json?.rows], ["Ventas", 3, [{ Cliente: "Ana", Importe: "40", "Importe (2)": "3", column_D: "" }, { Cliente: "Ana", Importe: "120", "Importe (2)": "1", column_D: "9" }]], "csv_query on a sheet, with columns that can be told apart");
const which = await call("csv_query", { path: at("dos.xlsx") });
check(which.isError && /2 sheets with data.*"Uno" \(5 rows\), "2" \(2 rows, hidden\)/.test(which.text), `with several sheets it asks which: ${which.text}`);
const two = await call("csv_query", { path: at("dos.xlsx"), sheet: 2 });
check(two.json?.meta?.sheet === "2" && two.json.meta.sheet_is_hidden === true && two.json.rows[0].k === "v", `a sheet by its number: ${two.text.replace(/\s+/g, " ").slice(0, 200)}`);
const hid = await call("doc_search", { path: at("dos.xlsx"), query: "v", mode: "regex" });
check(hid.json?.results?.some((x: any) => x.sheet === "2" && x.sheet_is_hidden === true && x.row === 2) && !hid.json.results.some((x: any) => x.sheet === "Uno" && "sheet_is_hidden" in x), `a hit in a hidden sheet says so: ${hid.text.slice(0, 300)}`);
await writeFile(at("muchas.xlsx"), xlsx([{ name: "a", rows: `<row><c><v>7</v></c></row>`.repeat(25_000) }]));
const many = await call("doc_search", { path: at("muchas.xlsx"), query: "7", mode: "regex", k: 1 });
check(many.json?.total_hits === 25_000, `all the rows that match are counted: ${many.json?.total_hits}`);
// As saved by Excel for Mac in a real sheet: one value left in the last column there is.
const far = xlsx([{ name: "Plan", rows: `<row r="1">${text("B1", "Lunes")}${text("C1", "Martes")}${text("D1", "Jueves")}</row><row r="2">${text("A2", "Bach")}${num("B2", 45)}${num("XFD2", 30)}</row><row r="3">${text("A3", "Jazz")}${num("D3", 20)}</row>` }]);
same(readExcel(far)[0].rows, [{ row: 1, cells: ["", "Lunes", "Martes", "Jueves"] }, { row: 2, cells: ["Bach", "45", "", "", "30"] }, { row: 3, cells: ["Jazz", "", "", "20"] }], "a value in the last column does not fill the row with 16,000 empty cells");
await writeFile(at("lejos.xlsx"), far);
const fo = await call("doc_outline", { path: at("lejos.xlsx") });
check(fo.json?.sheets?.[0].header_row === 1 && fo.json.sheets[0].columns.length === 5 && fo.json.sheets[0].columns[4].name === "column_XFD" && /from column XFD on/.test(fo.json.note), `it is counted, named and mentioned: ${fo.text.slice(0, 400)}`);
const fq = await call("csv_query", { path: at("lejos.xlsx"), select: "column_A,Lunes,column_XFD", limit: 1 });
check(fq.json?.rows?.[0]?.column_XFD === "30" && fq.json.rows[0].Lunes === "45" && /column XFD/.test(fq.json.meta.note), `and csv_query can ask for it: ${fq.text.replace(/\s+/g, " ").slice(0, 300)}`);
const row = await call("csv_query", { path: at("dos.xlsx"), sheet: "Uno", header_row: 1, format: "csv" });
check(/^"?Informe de ventas/.test(row.text) && /column names from row 1/.test(row.text), `another header row, as CSV: ${row.text.slice(0, 200)}`);
const none = await call("csv_query", { path: at("dos.xlsx"), sheet: "Uno", header_row: 2 });
check(none.isError && /Row 2 of "Uno" is empty/.test(none.text), `an empty header row: ${none.text}`);
const wrong = await call("html_to_markdown", { path: at("mix", "contrato.docx") });
check(wrong.isError && /does not read Word files/.test(wrong.text), `the other tools say which one to use: ${wrong.text.slice(0, 120)}`);

await c.close();
done();
