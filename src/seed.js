// Demo data: gym "iron-pulse" (PIN 1234) with members at different expiry stages.
const db = require('./db');
const core = require('./core');
const U = require('./util');

async function seedDemo() {
  if (await core.getGymBySlug('iron-pulse')) return false;
  const gym = await core.createGym({ slug: 'iron-pulse', name: 'Iron Pulse Fitness', ownerPhone: '9999999999', pin: '1234' });
  const t = U.today();
  const people = [
    ['Rahul Sharma', '9876543210', 3], ['Amit Verma', '9876500001', -2], ['Neha Joshi', '9876500002', 0],
    ['Priya Nair', '9876500003', 12], ['Karan Mehta', '9876500004', 20], ['Sneha Patil', '9876500005', 3],
    ['Vikram Rao', '9876500006', -3], ['Anjali Desai', '9876500007', 25], ['Rohit Kulkarni', '9876500008', 1],
    ['Pooja Shah', '9876500009', 15],
  ];
  for (const [name, phone, daysLeft] of people) {
    const expiry = U.addDays(t, daysLeft);
    const m = await core.addMember(gym, { name, phone, plan: 'Monthly', startDate: U.addMonths(expiry, -1), fees: 1500 });
    await db.query('UPDATE members SET expiry_date = $1 WHERE id = $2', [expiry, m.id]);
  }
  return people.length;
}
module.exports = { seedDemo };
