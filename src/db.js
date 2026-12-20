// Uses Node's built-in SQLite (node:sqlite) - no native modules to compile.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const file = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'gym.db');
require('fs').mkdirSync(path.dirname(file), { recursive: true });

const db = new DatabaseSync(file);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS gyms (
  id INTEGER PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  owner_phone TEXT NOT NULL,
  pin_hash TEXT NOT NULL,
  plan_prices TEXT NOT NULL,             -- JSON: {"Monthly":{"months":1,"fees":1500},...}
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY,
  gym_id INTEGER NOT NULL REFERENCES gyms(id),
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  plan TEXT NOT NULL,
  months INTEGER NOT NULL,
  fees INTEGER NOT NULL,
  start_date TEXT NOT NULL,
  expiry_date TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  joined_day TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (gym_id, phone)
);
CREATE INDEX IF NOT EXISTS idx_members_gym_expiry ON members(gym_id, expiry_date);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  gym_id INTEGER NOT NULL REFERENCES gyms(id),
  member_id INTEGER NOT NULL REFERENCES members(id),
  token TEXT UNIQUE NOT NULL,
  amount INTEGER NOT NULL,
  method TEXT NOT NULL,                  -- online | cash
  status TEXT NOT NULL,                  -- pending | paid
  cycle_expiry TEXT,                     -- expiry this payment was raised for
  link_url TEXT,
  provider_ref TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_payments_member ON payments(member_id, status);

CREATE TABLE IF NOT EXISTS reminders_sent (
  member_id INTEGER NOT NULL REFERENCES members(id),
  kind TEXT NOT NULL,                    -- before3 | today | after3
  expiry_date TEXT NOT NULL,
  PRIMARY KEY (member_id, kind, expiry_date)
);

CREATE TABLE IF NOT EXISTS messages (      -- outbox log of every WhatsApp message
  id INTEGER PRIMARY KEY,
  gym_id INTEGER REFERENCES gyms(id),
  member_id INTEGER REFERENCES members(id),
  to_phone TEXT NOT NULL,
  kind TEXT NOT NULL,                    -- welcome | before3 | today | after3 | manual | bot
  body TEXT NOT NULL,
  status TEXT NOT NULL,                  -- logged | sent | failed
  error TEXT,
  day TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Lightweight migrations for databases created before a column existed
const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
if (!cols('members').includes('email')) db.exec('ALTER TABLE members ADD COLUMN email TEXT');
if (!cols('messages').includes('channel')) db.exec("ALTER TABLE messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'whatsapp'");

// Run fn inside a transaction.
db.tx = (fn) => {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
};

module.exports = db;
