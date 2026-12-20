/**
 * A D1Database stand-in backed by a real in-memory SQLite (node:sqlite), with
 * every migration in migrations/ applied. Unlike the hand-written fakes in
 * other tests, constraints (PRIMARY KEY, UNIQUE, ON CONFLICT) behave exactly
 * as SQLite, which is what D1 runs. Each statement runs synchronously, so two
 * concurrent callers are serialised the same way D1 serialises writes.
 *
 * Covers the D1 surface the server uses: prepare().bind().run/first/all/raw,
 * batch, exec. `failWith` makes every query throw (D1 outage).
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
  /** SQL of every statement run, in order. */
  log: string[];
}

export function makeSqliteD1(): SqliteD1 {
  const sqlite = new DatabaseSync(":memory:");
  for (const f of readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
  }
  const state: SqliteD1 = { db: undefined as unknown as D1Database, sqlite, failWith: null, log: [] };

  const guard = (sql: string) => {
    state.log.push(sql);
    if (state.failWith) throw new Error(state.failWith);
  };
  const norm = (args: unknown[]) => args.map((a) => (a === undefined ? null : typeof a === "boolean" ? Number(a) : a)) as never[];

  function statement(sql: string, args: unknown[] = []) {
    const stmt = {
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
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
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
