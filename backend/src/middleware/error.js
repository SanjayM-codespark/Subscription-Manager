import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

export function notFoundHandler(_req, _res, next) { next(new AppError(404, 'NOT_FOUND', 'Route not found')); }

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, _next) {
  let e = err;
  if (err.type === 'entity.too.large') e = new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request too large');
  else if (err.type === 'entity.parse.failed') e = new AppError(400, 'BAD_REQUEST', 'Malformed JSON');
  else if (err.code === '23505') e = new AppError(409, 'CONFLICT', 'A record with these values already exists');
  else if (err.code === '23514' || err.code === '23503') e = new AppError(400, 'BAD_REQUEST', 'Invalid reference or value');
  if (!(e instanceof AppError)) {
    logger.error({ err: { message: err.message, stack: err.stack }, path: req.path }, 'unhandled error');
    e = new AppError(500, 'INTERNAL', 'Something went wrong');
  }
  res.status(e.status).json({ success: false, error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } });
}
