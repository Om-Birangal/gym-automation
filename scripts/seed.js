const { seedDemo } = require('../src/seed');
const n = seedDemo();
console.log(n ? `Seeded demo gym with ${n} members.\n  Dashboard: /dashboard/iron-pulse  (PIN 1234)\n  Join form: /join/iron-pulse` : 'Demo gym already exists (iron-pulse / PIN 1234).');
