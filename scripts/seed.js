const db = require('../src/db');
const { seedDemo } = require('../src/seed');
async function main() {
  try {
    await db.init();
    const n = await seedDemo();
    console.log(n ? `Seeded demo gym with ${n} members.\n  Dashboard: /dashboard/iron-pulse  (PIN 1234)\n  Join form: /join/iron-pulse` : 'Demo gym already exists (iron-pulse / PIN 1234).');
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally { await db.pool.end(); }
}
main();
