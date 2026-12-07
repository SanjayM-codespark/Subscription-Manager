import { serviceTasks, subscriptionReminders as reminders } from '../../api/index.js';

const renewalCode = (days) => (days > 0 ? 'expired' : days >= -7 ? 'final_reminder' : 'upcoming_renewal');
const paymentCode = (days) => (days > 0 ? 'overdue' : 'payment_due');

async function ruleFor(wid, preset, type, days, code) {
  const name = `${preset.label} ${type} reminders`;
  // a second service from the same preset shares the rule, including any changes made to it since
  const found = (await reminders.overview(wid)).rules.find((r) => r.type === type && r.name === name);
  if (found) return found.id;
  const steps = days.map((d) => ({ offsetDays: d, template: code(d), recipients: 'primary' }));
  return (await reminders.createRule(wid, { name, type, sendTime: '09:00', skipWeekends: true, steps })).id;
}

/** Gives a newly saved service the preset's reminder timing and task schedule. */
export async function setUpFromPreset(wid, serviceId, preset) {
  const renewalRuleId = await ruleFor(wid, preset, 'renewal', preset.renewal, renewalCode);
  const paymentRuleId = preset.payment ? await ruleFor(wid, preset, 'payment', preset.payment, paymentCode) : null;
  await reminders.assignService(wid, serviceId, { renewalRuleId, paymentRuleId });
  if (preset.tasks.length) await serviceTasks.saveSchedule(wid, serviceId, preset.tasks);
}
