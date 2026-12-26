
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const QRCode = require('qrcode');
const { google } = require('googleapis');

const db = require('./src/db');
const U = require('./src/util');
const core = require('./src/core');
const bot = require('./src/bot');
const wa = require('./src/whatsapp');
const pay = require('./src/payments');
const notify = require('./src/notify');
const mail = require('./src/email');

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY;
const WA_VERIFY_TOKEN = process.env.WA_VERIFY_TOKEN;
const WA_APP_SECRET = process.env.WA_APP_SECRET;

// ---------- Gmail OAuth configuration ----------
const GMAIL_CLIENT_ID = process.env.GMAIL_CLIENT_ID;
const GMAIL_CLIENT_SECRET = process.env.GMAIL_CLIENT_SECRET;
const GMAIL_REDIRECT_URI = process.env.GMAIL_REDIRECT_URI;
const GMAIL_OAUTH_SETUP_KEY = process.env.GMAIL_OAUTH_SETUP_KEY;

const gmailOAuthStates = new Map();

function createGmailOAuthClient() {
  return new google.auth.OAuth2(
    GMAIL_CLIENT_ID,
    GMAIL_CLIENT_SECRET,
    GMAIL_REDIRECT_URI
  );
}

const app = express();

app.disable('x-powered-by');

app.use(express.urlencoded({ extended: false, limit: '10kb' }));

app.use(
  express.json({
    limit: '200kb',
    verify: (req, _res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  })
);

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// ---------- owner sessions ----------
const sessions = new Map();
const SESSION_MS = 12 * 3600 * 1000;
const failures = new Map();

function auth(req, res, next) {
  const token = req.get('x-session') || '';
  const s = sessions.get(token);

  if (!s || s.exp < Date.now()) {
    sessions.delete(token);
    return res.status(401).json({ error: 'Login required' });
  }

  core.getGymById(s.gymId).then((gym) => {
    if (!gym) return res.status(401).json({ error: 'Login required' });
    req.gym = gym;
    next();
  }).catch(next);
}

// ---------- Gmail OAuth setup ----------

function isValidGmailSetupKey(supplied) {
  const expected = GMAIL_OAUTH_SETUP_KEY || '';
  const a = Buffer.from(String(supplied || ''), 'utf8');
  const b = Buffer.from(expected, 'utf8');

  return Boolean(
    expected &&
    a.length === b.length &&
    crypto.timingSafeEqual(a, b)
  );
}

function createGmailAuthorizationUrl(res) {
  const state = crypto.randomBytes(32).toString('hex');

  for (const [key, expiry] of gmailOAuthStates) {
    if (expiry < Date.now()) gmailOAuthStates.delete(key);
  }

  gmailOAuthStates.set(state, Date.now() + 5 * 60 * 1000);

  res.cookie('gmail_oauth_state', state, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    maxAge: 5 * 60 * 1000,
    path: '/auth/google/callback',
  });

  return createGmailOAuthClient().generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: ['https://www.googleapis.com/auth/gmail.send'],
    state,
  });
}

app.get('/auth/google/setup', (_req, res) => {
  if (!GMAIL_OAUTH_SETUP_KEY) {
    return res.status(503).send(
      'Gmail OAuth setup is not enabled on this server.'
    );
  }

  if (!GMAIL_CLIENT_ID || !GMAIL_CLIENT_SECRET || !GMAIL_REDIRECT_URI) {
    return res.status(500).send(
      'Gmail OAuth environment variables are missing.'
    );
  }

  res.setHeader('Cache-Control', 'no-store');

  res.type('html').send(`<!doctype html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Iron Pulse Gmail Setup</title>
</head>
<body style="font-family:Arial,sans-serif;max-width:480px;margin:50px auto;padding:20px">
  <h2>Connect Gmail</h2>
  <p>Enter the temporary setup key configured in Render.</p>
  <form method="post" action="/auth/google/start">
    <input
      type="password"
      name="setupKey"
      required
      autocomplete="off"
      style="box-sizing:border-box;width:100%;padding:12px;margin:10px 0"
    >
    <button type="submit" style="padding:12px 20px">
      Continue to Google
    </button>
  </form>
</body>
</html>`);
});

app.post('/auth/google/start', (req, res) => {
  if (!isValidGmailSetupKey(req.body?.setupKey)) {
    return res.status(401).send('Invalid Gmail setup key.');
  }

  if (!GMAIL_CLIENT_ID || !GMAIL_CLIENT_SECRET || !GMAIL_REDIRECT_URI) {
    return res.status(500).send(
      'Gmail OAuth environment variables are missing.'
    );
  }

  res.setHeader('Cache-Control', 'no-store');
  res.redirect(createGmailAuthorizationUrl(res));
});

// Google redirects here after the account owner approves Gmail access.
app.get('/auth/google/callback', wrap(async (req, res) => {
  const state = String(req.query.state || '');

  const cookie = (req.headers.cookie || '')
    .split(';')
    .map((v) => v.trim())
    .find((v) => v.startsWith('gmail_oauth_state='));

  const cookieState = cookie
    ? decodeURIComponent(cookie.slice('gmail_oauth_state='.length))
    : '';

  const expiry = gmailOAuthStates.get(state);

  if (!state || state !== cookieState || !expiry || expiry < Date.now()) {
    return res.status(403).send(
      'Invalid or expired OAuth state. Please restart Gmail setup.'
    );
  }

  gmailOAuthStates.delete(state);

  res.clearCookie('gmail_oauth_state', {
    path: '/auth/google/callback',
  });

  if (req.query.error) {
    return res.status(400).send(
      'Google authorization was denied. You can close this page.'
    );
  }

  if (!req.query.code) {
    return res.status(400).send(
      'Google authorization code is missing.'
    );
  }

  const oauth = createGmailOAuthClient();
  const { tokens } = await oauth.getToken(String(req.query.code));

  if (!tokens.refresh_token) {
    return res.status(400).send(
      'Google did not return a refresh token. Remove this app from your Google Account permissions, then repeat setup.'
    );
  }

  const safeToken = String(tokens.refresh_token)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  res.setHeader(
    'Cache-Control',
    'no-store, no-cache, must-revalidate, private'
  );
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');

  res.type('html').send(`<!doctype html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Gmail Authorization Complete</title>
</head>
<body style="font-family:Arial,sans-serif;max-width:700px;margin:40px auto;padding:20px">
  <h2>Gmail authorization successful</h2>
  <p>Copy this refresh token and add it to your Render environment variables as <b>GMAIL_REFRESH_TOKEN</b>.</p>
  <textarea readonly rows="5" style="box-sizing:border-box;width:100%;padding:10px">${safeToken}</textarea>
  <p><b>Important:</b> Keep this token private. Never commit it to GitHub or share it in chat.</p>
  <p>After saving it in Render, remove <b>GMAIL_OAUTH_SETUP_KEY</b> from Render and redeploy.</p>
</body>
</html>`);
}));

// ---------- public: join form ----------
app.get('/api/gyms/:slug/public', wrap(async (req, res) => {
  const gym = await core.getGymBySlug(req.params.slug);

  if (!gym) {
    return res.status(404).json({ error: 'Gym not found' });
  }

  res.json({
    name: gym.name,
    plans: core.plansOf(gym),
    today: U.today(),
  });
}));

const joinHits = new Map();

app.post(
  '/api/gyms/:slug/join',
  wrap(async (req, res) => {
    const key = req.ip;
    const now = Date.now();

    const hits = (joinHits.get(key) || []).filter(
      (t) => now - t < 10 * 60 * 1000
    );

    if (hits.length >= 10) {
      return res.status(429).json({
        error: 'Too many attempts. Please try again later.',
      });
    }

    joinHits.set(key, [...hits, now]);

    const gym = await core.getGymBySlug(req.params.slug);

    if (!gym) {
      return res.status(404).json({ error: 'Gym not found' });
    }

    const m = await core.joinMember(gym, req.body || {});

    res.status(201).json({
      ok: true,
      name: m.name,
      plan: m.plan,
      start: m.start_date,
      expiry: m.expiry_date,
    });
  })
);

app.get(
  '/api/gyms/:slug/qr.svg',
  wrap(async (req, res) => {
    const gym = await core.getGymBySlug(req.params.slug);

    if (!gym) return res.status(404).end();

    const svg = await QRCode.toString(
      `${pay.BASE_URL}/join/${gym.slug}`,
      { type: 'svg', margin: 1, width: 320 }
    );

    res.type('image/svg+xml').send(svg);
  })
);

// ---------- login ----------
app.post('/api/gyms/:slug/login', wrap(async (req, res) => {
  const k = `${req.ip}|${req.params.slug}`;
  const f = failures.get(k);

  if (f && f.until > Date.now()) {
    return res.status(429).json({
      error: 'Too many wrong attempts. Try again in 15 minutes.',
    });
  }

  const gym = await core.getGymBySlug(req.params.slug);
  const ok = gym && core.checkPin(req.body?.pin ?? '', gym.pin_hash);

  if (!ok) {
    const n = (f?.n || 0) + 1;

    failures.set(k, {
      n,
      until: n >= 5 ? Date.now() + 15 * 60 * 1000 : 0,
    });

    return res.status(401).json({ error: 'Incorrect PIN' });
  }

  failures.delete(k);

  const token = crypto.randomBytes(24).toString('hex');

  sessions.set(token, {
    gymId: gym.id,
    exp: Date.now() + SESSION_MS,
  });

  res.json({
    token,
    gym: { name: gym.name, slug: gym.slug },
  });
}));

app.post('/api/logout', auth, (req, res) => {
  sessions.delete(req.get('x-session'));
  res.json({ ok: true });
});

// ---------- owner dashboard API ----------
const memberView = (m) => ({
  id: m.id,
  name: m.name,
  phone: m.phone,
  email: m.email || '',
  plan: m.plan,
  fees: m.fees,
  start_date: m.start_date,
  expiry_date: m.expiry_date,
  active: !!m.active,
  days_overdue: U.diffDays(U.today(), m.expiry_date),
});

app.get('/api/dashboard', auth, wrap(async (req, res) => {
  const gym = req.gym;

  const memberResult = await db.query('SELECT * FROM members WHERE gym_id = $1 ORDER BY active DESC, expiry_date', [gym.id]);
  const members = memberResult.rows;

  res.json({
    gym: {
      name: gym.name,
      slug: gym.slug,
      plans: core.plansOf(gym),
    },
    today: U.today(),
    stats: await core.stats(gym.id),
    due: (await core.dueMembers(gym.id)).map(memberView),
    members: members.map(memberView),
    whatsappLive: wa.configured(),
    emailLive: mail.configured(),
    paymentsLive: pay.razorpayEnabled(),
    joinUrl: `${pay.BASE_URL}/join/${gym.slug}`,
  });
}));

app.get('/api/messages', auth, wrap(async (req, res) => {
  const result = await db.query(`SELECT m.id, m.kind, m.channel, m.body, m.status, m.error, m.created_at, m.to_phone, mem.name AS member FROM messages m LEFT JOIN members mem ON mem.id = m.member_id WHERE m.gym_id = $1 ORDER BY m.id DESC LIMIT 50`, [req.gym.id]);
  const rows = result.rows;

  res.json(rows);
}));

async function ownMember(req) {
  const result = await db.query('SELECT * FROM members WHERE id = $1 AND gym_id = $2', [Number(req.params.id), req.gym.id]);
  const m = result.rows[0];

  if (!m) throw core.httpError(404, 'Member not found');

  return m;
}

app.post(
  '/api/members',
  auth,
  wrap(async (req, res) => {
    const m = await core.addMember(req.gym, req.body || {});

    if (req.body?.sendWelcome) {
      await notify.notifyMember(req.gym, m, 'welcome');
    }

    res.status(201).json(memberView(m));
  })
);

app.post('/api/members/import', auth, wrap(async (req, res) => {
  const rows = Array.isArray(req.body?.rows)
    ? req.body.rows.slice(0, 1000)
    : [];

  res.json(await core.importMembers(req.gym, rows));
}));

app.post('/api/members/:id/cash', auth, wrap(async (req, res) => {
  const m = await ownMember(req);

  const r = await core.renewMember(m.id, {
    amount: m.fees,
    method: 'cash',
  });

  notify.sendReceipt(req.gym, r.member, r).catch(() => {});

  res.json(memberView(r.member));
}));

app.post(
  '/api/members/:id/remind',
  auth,
  wrap(async (req, res) => {
    const m = await ownMember(req);
    const diff = U.diffDays(m.expiry_date, U.today());

    const kind =
      diff > 0 ? 'before3' : diff === 0 ? 'today' : 'after3';

    await core.sendReminder(req.gym, m, kind);

    res.json({ ok: true });
  })
);

app.post('/api/members/:id/active', auth, wrap(async (req, res) => {
  const m = await ownMember(req);

  await db.query('UPDATE members SET active = $1 WHERE id = $2', [Boolean(req.body?.active), m.id]);

  res.json({ ok: true });
}));

app.delete('/api/members/:id', auth, wrap(async (req, res) => {
  const m = await ownMember(req);

  await core.deleteMember(m.id);

  res.json({ ok: true });
}));

app.post(
  '/api/messages/send',
  auth,
  wrap(async (req, res) => {
    res.json(await core.sendAnnouncement(req.gym, req.body || {}));
  })
);

app.post(
  '/api/reminders/run',
  auth,
  wrap(async (req, res) => {
    res.json(await core.runReminders(req.gym.id));
  })
);

// Dashboard chat simulator
app.post('/api/bot/simulate', auth, wrap(async (req, res) => {
  res.json({ reply: await bot.handleOwnerMessage(req.gym, req.body?.text) });
}));

// ---------- payment pages ----------
app.get('/api/pay/:token', wrap(async (req, res) => {
  const pr = await db.query('SELECT * FROM payments WHERE token = $1', [req.params.token]);
  const p = pr.rows[0];

  if (!p) {
    return res.status(404).json({ error: 'Invalid link' });
  }

  const mr = await db.query('SELECT * FROM members WHERE id = $1', [p.member_id]);
  const m = mr.rows[0];
  const gym = await core.getGymById(p.gym_id);

  res.json({
    gym: gym.name,
    member: m.name.split(' ')[0],
    plan: m.plan,
    amount: p.amount,
    status: p.status,
    demo: !pay.razorpayEnabled(),
    renewedTill: p.status === 'paid' ? m.expiry_date : null,
  });
}));

// Demo checkout
app.post('/api/pay/:token/complete', wrap(async (req, res) => {
  if (pay.razorpayEnabled()) {
    return res.status(403).json({ error: 'Demo payments disabled' });
  }

  const pr = await db.query('SELECT * FROM payments WHERE token = $1', [req.params.token]);
  const p = pr.rows[0];

  if (!p) {
    return res.status(404).json({ error: 'Invalid link' });
  }

  const r = await core.renewMember(p.member_id, {
    amount: p.amount,
    method: 'online',
    paymentToken: p.token,
  });

  if (!r.alreadyPaid) {
    notify
      .sendReceipt(await core.getGymById(p.gym_id), r.member, r)
      .catch(() => {});
  }

  res.json({
    ok: true,
    renewedTill: r.member.expiry_date,
  });
}));

app.post('/webhooks/razorpay', wrap(async (req, res) => {
  if (
    !pay.verifyWebhook(
      req.rawBody || Buffer.alloc(0),
      req.get('x-razorpay-signature')
    )
  ) {
    return res.status(400).end();
  }

  const ev = req.body;

  if (ev?.event === 'payment_link.paid') {
    const ref = ev.payload?.payment_link?.entity?.reference_id;

    const p =
      ref && (await db.query('SELECT * FROM payments WHERE token = $1', [ref])).rows[0];

    if (p) {
      const r = await core.renewMember(p.member_id, {
        amount: p.amount,
        method: 'online',
        paymentToken: p.token,
        providerRef: ev.payload?.payment?.entity?.id,
      });

      if (!r.alreadyPaid) {
        notify
          .sendReceipt(await core.getGymById(p.gym_id), r.member, r)
          .catch(() => {});
      }
    }
  }

  res.json({ ok: true });
}));

// ---------- WhatsApp webhook ----------

// Meta uses this GET request to verify your webhook URL.
app.get('/webhooks/whatsapp', (req, res) => {
  console.log('[WhatsApp webhook] Verification request received');

  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (
    WA_VERIFY_TOKEN &&
    mode === 'subscribe' &&
    token === WA_VERIFY_TOKEN
  ) {
    console.log('[WhatsApp webhook] Verification successful');

    return res.status(200).send(challenge);
  }

  console.warn('[WhatsApp webhook] Verification failed');

  return res.status(403).send('Verification failed');
});

// Validate the Meta webhook signature.
function verifyWhatsAppSignature(req) {
  if (!WA_APP_SECRET) {
    console.warn(
      '[WhatsApp webhook] WA_APP_SECRET is not configured'
    );

    return false;
  }

  const signature = req.get('x-hub-signature-256') || '';

  if (!signature.startsWith('sha256=')) {
    return false;
  }

  if (!Buffer.isBuffer(req.rawBody)) {
    console.error(
      '[WhatsApp webhook] Raw request body is unavailable'
    );

    return false;
  }

  const expected =
    'sha256=' +
    crypto
      .createHmac('sha256', WA_APP_SECRET)
      .update(req.rawBody)
      .digest('hex');

  const receivedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);

  return (
    receivedBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(receivedBuffer, expectedBuffer)
  );
}

// Process incoming WhatsApp messages.
async function processWhatsAppWebhook(body) {
  const entries = Array.isArray(body?.entry) ? body.entry : [];

  if (!entries.length) {
    console.log('[WhatsApp webhook] No entries in payload');
    return;
  }

  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes)
      ? entry.changes
      : [];

    for (const change of changes) {
      const value = change?.value || {};

      // Log message delivery/read statuses.
      const statuses = Array.isArray(value.statuses)
        ? value.statuses
        : [];

      for (const status of statuses) {
        console.log(
          '[WhatsApp webhook] Message status:',
          status.status,
          'Recipient:',
          status.recipient_id || 'unknown'
        );
      }

      const messages = Array.isArray(value.messages)
        ? value.messages
        : [];

      if (!messages.length && !statuses.length) {
        console.log(
          '[WhatsApp webhook] Event received without messages or statuses'
        );
      }

      for (const msg of messages) {
        console.log(
          '[WhatsApp webhook] Incoming message:',
          'type =',
          msg.type,
          'from =',
          msg.from || 'unknown'
        );

        if (msg.type !== 'text') {
          console.log(
            '[WhatsApp webhook] Ignoring unsupported message type:',
            msg.type
          );

          continue;
        }

        const sender = String(msg.from || '');
        const messageText = msg.text?.body || '';

        if (!sender || !messageText.trim()) {
          console.warn(
            '[WhatsApp webhook] Sender or message text is missing'
          );

          continue;
        }

        let gyms;

        try {
          gyms = await core.getGymByOwnerPhone(sender);
        } catch (error) {
          console.error(
            '[WhatsApp webhook] Gym lookup failed:',
            error.message
          );

          continue;
        }

        if (!Array.isArray(gyms) || gyms.length === 0) {
          console.warn(
            '[WhatsApp webhook] No gym found for sender:',
            sender
          );

          console.log(
            '[WhatsApp webhook] The sender must match a registered gym owner phone number.'
          );

          continue;
        }

        const gym = gyms[0];

        console.log(
          '[WhatsApp webhook] Processing owner message for gym:',
          gym.name
        );

        try {
          const reply = await bot.handleOwnerMessage(gym, messageText);

          if (!reply) {
            console.warn(
              '[WhatsApp webhook] Bot returned an empty reply'
            );

            continue;
          }

          await wa.sendText(
            gym.id,
            sender,
            'bot',
            reply
          );

          console.log(
            '[WhatsApp webhook] Reply processing completed for gym:',
            gym.name
          );
        } catch (error) {
          console.error(
            '[WhatsApp webhook] Failed to process or send reply:',
            error.message
          );
        }
      }
    }
  }
}

// Receive WhatsApp webhook events from Meta.
app.post('/webhooks/whatsapp', (req, res) => {
  console.log('[WhatsApp webhook] POST request received');

  // Verify that the request really came from Meta.
  if (!verifyWhatsAppSignature(req)) {
    console.warn(
      '[WhatsApp webhook] Invalid signature. Request rejected.'
    );

    return res.status(401).send('Invalid signature');
  }

  // Confirm the event type.
  if (req.body?.object !== 'whatsapp_business_account') {
    console.warn(
      '[WhatsApp webhook] Unexpected webhook object:',
      req.body?.object || 'missing'
    );

    return res.status(200).send('EVENT_RECEIVED');
  }

  console.log(
    '[WhatsApp webhook] Valid Meta webhook received'
  );

  // Respond immediately so Meta does not time out.
  res.status(200).send('EVENT_RECEIVED');

  // Process messages after responding to Meta.
  void processWhatsAppWebhook(req.body).catch((error) => {
    console.error(
      '[WhatsApp webhook] Processing error:',
      error
    );
  });
});

// ---------- admin ----------
app.post('/api/admin/gyms', wrap(async (req, res) => {
  const key = req.get('x-admin-key') || '';

  if (
    !ADMIN_KEY ||
    key.length !== ADMIN_KEY.length ||
    !crypto.timingSafeEqual(Buffer.from(key), Buffer.from(ADMIN_KEY))
  ) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const gym = await core.createGym(req.body || {});

  res.status(201).json({
    slug: gym.slug,
    joinUrl: `${pay.BASE_URL}/join/${gym.slug}`,
    dashboardUrl: `${pay.BASE_URL}/dashboard/${gym.slug}`,
  });
}));

// ---------- pages ----------
const pub = path.join(__dirname, 'public');

app.use('/static', express.static(pub, { maxAge: '1h' }));

app.get('/join/:slug', (_req, res) =>
  res.sendFile(path.join(pub, 'join.html'))
);

app.get('/dashboard/:slug', (_req, res) =>
  res.sendFile(path.join(pub, 'dashboard.html'))
);

app.get('/pay/:token', (_req, res) =>
  res.sendFile(path.join(pub, 'pay.html'))
);

app.get('/', (_req, res) =>
  res.sendFile(path.join(pub, 'index.html'))
);

app.get('/healthz', (_req, res) =>
  res.json({ ok: true })
);

// ---------- errors ----------
app.use((err, _req, res, _next) => {
  const status =
    err.status || (err.type === 'entity.parse.failed' ? 400 : 500);

  if (status >= 500) console.error(err);

  if (res.headersSent) return;

  res.status(status).json({
    error: status >= 500 ? 'Server error' : err.message,
  });
});

// ---------- scheduler ----------
const REMINDER_HOUR = Number(process.env.REMINDER_HOUR || 9);

async function tick() {
  if (U.istHour() < REMINDER_HOUR) return;

  try {
    const r = await core.runReminders();

    if (r.sent || r.failures.length) {
      console.log(
        `[reminders] sent=${r.sent} failures=${r.failures.length}`
      );
    }

    r.failures.forEach((f) =>
      console.warn('[reminders] failed:', f.member, f.error)
    );
  } catch (e) {
    console.error('[reminders] error', e);
  }
}

if (require.main === module) {
  (async () => {
    await db.init();
    if (process.env.DEMO_MODE === '1') {
      const seeded = await require('./src/seed').seedDemo();
      if (seeded) console.log('Demo gym seeded: /dashboard/iron-pulse (PIN 1234)');
    }

  setInterval(tick, 15 * 60 * 1000).unref();
  setTimeout(tick, 5000).unref();

  setInterval(() => {
    const now = Date.now();

    for (const [t, s] of sessions) {
      if (s.exp < now) sessions.delete(t);
    }
  }, 3600 * 1000).unref();

  app.listen(PORT, () => {
    console.log(
      `Gym automation running on ${
        pay.BASE_URL.startsWith('http://localhost')
          ? `http://localhost:${PORT}`
          : pay.BASE_URL
      }`
    );

    console.log(
      `WhatsApp: ${wa.configured() ? 'LIVE' : 'dev mode (messages only logged)'} | Payments: ${
        pay.razorpayEnabled() ? 'Razorpay' : 'demo checkout'
      }`
    );
  });
  })().catch((error) => { console.error('Startup failed:', error); process.exit(1); });
}

module.exports = app;
