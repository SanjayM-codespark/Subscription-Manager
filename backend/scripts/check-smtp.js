// Verifies the SMTP settings by connecting and authenticating. Sends nothing.
// Usage: npm run check-smtp -w backend
import nodemailer from 'nodemailer';
import { env } from '../src/config/env.js';

if (!env.SMTP_HOST) {
  console.error('SMTP_HOST is not set in backend/.env');
  process.exit(1);
}
const t = nodemailer.createTransport({
  host: env.SMTP_HOST,
  port: env.SMTP_PORT,
  secure: env.SMTP_PORT === 465,
  auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
  connectionTimeout: 10000,
});
try {
  await t.verify();
  console.log(`SMTP OK: connected to ${env.SMTP_HOST}:${env.SMTP_PORT} and authenticated. From: ${env.MAIL_FROM}`);
} catch (e) {
  console.error(`SMTP FAILED: ${e.code || ''} ${e.message}`);
  process.exit(1);
}
