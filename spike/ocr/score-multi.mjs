// Scores a multi-page transcription (=== Page N === markers) page by page against the merged cases' refs.
import { readFileSync } from "node:fs";
import { score } from "./score.mjs";
const [W, file, ...ids] = process.argv.slice(2);
const parts = readFileSync(file, "utf8").split(/=== Page \d+ ===/).slice(1);
let rec = [];
ids.forEach((id, i) => { const r = score(readFileSync(`${W}/set/${id}.ref.txt`, "utf8"), (parts[i] || "").replace(/\[illegible\]|\[no text\]/g, " ")); rec.push(r.recall); console.log(id, "CER", (100 * r.cer).toFixed(1), "recall", (100 * r.recall).toFixed(1), "ins", (100 * r.insert_rate).toFixed(1)); });
