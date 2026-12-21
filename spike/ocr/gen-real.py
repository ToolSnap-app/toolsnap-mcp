"""Fase OCR: wraps the real scans (Wikisource page images, public domain) into
image-only PDFs, the image embedded as is. Run: python3 -I gen-real.py <realscans> <workdir>"""
import hashlib, json, os, shutil, subprocess, sys
R, W = sys.argv[1], sys.argv[2]
src = json.load(open(os.path.join(R, "manifest-real.json")))
items = src if isinstance(src, list) else src.get("items", src.get("cases"))
out = {"generated_by": "spike/ocr/gen-real.py", "cases": []}
sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
for n, it in enumerate(items, 1):
    cid = f"r{n:02d}"
    pdf = os.path.join(W, "set", f"{cid}.pdf")
    img = it["local_scan_path"] if os.path.isabs(it["local_scan_path"]) else os.path.join(R, it["local_scan_path"])
    w, h = map(int, subprocess.run(["magick", "identify", "-format", "%w %h", img], capture_output=True, text=True, check=True).stdout.split())
    # Page sized as if the image were scanned at 150 dpi (Wikimedia thumbnails are 960-1280 px wide).
    size = f"{w * 72 / 150:.1f}x{h * 72 / 150:.1f}"
    subprocess.run(["darkline", "images-to-pdf", "-q", "--page-size", size, img, "-o", pdf], check=True, capture_output=True)
    ref = os.path.join(W, "set", f"{cid}.ref.txt")
    shutil.copy(it["local_ref_path"] if os.path.isabs(it["local_ref_path"]) else os.path.join(R, it["local_ref_path"]), ref)
    group = "limit" if it["kind"] == "handwritten" else "real"
    out["cases"].append({"id": cid, "kind": "real", "name": it["id"], "lang": it["lang"], "layout": it["kind"], "variant": it["kind"], "group": group,
                         "scan_url": it["scan_url"], "scan_sha256": it["scan_sha256"], "ref_url": it["ref_url"], "license": it.get("license"),
                         "pdf": f"set/{cid}.pdf", "pdf_sha256": sha(pdf), "ref": f"set/{cid}.ref.txt", "ref_chars": len(open(ref).read()), "notes": it.get("notes")})
    print(cid, it["id"], group)
json.dump(out, open(os.path.join(W, "manifest-real.json"), "w"), indent=1)
