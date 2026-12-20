// Date helpers work on plain 'YYYY-MM-DD' strings in IST so there are no timezone surprises.
const IST_MS = 5.5 * 3600 * 1000;
const pad = (n) => String(n).padStart(2, '0');

const today = () => new Date(Date.now() + IST_MS).toISOString().slice(0, 10);
const istHour = () => new Date(Date.now() + IST_MS).getUTCHours();
const parse = (d) => {
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, dd));
};
const fmt = (dt) => dt.toISOString().slice(0, 10);

function addDays(d, n) {
  const x = parse(d);
  x.setUTCDate(x.getUTCDate() + n);
  return fmt(x);
}

function addMonths(d, n) {
  const [y, m, dd] = d.split('-').map(Number);
  const t = m - 1 + n;
  const ny = y + Math.floor(t / 12);
  const nm = ((t % 12) + 12) % 12;
  const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return `${ny}-${pad(nm + 1)}-${pad(Math.min(dd, last))}`;
}

const diffDays = (a, b) => Math.round((parse(a) - parse(b)) / 86400000);
const dmy = (d) => {
  const [y, m, dd] = d.split('-');
  return `${dd}/${m}/${y}`;
};
const validDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && fmt(parse(s)) === s;

// Indian-friendly phone normaliser: 10 digits -> 91XXXXXXXXXX
function normPhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '0') d = d.slice(1);
  if (d.length === 10) d = '91' + d;
  return d.length >= 11 && d.length <= 15 ? d : null;
}

const inr = (n) => '₹' + Number(n).toLocaleString('en-IN');

module.exports = { today, istHour, addDays, addMonths, diffDays, dmy, validDate, normPhone, inr };
