import rateLimit from 'express-rate-limit';
import { env } from '../config/env.js';

const make = (windowMs, limit) => rateLimit({
  windowMs,
  limit: env.NODE_ENV === 'test' ? 10000 : limit,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests, try again later' } },
});

export const authLimiter = make(15 * 60 * 1000, 20);
export const sensitiveLimiter = make(60 * 60 * 1000, 10);
export const apiLimiter = make(60 * 1000, 300);
