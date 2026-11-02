import { env } from '../config/env.js';

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ENTITIES[c]);

function layout(title, bodyHtml, cta) {
  const button = cta
    ? `<p style="margin:24px 0"><a href="${esc(cta.url)}" style="background:#D71920;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">${esc(cta.label)}</a></p>
<p style="color:#6b7280;font-size:12px">If the button does not work, open: ${esc(cta.url)}</p>`
    : '';
  return `<!doctype html><html><body style="font-family:Arial,sans-serif;background:#f4f6f8;padding:24px">
<div style="max-width:560px;margin:auto;background:#fff;border-radius:8px;padding:24px">
<h2 style="margin-top:0;color:#1f2937">${esc(title)}</h2>${bodyHtml}${button}
</div></body></html>`;
}

function build(subject, paragraphs, cta) {
  return {
    subject,
    html: layout(subject, paragraphs.map((p) => `<p style="color:#374151">${esc(p)}</p>`).join(''), cta),
    text: [...paragraphs, cta ? `${cta.label}: ${cta.url}` : ''].filter(Boolean).join('\n\n'),
  };
}

export const link = (path) => `${env.APP_URL}${path}`;

export const verifyEmail = (name, token) =>
  build('Verify your email', [`Hi ${name}, confirm your email address to finish setting up your account.`],
    { label: 'Verify email', url: link(`/verify-email?token=${token}`) });

export const resetPassword = (name, token) =>
  build('Reset your password', [`Hi ${name}, we received a request to reset your password. This link expires in 1 hour and can be used once. If you did not ask for it, ignore this email.`],
    { label: 'Reset password', url: link(`/reset-password?token=${token}`) });

export const invitation = (inviter, workspace, role, token) =>
  build(`You are invited to ${workspace}`, [`${inviter} invited you to join "${workspace}" as ${role}. The invitation expires in 7 days.`],
    { label: 'Accept invitation', url: link(`/accept-invitation?token=${token}`) });

export const reminder = (title, body, path) =>
  build(title, [body], { label: 'View renewal', url: link(path) });

// ---------------------------------------------------------------- subscriptions and payments
const day = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const planLine = (plan, amount, interval) => `${plan} plan, billed ${interval === 'year' ? 'yearly' : 'monthly'} (${amount})`;

/** Sent once after a verified first payment: the receipt and the link that finishes setting up the account. */
export const paidAndActivated = (name, { plan, amount, interval, periodEnd, verifyToken }) =>
  build('Payment received: verify your email to get started', [
    `Hi ${name}, thank you. We received your payment for the ${planLine(plan, amount, interval)}.`,
    `Your subscription runs until ${day(periodEnd)}. Confirm your email address to finish setting up your account, then sign in.`,
  ], { label: 'Verify email', url: link(`/verify-email?token=${verifyToken}`) });

export const paymentReceipt = (name, { plan, amount, interval, periodEnd, renewal }) =>
  build(renewal ? 'Subscription renewed' : 'Payment receipt', [
    `Hi ${name}, we received your payment for the ${planLine(plan, amount, interval)}.`,
    `Your subscription now runs until ${day(periodEnd)}.`,
  ], { label: 'View subscription', url: link('/app/subscription') });

export const paymentFailed = (name, { plan, amount, reason }) =>
  build('Your payment did not go through', [
    `Hi ${name}, the payment for the ${plan} plan (${amount}) was not completed${reason ? `: ${reason}` : ''}.`,
    'Nothing has been charged for a failed payment. You can try again whenever you like; use the same email address and your details will be refreshed rather than duplicated.',
  ], { label: 'Try again', url: link('/#pricing') });

export const subscriptionExpiring = (name, { plan, periodEnd, days }) =>
  build(`Your ${plan} subscription ends in ${days} day${days === 1 ? '' : 's'}`, [
    `Hi ${name}, your ${plan} subscription ends on ${day(periodEnd)}. Renew before then to keep adding and changing renewals and to keep your reminders running.`,
  ], { label: 'Renew now', url: link('/app/subscription') });

export const subscriptionExpired = (name, { plan }) =>
  build('Your subscription has ended', [
    `Hi ${name}, your ${plan} subscription has ended. Your data is safe and you can still view it, but you cannot add or change anything and reminders are paused until you renew.`,
  ], { label: 'Renew subscription', url: link('/app/subscription') });

export const subscriptionCancelled = (name, { plan, periodEnd }) =>
  build('Your subscription was cancelled', [
    `Hi ${name}, your ${plan} subscription will not renew. You keep full access until ${day(periodEnd)}.`,
    'Changed your mind? You can resume it from the Subscription page before that date.',
  ], { label: 'Open subscription', url: link('/app/subscription') });
