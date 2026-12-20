# Gym Automation System

Multi-gym fee, reminder and renewal system, built from the "Gym Automation System" breakdown.
Node 22+ · Express · built-in SQLite (`node:sqlite`) · plain HTML/JS frontend. No build step.

## What it does (mapped to the PDF)

| PDF feature | Where |
|---|---|
| 1. QR form, 5 details, welcome WhatsApp | `/join/<slug>` (QR on dashboard → QR tab) |
| 2. Reminders 3 days before / on expiry / 3 days after, with pay link | `src/core.js` `runReminders`, scheduler in `server.js` (from 9 AM IST, deduped) |
| 3. Auto-renew on payment | Razorpay webhook `/webhooks/razorpay`, demo checkout `/pay/<token>` |
| 4. Cash entry: owner WhatsApps `paid Rahul` | `src/bot.js` via `/webhooks/whatsapp` |
| 5. `report` command | same bot (also `due`) |
| 6. PIN dashboard, one-tap call for dues | `/dashboard/<slug>` |
| "You add old members' data" | Dashboard → Add / Import (paste CSV) |
| One server, 10-15 gyms | Multi-tenant: each gym has its own slug, PIN, owner number |
| Owner tools (extra) | Deactivate or permanently delete members; send a custom message to one member, everyone, members with fees due, or members expiring soon |

## Quick start

```bash
npm install
npm run seed          # demo gym "iron-pulse", PIN 1234
npm start             # http://localhost:3000
npm test              # end-to-end smoke test (temporary DB)
```

Open `http://localhost:3000/dashboard/iron-pulse` (PIN `1234`). With no credentials it runs in **dev mode**:
WhatsApp messages are written to the Messages tab instead of being sent, and payment links open a demo checkout page.
Use the "Send today's reminders now" button and the Bot tab to try everything.

### Add a real gym
```bash
npm run create-gym -- iron-pulse "Iron Pulse Fitness" 9876543210 4321
```
(owner phone = the WhatsApp number the owner will command the bot from). Or `POST /api/admin/gyms` with header `x-admin-key` (set `ADMIN_KEY`).

## Going live

Copy `.env.example` and set:

1. **`BASE_URL`**: your public https URL (used in QR codes and payment links).
2. **WhatsApp Cloud API** (`WA_TOKEN`, `WA_PHONE_ID`, `WA_VERIFY_TOKEN`, `WA_APP_SECRET`). Point the Meta webhook to `https://<BASE_URL>/webhooks/whatsapp`.
   Meta only allows business-initiated messages through **approved templates**, so set `WA_USE_TEMPLATES=1` and create these (body variables in order):
   - `gym_welcome`: {{1}} name, {{2}} gym, {{3}} start date, {{4}} expiry
   - `gym_reminder_before`: {{1}} name, {{2}} gym, {{3}} expiry date, {{4}} pay link
   - `gym_reminder_today`: {{1}} name, {{2}} gym, {{3}} pay link
   - `gym_reminder_after`: {{1}} name, {{2}} gym, {{3}} pay link
   - `gym_announcement`: {{1}} name, {{2}} gym, {{3}} message (used by the dashboard's Send message tab)
     Suggested body (Meta rejects bodies that start or end with a variable): `Hi {{1}}, {{3}} Thank you, {{2}}.`
   Owner replies (report / paid) are plain text inside the 24h window the owner opens by messaging the bot.
3. **Razorpay** (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`). Add a webhook to `https://<BASE_URL>/webhooks/razorpay` for the `payment_link.paid` event. Once keys are set, the demo checkout is disabled.
4. Run behind HTTPS (Caddy / nginx / a PaaS) and keep `data/gym.db` on a persistent disk; back it up.

## Email (receipts and member notifications)

Members can give an optional email when joining (or the owner adds one). When a member has an email, the welcome message, reminders and announcements are also emailed, and every payment (online or cash) sends an email receipt. Without an email provider configured, emails are only logged in the Messages tab (marked ✉️).

Set `EMAIL_PROVIDER` and `EMAIL_FROM`, plus the provider's key:
- `brevo`: `BREVO_API_KEY`. `EMAIL_FROM` must be a sender you verified in Brevo (a single verified address is enough, no domain needed).
- `resend`: `RESEND_API_KEY`. Without a verified domain, Resend only delivers to your own account email.
- `smtp`: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` (e.g. Gmail with an app password).

Render's free tier blocks outbound SMTP ports (25, 465, 587), so use `brevo` or `resend` there; they send over HTTPS.

## Behaviour notes

- Expiry = start date + plan months. Renewal extends from the current expiry if still valid, otherwise from today.
- Reminders are deduplicated per member / kind / expiry, so restarts and repeated runs never double-send.
- "Fees due" = active members whose expiry is today or earlier.
- `paid <name>` matches by name; if several match, the bot asks for `paid <name> <last 4 digits>`.
- Dashboard PIN: scrypt-hashed, 5 wrong attempts lock that IP for 15 min, sessions last 12 h.

## Layout
```
server.js          routes, auth, webhooks, scheduler
src/core.js        members, renewals, reminders, stats
src/bot.js         owner WhatsApp commands
src/whatsapp.js    Cloud API sender + message log
src/payments.js    Razorpay payment links / demo links
src/db.js          SQLite schema
public/            join form, dashboard, pay page
scripts/           seed, create-gym, smoke-test
```

## Deploy free on Render (demo / portfolio)

1. Push this folder to a GitHub repo.
2. On render.com: New → Blueprint → pick the repo (uses `render.yaml`), or New → Web Service with build `npm install`, start `npm start`, plan Free, env `NODE_VERSION=22` and `DEMO_MODE=1`.
3. When it is live, open `https://<your-service>.onrender.com/dashboard/iron-pulse` (PIN `1234`).

Notes: the free service sleeps after ~15 min idle (first load takes about a minute) and its disk is wiped on restart, so `DEMO_MODE=1` recreates the demo gym on each start. WhatsApp and Razorpay stay in dev mode unless you set their variables.
