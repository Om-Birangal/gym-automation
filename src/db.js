
const { Pool } = require('pg');

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is not configured.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production'
    ? { rejectUnauthorized: false }
    : false,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL pool error:', err);
});

async function query(text, params = []) {
  return pool.query(text, params);
}

async function transaction(callback) {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function init() {
  await query(`
    CREATE TABLE IF NOT EXISTS gyms (
      id SERIAL PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      owner_phone TEXT NOT NULL,
      pin_hash TEXT NOT NULL,
      plan_prices TEXT NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS members (
      id SERIAL PRIMARY KEY,
      gym_id INTEGER NOT NULL REFERENCES gyms(id),
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT,
      plan TEXT NOT NULL,
      months INTEGER NOT NULL DEFAULT 1,
      fees NUMERIC(12,2) NOT NULL DEFAULT 0,
      start_date TEXT NOT NULL,
      expiry_date TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      joined_day TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(gym_id, phone)
    );

    CREATE INDEX IF NOT EXISTS idx_members_gym_expiry
      ON members(gym_id, expiry_date);

    CREATE TABLE IF NOT EXISTS payments (
      id SERIAL PRIMARY KEY,
      gym_id INTEGER NOT NULL REFERENCES gyms(id),
      member_id INTEGER NOT NULL REFERENCES members(id),
      token TEXT UNIQUE NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      method TEXT NOT NULL,
      status TEXT NOT NULL,
      cycle_expiry TEXT,
      link_url TEXT,
      provider_ref TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      paid_at TIMESTAMPTZ
    );

    CREATE INDEX IF NOT EXISTS idx_payments_member_status
      ON payments(member_id, status);

    CREATE TABLE IF NOT EXISTS reminders_sent (
      member_id INTEGER NOT NULL REFERENCES members(id),
      kind TEXT NOT NULL,
      expiry_date TEXT NOT NULL,
      PRIMARY KEY(member_id, kind, expiry_date)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id SERIAL PRIMARY KEY,
      gym_id INTEGER REFERENCES gyms(id),
      member_id INTEGER REFERENCES members(id),
      to_phone TEXT NOT NULL,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      day TEXT,
      channel TEXT NOT NULL DEFAULT 'whatsapp',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // Keep compatibility with databases created by earlier app versions.
  await query(`
    ALTER TABLE members
    ADD COLUMN IF NOT EXISTS email TEXT
  `);

  await query(`
    ALTER TABLE messages
    ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'whatsapp'
  `);

  console.log('PostgreSQL database initialized successfully.');
}

module.exports = {
  pool,
  query,
  transaction,
  init
};
