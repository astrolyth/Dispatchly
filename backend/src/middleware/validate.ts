import type { RequestHandler } from 'express';

const present = (v: unknown) => v !== undefined && v !== null && v !== '';

/**
 * Simple validation middleware factory
 * Usage: validate(['field1', 'field2'])
 */
const validate =
  (requiredFields: string[]): RequestHandler =>
  (req, res, next) => {
    const missing = requiredFields.filter((f) => !present(req.body[f]));
    if (missing.length > 0) {
      return res.status(400).json({
        error: `Missing required fields: ${missing.join(', ')}`,
      });
    }
    next();
  };

export { validate };
