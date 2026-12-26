'use strict';

// Safe PostgreSQL smoke test. It NEVER uses the Render production DATABASE_URL.
// Create a separate local database named gym_automation_test first.
const testUrl = process.env.TEST_DATABASE_URL;

if (!testUrl) {
  console.error('Set TEST_DATABASE_URL to a separate PostgreSQL test database.');
  console.error('Example: postgresql://postgres:password@localhost:5432/gym_automation_test');
  process.exit(1);
}

let databaseName;
try {
  databaseName = new URL(testUrl).pathname.replace(/^\//, '').toLowerCase();
} catch {
  console.error('TEST_DATABASE_URL is not a valid PostgreSQL URL.');
  process.exit(1);
}

if (!databaseName.includes('test')) {
  console.error(`Refusing to run: database name "${databaseName}" must contain "test".`);
  process.exit(1);
}

// Set this before loading any application module because src/db.js reads it once.
process.env.DATABASE_URL = testUrl;
process.env.NODE_ENV = 'test';

const db = require('../src/db');
const app = require('../server');

async function main() {
  let server;
  try {
    await db.init();

    const required = ['gyms', 'members', 'payments', 'reminders_sent', 'messages'];
    const result = await db.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [required]
    );
    const found = new Set(result.rows.map((row) => row.table_name));
    const missing = required.filter((name) => !found.has(name));
    if (missing.length) throw new Error(`Missing tables: ${missing.join(', ')}`);
    console.log('✓ PostgreSQL connection and required tables');

    await new Promise((resolve, reject) => {
      server = app.listen(0, '127.0.0.1', resolve);
      server.once('error', reject);
    });
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/healthz`);
    if (!response.ok) throw new Error(`/healthz returned HTTP ${response.status}`);
    const body = await response.json();
    if (!body.ok) throw new Error('/healthz response was not ok');
    console.log('✓ Express application starts and /healthz responds');
    console.log('\nPostgreSQL smoke test passed. No existing records were modified.');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await db.pool.end();
  }
}

main().catch((error) => {
  console.error('\nSmoke test failed:', error.message);
  process.exitCode = 1;
});
