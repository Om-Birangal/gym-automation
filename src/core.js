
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

  return (
    salt +
    ':' +
    crypto.scryptSync(String(pin), salt, 32).toString('hex')
  );
}

function checkPin(pin, stored) {
  if (!stored || typeof stored !== 'string') return false;

  const [salt, hash] = stored.split(':');

  if (!salt || !hash) return false;

  const h = crypto.scryptSync(String(pin), salt, 32);
  const s = Buffer.from(hash, 'hex');

  return h.length === s.length && crypto.timingSafeEqual(h, s);
}

function createGym({ slug, name, ownerPhone, pin, plans }) {
  slug = String(slug || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  const phone = U.normPhone(ownerPhone);

  if (!slug || !name || !phone) {
    throw httpError(
      400,
      'slug, name and a valid owner phone are required'
    );
  }

  if (!/^\d{4,8}$/.test(String(pin))) {
    throw httpError(400, 'PIN must be 4-8 digits');
  }

  try {
    const id = db
      .prepare(
        `INSERT INTO gyms
         (slug, name, owner_phone, pin_hash, plan_prices)
         VALUES (?,?,?,?,?)`
      )
      .run(
        slug,
        name.trim(),
        phone,
        hashPin(pin),
        JSON.stringify(plans || DEFAULT_PLANS)
      ).lastInsertRowid;

    return db.prepare('SELECT * FROM gyms WHERE id=?').get(id);
  } catch (e) {
    if (/UNIQUE/.test(e.message)) {
      throw httpError(409, 'A gym with this slug already exists');
    }

    throw e;
  }
}

const getGymBySlug = (slug) =>
  db.prepare('SELECT * FROM gyms WHERE slug=?').get(slug);

const getGymById = (id) =>
  db.prepare('SELECT * FROM gyms WHERE id=?').get(id);

// Find gyms using an exact normalized owner phone number.
// Example: +91 98765-43210 and 919876543210 match.
const getGymByOwnerPhone = (phone) => {
  const normalizedPhone = normalizePhone(phone);

  if (!normalizedPhone) return [];

  const gyms = db
    .prepare('SELECT * FROM gyms')
    .all();

  return gyms.filter((gym) => {
    return normalizePhone(gym.owner_phone) === normalizedPhone;
  });
};

const plansOf = (gym) => JSON.parse(gym.plan_prices);

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// ---------- members ----------

function addMember(gym, { name, phone, plan, startDate, fees, email }) {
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
    const id = db
      .prepare(
        `INSERT INTO members
         (gym_id, name, phone, plan, months, fees,
          start_date, expiry_date, joined_day, email)
         VALUES (?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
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
      ).lastInsertRowid;

    return db.prepare('SELECT * FROM members WHERE id=?').get(id);
  } catch (e) {
    if (/UNIQUE/.test(e.message)) {
      throw httpError(409, 'This number is already registered');
    }

    throw e;
  }
}

// Join form: add + welcome WhatsApp.
async function joinMember(gym, data) {
  const m = addMember(gym, data);

  await notifyMember(gym, m, 'welcome');

  return m;
}

// Bulk import of existing members.
// Rows: {name, phone, plan, startDate, fees}.
// No welcome message.
function importMembers(gym, rows) {
  const ok = [];
  const errors = [];

  rows.forEach((r, i) => {
    try {
      ok.push(addMember(gym, r).id);
    } catch (e) {
      errors.push({
        row: i + 1,
        error: e.message,
      });
    }
  });

  return {
    imported: ok.length,
    errors,
  };
}

// ---------- renewal ----------

// Extends from current expiry if still valid, otherwise from today.
// Idempotent per pending payment.
function renewMember(memberId, {
  amount,
  method,
  paymentToken,
  providerRef
}) {
  return db.tx(() => {
    const m = db
      .prepare('SELECT * FROM members WHERE id=?')
      .get(memberId);

    if (!m) {
      throw httpError(404, 'Member not found');
    }

    let payment = null;

    if (paymentToken) {
      payment = db
        .prepare('SELECT * FROM payments WHERE token=?')
        .get(paymentToken);

      if (!payment) {
        throw httpError(404, 'Payment not found');
      }

      if (payment.status === 'paid') {
        return {
          member: m,
          payment,
          alreadyPaid: true,
        };
      }
    }

    const base =
      m.expiry_date >= U.today()
        ? m.expiry_date
        : U.today();

    const newExpiry = U.addMonths(base, m.months);

    db.prepare(
      'UPDATE members SET expiry_date=?, active=1 WHERE id=?'
    ).run(newExpiry, m.id);

    if (payment) {
      db.prepare(
        `UPDATE payments
         SET status='paid',
             paid_at=datetime('now'),
             provider_ref=COALESCE(?, provider_ref)
         WHERE id=?`
      ).run(
        providerRef ?? null,
        payment.id
      );
    } else {
      const token = crypto.randomBytes(12).toString('hex');

      db.prepare(
        `INSERT INTO payments
         (gym_id, member_id, token, amount, method,
          status, cycle_expiry, paid_at)
         VALUES (?,?,?,?,?,'paid',?,datetime('now'))`
      ).run(
        m.gym_id,
        m.id,
        token,
        amount ?? m.fees,
        method,
        m.expiry_date
      );
    }

    // Other open links for the old cycle are now stale.
    db.prepare(
      `DELETE FROM payments
       WHERE member_id=?
       AND status='pending'
       AND method='online'`
    ).run(m.id);

    const last = db.prepare(
      `SELECT id, amount, method
       FROM payments
       WHERE member_id=?
       AND status='paid'
       ORDER BY id DESC
       LIMIT 1`
    ).get(m.id);

    return {
      member: db
        .prepare('SELECT * FROM members WHERE id=?')
        .get(m.id),
      amount: last.amount,
      method: last.method,
      paymentId: last.id,
      alreadyPaid: false,
    };
  });
}

// ---------- reminders ----------

const REMINDER_OFFSETS = {
  before3: 3,
  today: 0,
  after3: -3,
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

// Sends every reminder due today for one gym or all gyms.
// Safe to run repeatedly using the dedupe table.
async function runReminders(gymId) {
  const gyms = gymId
    ? [getGymById(gymId)].filter(Boolean)
    : db.prepare('SELECT * FROM gyms').all();

  const t = U.today();

  let sent = 0;
  const failures = [];

  for (const gym of gyms) {
    const members = db
      .prepare(
        'SELECT * FROM members WHERE gym_id=? AND active=1'
      )
      .all(gym.id);

    for (const m of members) {
      const diff = U.diffDays(m.expiry_date, t);

      const kind = Object.keys(REMINDER_OFFSETS).find(
        (k) => REMINDER_OFFSETS[k] === diff
      );

      if (!kind) continue;

      const claimed = db
        .prepare(
          `INSERT OR IGNORE INTO reminders_sent
           (member_id, kind, expiry_date)
           VALUES (?,?,?)`
        )
        .run(m.id, kind, m.expiry_date);

      if (claimed.changes === 0) continue;

      try {
        await sendReminder(gym, m, kind);
        sent++;
      } catch (e) {
        // Release the claim so the next run retries.
        db.prepare(
          `DELETE FROM reminders_sent
           WHERE member_id=? AND kind=? AND expiry_date=?`
        ).run(m.id, kind, m.expiry_date);

        failures.push({
          member: m.name,
          error: e.message,
        });
      }
    }
  }

  return {
    sent,
    failures,
  };
}

// ---------- reporting ----------

function dueMembers(gymId) {
  const t = U.today();

  return db
    .prepare(
      `SELECT *
       FROM members
       WHERE gym_id=?
       AND active=1
       AND expiry_date<=?
       ORDER BY expiry_date`
    )
    .all(gymId, t)
    .map((m) => ({
      ...m,
      days_overdue: U.diffDays(t, m.expiry_date),
    }));
}

function stats(gymId) {
  const t = U.today();
  const soon = U.addDays(t, 3);

  const one = (sql, ...a) =>
    db.prepare(sql).get(...a).n;

  const due = dueMembers(gymId);

  return {
    active: one(
      `SELECT COUNT(*) n
       FROM members
       WHERE gym_id=? AND active=1 AND expiry_date>=?`,
      gymId,
      t
    ),

    joinedToday: one(
      'SELECT COUNT(*) n FROM members WHERE gym_id=? AND joined_day=?',
      gymId,
      t
    ),

    joinedThisMonth: one(
      `SELECT COUNT(*) n
       FROM members
       WHERE gym_id=? AND substr(joined_day,1,7)=?`,
      gymId,
      t.slice(0, 7)
    ),

    remindersToday: one(
      `SELECT COUNT(*) n
       FROM messages
       WHERE gym_id=?
       AND day=?
       AND channel='whatsapp'
       AND kind IN ('before3','today','after3')`,
      gymId,
      t
    ),

    expiringSoon: one(
      `SELECT COUNT(*) n
       FROM members
       WHERE gym_id=?
       AND active=1
       AND expiry_date>?
       AND expiry_date<=?`,
      gymId,
      t,
      soon
    ),

    dueCount: due.length,

    dueAmount: due.reduce(
      (s, m) => s + m.fees,
      0
    ),

    collectedThisMonth: one(
      `SELECT COALESCE(SUM(amount),0) n
       FROM payments
       WHERE gym_id=?
       AND status='paid'
       AND substr(paid_at,1,7)=?`,
      gymId,
      t.slice(0, 7)
    ),
  };
}

function reportText(gym) {
  const s = stats(gym.id);

  return [
    `📊 ${gym.name} · live`,
    `👥 Active members: ${s.active}`,
    `🆕 Joined today: ${s.joinedToday}`,
    `🔔 Reminders sent: ${s.remindersToday}`,
    `⏳ Expiring soon: ${s.expiringSoon}`,
    `💰 Fees due: ${s.dueCount} (${U.inr(s.dueAmount)})`,
  ].join('\n');
}

// ---------- delete & announcements ----------

// Permanently removes a member and everything tied to them.
function deleteMember(memberId) {
  return db.tx(() => {
    for (const t of [
      'reminders_sent',
      'payments',
      'messages',
    ]) {
      db.prepare(
        `DELETE FROM ${t} WHERE member_id=?`
      ).run(memberId);
    }

    db.prepare(
      'DELETE FROM members WHERE id=?'
    ).run(memberId);
  });
}

const MAX_RECIPIENTS = 500;

// audience: one | all | due | expiring
async function sendAnnouncement(
  gym,
  { text, audience, memberId }
) {
  text = String(text || '')
    .replace(/\r/g, '')
    .trim();

  if (text.length < 1 || text.length > 500) {
    throw httpError(
      400,
      'Message must be 1-500 characters'
    );
  }

  const t = U.today();

  let members;

  if (audience === 'one') {
    const m = db
      .prepare(
        'SELECT * FROM members WHERE id=? AND gym_id=?'
      )
      .get(Number(memberId), gym.id);

    if (!m) {
      throw httpError(404, 'Member not found');
    }

    members = [m];

  } else if (audience === 'all') {
    members = db
      .prepare(
        'SELECT * FROM members WHERE gym_id=? AND active=1'
      )
      .all(gym.id);

  } else if (audience === 'due') {
    members = dueMembers(gym.id);

  } else if (audience === 'expiring') {
    members = db
      .prepare(
        `SELECT *
         FROM members
         WHERE gym_id=?
         AND active=1
         AND expiry_date>?
         AND expiry_date<=?`
      )
      .all(
        gym.id,
        t,
        U.addDays(t, 3)
      );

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

    const message = db
      .prepare('SELECT status FROM messages WHERE id=?')
      .get(id);

    if (message?.status === 'failed') {
      failed++;
    } else {
      sent++;
    }
  }

  return {
    recipients: members.length,
    sent,
    failed,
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
  sendAnnouncement,
};
