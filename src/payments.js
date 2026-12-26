
const crypto = require('crypto');
const db = require('./db');
const U = require('./util');

async function getOrCreateLink(gym, member) {
  const existing = await db.query(
    `SELECT *
     FROM payments
     WHERE member_id = $1
     AND cycle_expiry = $2
     AND method = 'online'
     AND status = 'pending'
     ORDER BY id DESC
     LIMIT 1`,
    [member.id, member.expiry_date]
  );

  if (existing.rows.length) {
    return existing.rows[0];
  }

  const token = crypto.randomBytes(16).toString('hex');
  const amount = Number(member.fees);

  let linkUrl;

  if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
    const auth = Buffer.from(
      `${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`
    ).toString('base64');

    const response = await fetch(
      'https://api.razorpay.com/v1/payment_links',
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          amount: Math.round(amount * 100),
          currency: 'INR',
          accept_partial: false,
          description: `${gym.name} membership renewal`,
          reference_id: token,
          customer: {
            name: member.name,
            contact: member.phone,
            email: member.email || undefined
          },
          notify: {
            sms: false,
            email: false
          },
          reminder_enable: false
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      throw new Error(
        data.error?.description || 'Could not create Razorpay payment link'
      );
    }

    linkUrl = data.short_url;

    const result = await db.query(
      `INSERT INTO payments
       (gym_id, member_id, token, amount, method, status,
        cycle_expiry, link_url, provider_ref)
       VALUES ($1,$2,$3,$4,'online','pending',$5,$6,$7)
       RETURNING *`,
      [
        gym.id,
        member.id,
        token,
        amount,
        member.expiry_date,
        linkUrl,
        data.id
      ]
    );

    return result.rows[0];
  }

  // Demo checkout when Razorpay credentials are not configured.
  linkUrl = `${process.env.BASE_URL || 'http://localhost:3000'}/pay/${token}`;

  const result = await db.query(
    `INSERT INTO payments
     (gym_id, member_id, token, amount, method, status,
      cycle_expiry, link_url)
     VALUES ($1,$2,$3,$4,'online','pending',$5,$6)
     RETURNING *`,
    [
      gym.id,
      member.id,
      token,
      amount,
      member.expiry_date,
      linkUrl
    ]
  );

  return result.rows[0];
}

function verifyWebhook(rawBody, signature) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;

  if (!secret || !signature) return false;

  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');

  try {
    const a = Buffer.from(expected, 'hex');
    const b = Buffer.from(signature, 'hex');

    return a.length === b.length &&
      crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

const BASE_URL = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const razorpayEnabled = () => Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);

module.exports = { getOrCreateLink, verifyWebhook, BASE_URL, razorpayEnabled };
