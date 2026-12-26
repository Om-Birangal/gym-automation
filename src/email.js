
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

  return google.gmail({
    version: 'v1',
    auth: oauth
  });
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

  if (PROVIDER === 'brevo') {
    return Boolean(process.env.BREVO_API_KEY);
  }

  if (PROVIDER === 'resend') {
    return Boolean(process.env.RESEND_API_KEY);
  }

  if (PROVIDER === 'smtp') {
    return Boolean(process.env.SMTP_HOST);
  }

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

function encodeMimePart(value) {
  return Buffer.from(value || '', 'utf8')
    .toString('base64')
    .replace(/.{1,76}/g, '$&\r\n')
    .trim();
}

function encodeHeader(value) {
  return `=?UTF-8?B?${Buffer.from(value || '', 'utf8').toString('base64')}?=`;
}

async function sendWithGmail({ to, fromName, subject, text, html }) {
  const gmail = gmailClient();

  const safeName = String(fromName || 'Gym').replace(/["\r\n]/g, '');
  const safeSubject = String(subject || '').replace(/[\r\n]/g, '');

  const boundary = `boundary_${require('crypto').randomBytes(12).toString('hex')}`;

  const parts = [
    `From: "${safeName}" <${FROM}>`,
    `To: ${to}`,
    `Subject: ${encodeHeader(safeSubject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    encodeMimePart(text)
  ];

  if (html) {
    parts.push(
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      encodeMimePart(html)
    );
  }

  parts.push(`--${boundary}--`);

  const mime = parts.join('\r\n');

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
          from: `${String(fromName || 'Gym').replace(/["<>\r\n]/g, '')} <${FROM}>`,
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
  const recipient = String(to || '').trim();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    throw new Error('Invalid recipient email address');
  }

  const result = await db.query(
    `INSERT INTO messages
     (gym_id, member_id, to_phone, kind, body, status, day, channel)
     VALUES ($1,$2,$3,$4,$5,'logged',$6,'email')
     RETURNING id`,
    [
      gym.id,
      memberId ?? null,
      recipient,
      kind,
      `Subject: ${subject}\n\n${text || ''}`,
      today()
    ]
  );

  const id = result.rows[0].id;

  if (!configured()) return id;

  try {
    await deliver({
      to: recipient,
      fromName: gym.name,
      subject,
      text,
      html
    });

    await db.query(
      `UPDATE messages
       SET status = 'sent', error = NULL
       WHERE id = $1`,
      [id]
    );

  } catch (e) {
    console.error('[email] delivery failed:', e);

    await db.query(
      `UPDATE messages
       SET status = 'failed', error = $1
       WHERE id = $2`,
      [String(e.message).slice(0, 1000), id]
    );
  }

  return id;
}

module.exports = {
  sendEmail,
  configured
};
