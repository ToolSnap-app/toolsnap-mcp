// doc_search regex mode off the main thread: the pattern runs in a worker
// thread and is killed if one passage takes longer than the limit, so a
// catastrophic pattern such as (a|aa)+$ cannot freeze the companion.

import { Worker } from "node:worker_threads";
import type { RegexRunner } from "../src/tools/input.js";

export const REGEX_TIMEOUT_MS = 2000;

// Plain CommonJS, evaluated in the worker: no file to ship next to the bundle.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const re = new RegExp(workerData.pattern, "gi");
parentPort.on("message", (text) => {
  re.lastIndex = 0;
  let count = 0, first = -1, m;
  while ((m = re.exec(text)) !== null) {
    if (first < 0) first = m.index;
    count++;
    if (m[0].length === 0) re.lastIndex++;
    if (count >= 1000) break;
  }
  parentPort.postMessage({ count, first });
});
`;

export function makeRegexRunner(pattern: string, timeoutMs = REGEX_TIMEOUT_MS): RegexRunner {
  const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { pattern } });
  worker.unref();
  let dead: Error | null = null;
  let waiting: { resolve: (v: { count: number; first: number }) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;

  const fail = (e: Error) => {
    dead = e;
    if (waiting) {
      clearTimeout(waiting.timer);
      waiting.reject(e);
      waiting = null;
    }
    void worker.terminate();
  };
  worker.on("message", (r: { count: number; first: number }) => {
    if (!waiting) return;
    clearTimeout(waiting.timer);
    const w = waiting;
    waiting = null;
    w.resolve(r);
  });
  worker.on("error", (e) => fail(new Error(`Regex failed: ${e.message}`)));

  return {
    run(text, limitMs = timeoutMs) {
      if (dead) return Promise.reject(dead);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const e = new Error(
            `Regex took longer than ${timeoutMs / 1000} s on one passage and was stopped. Simplify the pattern: avoid nested or overlapping quantifiers such as (a+)+ or (a|aa)+.`,
          ) as Error & { code?: string };
          e.code = "REGEX_TIMEOUT";
          fail(e);
        }, limitMs);
        waiting = { resolve, reject, timer };
        worker.postMessage(text);
      });
    },
    close() {
      if (!dead) {
        dead = new Error("Regex runner closed.");
        void worker.terminate();
      }
    },
  };
}
