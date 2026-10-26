import { pool } from '../src/config/db.js';

const categories = ['Software subscriptions', 'Domains', 'SSL certificates', 'Hosting', 'Insurance',
  'Licenses and permits', 'Contracts', 'Maintenance agreements', 'Memberships', 'Utilities', 'Other'];
const reminderDays = [30, 7, 1, 0];

for (const name of categories) {
  await pool.query('INSERT INTO categories(name) VALUES ($1) ON CONFLICT DO NOTHING', [name]);
}
for (const d of reminderDays) {
  await pool.query('INSERT INTO reminder_rules(days_before) VALUES ($1) ON CONFLICT DO NOTHING', [d]);
}
console.log('seeded system categories and default reminder rules');
await pool.end();
