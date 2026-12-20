// Fase 4 — outbound requests one AI tool call may make. Workers Free allows 50
// subrequests per invocation; the AI tools keep under MAX_SUBREQUESTS (40) so
// the rest of the request (D1, KV) always has room. Every outbound call takes
// its slots BEFORE it is made; a retry takes another one, so no retry loop can
// run past the ceiling.

import { AiToolError, MAX_SUBREQUESTS } from "./config.js";

export class Budget {
  private used = 0;
  constructor(readonly max = MAX_SUBREQUESTS) {}

  /** Reserves n subrequests or throws (no charge: the call fails). */
  take(n: number, what: string): void {
    if (this.used + n > this.max) {
      throw new AiToolError(`Internal request budget exceeded (${what}); not charged.`, "budget");
    }
    this.used += n;
  }

  /** True if n more subrequests fit (used to decide whether a retry is allowed). */
  has(n: number): boolean {
    return this.used + n <= this.max;
  }

  get spent(): number {
    return this.used;
  }
}
