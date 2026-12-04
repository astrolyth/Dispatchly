import { Router } from 'express';
import { requireAuth } from '../middleware/auth.ts';
import {
  getCatalogItems,
  getCatalogItem,
  submitCatalogItem,
} from '../controllers/catalogController.ts';

const router = Router();
router.use(requireAuth);

router.get('/', getCatalogItems);
router.get('/:id', getCatalogItem);
router.post('/:id/submit', submitCatalogItem);

export default router;
