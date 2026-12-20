// Owner WhatsApp commands: "paid Rahul", "paid Rahul 3210", "report", "due", "help".
const db = require('./db');
const U = require('./util');
const core = require('./core');
const notify = require('./notify');

const HELP = [
  'Commands:',
  '• paid <name>  → record a cash payment and renew the plan',
  '• paid <name> <last 4 digits of phone>  → when several members share a name',
  '• report  → live summary',
  '• due  → members with fees due',
].join('\n');

function findMembers(gymId, term, suffix) {
  let rows = db
    .prepare('SELECT * FROM members WHERE gym_id=? AND active=1 AND instr(lower(name), lower(?)) > 0 ORDER BY expiry_date')
    .all(gymId, term);
  if (suffix) rows = rows.filter((m) => m.phone.endsWith(suffix));
  return rows;
}

function handleOwnerMessage(gym, text) {
  const msg = String(text || '').trim();
  const lower = msg.toLowerCase();

  if (lower === 'report') return core.reportText(gym);

  if (lower === 'due' || lower === 'dues') {
    const due = core.dueMembers(gym.id);
    if (!due.length) return '🎉 No fees are due!';
    const lines = due.slice(0, 20).map((m) => {
      const when = m.days_overdue === 0 ? 'expires today' : `${m.days_overdue} days overdue`;
      return `• ${m.name} · ${U.inr(m.fees)} · ${when}`;
    });
    return `💰 Fees due (${due.length}):\n` + lines.join('\n') + (due.length > 20 ? `\n…and ${due.length - 20} more` : '');
  }

  const m = /^paid\s+(.+)$/i.exec(msg);
  if (m) {
    const parts = m[1].trim().split(/\s+/);
    let suffix = null;
    if (parts.length > 1 && /^\d{3,6}$/.test(parts[parts.length - 1])) suffix = parts.pop();
    const term = parts.join(' ');
    const matches = findMembers(gym.id, term, suffix);

    if (matches.length === 0) return `❌ No member found matching "${term}".`;
    if (matches.length > 1) {
      const list = matches.slice(0, 5).map((x) => `• ${x.name} (…${x.phone.slice(-4)})`).join('\n');
      return `Multiple members found:\n${list}\nPlease resend: paid ${term} <last 4 digits>`;
    }
    const member = matches[0];
    const r = core.renewMember(member.id, { amount: member.fees, method: 'cash' });
    const updated = r.member;
    notify.sendReceipt(gym, updated, r).catch(() => {});
    return `✅ ${updated.name}: cash payment of Rs ${updated.fees} recorded.\nPlan renewed till ${U.dmy(updated.expiry_date)}.`;
  }

  return HELP;
}

module.exports = { handleOwnerMessage };
