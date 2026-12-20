#!/usr/bin/env python3
"""Fase 0: muchas llamadas a Jev en paralelo, una por pasaje.

Usa el cliente `jev` instalado (importado como módulo, así la clave la lee él y
nunca pasa por aquí). attempts=1 para VER los 429: el reintento lo hace este
script y lo anota.

stdin: JSON Lines {"id":..., "state":"...", "questions":{...}}
stdout: JSON Lines {"id", "ok", "status", "ms", "input_tokens", "answers", "retries"}
uso: python3 jev_batch.py --workers 40 < tareas.jsonl > salida.jsonl
"""
import argparse, json, shutil, sys, time, importlib.machinery, importlib.util
from concurrent.futures import ThreadPoolExecutor

path = shutil.which("jev")
loader = importlib.machinery.SourceFileLoader("jevcli", path)
spec = importlib.util.spec_from_loader("jevcli", loader)
jev = importlib.util.module_from_spec(spec)
loader.exec_module(jev)

def one(task, max_retries=4):
    retries, statuses = 0, []
    t0 = time.perf_counter()
    while True:
        try:
            resp = jev.ask(task["state"], task["questions"], attempts=1)
            return {"id": task["id"], "ok": True, "status": 200, "ms": round((time.perf_counter() - t0) * 1000),
                    "input_tokens": resp.get("usage", {}).get("input_tokens", 0), "answers": resp.get("answers", {}),
                    "retries": retries, "statuses": statuses, "model": resp.get("model")}
        except SystemExit as e:  # el cliente sale con "jev: HTTP 429 - ..." o "jev: red - ..."
            msg = str(e)
            code = int(msg.split("HTTP ")[1].split()[0]) if "HTTP " in msg else 0
            statuses.append(code)
            if code in (429, 500, 502, 503, 504, 529, 0) and retries < max_retries:
                retries += 1
                time.sleep(min(8, 0.5 * 2 ** retries))
                continue
            return {"id": task["id"], "ok": False, "status": code, "ms": round((time.perf_counter() - t0) * 1000),
                    "error": msg[:300], "retries": retries, "statuses": statuses}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=40)
    a = ap.parse_args()
    tasks = [json.loads(l) for l in sys.stdin if l.strip()]
    t0 = time.perf_counter()
    with ThreadPoolExecutor(max_workers=a.workers) as ex:
        res = list(ex.map(one, tasks))
    wall = round((time.perf_counter() - t0) * 1000)
    for r in res:
        print(json.dumps(r))
    print(json.dumps({"_batch": True, "n": len(tasks), "workers": a.workers, "wall_ms": wall}))

if __name__ == "__main__":
    main()
