import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// load backend/.env regardless of which process (API or worker) or cwd started us
dotenv.config({ path: fileURLToPath(new URL('../../.env', import.meta.url)) });

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(4300),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  APP_URL: z.string().default('http://localhost:5173'),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  SESSION_TTL_DAYS: z.coerce.number().default(14),
  COOKIE_SECURE: z.enum(['true', 'false']).optional(),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  MAIL_FROM: z.string().default('Renewal Manager <no-reply@example.com>'),
  // protects secrets the admin saves in the database (the Razorpay key secret); any long random text, kept out of git
  SETTINGS_ENCRYPTION_KEY: z.string().min(16).optional(),
  // Razorpay keys are normally entered in Platform admin > System configuration; these three are only a fallback
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  // URL prefix the app is mounted under (e.g. /renewalmanage on shared hosting); leave empty at the root
  BASE_PATH: z.string().default('').transform((v) => v.trim().replace(/\/+$/, '')),
  // built frontend (frontend/dist) served by the API when this folder exists
  STATIC_DIR: z.string().default('./public'),
  UPLOAD_DIR: z.string().default('./uploads'),
  MAX_UPLOAD_MB: z.coerce.number().default(5),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}
export const env = parsed.data;
// SMTP_FROM is accepted as an alias for MAIL_FROM
if (process.env.SMTP_FROM && !process.env.MAIL_FROM) env.MAIL_FROM = process.env.SMTP_FROM;
export const isProd = env.NODE_ENV === 'production';
export const corsOrigins = env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean);
