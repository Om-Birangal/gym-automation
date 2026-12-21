
const db = require('./db');
const { today } = require('./util');
const { google } = require('googleapis');

const PROVIDER = (process.env.EMAIL_PROVIDER || '').toLowerCase();
const FROM = process.env.EMAIL_FROM || process.env.SMTP_USER;

function gmailClient() {
  const oauth = new google.auth.OAuth2(
    process.env.GMAIL_CLIENT_ID,
    process.env.GMAIL_CLIENT_SECRET,
    process.env.GMAIL_REDIRECT_URI
  );

  oauth.setCredentials({
    refresh_token: process.env.GMAIL_REFRESH_TOKEN
  });

  return google.gmail({ version: 'v1', auth: oauth });
}

function configured() {
  if (!FROM) return false;

  if (PROVIDER === 'gmail') {
    return Boolean(
      process.env.GMAIL_CLIENT_ID &&
      process.env.GMAIL_CLIENT_SECRET &&
      process.env.GMAIL_REDIRECT_URI &&
      process.env.GMAIL_REFRESH_TOKEN
    );
  }

  if (PROVIDER === 'brevo') return Boolean(process.env.BREVO_API_KEY);
  if (PROVIDER === 'resend') return Boolean(process.env.RESEND_API_KEY);
  if (PROVIDER === 'smtp') return Boolean(process.env.SMTP_HOST);

  return false;
}

let smtp;

function smtpTransport() {
  if (!smtp) {
    const port = Number(process.env.SMTP_PORT || 587);

    smtp = require('nodemailer').createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: process.env.SMTP_SECURE
        ? process.env.SMTP_SECURE === '1'
        : port === 465,
      auth: process.env.SMTP_USER
        ? {
            user: process.env.SMTP_USER,
            pass: process.env.SMTP_PASS
          }
        : undefined
    });
  }

  return smtp;
}

async function check(res, name) {
  if (!res.ok) {
    throw new Error(
      `${name} ${res.status}: ${(await res.text()).slice(0, 300)}`
    );
  }
}

function encodeBase64Url(value) {
  return Buffer.from(value)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function sendWithGmail({ to, fromName, subject, text, html }) {
  const gmail = gmailClient();

  const safeName = fromName.replace(/["\r\n]/g, '');
  const safeSubject = subject.replace(/[\r\n]/g, '');

  const body = html || text;

  const mime = [
    `From: "${safeName}" <${FROM}>`,
    `To: ${to}`,
    `Subject: ${safeSubject}`,
    'MIME-Version: 1.0',
    html
      ? 'Content-Type: text/html; charset=UTF-8'
      : 'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(body || '', 'utf8').toString('base64')
  ].join('\r\n');

  await gmail.users.messages.send({
    userId: 'me',
    requestBody: {
      raw: encodeBase64Url(mime)
    }
  });
}

async function deliver({ to, fromName, subject, text, html }) {
  const signal = AbortSignal.timeout(15000);

  if (PROVIDER === 'gmail') {
    await sendWithGmail({ to, fromName, subject, text, html });

  } else if (PROVIDER === 'brevo') {
    await check(
      await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        signal,
        headers: {
          'api-key': process.env.BREVO_API_KEY,
          'content-type': 'application/json',
          accept: 'application/json'
        },
        body: JSON.stringify({
          sender: { name: fromName, email: FROM },
          to: [{ email: to }],
          subject,
          htmlContent: html,
          textContent: text
        })
      }),
      'Brevo'
    );

  } else if (PROVIDER === 'resend') {
    await check(
      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        signal,
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          from: `${fromName.replace(/["<>\r\n]/g, '')} <${FROM}>`,
          to: [to],
          subject,
          html,
          text
        })
      }),
      'Resend'
    );

  } else if (PROVIDER === 'smtp') {
    await smtpTransport().sendMail({
      from: { name: fromName, address: FROM },
      to,
      subject,
      text,
      html
    });

  } else {
    throw new Error('Unsupported email provider');
  }
}

async function sendEmail({ gym, memberId, to, kind, subject, text, html }) {
  const id = db
    .prepare(
      "INSERT INTO messages (gym_id, member_id, to_phone, kind, body, status, day, channel) VALUES (?,?,?,?,?,'logged',?,'email')"
    )
    .run(
      gym.id,
      memberId ?? null,
      to,
      kind,
      `Subject: ${subject}\n\n${text}`,
      today()
    ).lastInsertRowid;

  if (!configured()) return id;

  try {
    await deliver({ to, fromName: gym.name, subject, text, html });

    db.prepare(
      "UPDATE messages SET status='sent' WHERE id=?"
    ).run(id);

  } catch (e) {
    db.prepare(
      "UPDATE messages SET status='failed', error=? WHERE id=?"
    ).run(String(e.message), id);
  }

  return id;
}

module.exports = { sendEmail, configured };
