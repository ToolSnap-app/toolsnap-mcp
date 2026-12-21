// Fase OCR, brazo B: can Haiku give word boxes? 144 dpi image (1224x1584 px, under the resize limits so
// coordinates are the image's own); ask for the boxes of the first 60 words; IoU against the digital source's word boxes.
import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
const [W, id, srcFile, page] = process.argv.slice(2);
const LEDGER = path.join(W, "ledger.jsonl");
const spent = readFileSync(LEDGER, "utf8").split("\n").filter(Boolean).reduce((s, l) => s + JSON.parse(l).usd, 0);
if (spent + 0.01 > 10) process.exit(2);
const png = path.join(W, `box-${id}.png`);
execFileSync("darkline", ["render", "-q", "-p", "1", "--dpi", "144", path.join(W, "set", `${id}.pdf`), png]);
const client = new Anthropic();
const msg = await client.messages.create({
  model: "claude-haiku-5-5", max_tokens: 8000, thinking: { type: "disabled" }, output_config: { effort: "low", format: { type: "json_schema", schema: {
    type: "object", additionalProperties: false, required: ["words"], properties: { words: { type: "array", items: { type: "object", additionalProperties: false, required: ["text", "x0", "y0", "x1", "y1"],
      properties: { text: { type: "string" }, x0: { type: "number" }, y0: { type: "number" }, x1: { type: "number" }, y1: { type: "number" } } } } } } } },
  messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: readFileSync(png).toString("base64") } },
    { type: "text", text: "The image is 1224x1584 pixels. List the first 60 words of the page in reading order, each with its bounding box in pixels of this image (x0,y0 top-left; x1,y1 bottom-right)." }] }],
});
const u = msg.usage, usd = u.input_tokens * 0.1e-6 + u.output_tokens * 0.5e-6;
appendFileSync(LEDGER, JSON.stringify({ at: new Date().toISOString(), engine: "boxes", id, input_tokens: u.input_tokens, output_tokens: u.output_tokens, usd }) + "\n");
const got = JSON.parse(msg.content.find((b) => b.type === "text").text).words;
const ref = JSON.parse(execFileSync("darkline", ["words", "--json", "-q", "-p", page, path.join(W, "src", srcFile)]).toString()).words;
const k = 2; // 144 dpi / 72
const iou = (a, b) => { const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])), iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1])); const i = ix * iy; return i / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - i); };
let n = 0, ok = 0, tot = 0; const ious = [];
for (const w of got) {
  const cands = ref.filter((r) => r.text.replace(/\W/g, "") === w.text.replace(/\W/g, ""));
  if (!cands.length) continue;
  n++;
  const best = Math.max(...cands.map((r) => iou([w.x0, w.y0, w.x1, w.y1], r.bbox.map((v) => v * k))));
  ious.push(best); if (best >= 0.3) ok++;
}
ious.sort((a, b) => a - b);
console.log(JSON.stringify({ id, words: got.length, matched: n, iou_ge_0_3: ok, median_iou: +ious[Math.floor(ious.length / 2)]?.toFixed(2), usd: +usd.toFixed(5) }));
