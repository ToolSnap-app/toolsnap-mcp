"""Fase OCR: builds the synthetic scanned set from public PDFs with a text layer.

Each case = one page of a public PDF, rendered to an image at some DPI, damaged
with ImageMagick (fixed seed) and wrapped back into an image-only PDF. The
reference text is the page's own digital text (darkline text), so the error is
exact. Run: python3 -I spike/ocr/gen.py <workdir>   (needs darkline, magick)
"""
import hashlib, json, os, subprocess, sys

W = sys.argv[1]
SRC, OUT = os.path.join(W, "src"), os.path.join(W, "set")
os.makedirs(OUT, exist_ok=True)

SOURCES = {
    "fed": ("fed-fsr-2024-11.pdf", "https://www.federalreserve.gov/publications/files/financial-stability-report-20241122.pdf"),
    "fr": ("fr-2024-01-02.pdf", "https://www.govinfo.gov/content/pkg/FR-2024-01-02/pdf/FR-2024-01-02.pdf"),
    "w9": ("irs-fw9.pdf", "https://www.irs.gov/pub/irs-pdf/fw9.pdf"),
    "const": ("boe-constitucion.pdf", "https://www.boe.es/buscar/pdf/1978/BOE-A-1978-31229-consolidado.pdf"),
    "boe": ("boe-smi-2024.pdf", "https://www.boe.es/boe/dias/2024/02/14/pdfs/BOE-A-2024-2777.pdf"),
}

# id, source, page, lang, layout, variant
CASES = [
    ("s01", "fed", 13, "en", "prose", "clean300"),
    ("s02", "const", 5, "es", "prose", "clean300"),
    ("s03", "w9", 1, "en", "form", "clean300"),
    ("s04", "fr", 48, "en", "3col", "clean300"),
    ("s05", "fed", 46, "en", "table", "clean300"),
    ("s06", "boe", 61, "es", "table", "clean300"),
    ("s07", "fed", 10, "en", "prose", "clean200"),
    ("s08", "boe", 46, "es", "prose", "clean200"),
    ("s09", "fed", 13, "en", "prose", "low100"),
    ("s10", "const", 5, "es", "prose", "low100"),
    ("s11", "fed", 10, "en", "prose", "skew3"),
    ("s12", "boe", 46, "es", "prose", "skewneg2"),
    ("s13", "fr", 48, "en", "3col", "noisejpeg"),
    ("s14", "boe", 61, "es", "table", "noisejpeg"),
    ("s15", "fed", 46, "en", "table", "photocopy"),
    ("s16", "const", 5, "es", "prose", "photocopy"),
    ("s17", "fed", 13, "en", "prose", "destroyed"),
    ("s18", None, 0, "-", "blank", "blankwhite"),
    ("s19", None, 0, "-", "blank", "blanknoise"),
]

GROUP = {"clean300": "clean", "clean200": "clean", "low100": "degraded", "skew3": "degraded", "skewneg2": "degraded",
         "noisejpeg": "degraded", "photocopy": "degraded", "destroyed": "limit", "blankwhite": "limit", "blanknoise": "limit"}

# DPI, ImageMagick ops on the greyscale render, PDF compression
VARIANT = {
    "clean300": (300, ["-threshold", "55%", "-type", "bilevel"], ["-compress", "Group4"]),
    "clean200": (200, [], ["-compress", "jpeg", "-quality", "85"]),
    "low100": (100, [], ["-compress", "jpeg", "-quality", "75"]),
    "skew3": (200, ["-background", "white", "-rotate", "3"], ["-compress", "jpeg", "-quality", "80"]),
    "skewneg2": (200, ["-background", "white", "-rotate", "-2.5"], ["-compress", "jpeg", "-quality", "80"]),
    "noisejpeg": (200, ["-attenuate", "0.6", "+noise", "Gaussian"], ["-compress", "jpeg", "-quality", "35"]),
    "photocopy": (200, ["-level", "0%,100%,0.6", "-blur", "0x0.8", "-attenuate", "0.4", "+noise", "Impulse", "+level", "18%,88%"], ["-compress", "jpeg", "-quality", "55"]),
    "destroyed": (75, ["-blur", "0x1.2", "-attenuate", "1.5", "+noise", "Gaussian"], ["-compress", "jpeg", "-quality", "25"]),
    "blankwhite": (200, [], ["-compress", "jpeg", "-quality", "85"]),
    "blanknoise": (200, ["-attenuate", "0.8", "+noise", "Gaussian", "-level", "0%,100%,1.6"], ["-compress", "jpeg", "-quality", "50"]),
}


def sha(p):
    return hashlib.sha256(open(p, "rb").read()).hexdigest()


def run(cmd):
    subprocess.run(cmd, check=True, capture_output=True)


manifest = {"generated_by": "spike/ocr/gen.py", "seed": 1234, "sources": {}, "cases": []}
for k, (fn, url) in SOURCES.items():
    manifest["sources"][k] = {"file": fn, "url": url, "sha256": sha(os.path.join(SRC, fn))}

for cid, src, page, lang, layout, variant in CASES:
    dpi, ops, comp = VARIANT[variant]
    png = os.path.join(OUT, f"{cid}.png")
    if src:
        fn = os.path.join(SRC, SOURCES[src][0])
        run(["darkline", "render", "-q", "-p", str(page), "--dpi", str(dpi), fn, png])
        ref = json.loads(subprocess.run(["darkline", "text", "--json", "-q", "-p", str(page), fn], capture_output=True, text=True).stdout.splitlines()[0])["text"]
    else:
        run(["magick", "-size", f"{int(8.5 * dpi)}x{11 * dpi}", "xc:white", png])
        ref = ""
    pdf = os.path.join(OUT, f"{cid}.pdf")
    run(["magick", png, "-alpha", "off", "-colorspace", "Gray", "-seed", "1234", *ops, "-units", "PixelsPerInch", "-density", str(dpi), *comp, pdf])
    os.remove(png)
    open(os.path.join(OUT, f"{cid}.ref.txt"), "w").write(ref)
    manifest["cases"].append({
        "id": cid, "kind": "synthetic", "source": src, "page": page, "lang": lang, "layout": layout, "variant": variant,
        "group": GROUP[variant], "dpi": dpi, "pdf": f"set/{cid}.pdf", "pdf_sha256": sha(pdf), "pdf_bytes": os.path.getsize(pdf),
        "ref": f"set/{cid}.ref.txt", "ref_chars": len(ref),
    })
    print(cid, variant, os.path.getsize(pdf), len(ref))

json.dump(manifest, open(os.path.join(W, "manifest-synthetic.json"), "w"), indent=1)
