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
