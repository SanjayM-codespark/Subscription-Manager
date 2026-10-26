export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
export const badRequest = (m = 'Bad request', d) => new AppError(400, 'BAD_REQUEST', m, d);
export const unauthorized = (m = 'Authentication required') => new AppError(401, 'UNAUTHORIZED', m);
export const forbidden = (m = 'You do not have permission to do this') => new AppError(403, 'FORBIDDEN', m);
// 404 is used for both "missing" and "other tenant's" so existence is never leaked
export const notFound = (m = 'Not found') => new AppError(404, 'NOT_FOUND', m);
export const emailNotVerified = (m = 'Please verify your email address to continue.') => new AppError(403, 'EMAIL_NOT_VERIFIED', m);
export const conflict = (m = 'Conflict', d) => new AppError(409, 'CONFLICT', m, d);
