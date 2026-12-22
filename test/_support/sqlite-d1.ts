/**
 * A D1Database stand-in backed by a real in-memory SQLite (node:sqlite), with
 * every migration in migrations/ applied. Unlike the hand-written fakes in
 * other tests, constraints (PRIMARY KEY, UNIQUE, ON CONFLICT) behave exactly
 * as SQLite, which is what D1 runs. Each statement runs synchronously, so two
 * concurrent callers are serialised the same way D1 serialises writes.
 *
 * Covers the D1 surface the server uses: prepare().bind().run/first/all/raw,
 * batch, exec. `failWith` makes every query throw (D1 outage). A failure inside
 * a batch happens at that statement, with the ones before it already run, so
 * the rollback is real. `loseAnswer` is the other half of an outage: D1 commits
 * and the caller never hears about it.
 */
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));

export interface SqliteD1 {
  db: D1Database;
  sqlite: DatabaseSync;
  /** When set, every query throws this message (simulates a D1 outage). */
  failWith: string | null;
  /** When set, only statements whose SQL matches throw (a targeted failure). */
  failMatching: { sql: RegExp; message: string } | null;
  /**
   * When set, a batch containing a statement that matches commits and then
   * throws, as a lost connection unless `message` says otherwise. `times`: how
   * many batches (default: all).
   */
  loseAnswer: { sql: RegExp; times?: number; message?: string } | null;
  /** SQL of every statement run, in order. */
  log: string[];
}

export function makeSqliteD1(): SqliteD1 {
  const sqlite = new DatabaseSync(":memory:");
  for (const f of readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
  }
  const state: SqliteD1 = { db: undefined as unknown as D1Database, sqlite, failWith: null, failMatching: null, loseAnswer: null, log: [] };

  const guard = (sql: string) => {
    state.log.push(sql);
    if (state.failWith) throw new Error(state.failWith);
    if (state.failMatching?.sql.test(sql)) throw new Error(state.failMatching.message);
  };
  const totalChanges = () => Number((sqlite.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
  const norm = (args: unknown[]) => args.map((a) => (a === undefined ? null : typeof a === "boolean" ? Number(a) : a)) as never[];

  function statement(sql: string, args: unknown[] = []) {
    const stmt = {
      __sql: sql,
      __args: args,
      bind: (...a: unknown[]) => statement(sql, a),
      async run() {
        guard(sql);
        const r = sqlite.prepare(sql).run(...norm(args));
        return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      },
      async first(col?: string) {
        guard(sql);
        const row = sqlite.prepare(sql).get(...norm(args)) as Record<string, unknown> | undefined;
        if (!row) return null;
        return col ? row[col] : row;
      },
      async all() {
        guard(sql);
        return { success: true, results: sqlite.prepare(sql).all(...norm(args)), meta: {} };
      },
      async raw() {
        guard(sql);
        return sqlite.prepare(sql).all(...norm(args)).map((r) => Object.values(r as object));
      },
    };
    return stmt;
  }

  state.db = {
    prepare: (sql: string) => statement(sql),
    // Like D1: a batch is one transaction; any failing statement rolls back
    // the whole sequence. Runs synchronously, so nothing interleaves with it.
    // Rows of a SELECT or a RETURNING come back in `results`, as in D1.
    async batch(stmts: Array<{ __sql: string; __args: unknown[] }>) {
      let out: unknown[];
      sqlite.exec("BEGIN");
      try {
        out = stmts.map((st) => {
          guard(st.__sql);
          const prepared = sqlite.prepare(st.__sql);
          if (/^\s*SELECT\b|\bRETURNING\b/i.test(st.__sql)) {
            const before = totalChanges();
            const results = prepared.all(...norm(st.__args));
            return { success: true, results, meta: { changes: totalChanges() - before } };
          }
          const r = prepared.run(...norm(st.__args));
          return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
        });
        sqlite.exec("COMMIT");
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
      const lose = state.loseAnswer;
      if (lose && (lose.times ?? 1) > 0 && stmts.some((st) => lose.sql.test(st.__sql))) {
        if (lose.times !== undefined) lose.times--;
        throw new Error(lose.message ?? "D1_ERROR: Network connection lost.");
      }
      return out;
    },
    async exec(sql: string) {
      guard(sql);
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;
  return state;
}
