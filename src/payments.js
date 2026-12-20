// Payment links. Razorpay Payment Links when keys are set, otherwise a built-in demo checkout page.
const crypto = require('crypto');
const db = require('./db');

const KEY_ID = process.env.RAZORPAY_KEY_ID;
const KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;
const WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET;
const BASE_URL = (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:3000').replace(/\/$/, '');
const razorpayEnabled = () => Boolean(KEY_ID && KEY_SECRET);

// Returns the pending payment (re-used for the same expiry cycle so reminders share one link).
async function getOrCreateLink(gym, member) {
  const existing = db
    .prepare("SELECT * FROM payments WHERE member_id=? AND status='pending' AND method='online' AND cycle_expiry=? ORDER BY id DESC LIMIT 1")
    .get(member.id, member.expiry_date);
  if (existing && existing.link_url) return existing;

  const token = crypto.randomBytes(12).toString('hex');
  let linkUrl = `${BASE_URL}/pay/${token}`;
  let providerRef = null;

  if (razorpayEnabled()) {
    const res = await fetch('https://api.razorpay.com/v1/payment_links', {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString('base64'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: member.fees * 100,
        currency: 'INR',
        reference_id: token,
        description: `${gym.name} - ${member.plan} membership`,
        customer: { name: member.name, contact: '+' + member.phone },
        notify: { sms: false, email: false },
      }),
    });
    if (!res.ok) throw new Error(`Razorpay ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = await res.json();
    linkUrl = data.short_url;
    providerRef = data.id;
  }

  const id = db
    .prepare(
      "INSERT INTO payments (gym_id, member_id, token, amount, method, status, cycle_expiry, link_url, provider_ref) VALUES (?,?,?,?, 'online','pending',?,?,?)"
    )
    .run(gym.id, member.id, token, member.fees, member.expiry_date, linkUrl, providerRef).lastInsertRowid;
  return db.prepare('SELECT * FROM payments WHERE id=?').get(id);
}

function verifyWebhook(rawBody, signature) {
  if (!WEBHOOK_SECRET || !signature) return false;
  const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { getOrCreateLink, verifyWebhook, razorpayEnabled, BASE_URL };
