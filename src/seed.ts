import type { Db } from './db.js';
import { SCHEMA } from './schema.js';
import restaurants from '../data/restaurants.json' with { type: 'json' };
import dishes from '../data/dishes.json' with { type: 'json' };

export async function setup(db: Db) {
  await db.tx(async (q) => {
    // Several serverless instances can start at once; only one may create and seed.
    await q('SELECT pg_advisory_xact_lock(727274)');
    for (const statement of SCHEMA.split(';')) if (statement.trim()) await q(statement);
    const [{ n }] = await q<{ n: number }>('SELECT count(*)::int AS n FROM dishes');
    if (n > 0) return;
    await q(`INSERT INTO restaurants SELECT * FROM jsonb_populate_recordset(NULL::restaurants, $1::jsonb)`,
      [JSON.stringify(restaurants)]);
    await q(`INSERT INTO dishes SELECT * FROM jsonb_populate_recordset(NULL::dishes, $1::jsonb)`,
      [JSON.stringify(dishes)]);
  });
}
