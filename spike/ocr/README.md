# Fase OCR: medición (spike, no se fusiona)

Diseño, regla y cifras: vault `mcp.toolsnap.app/23-plan/FASE-OCR.md` y `HALLAZGOS.md` («Fase OCR»).
Nada de binarios aquí: los PDF de origen y los escaneados reales se bajan de las URL de `manifests/` y se comprueban con su sha256.

Herramientas: `darkline` (render, texto digital de referencia y OCR de referencia con Apple Vision), `magick` (ImageMagick), Node 22.

## Preparar
```
W=/ruta/de/trabajo; mkdir -p $W/src $W/lang
# fuentes: manifests/manifest-synthetic.json → sources (url, sha256) a $W/src/<file>
# escaneados reales: manifests/wikisource-items.json (scan_url con su sha256; ref_url con User-Agent propio)
# idiomas: https://cdn.jsdelivr.net/npm/@tesseract.js-data/{eng,spa}/4.0.0_best_int/{eng,spa}.traineddata.gz → gunzip en $W/lang
python3 -I gen.py $W                      # 19 sintéticos en $W/set + manifest-synthetic.json
python3 -I gen-real.py <realscans> $W     # 9 reales envueltos en PDF + manifest-real.json
mkdir bench && cd bench && npm i tesseract.js@7.0.0 @hyzyla/pdfium pdf-lib@1.17.1 @anthropic-ai/sdk && cp ../*.mjs .
```

## Medir
```
node bench-tess.mjs $W tessAm2 eng+spa 300 3 median+stretch+deskew+fallback   # brazo A
ANTHROPIC_API_KEY=… node bench-haiku.mjs $W haiku-pdf pdf                   # brazo B, una página por llamada (libro de gastos, techo 10 $)
ANTHROPIC_API_KEY=… node bench-haiku.mjs $W haiku-img200 img 200
ANTHROPIC_API_KEY=… node multi.mjs $W <pdf de 10 o 20 páginas> m20 64000     # varias páginas en una llamada
ANTHROPIC_API_KEY=… node boxes.mjs $W s01 fed-fsr-2024-11.pdf 13             # ¿da Haiku cajas por palabra?
node make-searchable.mjs $W/set/s01.pdf $W/out/tessAm2/s01.words.json out.pdf   # PDF buscable
python3 -I check-boxes.py $W s01 s02 s04 s07 s09                             # prueba de búsqueda (searchable/<id>.pdf)
node cpu.mjs <pdf>                                                           # CPU de base64 y de partir páginas
node report.mjs $W darkline tessAm2 haiku-pdf haiku-img200                   # tablas por grupo
```
Darkline: `darkline ocr --json -q --no-cache set/<id>.pdf`, texto a `out/darkline/<id>.txt`.
`manifests/ledger.jsonl` es el libro de gastos real de la medición (81 llamadas, 0,091 $).
