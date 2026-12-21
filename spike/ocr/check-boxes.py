"""Fase OCR: searchable-PDF test. For each case, 10 random words (seeded) of the
source page's own words (>= 5 letters): `darkline search` in the searchable PDF
must find the word, and one hit rectangle must overlap the word's box on the
digital source page (IoU >= 0.3). Usage: python3 -I check-boxes.py <workdir> ids..."""
import json, random, subprocess, sys
W = sys.argv[1]
man = {c["id"]: c for c in json.load(open(f"{W}/manifest-synthetic.json"))["cases"]}
srcs = json.load(open(f"{W}/manifest-synthetic.json"))["sources"]
def iou(a, b):
    ix = max(0, min(a[2], b[2]) - max(a[0], b[0])); iy = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy; u = (a[2]-a[0])*(a[3]-a[1]) + (b[2]-b[0])*(b[3]-b[1]) - inter
    return inter / u if u > 0 else 0
tot = ok = found = 0
for cid in sys.argv[2:]:
    c = man[cid]
    src = f"{W}/src/{srcs[c['source']]['file']}"
    ws = json.loads(subprocess.run(["darkline", "words", "--json", "-q", "-p", str(c["page"]), src], capture_output=True, text=True).stdout)["words"]
    cand = [w for w in ws if len(w["text"]) >= 5 and w["text"].isalpha()]
    random.seed(cid)
    pick = random.sample(cand, 10)
    for w in pick:
        hits = json.loads(subprocess.run(["darkline", "search", "--json", "-q", f"{W}/searchable/{cid}.pdf", w["text"]], capture_output=True, text=True).stdout)["hits"]
        rects = [r for h in hits for r in h["rects"]]
        best = max([iou(r, w["bbox"]) for r in rects], default=0)
        tot += 1; found += bool(rects); ok += best >= 0.3
        if best < 0.3: print(cid, w["text"], "hits", len(rects), "best IoU %.2f" % best)
print(f"found {found}/{tot}, on the printed word {ok}/{tot}")
