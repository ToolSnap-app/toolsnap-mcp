// Word and Excel files made by hand, so that each test says exactly what is in them.
// Their checksums are left at 0: the reader does not look at them.
import { deflateRawSync } from "node:zlib";

export interface Part {
  name: string;
  data: string | Buffer;
  store?: boolean;
  flags?: number;
}

export function zip(parts: Part[]): Buffer {
  const out: Buffer[] = [];
  const list: Buffer[] = [];
  let at = 0;
  for (const p of parts) {
    const raw = Buffer.isBuffer(p.data) ? p.data : Buffer.from(p.data);
    const data = p.store ? raw : deflateRawSync(raw);
    const name = Buffer.from(p.name);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(p.flags ?? 0, 6);
    h.writeUInt16LE(p.store ? 0 : 8, 8);
    h.writeUInt32LE(data.length, 18);
    h.writeUInt32LE(raw.length, 22);
    h.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    h.copy(c, 6, 4, 30);
    c.writeUInt32LE(at, 42);
    out.push(h, name, data);
    list.push(c, name);
    at += 30 + name.length + data.length;
  }
  const dir = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...out, dir, end]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="r" xmlns:m="m" xmlns:mc="mc" xmlns:a="a"';
const rel = (id: string, type: string, target: string) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
const rels = (inner: string) => `<?xml version="1.0"?><Relationships xmlns="p">${inner}</Relationships>`;

/** `parts`: styles, numbering, footnotes, endnotes, comments, header, footer: what goes inside the root element. */
export function docx(body: string, parts: Record<string, string> = {}, extra: Part[] = []): Buffer {
  return zip([
    { name: "[Content_Types].xml", data: "<Types/>" },
    { name: "_rels/.rels", data: rels(rel("rId1", "officeDocument", "word/document.xml")) },
    { name: "word/document.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${W}><w:body>${body}</w:body></w:document>` },
    { name: "word/_rels/document.xml.rels", data: rels(Object.keys(parts).map((k, i) => rel(`rId${i + 1}`, k, `${k}.xml`)).join("")) },
    ...Object.entries(parts).map(([k, v]) => ({ name: `word/${k}.xml`, data: `<w:${k} ${W}>${v}</w:${k}>` })),
    ...extra,
  ]);
}

export interface SheetXml {
  name: string;
  /** What goes inside <sheetData>. */
  rows: string;
  after?: string;
  state?: string;
  type?: string;
}

export function xlsx(sheets: SheetXml[], opts: { strings?: string; styles?: string; date1904?: boolean } = {}): Buffer {
  return zip([
    { name: "_rels/.rels", data: rels(rel("rId1", "officeDocument", "/xl/workbook.xml")) },
    { name: "xl/workbook.xml", data: `<workbook xmlns="x" xmlns:r="r">${opts.date1904 ? '<workbookPr date1904="1"/>' : ""}<sheets>${sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}" ${s.state ? `state="${s.state}" ` : ""}r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: rels(sheets.map((s, i) => rel(`rId${i + 1}`, s.type ?? "worksheet", `worksheets/sheet${i + 1}.xml`)).join("") + rel("rId90", "sharedStrings", "sharedStrings.xml") + rel("rId91", "styles", "styles.xml")) },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: `<worksheet xmlns="x"><sheetData>${s.rows}</sheetData>${s.after ?? ""}</worksheet>` })),
    ...(opts.strings ? [{ name: "xl/sharedStrings.xml", data: `<sst xmlns="x">${opts.strings}</sst>` }] : []),
    ...(opts.styles ? [{ name: "xl/styles.xml", data: `<styleSheet xmlns="x">${opts.styles}</styleSheet>` }] : []),
  ]);
}

export const p = (text: string, props = "") => `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ""}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
export const text = (ref: string, s: string) => `<c r="${ref}" t="inlineStr"><is><t>${s}</t></is></c>`;
export const num = (ref: string, v: string | number, s = 0) => `<c r="${ref}" s="${s}"><v>${v}</v></c>`;
