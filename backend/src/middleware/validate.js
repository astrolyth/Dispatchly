/**
 * Simple validation middleware factory
 * Usage: validate(['field1', 'field2'])
 */
const present = (v) => v !== undefined && v !== null && v !== '';

const validate = (requiredFields) => (req, res, next) => {
  const missing = requiredFields.filter((f) => !present(req.body[f]));
  if (missing.length > 0) {
    return res.status(400).json({
      error: `Missing required fields: ${missing.join(', ')}`,
    });
  }
  next();
};

module.exports = { validate };
