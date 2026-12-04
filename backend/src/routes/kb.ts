import express from 'express';
const router = express.Router();
guardIdParams(router);
import { guardIdParams } from '../middleware/idParams.ts';
import { validate } from '../middleware/validate.ts';
import { requireAuth, requireRole } from '../middleware/auth.ts';
import {
  getArticles,
  getArticle,
  createArticle,
  updateArticle,
  deleteArticle,
} from '../controllers/kbController.ts';
import { CAN_MANAGE_KB } from '../config/constants.ts';

// All KB routes require authentication
router.use(requireAuth);

// Everyone can read articles
router.get('/', getArticles);
router.get('/:id', getArticle);

// Only KB managers can create / edit / delete articles directly
router.post(
  '/',
  requireRole(...CAN_MANAGE_KB),
  validate(['title', 'symptoms', 'resolution_steps']),
  createArticle
);
router.patch('/:id', requireRole(...CAN_MANAGE_KB), updateArticle);
router.delete('/:id', requireRole(...CAN_MANAGE_KB), deleteArticle);

export default router;
