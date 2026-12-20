// WhatsApp Cloud API sender. Without credentials it only logs to the messages table (dev mode).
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
      return `Welcome to ${gym}, ${name}! 💪\nYour ${plan} plan has started.\n📅 Start: ${dmy(start)}\n⏳ Expiry: ${dmy(expiry)}\nWe will remind you on WhatsApp before it expires 🔥`;
    case 'before3':
      return `Hi ${name} 👋 your plan expires on ${dmy(expiry)}. Please renew.\n💳 Pay ₹${fees}: ${link}`;
    case 'today':
      return `${name}, your plan expires today 💪\n💳 Pay ₹${fees}: ${link}`;
    case 'after3':
      return `${name}, your plan has expired. Come back, your renewal link is ready 🙌\n💳 Pay ₹${fees}: ${link}`;
    case 'announcement':
      return `Hi ${name},\n${message}\n— ${gym}`;
    default:
      throw new Error('unknown message kind ' + kind);
  }
}

// Template variants (needed by Meta for business-initiated messages outside the 24h window).
// Template names + variable order are documented in the README.
// Meta rejects newlines, tabs and 5+ consecutive spaces inside template variables
const clean = (t) => String(t).replace(/\s*[\r\n\t]+\s*/g, ' ').replace(/ {5,}/g, '    ').trim();

function templatePayload(kind, v) {
  const map = {
    welcome: ['gym_welcome', [v.name, v.gym, dmy(v.start), dmy(v.expiry)]],
    before3: ['gym_reminder_before', [v.name, v.gym, dmy(v.expiry), v.link]],
    today: ['gym_reminder_today', [v.name, v.gym, v.link]],
    after3: ['gym_reminder_after', [v.name, v.gym, v.link]],
    announcement: ['gym_announcement', [v.name, v.gym, v.message]],
  };
  const [name, params] = map[kind];
  return {
    type: 'template',
    template: {
      name,
      language: { code: LANG },
      components: [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text: clean(text) })) }],
    },
  };
}

function log(gymId, memberId, to, kind, body, status, error) {
  return db
    .prepare('INSERT INTO messages (gym_id, member_id, to_phone, kind, body, status, error, day) VALUES (?,?,?,?,?,?,?,?)')
    .run(gymId ?? null, memberId ?? null, to, kind, body, status, error ?? null, today()).lastInsertRowid;
}

async function post(payload) {
  const res = await fetch(`https://graph.facebook.com/v21.0/${PHONE_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
  });
  if (!res.ok) throw new Error(`WhatsApp API ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

// Member-facing message built from a template kind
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
  const id = log(gym.id, member.id, member.phone, kind, body, 'logged');
  if (!configured()) return id;
  try {
    await post({ to: member.phone, ...(USE_TEMPLATES ? templatePayload(kind, vars) : { type: 'text', text: { body } }) });
    db.prepare("UPDATE messages SET status='sent' WHERE id=?").run(id);
  } catch (e) {
    db.prepare("UPDATE messages SET status='failed', error=? WHERE id=?").run(String(e.message), id);
  }
  return id;
}

// Free-form text (replies to the owner inside their 24h window)
async function sendText(gymId, to, kind, body) {
  const id = log(gymId, null, to, kind, body, 'logged');
  if (!configured()) return id;
  try {
    await post({ to, type: 'text', text: { body } });
    db.prepare("UPDATE messages SET status='sent' WHERE id=?").run(id);
  } catch (e) {
    db.prepare("UPDATE messages SET status='failed', error=? WHERE id=?").run(String(e.message), id);
  }
  return id;
}

module.exports = { sendToMember, sendText, configured, renderText };
