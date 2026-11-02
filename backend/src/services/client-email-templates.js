import { env } from '../config/env.js';

// Wording for reminders about the services we sold to our clients.
// A client email contains only that client's own service. Internal notes, staff details and other clients never appear in it.

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ENTITIES[c]);

export const longDate = (d) => new Date(`${String(d).slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

export function formatAmount(amount, currency) {
  try {
    return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', { style: 'currency', currency, minimumFractionDigits: 2 }).format(Number(amount));
  } catch {
    return `${amount} ${currency}`;
  }
}

/** "30 days before expiry" / "on the expiry date" / "3 days after expiry": used in the history and filters. */
export function offsetLabel(days) {
  if (days === 0) return 'On the expiry date';
  if (days > 0) return `${days} day${days === 1 ? '' : 's'} before expiry`;
  return `${-days} day${days === -1 ? '' : 's'} after expiry`;
}

const timing = (days) => {
  if (days === 0) return { phrase: 'is due for renewal today', tag: 'Renewal due today' };
  if (days < 0) return { phrase: 'has passed its renewal date and is now overdue', tag: 'Renewal overdue' };
  return { phrase: 'is approaching its renewal date', tag: 'Renewal Reminder' };
};

const detailLines = (c) => [
  `Client: ${c.clientName}`,
  `Service: ${c.serviceName}`,
  ...(c.domain ? [`Domain: ${c.domain}`] : []),
  `Expiry Date: ${longDate(c.expiry)}`,
  `Renewal Amount: ${formatAmount(c.amount, c.currency)}`,
];

/** Email to the client's own contacts. */
export function clientReminder(c) {
  const t = timing(c.days);
  const lines = [
    `Dear ${c.clientName} Team,`,
    '',
    `This is a friendly reminder that your ${c.serviceName} service ${t.phrase}.`,
    '',
    'Service Details:',
    '',
    ...detailLines(c).map((l) => `- ${l}`),
    '',
    'Please contact our team to proceed with the renewal.',
    '',
    'Thank you for choosing our services.',
    '',
    'Regards,',
    c.signature || 'Our Software Solutions Team',
  ];
  return { subject: `${t.tag} - ${c.clientName} - ${c.serviceName}`, text: lines.join('\n') };
}

/** Email to our own team: who to follow up with, and how. */
export function internalReminder(c) {
  const t = timing(c.days);
  const lines = [
    c.days < 0 ? 'A client renewal is overdue.' : c.days === 0 ? 'A client renewal is due today.' : 'A client renewal is approaching.',
    '',
    ...detailLines(c).filter((l) => !l.startsWith('Domain')).map((l) => `- ${l}`),
    ...(c.domain ? [`- Domain: ${c.domain}`] : []),
    `- Assigned Employee: ${c.assignedName || 'Not assigned'}`,
    `- Client Email: ${c.clientEmail}`,
    '',
    'Please follow up with the client regarding the renewal.',
  ];
  return { subject: `${c.days < 0 ? 'Overdue Client Renewal' : c.days === 0 ? 'Client Renewal Due Today' : 'Upcoming Client Renewal'} - ${c.clientName} - ${c.serviceName}`, text: lines.join('\n'), tag: t.tag, path: c.path };
}

/** Wraps stored plain text in the branded email shell. Lines starting with "- " become a list. */
export function textToHtml(subject, text, cta) {
  const blocks = String(text).split(/\n{2,}/);
  const body = blocks.map((b) => {
    const lines = b.split('\n');
    if (lines.length && lines.every((l) => l.startsWith('- '))) {
      return `<ul style="color:#374151;padding-left:18px">${lines.map((l) => `<li>${esc(l.slice(2))}</li>`).join('')}</ul>`;
    }
    return `<p style="color:#374151;margin:0 0 12px">${lines.map(esc).join('<br>')}</p>`;
  }).join('');
  const button = cta ? `<p style="margin:24px 0"><a href="${esc(cta.url)}" style="background:#D71920;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">${esc(cta.label)}</a></p>` : '';
  return `<!doctype html><html><body style="font-family:Montserrat,Arial,sans-serif;background:#f4f6f8;padding:24px">
<div style="max-width:560px;margin:auto;background:#fff;border-radius:8px;padding:24px">
<h2 style="margin-top:0;color:#1f2937;font-size:18px">${esc(subject)}</h2>${body}${button}
</div></body></html>`;
}

export const appLink = (path) => `${env.APP_URL}${path}`;
