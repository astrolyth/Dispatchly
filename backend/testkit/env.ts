// Must be the first import of testkit/index.ts: ESM evaluates imports in order, so this
// runs before src/db/pool.ts reads DB_NAME and src/middleware/auth.ts reads JWT_SECRET.
export const TEST_DB = process.env.TEST_DB_NAME || 'dispatchly_test';
process.env.DB_NAME = TEST_DB;
process.env.JWT_SECRET = 'testkit-jwt-secret-0123456789-abcdefghijklmnopqrstuvwxyz-ABCDEF';
