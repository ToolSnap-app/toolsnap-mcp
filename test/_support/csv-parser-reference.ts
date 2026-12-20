// The StreamingCSVParser exactly as it was at commit 9e7de7e (before the
// 10 MB field cap and the copy-by-runs change), kept only as the reference for
// test/csv-parser-differential.ts. Do not use it in src/.
export class ReferenceCSVParser {
  private field = "";
  private row: string[] = [];
  private inQuotes = false;
  private pendingQuoteDecision = false;
  private skipLFAfterCR = false;
  // Tracks whether the current row has seen a real delimiter/quote/content
  // character, so a truly blank (or whitespace-only) line can be dropped —
  // same as the old line-based parser skipping `line.trim() === ""` — without
  // also dropping a legitimate single-column row whose one field is an
  // explicitly quoted empty string (`""`), which LOOKS blank once collapsed
  // to `[""]` but isn't.
  private sawContentThisRow = false;
  /** True once the current field has opened a quote — see finishField(). */
  private fieldQuoted = false;
  /** True once the current field's closing quote has been consumed. */
  private afterClosingQuote = false;

  /**
   * Fase 25.6 — closes a field, trimming surrounding whitespace ONLY when the
   * field was never quoted (the `skipinitialspace` behaviour every real CSV
   * reader implements). A quoted field keeps its spaces verbatim, because
   * there they are deliberate.
   *
   * Why this matters: `name, city, n` (a space after each comma, which is how
   * a huge share of real CSVs are written) produced header ` city`, so
   * `select`/`filter`/`sort_by` on `city` could never match. `select` failed
   * with "Column(s) not found: city. Available: name,  city, n" — naming the
   * column it claimed was missing — and `filter`/`sort_by` were WORSE: they
   * silently returned 0 rows / skipped the sort, a wrong answer rather than an
   * error. Passing the untrimmed " city" didn't help either, since the
   * requested names were already trimmed on the other side. Hit by a real
   * caller on 2026-07-26 (AirPassengers dataset).
   */
  private finishField(): void {
    this.row.push(this.fieldQuoted ? this.field : this.field.trim());
    this.field = "";
    this.fieldQuoted = false;
    this.afterClosingQuote = false;
  }

  /** Feed a chunk of decoded text; returns any rows completed by it. */
  push(chunk: string): string[][] {
    const rows: string[][] = [];

    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];

      if (this.skipLFAfterCR) {
        this.skipLFAfterCR = false;
        if (ch === "\n") continue;
      }

      if (this.inQuotes) {
        if (this.pendingQuoteDecision) {
          this.pendingQuoteDecision = false;
          if (ch === '"') {
            this.field += '"';
            continue;
          }
          this.inQuotes = false;
          this.afterClosingQuote = true;
          // fall through: `ch` is processed below as a normal (non-quoted) character
        } else if (ch === '"') {
          this.pendingQuoteDecision = true;
          continue;
        } else {
          this.field += ch;
          continue;
        }
      }

      if (ch === '"') {
        this.inQuotes = true;
        // Whitespace BEFORE the opening quote is padding around the delimiter,
        // not content: `a, "b, c"` must yield `b, c`, exactly as `a, b` yields
        // `b`. Without this the commonest quoted case (a field containing a
        // comma) kept the leading space and stayed unmatchable — the very bug
        // this trimming was added to fix.
        if (!this.fieldQuoted && this.field.trim() === "") this.field = "";
        this.fieldQuoted = true;
        this.sawContentThisRow = true;
      } else if (ch === ",") {
        this.finishField();
        this.sawContentThisRow = true;
      } else if (ch === "\r" || ch === "\n") {
        this.finishField();
        const row = this.row;
        this.row = [];
        this.field = "";
        if (this.sawContentThisRow || !(row.length === 1 && row[0].trim() === "")) rows.push(row);
        this.sawContentThisRow = false;
        if (ch === "\r") this.skipLFAfterCR = true;
      } else {
        // Whitespace AFTER the closing quote is padding too (`"a" , "b"`), but
        // only the padding immediately touching the quote — the first
        // non-blank character (even in malformed CSV like `"a" b c`) ends the
        // padding window, so the rest of the field is kept verbatim instead of
        // having its interior spaces silently eaten.
        if (ch.trim() !== "") {
          this.sawContentThisRow = true;
          this.afterClosingQuote = false;
        }
        if (this.afterClosingQuote && ch.trim() === "") continue;
        this.field += ch;
      }
    }

    return rows;
  }

  /** Flush the final (unterminated) row, if any. Call once after the last push(). */
  end(): string[][] {
    if (this.pendingQuoteDecision) {
      this.pendingQuoteDecision = false;
      this.inQuotes = false;
    }
    if (this.field.length === 0 && this.row.length === 0 && !this.sawContentThisRow) return [];
    this.finishField();
    const row = this.row;
    this.row = [];
    const sawContent = this.sawContentThisRow;
    this.sawContentThisRow = false;
    if (!sawContent && row.length === 1 && row[0].trim() === "") return [];
    return [row];
  }
}
