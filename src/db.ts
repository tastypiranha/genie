import pg from 'pg';

export type Q = <T = any>(sql: string, params?: unknown[]) => Promise<T[]>;
export interface Db {
  q: Q;
  tx<T>(fn: (q: Q) => Promise<T>): Promise<T>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

/** Postgres when a URL is given (Neon), otherwise an embedded Postgres for local runs and tests. */
export async function openDb(url?: string, dir?: string): Promise<Db> {
  if (url) {
    const pool = new pg.Pool({ connectionString: url, max: 5 });
    pool.on('error', (e) => console.error('idle database connection error', e.message));
    return {
      q: async (sql, p) => (await pool.query(sql, p as any[])).rows,
      async tx(fn) {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const out = await fn(async (sql, p) => (await c.query(sql, p as any[])).rows);
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK');
          throw e;
        } finally {
          c.release();
        }
      },
      exec: async (sql) => void (await pool.query(sql)),
      close: () => pool.end(),
    };
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const lite = new PGlite(dir);
  return {
    q: async (sql, p) => (await lite.query(sql, p as any[])).rows as any[],
    tx: (fn) => lite.transaction((t) => fn(async (sql, p) => (await t.query(sql, p as any[])).rows as any[])) as any,
    exec: async (sql) => void (await lite.exec(sql)),
    close: () => lite.close(),
  };
}
