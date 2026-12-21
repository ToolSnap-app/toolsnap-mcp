#!/bin/sh
# Fase D4: ejecuta un script con el libro de cuentas propio de D4 y el techo de 20 $ (Jev + Anthropic).
cd "$(dirname "$0")" && D_LEDGER="$PWD/results/ledger.jsonl" D_CAP_TOTAL=20 exec npx tsx "$@"
