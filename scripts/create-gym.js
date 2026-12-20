// Usage: npm run create-gym -- <slug> "<Gym Name>" <ownerPhone> <pin>
const core = require('../src/core');
const [slug, name, phone, pin] = process.argv.slice(2);
if (!slug || !name || !phone || !pin) {
  console.error('Usage: npm run create-gym -- <slug> "<Gym Name>" <ownerPhone> <pin 4-8 digits>');
  process.exit(1);
}
try {
  const g = core.createGym({ slug, name, ownerPhone: phone, pin });
  const base = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
  console.log(`Created "${g.name}"\n  Join form : ${base}/join/${g.slug}\n  Dashboard : ${base}/dashboard/${g.slug}`);
} catch (e) {
  console.error('Error:', e.message);
  process.exit(1);
}
