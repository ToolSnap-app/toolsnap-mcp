// Fase OCR: CER, WER, order-free word recall and insertions of an OCR output
// against a reference. Same normalisation for every engine (FASE-OCR.md).

export function normalize(s) {
  return s
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033«»]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\u00AD/g, "")
    .replace(/(\p{L})-\s*\n\s*(\p{Ll})/gu, "$1$2") // hyphen at end of line joined
    .replace(/[*_#>|`]+/g, " ") // markdown markup the model may add
    .replace(/\s+/g, " ")
    .trim();
}

function lev(a, b) {
  // a, b: arrays (chars or words). O(n·m) time, O(m) memory.
  const n = a.length, m = b.length;
  if (!n) return m;
  if (!m) return n;
  let prev = new Uint32Array(m + 1), cur = new Uint32Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    cur[0] = i;
    const ai = a[i - 1];
    for (let j = 1; j <= m; j++) {
      const c = ai === b[j - 1] ? 0 : 1;
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + c);
      cur[j] = v;
    }
    [prev, cur] = [cur, prev];
  }
  return prev[m];
}

const words = (s) => s.split(" ").filter(Boolean);
const wordKey = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

export function score(refRaw, hypRaw) {
  const ref = normalize(refRaw), hyp = normalize(hypRaw);
  const rw = words(ref), hw = words(hyp);
  const cer = ref.length ? lev([...ref], [...hyp]) / ref.length : hyp.length ? 1 : 0;
  const wer = rw.length ? lev(rw, hw) / rw.length : hw.length ? 1 : 0;
  // order-free recall and insertions on lowercased alphanumeric word keys
  const bag = new Map();
  for (const w of rw.map(wordKey).filter(Boolean)) bag.set(w, (bag.get(w) || 0) + 1);
  let hit = 0, ins = 0;
  const hk = hw.map(wordKey).filter(Boolean);
  for (const w of hk) {
    const c = bag.get(w) || 0;
    if (c > 0) { hit++; bag.set(w, c - 1); } else ins++;
  }
  const rk = rw.map(wordKey).filter(Boolean).length;
  return {
    ref_chars: ref.length,
    hyp_chars: hyp.length,
    cer: +cer.toFixed(4),
    wer: +wer.toFixed(4),
    recall: rk ? +(hit / rk).toFixed(4) : null,
    inserted_words: ins,
    insert_rate: rk ? +(ins / rk).toFixed(4) : null,
    hyp_words: hk.length,
  };
}
