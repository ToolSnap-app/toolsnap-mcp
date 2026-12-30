// csv_query on an Excel sheet: the sheet goes through the same engine as a
// CSV, so filters, sorting and limits are the same. Which sheet and which row
// names the columns is always said in the answer: a sheet often starts with a
// title, and a workbook with a sheet nobody asked about.

import type { InputEnv, OfficeSheet } from "../src/tools/input.js";
import { csvQueryTool } from "../src/tools/csv-query.js";
import { headerRowOf } from "../src/tools/doc-tools.js";
import { columnName, readExcel } from "./office.js";

export const EXCEL_PROPS = {
  sheet: { type: "string", description: "Excel only: name of the sheet, or its number from 1. Needed when the workbook has more than one sheet with data." },
  header_row: { type: "number", description: "Excel only: number of the row that names the columns. Default: the first row that fills most of them; the answer says which one was used." },
} as const;

const label = (s: OfficeSheet) => `"${s.name}" (${s.rows.length} rows${s.hidden ? ", hidden" : ""})`;

function pickSheet(sheets: OfficeSheet[], want: unknown): OfficeSheet {
  const full = sheets.filter((s) => s.rows.length > 0);
  if (want === undefined || want === "") {
    if (!full.length) throw new Error("The workbook has no data in its sheets.");
    if (full.length === 1) return full[0];
    throw new Error(`The workbook has ${full.length} sheets with data: say which one with \`sheet\`. Sheets: ${full.slice(0, 40).map(label).join(", ")}.`);
  }
  const name = String(want).trim();
  const found =
    sheets.find((s) => s.name === name) ??
    sheets.find((s) => s.name.trim().toLowerCase() === name.toLowerCase()) ??
    (/^\d+$/.test(name) ? sheets[Number(name) - 1] : undefined);
  if (!found) throw new Error(`No sheet is called "${name}". Sheets: ${sheets.slice(0, 40).map(label).join(", ")}.`);
  if (!found.rows.length) throw new Error(`The sheet "${found.name}" has no data${found.chart ? ": it is only a chart" : ""}.`);
  return found;
}

/** Column names that can be asked for: none empty, none twice. */
function columnNames(cells: string[], width: number): string[] {
  const used = new Set<string>();
  return Array.from({ length: width }, (_, i) => {
    const own = (cells[i] ?? "").replace(/\s+/g, " ").trim() || `column_${columnName(i)}`;
    let name = own;
    for (let n = 2; used.has(name); n++) name = `${own} (${n})`;
    used.add(name);
    return name;
  });
}

const line = (cells: string[]) => cells.map((c) => `"${c.replace(/"/g, '""')}"`).join(",") + "\n";

function csvStream(names: string[], rows: OfficeSheet["rows"]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let at = -1;
  return new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (at < 0) {
        ctrl.enqueue(enc.encode(line(names)));
        at = 0;
      } else if (at >= rows.length) ctrl.close();
      else {
        ctrl.enqueue(enc.encode(rows.slice(at, at + 1000).map((r) => line(r.cells)).join("")));
        at += 1000;
      }
    },
  });
}

export async function excelQuery(args: Record<string, unknown>, env: InputEnv): Promise<string> {
  const { sheet: want, header_row, ...rest } = args;
  const reader = env.localReader!;
  const sheets = readExcel(await reader.read(String(args.path), { maxBytes: env.limits!.localFileBytes! }));
  const sheet = pickSheet(sheets, want);
  let at = headerRowOf(sheet);
  if (header_row !== undefined) {
    at = sheet.rows.findIndex((r) => r.row === Number(header_row));
    if (at < 0) throw new Error(`Row ${String(header_row)} of "${sheet.name}" is empty or does not exist. Its first rows with data: ${sheet.rows.slice(0, 5).map((r) => r.row).join(", ")}.`);
  }
  const body = sheet.rows.slice(at + 1);
  const names = columnNames(sheet.rows[at].cells, body.reduce((n, r) => Math.max(n, r.cells.length), sheet.rows[at].cells.length));
  const out = await csvQueryTool.runWithEnv!(rest, { ...env, localReader: { ...reader, stream: async () => csvStream(names, body) } });
  const notes = [
    ...(sheet.no_result ? [`${sheet.no_result} formula${sheet.no_result === 1 ? " was" : "s were"} saved without a result in this sheet: the formula itself is shown.`] : []),
    ...(sheet.hidden_rows ? [`${sheet.hidden_rows} hidden row${sheet.hidden_rows === 1 ? " is" : "s are"} included.`] : []),
    ...(sheet.merged ? ["The sheet has merged cells: only the first cell of each group has the value."] : []),
  ];
  const where = { sheet: sheet.name, ...(sheet.hidden ? { sheet_is_hidden: true } : {}), header_row: sheet.rows[at].row };
  if (rest.format === "csv") return `${out}\n# [Sheet "${sheet.name}", column names from row ${where.header_row}${notes.length ? `. ${notes.join(" ")}` : ""}]`;
  const { meta, rows } = JSON.parse(out) as { meta: Record<string, unknown>; rows: unknown };
  return JSON.stringify({ meta: { ...where, ...meta, ...(notes.length ? { note: [meta.note, ...notes].filter(Boolean).join(" ") } : {}) }, rows }, null, 2);
}

/** What to do with an Office file given to a tool that would read its bytes as text; null when it is not one. */
export function officeRefusal(tool: string, path: string): string | null {
  const ext = /\.([^./\\]+)$/.exec(path)?.[1].toLowerCase() ?? "";
  if (ext === "docx" || ext === "docm") return `${tool} does not read Word files. Use doc_search to find something in it, doc_read to read it and doc_outline to see its headings.`;
  if (ext === "xlsx" || ext === "xlsm") return `${tool} does not read Excel files. Use csv_query for its rows, doc_outline to see its sheets and doc_search to find something in it.`;
  if (/^(doc|dot|xls|xlt|xlsb)$/.test(ext)) return `${tool} cannot read .${ext}. Save a copy as ${ext.startsWith("d") ? ".docx" : ".xlsx"} to read it.`;
  if (/^(pptx?|ppsx?|odt|ods|odp|pages|numbers|zip)$/.test(ext)) return `${tool} cannot read .${ext} files.`;
  return null;
}
