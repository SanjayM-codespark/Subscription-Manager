import { z } from 'zod';

export const uuid = z.string().uuid();

export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').refine((s) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}, 'Not a real calendar date');

/** Money as a decimal string with at most 2 places; never a float. */
export const money = z.union([z.number(), z.string()])
  .transform((v) => String(v).trim())
  .refine((s) => /^\d{1,12}(\.\d{1,2})?$/.test(s), 'Enter a non-negative amount with up to 2 decimals');

export const currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Use a 3-letter currency code');

export { pageQuery } from './pagination.js';

export const email = z.string().trim().toLowerCase().email().max(254);
export const password = z.string().min(10, 'Use at least 10 characters').max(128);
export const phone = z.string().trim().regex(/^\+?[0-9][0-9 ()-]{5,18}[0-9]$/, 'Enter a valid phone number, for example +91 98765 43210');
