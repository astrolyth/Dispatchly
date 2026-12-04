import type { Router } from 'express';

const ID_PARAMS = ['id', 'userId', 'ticketId', 'skillId', 'team_id', 'user_id', 'watcherId'];

// Positive whole number that fits Postgres int4.
const isValidId = (v?: string | null) => /^[1-9]\d{0,9}$/.test(v ?? '') && Number(v) <= 2147483647;

// Reject malformed ids with 400 instead of letting Postgres raise 22P02 (a 500).
const guardIdParams = (router: Router) => {
  for (const name of ID_PARAMS) {
    router.param(name, (_req, res, next, value) =>
      isValidId(value)
        ? next()
        : res.status(400).json({ error: `Invalid ${name}: must be a positive whole number` })
    );
  }
};

export { isValidId, guardIdParams };
