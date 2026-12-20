// Fase D3 (diagnóstico de calibración): citas que el comprobador no encuentra en ningún sitio.
import { R, readJSONL } from "./lib/common.js";
import { citations } from "./lib/cite.js";
let n = 0; const ROUND = process.env.ROUND ?? "cal1";
for (const r of readJSONL(R(`results/runs-${ROUND}.jsonl`))) for (const c of citations(r.answer)) if (!c.anywhere && n++ < Number(process.env.N ?? 14)) console.log(r.q, r.arm, c.sec, "|", c.full);
