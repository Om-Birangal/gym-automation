// Email sender. Providers: brevo / resend (HTTPS APIs, work on Render free tier) or smtp (nodemailer).
// With no provider configured it only logs to the messages table (dev mode).
const db = require('./db');
const { today } = require('./util');

const PROVIDER = (process.env.EMAIL_PROVIDER || '').toLowerCase();
const FROM = process.env.EMAIL_FROM || process.env.SMTP_USER;

function configured() {
  if (!FROM) return false;
  if (PROVIDER === 'brevo') return Boolean(process.env.BREVO_API_KEY);
  if (PROVIDER === 'resend') return Boolean(process.env.RESEND_API_KEY);
  if (PROVIDER === 'smtp') return Boolean(process.env.SMTP_HOST);
  return false;
}

let smtp;
const smtpTransport = () => {
  if (!smtp) {
    const port = Number(process.env.SMTP_PORT || 587);
    smtp = require('nodemailer').createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === '1' : port === 465,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
  }
  return smtp;
};

async function check(res, name) {
  if (!res.ok) throw new Error(`${name} ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

async function deliver({ to, fromName, subject, text, html }) {
  const signal = AbortSignal.timeout(15000);
  if (PROVIDER === 'brevo') {
    await check(
      await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        signal,
        headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sender: { name: fromName, email: FROM }, to: [{ email: to }], subject, htmlContent: html, textContent: text }),
      }),
      'Brevo'
    );
  } else if (PROVIDER === 'resend') {
    await check(
      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        signal,
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: `${fromName.replace(/["<>\r\n]/g, '')} <${FROM}>`, to: [to], subject, html, text }),
      }),
      'Resend'
    );
  } else {
    await smtpTransport().sendMail({ from: { name: fromName, address: FROM }, to, subject, text, html });
  }
}

// Never throws: failures are recorded on the message row.
async function sendEmail({ gym, memberId, to, kind, subject, text, html }) {
  const id = db
    .prepare("INSERT INTO messages (gym_id, member_id, to_phone, kind, body, status, day, channel) VALUES (?,?,?,?,?,'logged',?,'email')")
    .run(gym.id, memberId ?? null, to, kind, `Subject: ${subject}\n\n${text}`, today()).lastInsertRowid;
  if (!configured()) return id;
  try {
    await deliver({ to, fromName: gym.name, subject, text, html });
    db.prepare("UPDATE messages SET status='sent' WHERE id=?").run(id);
  } catch (e) {
    db.prepare("UPDATE messages SET status='failed', error=? WHERE id=?").run(String(e.message), id);
  }
  return id;
}

module.exports = { sendEmail, configured };
