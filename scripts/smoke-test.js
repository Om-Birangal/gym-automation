// End-to-end smoke test against a temporary database. Run: npm test
const os = require('os');
const path = require('path');
process.env.DB_PATH = path.join(os.tmpdir(), `gym-smoke-${Date.now()}.db`);
process.env.ADMIN_KEY = 'test-admin';

const assert = require('assert');
const app = require('../server');
const db = require('../src/db');
const U = require('../src/util');

(async () => {
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, json };
  };
  const ok = (name) => console.log('  ✓', name);

  // admin creates gym
  assert.strictEqual((await call('/api/admin/gyms', { method: 'POST', body: { slug: 'x', name: 'X', ownerPhone: '9111111111', pin: '1234' } })).status, 401);
  let r = await call('/api/admin/gyms', { method: 'POST', headers: { 'x-admin-key': 'test-admin' }, body: { slug: 'iron-pulse', name: 'Iron Pulse Fitness', ownerPhone: '9999999999', pin: '4321' } });
  assert.strictEqual(r.status, 201); ok('admin creates gym');

  // QR + public info
  r = await call('/api/gyms/iron-pulse/public'); assert.strictEqual(r.json.name, 'Iron Pulse Fitness'); ok('public gym info');
  r = await call('/api/gyms/iron-pulse/qr.svg'); assert.ok(String(r.json).includes('<svg')); ok('QR svg');

  // member joins via form
  const t = U.today();
  r = await call('/api/gyms/iron-pulse/join', { method: 'POST', body: { name: 'Rahul Sharma', phone: '98765 43210', plan: 'Monthly', startDate: t, fees: 1500 } });
  assert.strictEqual(r.status, 201); assert.strictEqual(r.json.expiry, U.addMonths(t, 1)); ok('join form -> expiry computed');
  assert.strictEqual((await call('/api/gyms/iron-pulse/join', { method: 'POST', body: { name: 'Rahul Again', phone: '9876543210', plan: 'Monthly', startDate: t, fees: 1500 } })).status, 409); ok('duplicate phone rejected');
  assert.strictEqual((await call('/api/gyms/iron-pulse/join', { method: 'POST', body: { name: 'A', phone: '12', plan: 'Nope', fees: -1 } })).status, 400); ok('bad input rejected');
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM messages WHERE kind='welcome'").get().n, 1); ok('welcome message logged');

  // auth
  assert.strictEqual((await call('/api/dashboard')).status, 401);
  assert.strictEqual((await call('/api/gyms/iron-pulse/login', { method: 'POST', body: { pin: '0000' } })).status, 401);
  r = await call('/api/gyms/iron-pulse/login', { method: 'POST', body: { pin: '4321' } });
  assert.strictEqual(r.status, 200); const H = { 'x-session': r.json.token }; ok('PIN login');

  // import members with different expiries (3 days ahead, today, 3 days ago)
  const mk = (n, ph, daysLeft) => { const e = U.addDays(t, daysLeft); return { name: n, phone: ph, plan: 'Monthly', startDate: U.addMonths(e, -1), fees: 1200 }; };
  r = await call('/api/members/import', { method: 'POST', headers: H, body: { rows: [mk('Amit Verma', '9000000001', 3), mk('Neha Joshi', '9000000002', 0), mk('Vikram Rao', '9000000003', -3), mk('Rahul Mehta', '9000000004', 10)] } });
  assert.strictEqual(r.json.imported, 4); ok('bulk import');

  // reminders: exactly 3 (before3, today, after3), links, and dedupe
  r = await call('/api/reminders/run', { method: 'POST', headers: H }); assert.strictEqual(r.json.sent, 3); ok('3 reminders sent');
  r = await call('/api/reminders/run', { method: 'POST', headers: H }); assert.strictEqual(r.json.sent, 0); ok('reminders deduped');
  const msg = db.prepare("SELECT body FROM messages WHERE kind='before3'").get();
  const link = /(http:\S+\/pay\/\w+)/.exec(msg.body); assert.ok(link); ok('reminder contains pay link');

  // online payment through demo checkout renews
  const token = link[1].split('/').pop();
  r = await call('/api/pay/' + token); assert.strictEqual(r.json.status, 'pending');
  r = await call(`/api/pay/${token}/complete`, { method: 'POST' });
  assert.strictEqual(r.json.renewedTill, U.addMonths(U.addDays(t, 3), 1)); ok('online payment renews from expiry');
  r = await call(`/api/pay/${token}/complete`, { method: 'POST' });
  assert.strictEqual(r.json.renewedTill, U.addMonths(U.addDays(t, 3), 1)); ok('double payment is idempotent');

  // bot: cash, ambiguity, report, due
  r = await call('/api/bot/simulate', { method: 'POST', headers: H, body: { text: 'paid Vikram' } });
  assert.ok(r.json.reply.includes('cash payment of Rs 1200 recorded')); assert.ok(r.json.reply.includes(U.dmy(U.addMonths(t, 1)))); ok('"paid Vikram" renews expired member from today');
  r = await call('/api/bot/simulate', { method: 'POST', headers: H, body: { text: 'paid rahul' } });
  assert.ok(r.json.reply.includes('Multiple members found')); ok('ambiguous name asks for last 4 digits');
  r = await call('/api/bot/simulate', { method: 'POST', headers: H, body: { text: 'paid rahul 3210' } });
  assert.ok(r.json.reply.includes('Rahul Sharma')); ok('disambiguated with phone suffix');
  r = await call('/api/bot/simulate', { method: 'POST', headers: H, body: { text: 'report' } });
  assert.ok(r.json.reply.includes('Fees due: 1')); console.log(r.json.reply.split('\n').map((l) => '      ' + l).join('\n')); ok('report (only Neha due)');

  // dashboard + tenant isolation
  r = await call('/api/dashboard', { headers: H }); assert.strictEqual(r.json.stats.dueCount, 1); assert.strictEqual(r.json.members.length, 5); ok('dashboard stats');
  await call('/api/admin/gyms', { method: 'POST', headers: { 'x-admin-key': 'test-admin' }, body: { slug: 'other', name: 'Other', ownerPhone: '9188888888', pin: '1111' } });
  const o = await call('/api/gyms/other/login', { method: 'POST', body: { pin: '1111' } });
  const otherMember = r.json.members[0].id;
  assert.strictEqual((await call(`/api/members/${otherMember}/cash`, { method: 'POST', headers: { 'x-session': o.json.token } })).status, 404); ok('cross-gym access blocked');

  // WhatsApp webhook: only owner numbers are accepted
  const wh = (from, text) => call('/webhooks/whatsapp', { method: 'POST', body: { entry: [{ changes: [{ value: { messages: [{ from, type: 'text', text: { body: text } }] } }] }] } });
  await wh('919999999999', 'report'); await new Promise((x) => setTimeout(x, 100));
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM messages WHERE kind='bot'").get().n, 1); ok('webhook: owner command answered');
  await wh('919000000009', 'report'); await new Promise((x) => setTimeout(x, 100));
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM messages WHERE kind='bot'").get().n, 1); ok('webhook: strangers ignored');

  // announcements + delete
  const send = (body, h = H) => call('/api/messages/send', { method: 'POST', headers: h, body });
  r = await send({ audience: 'due', text: 'Gym closed Monday for the holiday.' });
  assert.deepStrictEqual([r.json.recipients, r.json.sent, r.json.failed], [1, 1, 0]); ok('announcement to members with fees due');
  r = await send({ audience: 'all', text: 'Happy New Year!' }); assert.strictEqual(r.json.recipients, 5); ok('announcement to all active members');
  const ann = db.prepare("SELECT body FROM messages WHERE kind='announcement' ORDER BY id DESC LIMIT 1").get();
  assert.ok(ann.body.startsWith('Hi ') && ann.body.includes('Happy New Year!') && ann.body.includes('Iron Pulse Fitness')); ok('announcement text format');
  assert.strictEqual((await send({ audience: 'all', text: '' })).status, 400);
  assert.strictEqual((await send({ audience: 'all', text: 'x'.repeat(501) })).status, 400);
  assert.strictEqual((await send({ audience: 'nobody', text: 'hi' })).status, 400); ok('announcement validation');
  const neha = r2 => r2.json.members.find((m) => m.name === 'Neha Joshi');
  r = await call('/api/dashboard', { headers: H }); const nehaId = neha(r).id;
  assert.strictEqual((await send({ audience: 'one', memberId: nehaId, text: 'Please renew.' }, { 'x-session': o.json.token })).status, 404); ok('cannot message another gym member');
  r = await send({ audience: 'one', memberId: nehaId, text: 'Please renew.' }); assert.strictEqual(r.json.recipients, 1); ok('message to one member');
  assert.strictEqual((await call(`/api/members/${nehaId}`, { method: 'DELETE', headers: { 'x-session': o.json.token } })).status, 404); ok('cannot delete another gym member');
  assert.strictEqual((await call(`/api/members/${nehaId}`, { method: 'DELETE', headers: H })).status, 200);
  r = await call('/api/dashboard', { headers: H }); assert.strictEqual(r.json.members.length, 4); assert.strictEqual(r.json.stats.dueCount, 0);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM messages WHERE member_id=?').get(nehaId).n, 0);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM payments WHERE member_id=?').get(nehaId).n, 0); ok('delete removes member and their records');

  // email: members with an email get welcome + announcements + receipts
  assert.strictEqual((await call('/api/members', { method: 'POST', headers: H, body: { name: 'Bad Email', phone: '9000000077', plan: 'Monthly', email: 'nope' } })).status, 400); ok('invalid email rejected');
  r = await call('/api/members', { method: 'POST', headers: H, body: { name: 'Ravi Kumar', phone: '9000000088', email: 'Ravi@Example.com', plan: 'Monthly', startDate: U.addMonths(t, -1), fees: 1500, sendWelcome: true } });
  assert.strictEqual(r.status, 201); assert.strictEqual(r.json.email, 'ravi@example.com'); const raviId = r.json.id;
  const emails = (kind) => db.prepare("SELECT * FROM messages WHERE channel='email' AND kind=?").all(kind);
  assert.strictEqual(emails('welcome').length, 1); assert.strictEqual(emails('welcome')[0].to_phone, 'ravi@example.com'); ok('welcome emailed (email lowercased)');
  await send({ audience: 'all', text: 'Gym open 6am tomorrow.' });
  assert.strictEqual(emails('announcement').length, 1); ok('announcement emailed only to members with email');
  r = await call(`/api/members/${raviId}/cash`, { method: 'POST', headers: H }); assert.strictEqual(r.status, 200);
  await new Promise((x) => setTimeout(x, 50));
  const rc = emails('receipt'); assert.strictEqual(rc.length, 1);
  assert.ok(rc[0].body.includes('cash payment') && rc[0].body.includes('Amount: ₹1,500') && rc[0].body.includes(U.dmy(U.addMonths(U.today(), 1)))); ok('receipt emailed after cash payment');
  r = await call('/api/dashboard', { headers: H }); const waRem = db.prepare("SELECT COUNT(*) n FROM messages WHERE channel='whatsapp' AND kind IN ('before3','today','after3')").get().n;
  assert.strictEqual(r.json.stats.remindersToday, waRem); ok('reminder count counts WhatsApp only (email not double counted)');

  // pages
  for (const p of ['/', '/join/iron-pulse', '/dashboard/iron-pulse', '/pay/abc', '/static/style.css', '/static/icons.svg']) assert.strictEqual((await fetch(base + p)).status, 200);
  ok('pages served');

  console.log('\nAll checks passed.');
  server.close(); process.exit(0);
})().catch((e) => { console.error('\nFAILED:', e); process.exit(1); });
