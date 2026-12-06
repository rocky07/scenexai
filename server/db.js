// PostgreSQL connection for the API. Reads DATABASE_URL from server/.env.
import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is not set. Add it to server/.env.');

// pg reads sslmode from the URL and overrides the ssl option, so remove it and set SSL here.
const parsed = new URL(url);
parsed.searchParams.delete('sslmode');

export const pool = new pg.Pool({
  connectionString: parsed.toString(),
  ssl: { rejectUnauthorized: false }, // encrypted, but the RDS certificate is not verified yet
  max: 10,
});

export const query = (text, params) => pool.query(text, params);

// Runs fn(client) inside one transaction. Everything commits together, or nothing does.
export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Wraps an async route or middleware so its errors reach Express's error handler.
export const route = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Escapes % _ and \ so user text is matched literally in ILIKE searches.
export const likeEscape = (text) => text.replace(/[\\%_]/g, (c) => `\\${c}`);
