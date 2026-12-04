import { Router } from 'express';
import { requireAuth } from '../middleware/auth.ts';
import { guardIdParams } from '../middleware/idParams.ts';
import { createView, deleteView, getViews } from '../controllers/viewController.ts';

// Saved ticket-list filters (own + shared)
const router = Router();
guardIdParams(router);
router.use(requireAuth);

router.get('/', getViews);
router.post('/', createView);
router.delete('/:id', deleteView);

export default router;
