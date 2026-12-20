#!/usr/bin/env python3
"""Fase D3, paso 1: descarga (o reutiliza) el Title 26 del U.S. Code, comprueba el sha256,
lo trocea y saca referencias cruzadas y definiciones en código.

Uso (siempre con -I: el XML es un dato no fiable):
  python3 -I test/doc-index-d3/prep_usc.py <carpeta_raw> <carpeta_salida>

Salida en <carpeta_salida> (fuera de git, son derivados del corpus):
  sections.json  secciones vigentes: id, num, heading, path (subtitle..subpart), text, tokens, units
  chunks.json    trozos de 300 a 900 fichas por la estructura (subsección, párrafo)
  refs.json      referencias de cuerpo legal: from, to (sección del Title 26) o external, how (ref|regex)
  defs.json      términos definidos: term, section, unit, scope (texto de la fórmula)
  stats.json     medidas
"""
import hashlib, json, os, re, sys, urllib.request, zipfile
import xml.etree.ElementTree as ET

URL = "https://uscode.house.gov/download/releasepoints/us/pl/119/162not155/xml_usc26@119-162not155.zip"
SHA = "5e82ba623490f938d52fd4e189f73c8550e3555e3f8456e6a28c26c829d2a708"
NS = "{http://xml.house.gov/schemas/uslm/1.0}"
LEVELS = ["subtitle", "chapter", "subchapter", "part", "subpart"]
UNIT_TAGS = {"subsection", "paragraph", "subparagraph", "clause", "subclause", "item", "subitem"}
SKIP = {"notes", "note", "sourceCredit", "toc", "layout", "footnote"}

raw, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)
zp = os.path.join(raw, os.path.basename(URL))
if not os.path.exists(zp):
    urllib.request.urlretrieve(URL, zp)
h = hashlib.sha256(open(zp, "rb").read()).hexdigest()
assert h == SHA, f"sha256 distinto: {h}"
with zipfile.ZipFile(zp) as z:
    xml = z.read("usc26.xml")

root = ET.fromstring(xml)
tag = lambda e: e.tag.replace(NS, "") if isinstance(e.tag, str) else ""
tok = lambda s: (len(s) + 3) // 4


def text_of(e):
    """Texto plano de un elemento sin notas; los niveles con identifier empiezan línea."""
    parts = []

    def walk(x, depth):
        t = tag(x)
        if t in SKIP:
            if x.tail: parts.append(x.tail)
            return
        newline = t in UNIT_TAGS or t in ("p", "chapeau", "continuation", "content") and depth > 0
        if newline: parts.append("\n")
        if x.text: parts.append(x.text)
        for c in x: walk(c, depth + 1)
        if t == "heading": parts.append(".")
        if x.tail: parts.append(x.tail)

    walk(e, 0)
    s = "".join(parts)
    s = re.sub(r"[ \t\u00a0]+", " ", s)
    s = re.sub(r"\.\.", ".", s)
    s = re.sub(r" *\n[ \n]*", "\n", s).strip()
    return s


def num_of(ident):
    return ident.rsplit("/s", 1)[1]


sections, refs_ref = [], []
parent = {c: p for p in root.iter() for c in p}


def path_of(e):
    p, acc = parent.get(e), []
    while p is not None:
        if tag(p) in LEVELS:
            n = p.find(NS + "num"); hd = p.find(NS + "heading")
            acc.append({"level": tag(p), "num": (n.get("value") if n is not None else ""), "heading": ("".join(hd.itertext()).strip() if hd is not None else "")})
        p = parent.get(p)
    return list(reversed(acc))


for sec in root.iter(NS + "section"):
    ident = sec.get("identifier") or ""
    if not re.fullmatch(r"/us/usc/t26/s[0-9A-Za-z\-]+", ident): continue
    if sec.get("status"): continue  # derogadas, renumeradas, reservadas, omitidas
    num = num_of(ident)
    hd = sec.find(NS + "heading")
    heading = "".join(hd.itertext()).strip() if hd is not None else ""
    body = text_of(sec)
    units = []
    for u in sec:
        if tag(u) == "subsection":
            uid = (u.get("identifier") or "").split(f"/s{num}/", 1)[-1]
            units.append({"label": uid, "text": text_of(u)})
    if not units:  # sección sin subsecciones: una sola unidad
        units = [{"label": "", "text": body}]
    for r in sec.iter(NS + "ref"):
        # solo refs del cuerpo (no notas): subir hasta la sección sin pasar por notes
        p, inNote = parent.get(r), False
        while p is not None and p is not sec:
            if tag(p) in SKIP: inNote = True; break
            p = parent.get(p)
        if inNote: continue
        href = r.get("href") or ""
        m = re.match(r"/us/usc/t26/s([0-9A-Za-z\-]+)", href)
        if m: refs_ref.append({"from": f"s{num}", "to": f"s{m.group(1)}", "how": "ref", "anchor": href})
    sections.append({"id": f"s{num}", "num": num, "heading": heading, "path": path_of(sec), "text": body, "tokens": tok(body), "units": units})

ids = {s["id"] for s in sections}

# ---- referencias por regex en el cuerpo: "section 501(c)(3)", "sections 401 and 402", "section 1(h)" ----
SEC_RE = re.compile(r"\b[Ss]ections? ((?:\d+[A-Z]?(?:\([a-zA-Z0-9]+\))*(?:, | and | or | through |, and |, or )?)+)(?! of title (?!26))(?:of title (\d+))?")
NUM_RE = re.compile(r"(\d+[A-Z]?)((?:\([a-zA-Z0-9]+\))*)")
refs = {}
for s in sections:
    for m in SEC_RE.finditer(s["text"]):
        title = m.group(2)
        if title and title != "26": continue
        tail = s["text"][m.end(): m.end() + 40]
        if re.match(r"\s*of (?:the )?(?:Social Security Act|Employee Retirement|Internal Revenue Code of 1939|title \d+|such Act|the [A-Z])", tail): continue
        for n in NUM_RE.finditer(m.group(1)):
            to = f"s{n.group(1)}"
            if to == s["id"]: continue
            key = (s["id"], to)
            if key not in refs: refs[key] = {"from": s["id"], "to": to, "how": "regex", "anchor": f"section {n.group(1)}{n.group(2)}"}
for r in refs_ref:
    if r["to"] != r["from"]: refs.setdefault((r["from"], r["to"]), r)
allrefs = list(refs.values())
resolved = [r for r in allrefs if r["to"] in ids]

# ---- definiciones: 'the term “X” means', 'the term “X” includes', '“X” means' ----
DEF_RE = re.compile(r"[Tt]he terms? “([^”]{2,80})”(?: and “([^”]{2,80})”)? (?:means|includes|has the meaning|shall (?:mean|include|be treated|have the meaning))")
defs = []
for s in sections:
    for u in s["units"]:
        for m in DEF_RE.finditer(u["text"]):
            ctx = u["text"][max(0, m.start() - 400): m.start()]
            sc = re.findall(r"(?:For purposes of|[Ff]or purposes of|As used in) ([^,—\n]{3,120})", ctx)
            for term in [m.group(1), m.group(2)]:
                if term: defs.append({"term": term.strip(), "section": s["id"], "unit": u["label"], "scope": (sc[-1].strip() if sc else "")})

# ---- trozos: por subsección, 300 a 900 fichas ----
chunks = []
def push(sec, label, text):
    chunks.append({"id": f"{sec['id']}#{len([c for c in chunks if c['sec'] == sec['id']])}", "sec": sec["id"], "label": label, "text": text, "tokens": tok(text)})
for s in sections:
    head = f"§ {s['num']}. {s['heading']}"
    buf, labs = "", []
    for u in s["units"]:
        t = u["text"]
        if tok(t) > 900:  # partir por líneas (párrafos)
            if buf: push(s, ",".join(labs), f"{head}\n{buf}"); buf, labs = "", []
            piece = ""
            for line in t.split("\n"):
                if tok(piece) + tok(line) > 900 and tok(piece) >= 300:
                    push(s, u["label"], f"{head}\n{piece}"); piece = ""
                piece += ("\n" if piece else "") + line
            if piece: push(s, u["label"], f"{head}\n{piece}")
            continue
        if tok(buf) + tok(t) > 900 and tok(buf) >= 300:
            push(s, ",".join(labs), f"{head}\n{buf}"); buf, labs = "", []
        buf += ("\n" if buf else "") + t; labs.append(u["label"])
    if buf: push(s, ",".join(labs), f"{head}\n{buf}")

json.dump(sections, open(os.path.join(out, "sections.json"), "w"))
json.dump(chunks, open(os.path.join(out, "chunks.json"), "w"))
json.dump(allrefs, open(os.path.join(out, "refs.json"), "w"))
json.dump(defs, open(os.path.join(out, "defs.json"), "w"))
ct = [c["tokens"] for c in chunks]
stats = {"sha256": h, "url": URL, "sections": len(sections), "tokens": sum(s["tokens"] for s in sections),
         "chunks": len(chunks), "chunk_tokens_min_med_max": [min(ct), sorted(ct)[len(ct) // 2], max(ct)],
         "refs": len(allrefs), "refs_resolved": len(resolved), "refs_by_how": {k: sum(1 for r in allrefs if r["how"] == k) for k in ("ref", "regex")},
         "defs": len(defs), "defined_terms": len({d["term"].lower() for d in defs})}
json.dump(stats, open(os.path.join(out, "stats.json"), "w"), indent=1)
print(json.dumps(stats, indent=1))
