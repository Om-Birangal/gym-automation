
// Business logic: members, renewals, reminders, reports.

const crypto = require('crypto');
const db = require('./db');
const U = require('./util');
const { notifyMember } = require('./notify');
const { getOrCreateLink } = require('./payments');

const DEFAULT_PLANS = {
  Monthly: { months: 1, fees: 1500 },
  Quarterly: { months: 3, fees: 4000 },
  'Half-yearly': { months: 6, fees: 7500 },
  Yearly: { months: 12, fees: 14000 },
};

// ---------- phone normalization ----------

function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

// ---------- gyms ----------

function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pin), salt, 32).toString('hex');
}

function checkPin(pin, stored) {
  if (!stored || typeof stored !== 'string') return false;

  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;

  const h = crypto.scryptSync(String(pin), salt, 32);
  const s = Buffer.from(hash, 'hex');

  return h.length === s.length && crypto.timingSafeEqual(h, s);
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

async function createGym({ slug, name, ownerPhone, pin, plans }) {
  slug = String(slug || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  const phone = U.normPhone(ownerPhone);

  if (!slug || !name || !phone) {
    throw httpError(400, 'slug, name and a valid owner phone are required');
  }

  if (!/^\d{4,8}$/.test(String(pin))) {
    throw httpError(400, 'PIN must be 4-8 digits');
  }

  try {
    const result = await db.query(
      `INSERT INTO gyms
       (slug, name, owner_phone, pin_hash, plan_prices)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [
        slug,
        name.trim(),
        phone,
        hashPin(pin),
        JSON.stringify(plans || DEFAULT_PLANS)
      ]
    );

    return result.rows[0];
  } catch (e) {
    if (e.code === '23505') {
      throw httpError(409, 'A gym with this slug already exists');
    }
    throw e;
  }
}

async function getGymBySlug(slug) {
  const result = await db.query(
    'SELECT * FROM gyms WHERE slug = $1',
    [slug]
  );
  return result.rows[0] || null;
}

async function getGymById(id) {
  const result = await db.query(
    'SELECT * FROM gyms WHERE id = $1',
    [id]
  );
  return result.rows[0] || null;
}

async function getGymByOwnerPhone(phone) {
  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) return [];

  const result = await db.query('SELECT * FROM gyms');

  return result.rows.filter(
    gym => normalizePhone(gym.owner_phone) === normalizedPhone
  );
}

const plansOf = (gym) => JSON.parse(gym.plan_prices);

// ---------- members ----------

async function addMember(gym, {
  name,
  phone,
  plan,
  startDate,
  fees,
  email
}) {
  name = String(name || '').trim();
  email = String(email ?? '').trim().toLowerCase();

  if (email) {
    if (
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      throw httpError(400, 'Please enter a valid email address');
    }
  } else {
    email = null;
  }

  const p = U.normPhone(phone);
  const plans = plansOf(gym);

  if (name.length < 2 || name.length > 80) {
    throw httpError(400, 'Please enter a valid name');
  }

  if (!p) {
    throw httpError(400, 'Please enter a valid WhatsApp number');
  }

  if (!plans[plan]) {
    throw httpError(400, 'Please select a plan');
  }

  startDate = startDate || U.today();

  if (!U.validDate(startDate)) {
    throw httpError(400, 'Please enter a valid start date');
  }

  fees = Number(fees ?? plans[plan].fees);

  if (!Number.isInteger(fees) || fees <= 0 || fees > 1000000) {
    throw httpError(400, 'Please enter a valid fee amount');
  }

  const months = plans[plan].months;
  const expiry = U.addMonths(startDate, months);

  try {
    const result = await db.query(
      `INSERT INTO members
       (gym_id, name, phone, plan, months, fees,
        start_date, expiry_date, joined_day, email)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      [
        gym.id,
        name,
        p,
        plan,
        months,
        fees,
        startDate,
        expiry,
        U.today(),
        email
      ]
    );

    return result.rows[0];
  } catch (e) {
    if (e.code === '23505') {
      throw httpError(409, 'This number is already registered');
    }
    throw e;
  }
}

// Join form: add + welcome WhatsApp.
async function joinMember(gym, data) {
  const m = await addMember(gym, data);
  await notifyMember(gym, m, 'welcome');
  return m;
}

// Bulk import of existing members.
// Rows: {name, phone, plan, startDate, fees}.
async function importMembers(gym, rows) {
  const ok = [];
  const errors = [];

  for (const [i, r] of rows.entries()) {
    try {
      const member = await addMember(gym, r);
      ok.push(member.id);
    } catch (e) {
      errors.push({
        row: i + 1,
        error: e.message
      });
    }
  }

  return {
    imported: ok.length,
    errors
  };
}

// ---------- renewal ----------

async function renewMember(memberId, {
  amount,
  method,
  paymentToken,
  providerRef
}) {
  return db.transaction(async (client) => {
    const memberResult = await client.query(
      'SELECT * FROM members WHERE id = $1 FOR UPDATE',
      [memberId]
    );

    const m = memberResult.rows[0];

    if (!m) {
      throw httpError(404, 'Member not found');
    }

    let payment = null;

    if (paymentToken) {
      const paymentResult = await client.query(
        'SELECT * FROM payments WHERE token = $1 FOR UPDATE',
        [paymentToken]
      );

      payment = paymentResult.rows[0];

      if (!payment) {
        throw httpError(404, 'Payment not found');
      }

      if (payment.member_id !== m.id) {
        throw httpError(400, 'Payment does not belong to this member');
      }

      if (payment.status === 'paid') {
        return {
          member: m,
          payment,
          alreadyPaid: true
        };
      }
    }

    const base =
      m.expiry_date >= U.today()
        ? m.expiry_date
        : U.today();

    const newExpiry = U.addMonths(base, m.months);

    await client.query(
      'UPDATE members SET expiry_date = $1, active = TRUE WHERE id = $2',
      [newExpiry, m.id]
    );

    if (payment) {
      await client.query(
        `UPDATE payments
         SET status = 'paid',
             paid_at = NOW(),
             provider_ref = COALESCE($1, provider_ref)
         WHERE id = $2`,
        [providerRef ?? null, payment.id]
      );
    } else {
      const token = crypto.randomBytes(12).toString('hex');

      await client.query(
        `INSERT INTO payments
         (gym_id, member_id, token, amount, method,
          status, cycle_expiry, paid_at)
         VALUES ($1,$2,$3,$4,$5,'paid',$6,NOW())`,
        [
          m.gym_id,
          m.id,
          token,
          amount ?? m.fees,
          method,
          m.expiry_date
        ]
      );
    }

    await client.query(
      `DELETE FROM payments
       WHERE member_id = $1
       AND status = 'pending'
       AND method = 'online'`,
      [m.id]
    );

    const lastResult = await client.query(
      `SELECT id, amount, method
       FROM payments
       WHERE member_id = $1
       AND status = 'paid'
       ORDER BY id DESC
       LIMIT 1`,
      [m.id]
    );

    const updatedMember = await client.query(
      'SELECT * FROM members WHERE id = $1',
      [m.id]
    );

    const last = lastResult.rows[0];

    return {
      member: updatedMember.rows[0],
      amount: Number(last.amount),
      method: last.method,
      paymentId: last.id,
      alreadyPaid: false
    };
  });
}

// ---------- reminders ----------

const REMINDER_OFFSETS = {
  before3: 3,
  today: 0,
  after3: -3
};

async function sendReminder(gym, member, kind) {
  const pay = await getOrCreateLink(gym, member);

  await notifyMember(
    gym,
    member,
    kind,
    pay.link_url
  );
}

async function runReminders(gymId) {
  let gyms;

  if (gymId) {
    const gym = await getGymById(gymId);
    gyms = gym ? [gym] : [];
  } else {
    const result = await db.query('SELECT * FROM gyms');
    gyms = result.rows;
  }

  const t = U.today();

  let sent = 0;
  const failures = [];

  for (const gym of gyms) {
    const memberResult = await db.query(
      'SELECT * FROM members WHERE gym_id = $1 AND active = TRUE',
      [gym.id]
    );

    for (const m of memberResult.rows) {
      const diff = U.diffDays(m.expiry_date, t);

      const kind = Object.keys(REMINDER_OFFSETS).find(
        k => REMINDER_OFFSETS[k] === diff
      );

      if (!kind) continue;

      const claimed = await db.query(
        `INSERT INTO reminders_sent
         (member_id, kind, expiry_date)
         VALUES ($1,$2,$3)
         ON CONFLICT DO NOTHING`,
        [m.id, kind, m.expiry_date]
      );

      if (claimed.rowCount === 0) continue;

      try {
        await sendReminder(gym, m, kind);
        sent++;
      } catch (e) {
        await db.query(
          `DELETE FROM reminders_sent
           WHERE member_id = $1
           AND kind = $2
           AND expiry_date = $3`,
          [m.id, kind, m.expiry_date]
        );

        failures.push({
          member: m.name,
          error: e.message
        });
      }
    }
  }

  return { sent, failures };
}

// ---------- reporting ----------

async function dueMembers(gymId) {
  const t = U.today();

  const result = await db.query(
    `SELECT *
     FROM members
     WHERE gym_id = $1
     AND active = TRUE
     AND expiry_date <= $2
     ORDER BY expiry_date`,
    [gymId, t]
  );

  return result.rows.map(m => ({
    ...m,
    fees: Number(m.fees),
    days_overdue: U.diffDays(t, m.expiry_date)
  }));
}

async function stats(gymId) {
  const t = U.today();
  const soon = U.addDays(t, 3);

  const count = async (sql, params) => {
    const result = await db.query(sql, params);
    return Number(result.rows[0].n);
  };

  const due = await dueMembers(gymId);

  const active = await count(
    `SELECT COUNT(*) AS n
     FROM members
     WHERE gym_id = $1 AND active = TRUE AND expiry_date >= $2`,
    [gymId, t]
  );

  const joinedToday = await count(
    'SELECT COUNT(*) AS n FROM members WHERE gym_id = $1 AND joined_day = $2',
    [gymId, t]
  );

  const joinedThisMonth = await count(
    `SELECT COUNT(*) AS n
     FROM members
     WHERE gym_id = $1 AND LEFT(joined_day, 7) = $2`,
    [gymId, t.slice(0, 7)]
  );

  const remindersToday = await count(
    `SELECT COUNT(*) AS n
     FROM messages
     WHERE gym_id = $1
     AND day = $2
     AND channel = 'whatsapp'
     AND kind IN ('before3','today','after3')`,
    [gymId, t]
  );

  const expiringSoon = await count(
    `SELECT COUNT(*) AS n
     FROM members
     WHERE gym_id = $1
     AND active = TRUE
     AND expiry_date > $2
     AND expiry_date <= $3`,
    [gymId, t, soon]
  );

  const collectedResult = await db.query(
    `SELECT COALESCE(SUM(amount), 0) AS n
     FROM payments
     WHERE gym_id = $1
     AND status = 'paid'
     AND paid_at >= date_trunc('month', NOW())
     AND paid_at < date_trunc('month', NOW()) + INTERVAL '1 month'`,
    [gymId]
  );

  return {
    active,
    joinedToday,
    joinedThisMonth,
    remindersToday,
    expiringSoon,
    dueCount: due.length,
    dueAmount: due.reduce((s, m) => s + Number(m.fees), 0),
    collectedThisMonth: Number(collectedResult.rows[0].n)
  };
}

async function reportText(gym) {
  const s = await stats(gym.id);

  return [
    `📊 ${gym.name} · live`,
    `👥 Active members: ${s.active}`,
    `🆕 Joined today: ${s.joinedToday}`,
    `🔔 Reminders sent: ${s.remindersToday}`,
    `⏳ Expiring soon: ${s.expiringSoon}`,
    `💰 Fees due: ${s.dueCount} (${U.inr(s.dueAmount)})`
  ].join('\n');
}

// ---------- delete & announcements ----------

async function deleteMember(memberId) {
  await db.transaction(async (client) => {
    await client.query(
      'DELETE FROM reminders_sent WHERE member_id = $1',
      [memberId]
    );

    await client.query(
      'DELETE FROM payments WHERE member_id = $1',
      [memberId]
    );

    await client.query(
      'DELETE FROM messages WHERE member_id = $1',
      [memberId]
    );

    await client.query(
      'DELETE FROM members WHERE id = $1',
      [memberId]
    );
  });
}

const MAX_RECIPIENTS = 500;

async function sendAnnouncement(
  gym,
  { text, audience, memberId }
) {
  text = String(text || '')
    .replace(/\r/g, '')
    .trim();

  if (text.length < 1 || text.length > 500) {
    throw httpError(400, 'Message must be 1-500 characters');
  }

  const t = U.today();
  let members;

  if (audience === 'one') {
    const result = await db.query(
      'SELECT * FROM members WHERE id = $1 AND gym_id = $2',
      [Number(memberId), gym.id]
    );

    const m = result.rows[0];

    if (!m) {
      throw httpError(404, 'Member not found');
    }

    members = [m];

  } else if (audience === 'all') {
    const result = await db.query(
      'SELECT * FROM members WHERE gym_id = $1 AND active = TRUE',
      [gym.id]
    );

    members = result.rows;

  } else if (audience === 'due') {
    members = await dueMembers(gym.id);

  } else if (audience === 'expiring') {
    const result = await db.query(
      `SELECT *
       FROM members
       WHERE gym_id = $1
       AND active = TRUE
       AND expiry_date > $2
       AND expiry_date <= $3`,
      [gym.id, t, U.addDays(t, 3)]
    );

    members = result.rows;

  } else {
    throw httpError(400, 'Choose who to send to');
  }

  if (members.length > MAX_RECIPIENTS) {
    throw httpError(
      400,
      `Too many recipients (max ${MAX_RECIPIENTS} at a time)`
    );
  }

  let sent = 0;
  let failed = 0;

  for (const m of members) {
    const id = await notifyMember(
      gym,
      m,
      'announcement',
      null,
      text
    );

    const result = await db.query(
      'SELECT status FROM messages WHERE id = $1',
      [id]
    );

    if (result.rows[0]?.status === 'failed') {
      failed++;
    } else {
      sent++;
    }
  }

  return {
    recipients: members.length,
    sent,
    failed
  };
}

// ---------- exports ----------

module.exports = {
  DEFAULT_PLANS,
  createGym,
  checkPin,
  getGymBySlug,
  getGymById,
  getGymByOwnerPhone,
  plansOf,
  httpError,
  addMember,
  joinMember,
  importMembers,
  renewMember,
  runReminders,
  sendReminder,
  dueMembers,
  stats,
  reportText,
  deleteMember,
  sendAnnouncement
};
