import { z } from 'zod';
import { query } from '../config/db.js';

export const PAGE_SIZES = [10, 25, 50, 100];

/** Zod shape for list endpoints: `page` (1-based) and `pageSize` (1..100, default 10). */
export const pageQuery = {
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(10),
};

/** `sort` (allowlisted key) and `order`. Keys are mapped to SQL by `orderBy`, never interpolated. */
export const sortQuery = (keys) => ({
  sort: z.enum(keys).optional(),
  order: z.enum(['asc', 'desc']).optional(),
});

export const pageMeta = (page, pageSize, total) => {
  const totalPages = Math.ceil(total / pageSize);
  return { page, pageSize, total, totalPages, hasNextPage: page < totalPages, hasPreviousPage: page > 1 };
};

/**
 * ORDER BY clause from an allowlist of `{ key: 'sql expression' }`. A unique tie-breaker keeps pages stable.
 * Falls back to `fallback` (a key) when the request has no sort.
 */
export function orderBy(allow, { sort, order }, fallback, tieBreaker) {
  const key = sort && allow[sort] ? sort : fallback.key;
  const dir = (sort && allow[sort] ? order ?? 'asc' : order ?? fallback.order) === 'desc' ? 'DESC' : 'ASC';
  return `ORDER BY ${allow[key]} ${dir}${tieBreaker ? `, ${tieBreaker}` : ''}`;
}

/**
 * Runs `sql` (which must select `COUNT(*) OVER() AS total` and end with ORDER BY) for one page.
 * When the requested page is past the end, the total is re-read from the first row so the count stays correct.
 */
export async function pageRows(sql, params, { page, pageSize }, db = { query }) {
  const { rows } = await db.query(`${sql} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, params);
  let total = rows[0] ? Number(rows[0].total) : 0;
  if (!rows[0] && page > 1) {
    const probe = await db.query(`${sql} LIMIT 1`, params);
    total = probe.rows[0] ? Number(probe.rows[0].total) : 0;
  }
  return { rows, meta: pageMeta(page, pageSize, total) };
}

/** Same for an in-memory slice of an already small, bounded list. */
export function pageArray(items, { page, pageSize }) {
  return { rows: items.slice((page - 1) * pageSize, page * pageSize), meta: pageMeta(page, pageSize, items.length) };
}

/** For small, bounded lists that are also used whole by dropdowns: no `page` means "everything". */
export const optionalPageQuery = {
  page: z.coerce.number().int().min(1).max(1_000_000).optional(),
  pageSize: pageQuery.pageSize,
  q: z.string().trim().max(100).optional(),
};

export const likePattern = (q) => `%${q.replace(/[%_\\]/g, '\\$&')}%`;
