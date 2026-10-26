import { badRequest } from '../utils/errors.js';

/** validate({ body, query, params }) with zod schemas; replaces req parts with parsed values. */
export const validate = (schemas) => (req, _res, next) => {
  for (const part of ['params', 'query', 'body']) {
    if (!schemas[part]) continue;
    const r = schemas[part].safeParse(req[part]);
    if (!r.success) {
      const fields = {};
      for (const i of r.error.issues) fields[i.path.join('.') || '_'] = i.message;
      return next(badRequest('Validation failed', fields));
    }
    Object.defineProperty(req, part, { value: r.data, writable: true, configurable: true });
  }
  next();
};
