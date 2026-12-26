// Usage: npm run create-gym -- <slug> "<Gym Name>" <ownerPhone> <pin>
const core = require('../src/core');
const db = require('../src/db');
const [slug, name, phone, pin] = process.argv.slice(2);
async function main() {
  if (!slug || !name || !phone || !pin) {
    console.error('Usage: npm run create-gym -- <slug> "<Gym Name>" <ownerPhone> <pin 4-8 digits>');
    process.exitCode = 1; return;
  }
  try {
    await db.init();
    const g = await core.createGym({ slug, name, ownerPhone: phone, pin });
    const base = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
    console.log(`Created "${g.name}"\n  Join form : ${base}/join/${g.slug}\n  Dashboard : ${base}/dashboard/${g.slug}`);
  } catch (e) { console.error('Error:', e.message); process.exitCode = 1; }
  finally { await db.pool.end(); }
}
main();
