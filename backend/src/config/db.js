import pg from 'pg';
import { env } from './env.js';

// DATE columns stay plain 'YYYY-MM-DD' strings; NUMERIC stays a string (no float money)
pg.types.setTypeParser(1082, (v) => v);
// BIGINT (record numbers, audit ids, counts) is returned as a JS number; all of these stay far below 2^53
pg.types.setTypeParser(20, (v) => Number(v));

export const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 10 });

export const query = (text, params) => pool.query(text, params);

/** Runs fn(client) inside a transaction; rolls back on any throw. */
export async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
