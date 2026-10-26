import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

// In tests every message lands here instead of leaving the process.
export const outbox = [];

let transport;
function getTransport() {
  if (!env.SMTP_HOST) return null;
  transport ??= nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_PORT === 465,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
    connectionTimeout: 10000,
    socketTimeout: 15000,
  });
  return transport;
}

/** Returns provider info; throws on failure so callers (the worker) can retry. */
export async function sendMail({ to, subject, html, text }) {
  if (env.NODE_ENV === 'test') {
    outbox.push({ to, subject, html, text });
    return { provider: 'test' };
  }
  const t = getTransport();
  if (!t) {
    logger.warn({ to, subject, text }, 'SMTP not configured: email NOT sent (logged only)');
    return { provider: 'log-only', delivered: false };
  }
  const info = await t.sendMail({ from: env.MAIL_FROM, to, subject, html, text });
  return { provider: 'smtp', messageId: info.messageId, delivered: true };
}
