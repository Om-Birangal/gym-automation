
// WhatsApp Cloud API sender.
// Sends messages through Meta WhatsApp Cloud API.
// Without credentials, messages are only logged in the database (dev mode).

const db = require('./db');
const { today, dmy } = require('./util');

const TOKEN = process.env.WA_TOKEN;
const PHONE_ID = process.env.WA_PHONE_ID;
const USE_TEMPLATES = process.env.WA_USE_TEMPLATES === '1';
const LANG = process.env.WA_TEMPLATE_LANG || 'en';

const configured = () => Boolean(TOKEN && PHONE_ID);

// Message texts (English)
function renderText(kind, { name, gym, plan, start, expiry, fees, link, message }) {
  switch (kind) {
    case 'welcome':
      return `Welcome to ${gym}, ${name}! 💪
Your ${plan} plan has started.
📅 Start: ${dmy(start)}
⏳ Expiry: ${dmy(expiry)}
We will remind you on WhatsApp before it expires 🔥`;

    case 'before3':
      return `Hi ${name} 👋 your plan expires on ${dmy(expiry)}. Please renew.
💳 Pay ₹${fees}: ${link}`;

    case 'today':
      return `${name}, your plan expires today 💪
💳 Pay ₹${fees}: ${link}`;

    case 'after3':
      return `${name}, your plan has expired. Come back, your renewal link is ready 🙌
💳 Pay ₹${fees}: ${link}`;

    case 'announcement':
      return `Hi ${name},
${message}
— ${gym}`;

    default:
      throw new Error('Unknown message kind: ' + kind);
  }
}

// Clean template variables for Meta WhatsApp templates.
const clean = (value) =>
  String(value ?? '')
    .replace(/\s*[\r\n\t]+\s*/g, ' ')
    .replace(/ {5,}/g, '    ')
    .trim();

// Template payloads.
function templatePayload(kind, v) {
  const map = {
    welcome: ['gym_welcome', [v.name, v.gym, dmy(v.start), dmy(v.expiry)]],
    before3: ['gym_reminder_before', [v.name, v.gym, dmy(v.expiry), v.link]],
    today: ['gym_reminder_today', [v.name, v.gym, v.link]],
    after3: ['gym_reminder_after', [v.name, v.gym, v.link]],
    announcement: ['gym_announcement', [v.name, v.gym, v.message]],
  };

  const template = map[kind];

  if (!template) {
    throw new Error(`No WhatsApp template configured for kind: ${kind}`);
  }

  const [name, params] = template;

  return {
    type: 'template',
    template: {
      name,
      language: { code: LANG },
      components: [
        {
          type: 'body',
          parameters: params.map((value) => ({
            type: 'text',
            text: clean(value),
          })),
        },
      ],
    },
  };
}

// Save message in the database.
function log(gymId, memberId, to, kind, body, status, error) {
  return db
    .prepare(`
      INSERT INTO messages
      (gym_id, member_id, to_phone, kind, body, status, error, day)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      gymId ?? null,
      memberId ?? null,
      to,
      kind,
      body,
      status,
      error ?? null,
      today()
    ).lastInsertRowid;
}

// Update message status.
function updateMessage(id, status, error = null) {
  db.prepare(`
    UPDATE messages
    SET status = ?, error = ?
    WHERE id = ?
  `).run(status, error, id);
}

// Send request to Meta WhatsApp Cloud API.
async function post(payload) {
  if (!TOKEN || !PHONE_ID) {
    throw new Error('Missing WA_TOKEN or WA_PHONE_ID in environment variables.');
  }

  if (!payload.to) {
    throw new Error('WhatsApp recipient phone number is missing.');
  }

  console.log('[WhatsApp send] Sending message to:', payload.to);
  console.log('[WhatsApp send] Phone ID configured:', Boolean(PHONE_ID));

  const response = await fetch(
    `https://graph.facebook.com/v21.0/${PHONE_ID}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        ...payload,
      }),
    }
  );

  const responseText = await response.text();

  if (!response.ok) {
    console.error(
      '[WhatsApp send] Meta API error:',
      response.status,
      responseText
    );

    throw new Error(
      `WhatsApp API ${response.status}: ${responseText.slice(0, 500)}`
    );
  }

  let result;

  try {
    result = JSON.parse(responseText);
  } catch {
    throw new Error('Meta returned an invalid JSON response.');
  }

  console.log(
    '[WhatsApp send] Meta API accepted message:',
    JSON.stringify(result)
  );

  return result;
}

// Send member-facing messages.
async function sendToMember(gym, member, kind, link, message) {
  const vars = {
    name: member.name.split(' ')[0],
    gym: gym.name,
    plan: member.plan,
    start: member.start_date,
    expiry: member.expiry_date,
    fees: member.fees,
    link,
    message,
  };

  const body = renderText(kind, vars);

  const id = log(
    gym.id,
    member.id,
    member.phone,
    kind,
    body,
    'logged'
  );

  if (!configured()) {
    console.warn('[WhatsApp send] Credentials missing. Message only logged.');
    return id;
  }

  try {
    const payload = USE_TEMPLATES
      ? templatePayload(kind, vars)
      : {
          type: 'text',
          text: { body },
        };

    const result = await post({
      to: member.phone,
      ...payload,
    });

    updateMessage(id, 'sent');

    console.log('[WhatsApp sendToMember] Accepted:', result.messages?.[0]?.id || 'ID unavailable');
  } catch (error) {
    console.error('[WhatsApp sendToMember] Failed:', error.message);
    updateMessage(id, 'failed', String(error.message));
  }

  return id;
}

// Send free-form text replies to gym owners.
async function sendText(gymId, to, kind, body) {
  const id = log(
    gymId,
    null,
    to,
    kind,
    body,
    'logged'
  );

  if (!configured()) {
    console.warn('[WhatsApp sendText] Credentials missing. Message only logged.');
    return id;
  }

  try {
    const result = await post({
      to,
      type: 'text',
      text: { body },
    });

    updateMessage(id, 'sent');

    console.log(
      '[WhatsApp sendText] Accepted:',
      result.messages?.[0]?.id || 'ID unavailable'
    );
  } catch (error) {
    console.error('[WhatsApp sendText] Failed:', error.message);
    updateMessage(id, 'failed', String(error.message));
  }

  return id;
}

module.exports = {
  sendToMember,
  sendText,
  configured,
  renderText,
};
