# Evaluación a ciegas de doc_find, doc_ask y doc_extract (fase 5)

120 casos sobre 6 documentos públicos, escritos por subagentes que solo vieron el texto de los documentos (`WRITER-BRIEF.md`), partidos en calibración (48) y prueba (72) con semilla fija (`cases.json`, commit anterior a cualquier ejecución). URL y sha256 de cada documento en `manifest.json`.

Orden de uso (cada paso, su script):

1. `EVAL_CACHE=<dir> npx tsx test/ai-eval/set2/prepare.ts` descarga los documentos y los parte en páginas.
2. `npx tsx test/ai-eval/set2/build.ts <carpeta con los json del escritor>` comprueba cupos y genera `cases.json` (ya commiteado).
3. `wrangler dev test/ai-eval/worker-entry.ts --env-file <env> --persist-to <estado>` con `AI_TOOLS_ENABLED=true`, las dos claves y la migración `0021_ai_spend.sql` aplicada al D1 local (ver cabecera de `../run.ts`). Dos claves de configuración solo para evaluar: `AI_JEV_THRESHOLD`, `AI_JEV_CANDIDATES` y `AI_EVAL_TRACE=1`. Hace falta un `site/dist/` vacío.
4. Calibración (umbral 0 y traza de puntuaciones, solo preguntas de calibración): `EVAL_MODE=calibrate EVAL_TAG=cal-jev-k20 ... npx tsx test/ai-eval/set2/run.ts`, una vez por juez y por número de candidatos; barrido offline: `npx tsx test/ai-eval/set2/calibrate.ts results/results-cal-*.json`.
5. Medición única sobre prueba: `EVAL_MODE=measure EVAL_SPLIT=test EVAL_TAG=test-jev ... npx tsx test/ai-eval/set2/run.ts`, y lo mismo con `AI_FIND_JUDGE=haiku`.
6. Tablas: `npx tsx test/ai-eval/set2/report.ts results/results-test-jev.json results/results-test-haiku.json`.

Para cambiar de versión de Jev (`JEV_MODEL` en `src/ai/config.ts`), compara las dos sobre los 36 casos de `doc_find` de prueba. No hace falta `wrangler dev`; cuesta unos 0,02 $ por versión: `EVAL_CACHE=<dir> npx tsx test/ai-eval/set2/compare-jev.ts jev-1.16.0 <otra>`, tras el paso 1.

`run.ts` suma el coste real de cada llamada (las líneas `ai_usage` del propio servidor) en `results/ledger.json` y se para antes de una llamada que pueda pasar de `EVAL_CAP_USD` (5 $ por defecto). Las claves van en un fichero de entorno fuera del repo.

`results/` guarda las salidas de la corrida que dio las cifras (respuestas truncadas a 400 caracteres, sin claves).
