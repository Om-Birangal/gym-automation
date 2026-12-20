// Sends a member notification on every channel the member has (WhatsApp always, email if provided).
const wa = require('./whatsapp');
const email = require('./email');
const { today, dmy } = require('./util');

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const linkify = (html) => html.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>');

function wrapHtml(gymName, text) {
  const body = linkify(esc(text)).replace(/\n/g, '<br>');
  return `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;font-size:15px;line-height:1.6;color:#111;max-width:520px">${body}<hr style="border:0;border-top:1px solid #ddd;margin:24px 0 8px"><div style="color:#888;font-size:12px">Sent by ${esc(gymName)}</div></div>`;
}

const SUBJECTS = {
  welcome: (g) => `Welcome to ${g.name}`,
  before3: (g, m) => `Your ${g.name} membership expires on ${dmy(m.expiry_date)}`,
  today: (g) => `Your ${g.name} membership expires today`,
  after3: (g) => `Your ${g.name} membership has expired`,
  announcement: (g) => `${g.name}: announcement`,
};

async function emailMember(gym, member, kind, link, message) {
  const text = wa.renderText(kind, {
    name: member.name.split(' ')[0], gym: gym.name, plan: member.plan, start: member.start_date,
    expiry: member.expiry_date, fees: member.fees, link, message,
  });
  return email.sendEmail({ gym, memberId: member.id, to: member.email, kind, subject: SUBJECTS[kind](gym, member), text, html: wrapHtml(gym.name, text) });
}

async function notifyMember(gym, member, kind, link, message) {
  const waId = await wa.sendToMember(gym, member, kind, link, message);
  if (member.email) await emailMember(gym, member, kind, link, message);
  return waId;
}

// Email receipt after a successful payment. Safe to call without awaiting.
async function sendReceipt(gym, member, { amount, method, paymentId }) {
  if (!member || !member.email) return null;
  const no = 'R' + String(paymentId).padStart(5, '0');
  const text = [
    `Hi ${member.name.split(' ')[0]},`,
    '',
    `Thank you! We received your ${method === 'cash' ? 'cash' : 'online'} payment for your ${member.plan} membership at ${gym.name}.`,
    '',
    `Receipt no: ${no}`,
    `Date: ${dmy(today())}`,
    `Amount: ₹${Number(amount).toLocaleString('en-IN')}`,
    `Membership valid until: ${dmy(member.expiry_date)}`,
  ].join('\n');
  return email.sendEmail({ gym, memberId: member.id, to: member.email, kind: 'receipt', subject: `Payment receipt ${no} - ${gym.name}`, text, html: wrapHtml(gym.name, text) });
}

module.exports = { notifyMember, sendReceipt };
