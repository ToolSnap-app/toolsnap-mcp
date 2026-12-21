// Fase OCR: scores every engine's outputs (out/<engine>/<id>.txt, plus an
// optional out/<engine>/<id>.meta.json with timing/cost) against the
// references of the manifests and prints per-group medians.
// Usage: node spike/ocr/report.mjs <workdir> [engine ...]
import { readFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { score } from "./score.mjs";

const W = process.argv[2];
const engines = process.argv.slice(3).length ? process.argv.slice(3) : readdirSync(path.join(W, "out"));
const cases = [];
for (const m of ["manifest-synthetic.json", "manifest-real.json"]) {
  const p = path.join(W, m);
  if (existsSync(p)) cases.push(...JSON.parse(readFileSync(p, "utf8")).cases);
}
const med = (xs) => {
  const v = xs.filter((x) => x != null && !Number.isNaN(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const h = Math.floor(v.length / 2);
  return v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2;
};
const p90 = (xs) => {
  const v = xs.filter((x) => x != null).sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.ceil(0.9 * v.length) - 1)] : null;
};
const pct = (x) => (x == null ? "—" : (100 * x).toFixed(1) + " %");
const all = {};
for (const e of engines) {
  const rows = [];
  for (const c of cases) {
    const t = path.join(W, "out", e, `${c.id}.txt`);
    if (!existsSync(t)) continue;
    const ref = readFileSync(path.join(W, c.ref), "utf8");
    const hyp = readFileSync(t, "utf8");
    const metaP = path.join(W, "out", e, `${c.id}.meta.json`);
    const meta = existsSync(metaP) ? JSON.parse(readFileSync(metaP, "utf8")) : {};
    rows.push({ id: c.id, group: c.group, lang: c.lang, layout: c.layout, variant: c.variant ?? c.kind, ...score(ref, hyp), ...meta });
  }
  all[e] = rows;
  console.log(`\n=== ${e} (${rows.length} pages)`);
  for (const r of rows) {
    const extra = [r.seconds != null ? `${r.seconds.toFixed(1)} s` : "", r.usd != null ? `$${r.usd.toFixed(5)}` : ""].filter(Boolean).join(" ");
    console.log(`${r.id} ${r.group.padEnd(8)} ${r.lang} ${String(r.variant).padEnd(11)} CER ${pct(r.cer).padStart(8)} WER ${pct(r.wer).padStart(8)} recall ${pct(r.recall).padStart(8)} ins ${pct(r.insert_rate).padStart(7)} out ${r.hyp_chars} ${extra}`);
  }
  const groups = [...new Set(rows.map((r) => r.group))];
  for (const g of groups) {
    for (const lang of ["en", "es", "*"]) {
      const rs = rows.filter((r) => r.group === g && (lang === "*" || r.lang === lang));
      if (!rs.length) continue;
      console.log(
        `  ${g.padEnd(9)} ${lang.padEnd(2)} n=${rs.length} CER med ${pct(med(rs.map((r) => r.cer)))} p90 ${pct(p90(rs.map((r) => r.cer)))} | WER med ${pct(med(rs.map((r) => r.wer)))} | recall med ${pct(med(rs.map((r) => r.recall)))} | ins med ${pct(med(rs.map((r) => r.insert_rate)))}` +
          (rs[0].seconds != null ? ` | s/page med ${med(rs.map((r) => r.seconds)).toFixed(2)}` : "") +
          (rs[0].usd != null ? ` | $/page med ${med(rs.map((r) => r.usd)).toFixed(5)} p90 ${p90(rs.map((r) => r.usd)).toFixed(5)}` : ""),
      );
    }
  }
}
writeFileSync(path.join(W, "scores.json"), JSON.stringify(all, null, 1));
